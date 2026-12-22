import { PRESETS } from '../audio/presets.js'

export default function Presets({ value, onChange, engine, onEngine }) {
  return (
    <section className="card" aria-labelledby="toneLabel">
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
        <div className="label" id="toneLabel">Mode</div>
        <div className="row">
          <span className="label">Amp engine</span>
          <div className="ab" role="group" aria-label="Amp engine">
            <button aria-pressed={engine === 'neural'} onClick={() => onEngine('neural')} title="Neural network captures of real amps (GuitarML), learned from data">Real amps (neural)</button>
            <button aria-pressed={engine === 'dsp'} onClick={() => onEngine('dsp')} title="Hand-built DSP amp: filters + waveshaping">DSP</button>
          </div>
        </div>
      </div>
      <div className="presets">
        {Object.entries(PRESETS).map(([key, p]) => (
          <button key={key} className="preset" aria-pressed={value === key} onClick={() => onChange(key)}>
            {p.label}
            <small>{engine === 'neural' ? p.nn.label : p.hint}</small>
          </button>
        ))}
      </div>
    </section>
  )
}
