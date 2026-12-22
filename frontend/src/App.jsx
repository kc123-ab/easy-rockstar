import { useEffect, useRef, useState } from 'react'
import './App.css'
import { engine } from './audio/engine.js'
import { PRESETS, DEFAULT_STATE } from './audio/presets.js'
import Presets from './components/Presets.jsx'
import Knobs from './components/Knobs.jsx'
import LiveView from './components/LiveView.jsx'
import Calibration from './components/Calibration.jsx'
import Recordings from './components/Recordings.jsx'

export default function App() {
  const [state, setState] = useState(DEFAULT_STATE)
  const [live, setLive] = useState(false) // mic (or test file) is on and processing
  const [recording, setRecording] = useState(false)
  const [monitorOnly, setMonitorOnly] = useState(false)
  const [inputs, setInputs] = useState([])
  const [deviceId, setDeviceId] = useState('')
  const [outputs, setOutputs] = useState([])
  const [outputId, setOutputId] = useState('')
  const [status, setStatus] = useState('Off')
  const [hint, setHint] = useState("Press Record and allow microphone access. Hold the laptop about 30–50 cm from the guitar's sound hole.")
  const [latency, setLatency] = useState(null)
  const [backendOk, setBackendOk] = useState(null)
  const [sessions, setSessions] = useState([])
  const fileRef = useRef(null)
  const [howl, setHowl] = useState(null)
  const [rateWarn, setRateWarn] = useState(null) // input device and engine sample rates differ // frequency (Hz) that triggered the feedback guard

  // Input list: load it now, and refresh it whenever a device is plugged in or unplugged (e.g. the Scarlett).
  async function refreshInputs() {
    try {
      const list = await engine.listInputs()
      setInputs(list)
      setOutputs(await engine.listOutputs())
      return list
    } catch { return [] }
  }
  useEffect(() => {
    refreshInputs()
    const md = navigator.mediaDevices
    if (!md) return
    md.addEventListener('devicechange', refreshInputs)
    return () => md.removeEventListener('devicechange', refreshInputs)
  }, [])

  // Device names stay hidden until the browser has mic permission: ask once, then list again.
  async function unlockInputNames() {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true })
      s.getTracks().forEach((t) => t.stop())
    } catch (e) { showError(e) }
    await refreshInputs()
  }

  useEffect(() => {
    engine.onHowl = (hz) => setHowl(hz)
    return () => { engine.onHowl = null }
  }, [])

  useEffect(() => {
    fetch('/api/health').then((r) => setBackendOk(r.ok)).catch(() => setBackendOk(false))
  }, [])

  function update(patch) {
    setState((s) => {
      const next = { ...s, ...patch }
      engine.setParams(next)
      return next
    })
    if ('lowLatency' in patch) setTimeout(() => setLatency(engine.latencyMs()), 50)
  }

  function setPreset(key) {
    const p = PRESETS[key]
    update({ preset: key, gain: p.gain, bass: p.bass, mid: p.mid, treble: p.treble, presence: p.presence, reverb: p.reverb, gate: p.gate, noiseMode: p.noise || 'soft' })
  }

  function showError(e) {
    console.error(e)
    const msg = e?.name === 'NotAllowedError'
      ? 'Microphone access was blocked. Click the lock icon in the address bar, allow the microphone, then press Record again.'
      : e?.name === 'NotFoundError' ? 'No microphone found. Check that your mic is enabled in Windows sound settings.'
      : 'Could not start audio: ' + (e?.message || e)
    setHint(msg)
    setStatus('Error')
  }

  async function startSession(id = deviceId) {
    engine.setParams(state)
    const usedId = await engine.startMic(id || undefined)
    setDeviceId(usedId || '')
    setInputs(await engine.listInputs())
    setLatency(engine.latencyMs())
    setTimeout(() => setLatency(engine.latencyMs()), 1500)
    const r = engine.rates()
    setRateWarn(r.device && r.engine && r.device !== r.engine ? r : null)
    setLive(true)
    if (!monitorOnly) {
      engine.startRecording()
      setRecording(true)
      setStatus('Recording')
    } else {
      setStatus('Live (monitor)')
    }
    setHint(engine.n.gateMissing
      ? 'Live. (Noise gate not supported in this browser; use Chrome for best results.)'
      : 'Live. First time here? Press "Calibrate my guitar" below: it removes hiss and whine for your mic and room.')
  }

  async function stopSession() {
    if (engine.recording) {
      const r = await engine.stopRecording()
      const id = sessions.length + 1
      setSessions((list) => [{
        id, mode: PRESETS[state.preset].label, duration: r.duration, time: new Date().toLocaleTimeString(),
        raw: r.raw, electric: r.electric, rawUrl: URL.createObjectURL(r.raw), electricUrl: URL.createObjectURL(r.electric),
      }, ...list])
    }
    engine.stop()
    setHowl(null)
    setRecording(false)
    setLive(false)
    setStatus('Off')
    setHint('Stopped. Press Record to play again.')
  }

  function onBigButton() {
    if (live) stopSession().catch(showError)
    else startSession().catch(showError)
  }

  async function onDeviceChange(id) {
    setDeviceId(id)
    if (live && !engine.fileSource) {
      try {
        await engine.startMic(id)
        engine.fadeIn()
        setHint('Switched input. Press "Calibrate my guitar" again: each input has its own noise and tone.')
      } catch (e) { showError(e) }
    } else {
      setHint('Input selected. Press Record to start with it.')
    }
  }

  async function onOutputChange(id) {
    setOutputId(id)
    try {
      const ok = await engine.setOutput(id)
      setHint(ok ? 'Output switched.' : 'This browser cannot choose the output here; set it in Windows (speaker icon in the taskbar).')
    } catch (e) { showError(e) }
  }

  async function onFile(e) {
    const f = e.target.files[0]
    e.target.value = ''
    if (!f) return
    try {
      if (engine.recording) await stopSession()
      engine.setParams(state)
      await engine.startFile(f)
      setLive(true)
      setLatency(engine.latencyMs())
      setStatus('Playing: ' + f.name.slice(0, 24))
      setHint('Playing your file on a loop. Switch modes and use Original / Electric to compare. Press Stop to end.')
    } catch (err) { showError(err) }
  }

  return (
    <div className="wrap">
      <header>
        <div>
          <h1>Easy <span>Rockstar</span></h1>
          <p className="sub">Play your acoustic guitar and hear it as an electric guitar through real amps.</p>
        </div>
        <div className="stats">
          <span className={'pill' + (live ? ' on' : '')}><span className="dot" />{status}</span>
          <span className="pill">Delay: {latency ? `~${latency} ms` : '–'}</span>
          <span className={'pill' + (backendOk ? ' ok' : '')} title="FastAPI backend on port 8000">
            Backend: {backendOk === null ? '…' : backendOk ? 'connected' : 'offline'}
          </span>
        </div>
      </header>

      <div className="warning" role="note">
        <strong>Use wired headphones.</strong> If the laptop speakers play the sound, the mic hears it again and it will howl. Bluetooth headphones add a lot of delay.
      </div>

      {howl && (
        <div className="danger" role="alert">
          <div>
            <strong>Feedback detected ({howl} Hz). Output muted to protect your ears.</strong>
            <div>The sound is leaking back into the mic. Check that Windows plays <em>only</em> through your wired earphones (not the laptop speakers),
              that the Input is the laptop mic (not an earphone mic), lower Volume / Gain, then unmute.</div>
          </div>
          <button onClick={() => { setHowl(null); engine.unmute() }}>Unmute</button>
        </div>
      )}

      {rateWarn && (
        <div className="warning" role="note">
          <strong>Sample rates differ:</strong> your input runs at {rateWarn.device} Hz but the audio engine at {rateWarn.engine} Hz, so the browser
          has to convert (extra delay). In Windows Sound settings → your Focusrite (both Playback and Recording) → Properties → Advanced,
          choose the same rate for both ({rateWarn.engine === 44100 ? '24 bit, 44100 Hz' : `24 bit, ${rateWarn.engine} Hz`}), then reload the page.
        </div>
      )}

      <section className="card" aria-labelledby="sessionLabel">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <div className="row">
            <button className={'power' + (live ? ' on' : '')} onClick={onBigButton} id="sessionLabel">
              {live ? (recording ? '■ Stop & save' : '■ Stop') : monitorOnly ? '▶ Start (monitor)' : '● Record'}
            </button>
            <label className="check">
              <input type="checkbox" checked={monitorOnly} disabled={live} onChange={(e) => setMonitorOnly(e.target.checked)} />
              Monitor only (don't save)
            </label>
          </div>
          <div className="row">
            <label className="label" htmlFor="deviceSelect">Input</label>
            <select id="deviceSelect" value={deviceId} disabled={!inputs.length} onChange={(e) => onDeviceChange(e.target.value)}>
              <option value="">System default input</option>
              {inputs.filter((d) => d.id && d.id !== 'default').map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
            </select>
            {inputs.length > 0 && inputs.every((d) => !d.label || d.label.startsWith('Input ')) && (
              <button onClick={unlockInputNames} title="The browser hides device names until you allow the microphone">Show names</button>
            )}
            <button onClick={refreshInputs} title="Re-scan for audio devices (after plugging in an interface)">↻</button>
            <div className="ab" role="group" aria-label="Input channel" title="Which socket of an audio interface the guitar is in (Scarlett: input 1 or input 2)">
              {[['1', 'In 1'], ['2', 'In 2'], ['both', 'Both']].map(([v, l]) => (
                <button key={v} aria-pressed={state.inputChannel === v} onClick={() => update({ inputChannel: v })}>{l}</button>
              ))}
            </div>
            <label className="label" htmlFor="outputSelect">Output</label>
            <select id="outputSelect" value={outputId} disabled={!outputs.length} onChange={(e) => onOutputChange(e.target.value)}>
              <option value="">System default output</option>
              {outputs.filter((d) => d.id && d.id !== 'default').map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
            </select>
          </div>
        </div>
        <div className="row" style={{ justifyContent: 'space-between', marginTop: 12 }}>
          <p className="muted" style={{ margin: 0, flex: 1, minWidth: 240 }}>{hint}</p>
          <div className="row">
            <label className="filebtn">Test with a recording<input ref={fileRef} type="file" accept="audio/*" onChange={onFile} /></label>
            <div className="ab" role="group" aria-label="Compare original and electric">
              <button aria-pressed={!state.electric} onClick={() => update({ electric: false })}>Original</button>
              <button aria-pressed={state.electric} onClick={() => update({ electric: true })}>Electric</button>
            </div>
          </div>
        </div>
      </section>

      <Presets value={state.preset} onChange={setPreset} engine={state.engine} onEngine={(v) => update({ engine: v })} />
      <Knobs state={state} onChange={update} />
      <LiveView live={live} />
      <Calibration live={live} />
      <Recordings items={sessions} />
    </div>
  )
}
