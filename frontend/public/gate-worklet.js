// Noise gate / downward expander, runs on the audio thread (AudioWorklet).
// `range` sets how far it turns down when closed: 90 dB = hard gate, ~30 dB = soft noise reduction.
// Output 2 carries the gain envelope so the engine can ALSO apply it after the distortion: distortion
// squashes any reduction made before it, but a reduction applied after it is heard 1:1. Silences the signal when you stop playing,
// so the distortion stage doesn't turn room hiss into a buzz.
// Hysteresis: it OPENS above `threshold` but only CLOSES once the level drops `hysteresis` dB lower.
// So a pick attack opens it, the note's tail rings out, and random noise blips can't open it.
// Sidechain filter: the gate DECIDES by listening only below ~1.5 kHz (2nd-order low-pass), where the
// guitar is strong and mic hiss is weak, but it passes the full-range sound through.
class Gate extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'threshold', defaultValue: -65 },
      { name: 'hysteresis', defaultValue: 6 },
      { name: 'range', defaultValue: 90 }, // how many dB to turn down when closed (90 = full mute, 30 = soft)
      { name: 'release', defaultValue: 0.12 }, // seconds to fade down
      { name: 'applyPre', defaultValue: 1 }, // 1 = also gate the signal here (before distortion); 0 = only send the gain out
    ]
  }

  constructor() {
    super()
    this.env = 0
    this.g = 0
    this.hold = 0
    this.open = false
    // RBJ low-pass biquad at 1500 Hz, Q 0.707, for the detector only
    const w0 = (2 * Math.PI * 1500) / sampleRate
    const alpha = Math.sin(w0) / (2 * Math.SQRT1_2)
    const cs = Math.cos(w0)
    const a0 = 1 + alpha
    this.b0 = (1 - cs) / 2 / a0
    this.b1 = (1 - cs) / a0
    this.b2 = this.b0
    this.a1 = (-2 * cs) / a0
    this.a2 = (1 - alpha) / a0
    this.x1 = this.x2 = this.y1 = this.y2 = 0
  }

  process(inputs, outputs, params) {
    const inp = inputs[0]
    const out = outputs[0]
    const gOut = outputs[1] && outputs[1][0] // second output: the gate's gain envelope, used AFTER the distortion
    if (!inp || !inp[0]) { if (gOut) gOut.fill(1); return true }
    const applyPre = params.applyPre[0] > 0.5
    const thr = Math.pow(10, params.threshold[0] / 20)
    const closeThr = Math.pow(10, (params.threshold[0] - params.hysteresis[0]) / 20)
    const atk = 1 - Math.exp(-1 / (0.001 * sampleRate))
    const rel = 1 - Math.exp(-1 / (params.release[0] * sampleRate))
    const floorG = Math.pow(10, -params.range[0] / 20)
    const envA = 1 - Math.exp(-1 / (0.002 * sampleRate))
    const envR = 1 - Math.exp(-1 / (0.05 * sampleRate))
    const holdN = 0.06 * sampleRate
    for (let i = 0; i < inp[0].length; i++) {
      const xin = inp[0][i]
      const yd = this.b0 * xin + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2
      this.x2 = this.x1; this.x1 = xin; this.y2 = this.y1; this.y1 = yd
      const v = Math.abs(yd)
      this.env += (v > this.env ? envA : envR) * (v - this.env)
      if (this.env > thr) this.open = true
      else if (this.env < closeThr) this.open = false
      if (this.open) this.hold = holdN
      else if (this.hold > 0) this.hold--
      const target = this.hold > 0 ? 1 : floorG
      this.g += (target > this.g ? atk : rel) * (target - this.g)
      for (let ch = 0; ch < out.length; ch++) out[ch][i] = (inp[ch] || inp[0])[i] * (applyPre ? this.g : 1)
      if (gOut) gOut[i] = this.g
    }
    return true
  }
}

registerProcessor('gate', Gate)
