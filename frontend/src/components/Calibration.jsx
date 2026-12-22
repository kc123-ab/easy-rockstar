import { useEffect, useRef, useState } from 'react'
import { engine, FP_FREQS } from '../audio/engine.js'
import { DEFAULT_CUTS } from '../audio/presets.js'

// Two-step calibration:
//  1. Noise profile (stay silent 2.5 s): noise floor -> automatic gate level; electrical whine -> notch filters.
//  2. Guitar fingerprint (play 6 s): LPC envelope -> 3 body resonances -> cut them.
export default function Calibration({ live, onCalibrated }) {
  const [phase, setPhase] = useState('idle') // idle | silent | play
  const [left, setLeft] = useState(0)
  const [noise, setNoise] = useState(null)
  const [result, setResult] = useState(null)
  const [msg, setMsg] = useState(`Default body cuts: ${DEFAULT_CUTS.join(' Hz, ')} Hz. Calibrate to fit your guitar, your mic and your room.`)
  const cvRef = useRef(null)

  async function measureNoise() {
    setPhase('silent')
    const n = await engine.measureNoise({ durationMs: 5000, onTick: setLeft })
    if (!n.ok) { setPhase('idle'); setMsg(n.reason); return null }
    setNoise(n)
    return n
  }

  async function runAll() {
    const n = await measureNoise()
    if (!n) return
    setPhase('play')
    const r = await engine.calibrate({ onTick: setLeft })
    setPhase('idle')
    if (r.ok) {
      setResult(r)
      setMsg(`Body resonances cut at: ${r.peaks.map((f) => f + ' Hz').join(', ')} (from ${r.frames} frames, LPC order ${r.lpcOrder}).` + (r.match ? ' Pickup match filter learned from your playing.' : ''))
      onCalibrated?.({ ...r, noise: n })
    } else {
      if (r.env) setResult(r)
      setMsg(r.reason)
    }
  }

  async function noiseOnly() {
    const n = await measureNoise()
    setPhase('idle')
    if (n) setMsg('Noise profile updated.')
  }

  useEffect(() => {
    const cv = cvRef.current
    const g = cv.getContext('2d')
    const W = cv.width
    const H = cv.height
    g.clearRect(0, 0, W, H)
    g.font = '17px IBM Plex Mono, monospace'
    g.fillStyle = '#8c8c99'
    const x = (f) => ((f - 60) / (700 - 60)) * W
    g.strokeStyle = '#1e1e26'
    g.lineWidth = 1
    ;[100, 200, 300, 400, 500, 600].forEach((f) => {
      g.beginPath(); g.moveTo(x(f), 0); g.lineTo(x(f), H); g.stroke()
      g.fillText(f + ' Hz', x(f) + 4, H - 8)
    })
    if (!result?.env) { g.fillText('Your guitar body envelope appears here after calibration', 20, 40); return }
    const env = result.env
    const mn = Math.min(...env)
    const mx = Math.max(...env)
    const y = (v) => H - 30 - ((v - mn) / (mx - mn + 1e-9)) * (H - 50)
    g.beginPath()
    env.forEach((v, i) => (i ? g.lineTo(x(FP_FREQS[i]), y(v)) : g.moveTo(x(FP_FREQS[i]), y(v))))
    g.strokeStyle = '#9b6bff'; g.lineWidth = 2.5; g.stroke()
    g.fillStyle = '#ececf1'
    ;(result.peaks || []).forEach((f) => {
      const i = Math.round((f - 60) / 2)
      g.beginPath(); g.arc(x(f), y(env[i]), 7, 0, 7); g.fill()
    })
  }, [result])

  const busy = phase !== 'idle'
  const label = phase === 'silent' ? `Stay silent… mute the strings ${left}s`
    : phase === 'play' ? `Now play! Strum and pick… ${left}s`
    : result?.ok ? 'Calibrate again' : 'Calibrate my guitar'

  return (
    <section className="card" aria-labelledby="fpLabel">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <div style={{ flex: 1, minWidth: 260 }}>
          <div className="label" id="fpLabel">Calibration: noise profile + guitar fingerprint (LPC)</div>
          <p className="muted" style={{ margin: '4px 0 0', maxWidth: '64ch' }}>
            <b>Step 1:</b> mute the strings with your hand and stay silent for 5 s. The app measures your mic's noise floor
            (sets the gate) and finds electrical whine (notches it out). <b>Step 2:</b> strum and pick for 6 s. LPC estimates
            your guitar body's resonances (source–filter model) and cuts them, and compares your guitar's spectrum with a real electric pickup to build an acoustic→pickup match filter.
            Noise is also tracked automatically all the time, even without calibrating.
          </p>
        </div>
        <div className="row">
          <button className={busy ? 'busy' : ''} onClick={runAll} disabled={!live || busy}>{label}</button>
          <button onClick={noiseOnly} disabled={!live || busy} title="Re-measure only the noise (e.g. after moving the laptop or plugging in the charger)">Noise only</button>
        </div>
      </div>
      {noise && (
        <div className="noise-row">
          <span>Mic noise: <b>{noise.noiseDb} dB</b></span>
          <span>Auto gate: <b>opens at {noise.gateDb} dB</b></span>
          <span>Whine removed: <b>{!noise.whines.length ? 'none found'
            : noise.band ? `band ${noise.band.lo}–${noise.band.hi} Hz`
            : noise.whines.map((w) => `${w.f} Hz`).join(', ')}</b></span>
        </div>
      )}
      {noise && noise.noiseDb > -40 && (
        <div className="warning" style={{ marginTop: 12 }}>
          <strong>Your mic is noisy ({noise.noiseDb} dB in silence).</strong> The gate has to sit high, so soft notes may get cut.
          Fix it in Windows: <b>Settings → System → Sound → your microphone</b>: set <b>Input volume ≈ 70</b>, turn <b>Audio enhancements off</b>,
          and in <i>Sound Control Panel → Recording → Microphone → Properties → Levels</i> set <b>Microphone Boost to 0 dB</b>.
          Also try unplugging the charger and keep the laptop's fan side away from the guitar. Then press <b>Noise only</b>.
        </div>
      )}
      <canvas ref={cvRef} width="1200" height="200" style={{ marginTop: 12 }} aria-label="LPC body envelope" />
      <p className="fp-list">{msg}</p>
    </section>
  )
}
