// Spectral noise reduction (spectral subtraction / Wiener-style gain), runs on the audio thread.
//
// Speech-processing method (Boll 1979): during calibration the player stays silent and we LEARN the
// average noise power in every frequency bin. While playing, each short frame is transformed with an
// FFT, every bin is turned down according to how much of it is noise, and the frame is resynthesised.
// Hiss is removed UNDER the notes, not just between them.
//
// AUTOMATIC NOISE TRACKING (Martin's "minimum statistics"): in every frequency bin we follow the
// minimum of the smoothed power over the last ~2 s. Noise never goes away, notes do, so that minimum
// is a running noise estimate. It works without calibration and adapts when the room changes;
// after calibration it may only raise the learned estimate (by up to 6 dB).
//
// Frame 256 samples, hop 128 (50% overlap, sqrt-Hann windows => perfect reconstruction).
// Added delay: 128 samples (~2.7 ms at 48 kHz).

const N = 256
const HOP = 128
const BINS = N / 2 + 1

// ---- small radix-2 FFT (in place, re/im arrays) ----
const LOG2N = Math.log2(N)
const rev = new Uint16Array(N)
for (let i = 0; i < N; i++) {
  let r = 0
  for (let b = 0; b < LOG2N; b++) r |= ((i >> b) & 1) << (LOG2N - 1 - b)
  rev[i] = r
}
const cosT = new Float32Array(N / 2)
const sinT = new Float32Array(N / 2)
for (let i = 0; i < N / 2; i++) {
  cosT[i] = Math.cos((2 * Math.PI * i) / N)
  sinT[i] = Math.sin((2 * Math.PI * i) / N)
}
function fft(re, im, inverse) {
  for (let i = 0; i < N; i++) {
    const j = rev[i]
    if (j > i) {
      let t = re[i]; re[i] = re[j]; re[j] = t
      t = im[i]; im[i] = im[j]; im[j] = t
    }
  }
  for (let size = 2; size <= N; size <<= 1) {
    const half = size >> 1
    const step = N / size
    for (let start = 0; start < N; start += size) {
      for (let k = 0; k < half; k++) {
        const c = cosT[k * step]
        const s = inverse ? sinT[k * step] : -sinT[k * step]
        const a = start + k
        const b = a + half
        const tr = re[b] * c - im[b] * s
        const ti = re[b] * s + im[b] * c
        re[b] = re[a] - tr; im[b] = im[a] - ti
        re[a] += tr; im[a] += ti
      }
    }
  }
  if (inverse) for (let i = 0; i < N; i++) { re[i] /= N; im[i] /= N }
}

const win = new Float32Array(N)
for (let i = 0; i < N; i++) win[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N)) // periodic sqrt-Hann

