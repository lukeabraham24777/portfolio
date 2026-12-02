// SECRET folder — a passcode-gated personal drop box for text and files.
// Put something in from one device, pick it up from another, and it stays
// until it is deleted.
//
// Security model
//  • The passcode (VAULT_PASSCODE) is checked only here, in constant time.
//    Every unlock attempt is counted atomically in Upstash *before* the
//    compare (INCR first, so parallel requests can't slip past the limit):
//    10 per IP per hour and 100 across all IPs per day. A correct passcode
//    refunds its attempt. If the limiter is unreachable we fail closed.
//  • A correct passcode returns a session token valid for 30 minutes:
//    HMAC-SHA256 over its expiry, keyed from VAULT_KEY *and* the passcode, so
//    changing the passcode instantly invalidates every outstanding token.
//    It travels in the Authorization header (no cookies → no CSRF) and the
//    browser keeps it only in memory.
//  • Everything written to Redis — file names, text, and file bytes — is
//    AES-256-GCM encrypted with VAULT_KEY (64 hex chars). Each value is bound
//    to its Redis key as AAD, so ciphertexts can't be swapped between keys.
//    The Upstash token is shared with another site, so it never sees plaintext.
//  • Size caps (per file and in total) protect the shared Redis database.
//
// API: POST /api/vault, JSON body { action, ... }, Authorization: Bearer <token>
//   unlock  { passcode }                 → { token, expiresAt }       (no token needed)
//   list                                 → { items, usedBytes, maxBytes, maxFileBytes }
//   text    { text, name? }              → { item }
//   begin   { name, type, size }         → { id, chunkSize, chunks }  start a file upload
//   put     { id, n, data(base64) }      → { ok }                     upload chunk n
//   finish  { id }                       → { item }                   commit the upload
//   get     { id, n }                    → { data(base64) }           download chunk n
//   delete  { id }                       → { ok }
/* global process, Buffer */
import crypto from 'node:crypto'

const SESSION_SECONDS = 30 * 60
const IP_MAX_ATTEMPTS = 10           // per IP per hour
const IP_WINDOW_SECONDS = 60 * 60
const GLOBAL_MAX_ATTEMPTS = 100      // across all IPs per day
const GLOBAL_WINDOW_SECONDS = 24 * 60 * 60
const MIN_PASSCODE_LENGTH = 1   // any non-empty passcode; the rate limits above slow guessing

// Each chunk is stored as one Redis value; 384 KiB keeps the base64 ciphertext
// (~512 KB) well under Upstash's request size limit.
const CHUNK_SIZE = 384 * 1024
const MAX_FILE_BYTES = 25 * 1024 * 1024
const MAX_TOTAL_BYTES = 100 * 1024 * 1024
const MAX_TEXT_BYTES = 64 * 1024
const MAX_NAME_LENGTH = 200
const UPLOAD_TTL_SECONDS = 60 * 60   // unfinished uploads expire on their own

const K = {
  items: 'vault:items',                      // hash: id → encrypted metadata
  bytes: 'vault:bytes',                      // total stored bytes (plaintext size)
  pending: (id) => `vault:pending:${id}`,    // encrypted metadata of an upload in progress
  chunk: (id, n) => `vault:chunk:${id}:${n}`,
  ipLimit: (ip) => `ratelimit:vault:${ip}`,
  globalLimit: 'ratelimit:vault:global',
}

const ID_RE = /^[0-9a-f]{24}$/

// ── config ──────────────────────────────────────────────────────────────────
const restUrl = () => process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL
const restToken = () => process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN

const loadConfig = () => {
  const passcode = process.env.VAULT_PASSCODE
  const keyHex = process.env.VAULT_KEY || ''
  if (!passcode || passcode.length < MIN_PASSCODE_LENGTH) return null
  if (!/^[0-9a-fA-F]{64}$/.test(keyHex) || !restUrl() || !restToken()) return null
  const key = Buffer.from(keyHex, 'hex')
  // Separate subkey for signing sessions, tied to the current passcode.
  const sessionKey = crypto.createHmac('sha256', key).update(`vault-session\0${passcode}`).digest()
  return { passcode, key, sessionKey }
}

// ── Upstash REST ────────────────────────────────────────────────────────────
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status }
}

