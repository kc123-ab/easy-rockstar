import { NOISE_MODES } from '../audio/engine.js'

const sign = (v) => (v > 0 ? '+' : '') + v
const KNOBS = [
  { key: 'gain', label: 'Gain', min: 0, max: 10, step: 0.1, fmt: (v) => v.toFixed(1) },
  { key: 'bass', label: 'Bass', min: -12, max: 12, step: 0.5, fmt: (v) => sign(v) + ' dB' },
  { key: 'mid', label: 'Mid', min: -12, max: 12, step: 0.5, fmt: (v) => sign(v) + ' dB' },
  { key: 'treble', label: 'Treble', min: -12, max: 12, step: 0.5, fmt: (v) => sign(v) + ' dB' },
  { key: 'presence', label: 'Presence', min: -12, max: 12, step: 0.5, fmt: (v) => sign(v) + ' dB' },
  { key: 'body', label: 'Body cut', min: 0, max: 15, step: 0.5, fmt: (v) => '−' + v + ' dB' },
  { key: 'reverb', label: 'Reverb', min: 0, max: 0.6, step: 0.01, fmt: (v) => Math.round((v / 0.6) * 100) + '%' },
  { key: 'volume', label: 'Volume', min: 0, max: 1.5, step: 0.01, fmt: (v) => Math.round(v * 100) + '%' },
]

export default function Knobs({ state, onChange }) {
  return (
    <section className="card" aria-labelledby="ctlLabel">
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 14 }}>
        <div className="label" id="ctlLabel">Controls</div>
        <div className="row">
          <span className="label">Noise reduction</span>
          <div className="ab" role="group" aria-label="Noise reduction">
            {Object.entries(NOISE_MODES).map(([k, m]) => (
              <button key={k} aria-pressed={state.noiseMode === k} onClick={() => onChange({ noiseMode: k })}>{m.label}</button>
            ))}
          </div>
          <label className="check" title="Keeps Electric as loud as Original, and follows how hard you play">
            <input type="checkbox" checked={state.autoLevel} onChange={(e) => onChange({ autoLevel: e.target.checked })} />
            Auto level
          </label>
          <label className="check" title="Skips the spectral noise reduction: about 5 ms less delay, a little more hiss">
            <input type="checkbox" checked={!!state.lowLatency} onChange={(e) => onChange({ lowLatency: e.target.checked })} />
            Low latency
          </label>
        </div>
      </div>
      <div className="knobs">
        {KNOBS.map((k) => (
          <div className="knob" key={k.key}>
            <div className="top">
              <label htmlFor={'k-' + k.key}>{k.label}</label>
              <output>{k.fmt(+state[k.key])}</output>
            </div>
            <input
              type="range" id={'k-' + k.key} min={k.min} max={k.max} step={k.step} value={state[k.key]}
              onChange={(e) => onChange({ [k.key]: +e.target.value })}
            />
          </div>
        ))}
      </div>
    </section>
  )
}