class Denoise extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'strength', defaultValue: 0 }, // over-subtraction factor alpha (0 = bypass)
      { name: 'floor', defaultValue: 0.1 }, // minimum gain per bin (0.1 = -20 dB), avoids "musical noise"
    ]
  }

  constructor() {
    super()
    this.inBuf = new Float32Array(N)
    this.ola = new Float32Array(N)
    this.re = new Float32Array(N)
    this.im = new Float32Array(N)
    this.noise = new Float32Array(BINS) // learned noise power per bin
    this.hasNoise = false
    this.learnAcc = new Float64Array(BINS)
    this.learnFrames = 0
    this.learning = false
    this.psmooth = new Float32Array(BINS)
    this.gPrev = new Float32Array(BINS).fill(1)
    this.g = new Float32Array(BINS)
    // minimum statistics: 12 sub-windows of 64 frames (~2 s at 48 kHz)
    this.SUB = 64
    this.NSUB = 12
    this.subMin = new Float32Array(BINS).fill(1e9)
    this.subMins = Array.from({ length: this.NSUB }, () => new Float32Array(BINS).fill(1e9))
    this.subCount = 0
    this.subIdx = 0
    this.subsFilled = 0
    this.tracked = new Float32Array(BINS)
    this.port.onmessage = (e) => {
      const m = e.data
      if (m.type === 'learnStart') { this.learnAcc.fill(0); this.learnFrames = 0; this.learning = true }
      if (m.type === 'learnStop') {
        this.learning = false
        if (this.learnFrames > 4) {
          for (let k = 0; k < BINS; k++) this.noise[k] = this.learnAcc[k] / this.learnFrames
          this.hasNoise = true
        }
        this.port.postMessage({ type: 'learned', frames: this.learnFrames, ok: this.hasNoise })
      }
      if (m.type === 'reset') { this.hasNoise = false; this.subsFilled = 0; this.subMin.fill(1e9) }
    }
  }

  process(inputs, outputs, params) {
    const inp = inputs[0]
    const out = outputs[0]
    if (!inp || !inp[0]) return true
    const x = inp[0]
    if (x.length !== HOP) { for (let ch = 0; ch < out.length; ch++) out[ch].set(x); return true } // unexpected block size: pass through
    const alpha = params.strength[0]
    const floor = params.floor[0]
    const trackerReady = this.subsFilled >= 4
    const active = alpha > 0 && (this.hasNoise || trackerReady)

    // shift in the new hop
    this.inBuf.copyWithin(0, HOP)
    this.inBuf.set(x, N - HOP)

    // analysis
    for (let i = 0; i < N; i++) { this.re[i] = this.inBuf[i] * win[i]; this.im[i] = 0 }
    fft(this.re, this.im, false)

    // always: smoothed power + minimum tracking
    for (let k = 0; k < BINS; k++) {
      const p = this.re[k] * this.re[k] + this.im[k] * this.im[k]
      this.psmooth[k] = 0.5 * this.psmooth[k] + 0.5 * p
      const ps2 = (this.ps2 || (this.ps2 = new Float32Array(BINS)))
      ps2[k] = 0.92 * ps2[k] + 0.08 * p // slower smoothing for the minimum search
      if (ps2[k] < this.subMin[k]) this.subMin[k] = ps2[k]
    }
    if (++this.subCount >= this.SUB) {
      this.subMins[this.subIdx].set(this.subMin)
      this.subIdx = (this.subIdx + 1) % this.NSUB
      this.subsFilled = Math.min(this.NSUB, this.subsFilled + 1)
      this.subMin.fill(1e9)
      this.subCount = 0
      for (let k = 0; k < BINS; k++) {
        let m = 1e9
        for (let j = 0; j < this.subsFilled; j++) if (this.subMins[j][k] < m) m = this.subMins[j][k]
        this.tracked[k] = m * 1.5 // bias correction: the minimum underestimates the mean noise
      }
    }

    if (this.learning) {
      for (let k = 0; k < BINS; k++) this.learnAcc[k] += this.re[k] * this.re[k] + this.im[k] * this.im[k]
      this.learnFrames++
    }

    if (active) {
      for (let k = 0; k < BINS; k++) {
        const nk = this.hasNoise ? Math.max(this.noise[k], Math.min(this.tracked[k], this.noise[k] * 4)) : this.tracked[k]
        let g = 1 - (alpha * nk) / (this.psmooth[k] + 1e-20)
        if (g < floor) g = floor
        this.g[k] = g
      }
      // smooth gains across frequency (3-tap) and time (fast up, slower down) to avoid musical noise
      for (let k = 0; k < BINS; k++) {
        const gl = this.g[k > 0 ? k - 1 : k]
        const gr = this.g[k < BINS - 1 ? k + 1 : k]
        let g = 0.25 * gl + 0.5 * this.g[k] + 0.25 * gr
        g = g > this.gPrev[k] ? g : 0.6 * this.gPrev[k] + 0.4 * g
        this.gPrev[k] = g
        this.re[k] *= g; this.im[k] *= g
        if (k > 0 && k < N / 2) { this.re[N - k] = this.re[k]; this.im[N - k] = -this.im[k] }
      }
    }

    // synthesis + overlap-add
    fft(this.re, this.im, true)
    for (let i = 0; i < N; i++) this.ola[i] += this.re[i] * win[i]
    for (let ch = 0; ch < out.length; ch++) out[ch].set(this.ola.subarray(0, HOP))
    this.ola.copyWithin(0, HOP)
    this.ola.fill(0, N - HOP)
    return true
  }
}

registerProcessor('denoise', Denoise)