// Runs commands in one round trip; throws if any of them errored.
const redis = async (...commands) => {
  const r = await fetch(`${restUrl()}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${restToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
  })
  if (!r.ok) throw new Error(`upstash HTTP ${r.status}`)
  const out = await r.json()
  const failed = out.find((x) => x.error)
  if (failed) throw new Error(`upstash: ${failed.error}`)
  return out.map((x) => x.result)
}

// ── crypto helpers ──────────────────────────────────────────────────────────
// Blob format: iv[12] | tag[16] | ciphertext, with the Redis key as AAD.
const seal = (key, aad, plain) => {
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', key, iv)
  c.setAAD(Buffer.from(aad))
  const ct = Buffer.concat([c.update(plain), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), ct])
}
const open = (key, aad, blob) => {
  const d = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12))
  d.setAAD(Buffer.from(aad))
  d.setAuthTag(blob.subarray(12, 28))
  return Buffer.concat([d.update(blob.subarray(28)), d.final()])
}
const sealJson = (key, aad, obj) => seal(key, aad, Buffer.from(JSON.stringify(obj))).toString('base64')
const openJson = (key, aad, b64) => JSON.parse(open(key, aad, Buffer.from(b64, 'base64')).toString('utf8'))

const sha256 = (s) => crypto.createHash('sha256').update(s).digest()
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b))

// Token: "<expiry unix seconds>.<base64url HMAC>"
const signToken = (cfg, exp) =>
  `${exp}.${crypto.createHmac('sha256', cfg.sessionKey).update(`v1.${exp}`).digest('base64url')}`
const tokenValid = (cfg, header) => {
  const m = /^Bearer (\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(String(header || ''))
  if (!m) return false
  const exp = Number(m[1])
  if (exp < Date.now() / 1000) return false
  return safeEqual(signToken(cfg, exp), `${m[1]}.${m[2]}`)
}

// ── actions ─────────────────────────────────────────────────────────────────
// Counts this attempt against both limits; returns true if it's allowed.
const takeAttempt = async (ip) => {
  const [ipCount, , globalCount] = await redis(
    ['INCR', K.ipLimit(ip)], ['EXPIRE', K.ipLimit(ip), IP_WINDOW_SECONDS, 'NX'],
    ['INCR', K.globalLimit], ['EXPIRE', K.globalLimit, GLOBAL_WINDOW_SECONDS, 'NX'],
  )
  return Number(ipCount) <= IP_MAX_ATTEMPTS && Number(globalCount) <= GLOBAL_MAX_ATTEMPTS
}

const unlock = async (cfg, req) => {
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown'
  if (!(await takeAttempt(ip))) throw new HttpError(429, 'too many attempts')

  const given = String(req.body?.passcode ?? '')
  if (!safeEqual(given, cfg.passcode)) throw new HttpError(401, 'wrong passcode')

  // The owner's own successful unlocks shouldn't eat into the limits.
  await redis(['DECR', K.ipLimit(ip)], ['DECR', K.globalLimit]).catch(() => {})
  const exp = Math.floor(Date.now() / 1000) + SESSION_SECONDS
  return { token: signToken(cfg, exp), expiresAt: exp * 1000 }
}

const cleanName = (name, fallback) => {
  // eslint-disable-next-line no-control-regex
  const s = String(name ?? '').replace(/[\u0000-\u001f\u007f/\\]/g, '').trim().slice(0, MAX_NAME_LENGTH)
  return s || fallback
}
const needId = (id) => {
  if (!ID_RE.test(String(id))) throw new HttpError(400, 'bad id')
  return id
}
const newId = () => crypto.randomBytes(12).toString('hex')
const chunkCount = (size) => Math.max(1, Math.ceil(size / CHUNK_SIZE))
const publicItem = ({ id, kind, name, type, size, createdAt, text, chunks }) =>
  ({ id, kind, name, type, size, createdAt, ...(kind === 'text' ? { text } : { chunks }) })

// Reserves `size` bytes against the total cap; throws 413 if it doesn't fit.
const reserveBytes = async (size) => {
  const [total] = await redis(['INCRBY', K.bytes, size])
  if (Number(total) > MAX_TOTAL_BYTES) {
    await redis(['DECRBY', K.bytes, size])
    throw new HttpError(413, 'secret folder is full')
  }
}

const list = async (cfg) => {
  const [flat, bytes] = await redis(['HGETALL', K.items], ['GET', K.bytes])
  const items = []
  for (let i = 0; i < (flat || []).length; i += 2) {
    try {
      items.push(publicItem(openJson(cfg.key, `${K.items}:${flat[i]}`, flat[i + 1])))
    } catch {
      console.error('vault: undecryptable item', flat[i])
    }
  }
  items.sort((a, b) => b.createdAt - a.createdAt)
  return { items, usedBytes: Number(bytes) || 0, maxBytes: MAX_TOTAL_BYTES, maxFileBytes: MAX_FILE_BYTES }
}

const addText = async (cfg, body) => {
  const text = String(body?.text ?? '')
  const size = Buffer.byteLength(text)
  if (!text.trim()) throw new HttpError(400, 'empty text')
  if (size > MAX_TEXT_BYTES) throw new HttpError(413, 'text too long')
  const id = newId()
  const firstLine = text.trim().split('\n')[0].slice(0, 40)
  const item = { id, kind: 'text', name: cleanName(body?.name, firstLine), type: 'text/plain', size, createdAt: Date.now(), text }
  await reserveBytes(size)
  try {
    await redis(['HSET', K.items, id, sealJson(cfg.key, `${K.items}:${id}`, item)])
  } catch (e) {
    await redis(['DECRBY', K.bytes, size]).catch(() => {})
    throw e
  }
  return { item: publicItem(item) }
}

const begin = async (cfg, body) => {
  const size = Number(body?.size)
  if (!Number.isSafeInteger(size) || size < 0) throw new HttpError(400, 'bad size')
  if (size > MAX_FILE_BYTES) throw new HttpError(413, 'file too large')
  const [used] = await redis(['GET', K.bytes])
  if ((Number(used) || 0) + size > MAX_TOTAL_BYTES) throw new HttpError(413, 'secret folder is full')

  const id = newId()
  const meta = {
    id, kind: 'file', size, createdAt: Date.now(), chunks: chunkCount(size),
    name: cleanName(body?.name, 'untitled'),
    type: String(body?.type || 'application/octet-stream').slice(0, 100),
  }
  await redis(['SET', K.pending(id), sealJson(cfg.key, K.pending(id), meta), 'EX', UPLOAD_TTL_SECONDS])
  return { id, chunkSize: CHUNK_SIZE, chunks: meta.chunks }
}

const loadPending = async (cfg, id) => {
  const [blob] = await redis(['GET', K.pending(id)])
  if (!blob) throw new HttpError(404, 'upload not found or expired')
  return openJson(cfg.key, K.pending(id), blob)
}

const put = async (cfg, body) => {
  const id = needId(body?.id)
  const meta = await loadPending(cfg, id)
  const n = Number(body?.n)
  if (!Number.isInteger(n) || n < 0 || n >= meta.chunks) throw new HttpError(400, 'bad chunk index')
  const data = Buffer.from(String(body?.data ?? ''), 'base64')
  const expected = n < meta.chunks - 1 ? CHUNK_SIZE : meta.size - CHUNK_SIZE * (meta.chunks - 1)
  if (data.length !== expected) throw new HttpError(400, 'bad chunk length')
  const k = K.chunk(id, n)
  await redis(['SET', k, seal(cfg.key, k, data).toString('base64'), 'EX', UPLOAD_TTL_SECONDS])
  return { ok: true }
}

const finish = async (cfg, body) => {
  const id = needId(body?.id)
  const meta = await loadPending(cfg, id)
  const keys = Array.from({ length: meta.chunks }, (_, n) => K.chunk(id, n))
  const [present] = await redis(['EXISTS', ...keys])
  if (Number(present) !== keys.length) throw new HttpError(409, 'upload incomplete')
  await reserveBytes(meta.size)
  try {
    await redis(
      ...keys.map((k) => ['PERSIST', k]),
      ['HSET', K.items, id, sealJson(cfg.key, `${K.items}:${id}`, meta)],
      ['DEL', K.pending(id)],
    )
  } catch (e) {
    await redis(['DECRBY', K.bytes, meta.size]).catch(() => {})
    throw e
  }
  return { item: publicItem(meta) }
}

const loadItem = async (cfg, id) => {
  const [blob] = await redis(['HGET', K.items, id])
  if (!blob) throw new HttpError(404, 'not found')
  return openJson(cfg.key, `${K.items}:${id}`, blob)
}

const get = async (cfg, body) => {
  const id = needId(body?.id)
  const meta = await loadItem(cfg, id)
  const n = Number(body?.n)
  if (meta.kind !== 'file' || !Number.isInteger(n) || n < 0 || n >= meta.chunks) throw new HttpError(400, 'bad chunk index')
  const k = K.chunk(id, n)
  const [blob] = await redis(['GET', k])
  if (!blob) throw new HttpError(404, 'chunk missing')
  return { data: open(cfg.key, k, Buffer.from(blob, 'base64')).toString('base64') }
}

const remove = async (cfg, body) => {
  const id = needId(body?.id)
  const meta = await loadItem(cfg, id)
  const chunkKeys = meta.kind === 'file' ? Array.from({ length: meta.chunks }, (_, n) => K.chunk(id, n)) : []
  const [removed] = await redis(['HDEL', K.items, id], ...(chunkKeys.length ? [['DEL', ...chunkKeys]] : []))
  // Only the request that actually removed the item gives its bytes back.
  if (Number(removed) === 1) await redis(['DECRBY', K.bytes, meta.size])
  return { ok: true }
}

const ACTIONS = { list, text: addText, begin, put, finish, get, delete: remove }

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store')
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).json({ error: 'method not allowed' })
  }

  const cfg = loadConfig()
  if (!cfg) {
    console.error(`vault not configured: needs VAULT_PASSCODE (≥${MIN_PASSCODE_LENGTH} chars), VAULT_KEY (64 hex) and Upstash credentials`)
    return res.status(500).json({ error: 'secret folder not configured' })
  }

  const action = String(req.body?.action ?? '')
  try {
    if (action === 'unlock') return res.status(200).json(await unlock(cfg, req))
    const run = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null
    if (!run) return res.status(400).json({ error: 'unknown action' })
    if (!tokenValid(cfg, req.headers.authorization)) return res.status(401).json({ error: 'locked' })
    return res.status(200).json(await run(cfg, req.body))
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message })
    console.error(`vault ${action} failed:`, e.message)
    return res.status(503).json({ error: 'try again later' })
  }
}
