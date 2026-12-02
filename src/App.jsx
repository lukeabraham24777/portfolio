import { useEffect, useState, useCallback } from 'react'
import { Canvas } from '@react-three/fiber'
import { Scene } from './components/Scene'
import { Overlay } from './components/Overlay'
import { useStore } from './store'

// Wake up / eye opening animation component
const WakeUpOverlay = ({ onComplete }) => {
  const [phase, setPhase] = useState('closed') // closed, opening, open
  const [opacity, setOpacity] = useState(1)
  
  useEffect(() => {
    // Sequence: eyes closed -> blink open -> fully open
    const timeline = [
      { delay: 500, action: () => setPhase('opening') },
      { delay: 1500, action: () => setPhase('closed') },
      { delay: 2000, action: () => setPhase('opening') },
      { delay: 2800, action: () => setPhase('open') },
      { delay: 3500, action: () => setOpacity(0) },
      { delay: 4500, action: onComplete },
    ]
    
    const timers = timeline.map(({ delay, action }) => 
      setTimeout(action, delay)
    )
    
    return () => timers.forEach(clearTimeout)
  }, [onComplete])
  
  if (phase === 'open' && opacity === 0) return null
  
  return (
    <div style={{
      position: 'fixed',
      inset: 0,
      zIndex: 9999,
      pointerEvents: 'none',
      transition: 'opacity 1s ease-out',
      opacity,
    }}>
      {/* Top eyelid */}
      <div style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        height: phase === 'closed' ? '50%' : phase === 'opening' ? '15%' : '0%',
        background: 'linear-gradient(to bottom, #000 0%, #000 80%, #1a0a0a 100%)',
        transition: 'height 0.8s ease-in-out',
        boxShadow: '0 10px 40px rgba(0,0,0,0.8)',
      }} />
      
      {/* Bottom eyelid */}
      <div style={{
        position: 'absolute',
        bottom: 0,
        left: 0,
        right: 0,
        height: phase === 'closed' ? '50%' : phase === 'opening' ? '15%' : '0%',
        background: 'linear-gradient(to top, #000 0%, #000 80%, #1a0a0a 100%)',
        transition: 'height 0.8s ease-in-out',
        boxShadow: '0 -10px 40px rgba(0,0,0,0.8)',
      }} />
      
      {/* Blur overlay for grogginess effect */}
      <div style={{
        position: 'absolute',
        inset: 0,
        backdropFilter: phase === 'open' ? 'blur(0px)' : 'blur(4px)',
        transition: 'backdrop-filter 1s ease-out',
      }} />
    </div>
  )
}

// Instructions overlay component
const InstructionsOverlay = ({ visible }) => {
  const [show, setShow] = useState(false)
  
  useEffect(() => {
    if (visible) setShow(true)
  }, [visible])
  
  if (!visible || !show) return null

  return (
    <div style={{
      position: 'fixed',
      left: '24px',
      top: '50%',
      transform: 'translateY(-50%)',
      zIndex: 100,
      padding: '16px 20px',
      background: 'rgba(5, 5, 5, 0.80)',
      border: '1px solid rgba(168, 85, 247, 0.55)',
      boxShadow: '0 0 18px rgba(168, 85, 247, 0.25), inset 0 0 16px rgba(168, 85, 247, 0.06)',
      backdropFilter: 'blur(4px)',
    }}>
    <div style={{
      fontFamily: "'Courier New', monospace",
      color: '#a855f7',
      textShadow: '0 0 10px #a855f7, 0 0 20px #a855f7',
      animation: 'pulse 2s ease-in-out infinite',
    }}>
      <style>{`
        @keyframes pulse {
          0%, 100% { opacity: 0.7; }
          50% { opacity: 1; }
        }
        @keyframes slideIn {
          from { opacity: 0; transform: translateX(-20px); }
          to { opacity: 1; transform: translateX(0); }
        }
        .instruction-line {
          animation: slideIn 0.5s ease-out forwards;
          opacity: 0;
          margin: 12px 0;
          font-size: 14px;
          letter-spacing: 2px;
          display: flex;
          align-items: center;
          gap: 12px;
        }
        .key-box {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          min-width: 28px;
          height: 28px;
          padding: 0 8px;
          border: 2px solid #a855f7;
          background: rgba(168, 85, 247, 0.1);
          font-weight: bold;
          font-size: 12px;
        }
        .key-group {
          display: flex;
          gap: 4px;
        }
      `}</style>
      
      <div className="instruction-line" style={{ animationDelay: '0s' }}>
        <div className="key-group">
          <span className="key-box">W</span>
          <span className="key-box">A</span>
          <span className="key-box">S</span>
          <span className="key-box">D</span>
        </div>
        <span>MOVE</span>
      </div>
      
      <div className="instruction-line" style={{ animationDelay: '0.2s' }}>
        <div className="key-box" style={{ minWidth: '60px' }}>MOUSE</div>
        <span>LOOK</span>
      </div>
      
      <div className="instruction-line" style={{ animationDelay: '0.4s' }}>
        <div className="key-box" style={{ minWidth: '60px' }}>CLICK</div>
        <span>INTERACT</span>
      </div>
      
      <div className="instruction-line" style={{ animationDelay: '0.6s' }}>
        <div className="key-box">SPACE</div>
        <span>BOOT PC</span>
      </div>
      
      <div className="instruction-line" style={{ animationDelay: '0.8s' }}>
        <div className="key-box">ESC</div>
        <span>STAND UP</span>
      </div>

      <div className="instruction-line" style={{ animationDelay: '1s' }}>
        <div className="key-box">+</div>
        <span>ADVANCED DETAILS</span>
      </div>
    </div>
    </div>
  )
}

