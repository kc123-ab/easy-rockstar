import { useEffect, useRef } from 'react'
import { engine } from '../audio/engine.js'
import { rms, yin, freqToNote } from '../audio/dsp.js'

// Spectrum, note display and IN/OUT meters. Drawn with requestAnimationFrame and refs
// (not React state) so 60 fps drawing never causes React re-renders.
export default function LiveView({ live }) {
  const specRef = useRef(null)
  const noteRef = useRef(null)
  const hzRef = useRef(null)
  const mInRef = useRef(null)
  const mOutRef = useRef(null)
  const gateRef = useRef(null)
  const gateTxtRef = useRef(null)
  const liveRef = useRef(live)
  useEffect(() => { liveRef.current = live }, [live])

  useEffect(() => {
    let raf
    let bufs = null
    let lastNote = 0
    const lvl = (v) => Math.min(100, Math.max(0, ((20 * Math.log10(v + 1e-9) + 60) / 60) * 100))

    const drawGrid = (g, W, H, x) => {
      g.clearRect(0, 0, W, H)
      g.strokeStyle = '#1e1e26'
      g.lineWidth = 1
      g.font = '17px IBM Plex Mono, monospace'
      g.fillStyle = '#6b6b78'
      ;[100, 300, 1000, 3000, 10000].forEach((f) => {
        g.beginPath(); g.moveTo(x(f), 0); g.lineTo(x(f), H); g.stroke()
        g.fillText(f >= 1000 ? f / 1000 + 'k' : f, x(f) + 4, H - 8)
      })
    }

    const loop = () => {
      const cv = specRef.current
      if (cv) {
        const g = cv.getContext('2d')
        const W = cv.width
        const H = cv.height
        const fmin = 40
        const fmax = 10000
        const x = (f) => (Math.log(f / fmin) / Math.log(fmax / fmin)) * W
        drawGrid(g, W, H, x)
        const n = engine.n
        if (n && liveRef.current) {
          if (!bufs) {
            bufs = {
              fIn: new Float32Array(n.anIn.frequencyBinCount), fOut: new Float32Array(n.anOut.frequencyBinCount),
              tIn: new Float32Array(n.anIn.fftSize), tOut: new Float32Array(n.anOut.fftSize),
            }
          }
          n.anIn.getFloatFrequencyData(bufs.fIn); n.anOut.getFloatFrequencyData(bufs.fOut)
          n.anIn.getFloatTimeDomainData(bufs.tIn); n.anOut.getFloatTimeDomainData(bufs.tOut)
          const fs = engine.ctx.sampleRate
          const draw = (data, color, fill) => {
            const bin = fs / 2 / data.length
            g.beginPath()
            let started = false
            for (let i = 1; i < data.length; i++) {
              const f = i * bin
              if (f < fmin) continue
              if (f > fmax) break
              const yy = H - 30 - Math.max(0, (data[i] + 100) / 80) * (H - 40)
              if (!started) { g.moveTo(x(f), yy); started = true } else g.lineTo(x(f), yy)
            }
            if (fill) { g.lineTo(W, H); g.lineTo(x(fmin), H); g.closePath(); g.fillStyle = fill; g.fill() }
            else { g.strokeStyle = color; g.lineWidth = 2.5; g.stroke() }
          }
          draw(bufs.fOut, null, 'rgba(155,107,255,.14)')
          draw(bufs.fIn, '#5a5a66')
          draw(bufs.fOut, '#9b6bff')

          const rIn = rms(bufs.tIn)
          if (mInRef.current) mInRef.current.style.width = lvl(rIn) + '%'
          if (mOutRef.current) mOutRef.current.style.width = lvl(rms(bufs.tOut)) + '%'

          const gs = engine.gateStatus()
          if (gs && gateRef.current) {
            const open = engine.params.noiseMode === 'off' || gs.levelDb > gs.thresholdDb
            gateRef.current.className = 'gate-led' + (open ? ' open' : '')
            gateTxtRef.current.textContent = engine.params.noiseMode === 'off' ? 'off (always open)' : `${open ? 'OPEN' : 'closed'} · input ${Math.max(-99, Math.round(gs.levelDb))} dB · opens at ${Math.round(gs.thresholdDb)} dB${gs.auto ? ' (auto)' : ' (not calibrated)'}`
          }

          const now = performance.now()
          if (now - lastNote > 90) {
            lastNote = now
            const p = rIn > 0.008 ? yin(bufs.tIn.subarray(0, 2048 + Math.floor(fs / 70)), fs) : null
            if (p && p.clarity > 0.8) {
              const nn = freqToNote(p.freq)
              noteRef.current.textContent = nn.name
              hzRef.current.textContent = `${p.freq.toFixed(1)} Hz · ${nn.cents >= 0 ? '+' : ''}${nn.cents} cents`
            } else if (rIn <= 0.008) {
              noteRef.current.textContent = '–'
              hzRef.current.textContent = 'Play a single note'
            }
          }
        } else {
          if (mInRef.current) mInRef.current.style.width = '0%'
          if (mOutRef.current) mOutRef.current.style.width = '0%'
        }
      }
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [])

  return (
    <div className="grid2">
      <section className="card" aria-labelledby="specLabel">
        <div className="label" id="specLabel">Spectrum</div>
        <canvas ref={specRef} width="1200" height="360" aria-label="Frequency spectrum of input and output" />
        <div className="legend">
          <span><b style={{ background: '#5a5a66' }} />Acoustic in</span>
          <span><b style={{ background: 'var(--brass)' }} />Electric out</span>
          <span>40 Hz – 10 kHz, log scale</span>
        </div>
      </section>
      <section className="card" aria-labelledby="noteLabel">
        <div className="label" id="noteLabel">Note detected</div>
        <div className="note" ref={noteRef}>–</div>
        <div className="hz" ref={hzRef}>Play a single note</div>
        <div className="meters">
          <div className="meter"><span>IN</span><div className="bar"><i ref={mInRef} /></div></div>
          <div className="meter"><span>OUT</span><div className="bar"><i ref={mOutRef} /></div></div>
        </div>
        <div className="gate-row">
          <span className="gate-led" ref={gateRef} />
          <span><b>Gate</b> <span ref={gateTxtRef} className="muted">–</span></span>
        </div>
        <p className="muted" style={{ margin: '8px 0 0' }}>When you stop playing, the gate should go <i>closed</i>. If it stays OPEN, mute the strings with your hand, or press Calibrate again.</p>
      </section>
    </div>
  )
}
