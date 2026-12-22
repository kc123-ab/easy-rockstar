// Neural amp (AudioWorklet): runs a GuitarML/Proteus LSTM model of a REAL amp or pedal, per sample.
// The maths runs in WebAssembly with SIMD (lstm.wasm, source: tools/wasm/lstm.ts), about 10% of one CPU core.
// Models: GuitarML ToneLibrary (GPL-3.0), captured from real hardware. See README credits.
//
// Messages (port):
//   { type: 'module', module: WebAssembly.Module }    compiled lstm.wasm (sent once)
//   { type: 'model', weights: {...} }                  load a model (weights already parsed in the main thread)
// Params:
//   drive (dB)  input gain into the model        knob (0..1)  the captured knob (gain/drive/volume) for conditioned models

const H = 40
const G = 160

class NeuralAmp extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'drive', defaultValue: 0 },
      { name: 'knob', defaultValue: 0.5, minValue: 0, maxValue: 1 },
    ]
  }

  constructor() {
    super()
    this.ex = null
    this.ready = false
    this.lastKnob = -1
    this.conditioned = false
    this.port.onmessage = (e) => {
      const m = e.data
      if (m.type === 'module') {
        let inst
        try {
          const mod = m.module || new WebAssembly.Module(m.bytes)
          inst = new WebAssembly.Instance(mod, { env: { abort() {} } })
        } catch (err) {
          this.port.postMessage({ type: 'error', message: 'wasm: ' + err })
          return
        }
        this.ex = inst.exports
        this.mem = new Float32Array(this.ex.memory.buffer)
        const at = (g) => g.value / 4
        this.o = {
          whht: at(this.ex.OFF_WHHT), wih0: at(this.ex.OFF_WIH0), wihk: at(this.ex.OFF_WIHK), b: at(this.ex.OFF_B),
          wl: at(this.ex.OFF_WL), inp: at(this.ex.OFF_IN), out: at(this.ex.OFF_OUT),
        }
      }
      if (m.type === 'model' && !this.ex) this.port.postMessage({ type: 'error', message: 'model arrived before the wasm module' })
      if (m.type === 'model' && this.ex) {
        const w = m.weights
        const o = this.o
        this.mem.set(w.whhT, o.whht)
        this.mem.set(w.wih0, o.wih0)
        this.mem.set(w.wihk, o.wihk)
        this.mem.set(w.bias, o.b)
        this.mem.set(w.wl, o.wl)
        this.ex.setScalars(w.bl, w.skip)
        this.conditioned = w.conditioned
        this.lastKnob = -1
        this.ex.reset()
        this.ready = true
        this.port.postMessage({ type: 'loaded', name: w.name })
      }
    }
  }

  process(inputs, outputs, params) {
    const inp = inputs[0] && inputs[0][0]
    const out = outputs[0]
    if (!inp) return true
    if (!this.ready) { for (let ch = 0; ch < out.length; ch++) out[ch].set(inp); return true }
    const knob = params.knob[0]
    if (knob !== this.lastKnob) { this.ex.setKnob(this.conditioned ? knob : 0); this.lastKnob = knob }
    const g = Math.pow(10, params.drive[0] / 20)
    const n = inp.length
    const mi = this.o.inp
    for (let i = 0; i < n; i++) this.mem[mi + i] = inp[i] * g
    this.ex.process(n)
    const res = this.mem.subarray(this.o.out, this.o.out + n)
    for (let ch = 0; ch < out.length; ch++) out[ch].set(res)
    return true
  }
}

registerProcessor('neural-amp', NeuralAmp)