// Performance HUD — plain DOM overlay, top-left, left-aligned with the
// instructions panel. Data + visibility come from the store; toggle with '+'.
const StatsOverlay = () => {
  const visible = useStore((s) => s.statsVisible)
  const s = useStore((st) => st.stats)
  if (!visible) return null
  return (
    <div style={{
      position: 'fixed', left: '24px', top: '24px', zIndex: 100,
      padding: '12px 16px',
      background: 'rgba(5, 5, 5, 0.80)',
      border: '1px solid rgba(168, 85, 247, 0.55)',
      boxShadow: '0 0 18px rgba(168, 85, 247, 0.25), inset 0 0 16px rgba(168, 85, 247, 0.06)',
      backdropFilter: 'blur(4px)', borderRadius: '4px',
    }}>
      <pre style={{
        margin: 0, color: '#a855f7', textShadow: '0 0 10px #a855f7',
        font: "12px/1.55 'Courier New', monospace", letterSpacing: '1px', whiteSpace: 'pre',
      }}>{`FPS         ${s.fps}
draw calls  ${s.calls}
tris        ${s.tris}k
geometries  ${s.geometries}
textures    ${s.textures}
programs    ${s.programs}
JS heap     ${s.heap} MB`}</pre>
    </div>
  )
}

function App() {
  const standUp = useStore((state) => state.standUp)
  const pcOn = useStore((state) => state.pcOn)
  const view = useStore((state) => state.view)
  const toggleStats = useStore((state) => state.toggleStats)
  const [wakeUpComplete, setWakeUpComplete] = useState(false)

  const handleWakeUpComplete = useCallback(() => setWakeUpComplete(true), [])

  useEffect(() => {
    const handleKey = (e) => {
      if (e.key === 'Escape') standUp()
      // '+' (or '=' on the same key) toggles the advanced-details HUD; ignore
      // when a modifier is held so browser zoom (Cmd/Ctrl +) isn't hijacked.
      if ((e.key === '+' || e.key === '=') && !e.ctrlKey && !e.metaKey && !e.altKey) toggleStats()
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [standUp, toggleStats])

  return (
    <div style={{ width: '100vw', height: '100vh', cursor: 'auto' }}>
      <WakeUpOverlay onComplete={handleWakeUpComplete} />
      {/* Cap pixel ratio at 2: identical on standard/retina (≤2x) displays, but
          prevents 3x–4x phones / high-DPI Windows scaling from allocating giant
          render buffers (buffer memory grows with the square of the ratio). */}
      {/* antialias off: every frame is rendered into the post-processing
          buffers and reaches the canvas as one full-screen pass, so canvas MSAA
          never touches a visible edge — it only cost a 4× sample buffer and a
          resolve every frame. */}
      <Canvas dpr={[1, 2]} gl={{ antialias: false }}>
        <Scene />
      </Canvas>
      <Overlay />
      <InstructionsOverlay visible={wakeUpComplete && !pcOn && view === 'orbit'} />
      <StatsOverlay />
    </div>
  )
}

export default App