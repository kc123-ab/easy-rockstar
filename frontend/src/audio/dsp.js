// Pure DSP helpers (no Web Audio here). Ported from prototype/acoustic-to-electric.html.
// These are the "maths" parts: LPC for the guitar fingerprint, YIN for note detection,
// and the distortion curve.

export function hann(n) {
  const w = new Float32Array(n)
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1))
  return w
}

// Levinson-Durbin: autocorrelation r[0..p] -> LPC coefficients a[0..p] (a[0] = 1) and prediction error.
export function levinson(r, p) {
  const a = new Float64Array(p + 1)
  a[0] = 1
  let err = r[0]
  if (err <= 0) return { a, err: 0 }
  const tmp = new Float64Array(p + 1)
  for (let i = 1; i <= p; i++) {
    let acc = r[i]
    for (let j = 1; j < i; j++) acc += a[j] * r[i - j]
    const k = -acc / err
    tmp.set(a)
    for (let j = 1; j < i; j++) a[j] = tmp[j] + k * tmp[i - j]
    a[i] = k
    err *= 1 - k * k
    if (err <= 1e-12) break
  }
  return { a, err }
}

// LPC of one frame (Hann-windowed autocorrelation method). Returns coefficients and gain.
export function lpc(frame, p) {
  const n = frame.length
  const w = hann(n)
  const x = new Float64Array(n)
  for (let i = 0; i < n; i++) x[i] = frame[i] * w[i]
  const r = new Float64Array(p + 1)
  for (let lag = 0; lag <= p; lag++) {
    let s = 0
    for (let i = lag; i < n; i++) s += x[i] * x[i - lag]
    r[lag] = s
  }
  r[0] *= 1.0001 // slight regularisation
  const { a, err } = levinson(r, p)
  return { a, g: Math.sqrt(Math.max(err, 1e-12)) }
}

// LPC spectral envelope |G / A(e^jw)| in dB at the given frequencies.
export function lpcEnvelopeDb(a, g, freqs, fs) {
  return freqs.map((f) => {
    const w = (2 * Math.PI * f) / fs
    let re = 0
    let im = 0
    for (let k = 0; k < a.length; k++) {
      re += a[k] * Math.cos(w * k)
      im -= a[k] * Math.sin(w * k)
    }
    return 20 * Math.log10(g / Math.sqrt(re * re + im * im + 1e-12))
  })
}

// Decimate by an integer factor with a simple moving-average anti-alias filter.
export function decimate(x, d) {
  const n = Math.floor(x.length / d)
  const y = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    let s = 0
    for (let j = 0; j < d; j++) s += x[i * d + j]
    y[i] = s / d
  }
  return y
}

// Pick up to `count` prominent peaks from an averaged envelope (dB).
export function pickPeaks(freqs, env, count, minGapHz) {
  const n = env.length
  const base = new Float64Array(n)
  const half = 40
  for (let i = 0; i < n; i++) {
    let s = 0
    let c = 0
    for (let j = Math.max(0, i - half); j <= Math.min(n - 1, i + half); j++) {
      s += env[j]
      c++
    }
    base[i] = s / c
  }
  const cands = []
  for (let i = 1; i < n - 1; i++) {
    if (env[i] > env[i - 1] && env[i] >= env[i + 1]) cands.push({ f: freqs[i], prom: env[i] - base[i] })
  }
  cands.sort((p, q) => q.prom - p.prom)
  const out = []
  for (const c of cands) {
    if (c.prom <= 0.3) break
    if (out.every((o) => Math.abs(o.f - c.f) >= minGapHz)) out.push(c)
    if (out.length === count) break
  }
  return out.sort((p, q) => p.f - q.f)
}

// YIN pitch detection. Returns { freq, clarity } or null.
export function yin(buf, fs, minF = 70, maxF = 1000, thresh = 0.15) {
  const maxTau = Math.min(Math.floor(fs / minF), Math.floor(buf.length / 2))
  const minTau = Math.floor(fs / maxF)
  const W = buf.length - maxTau
  const d = new Float32Array(maxTau + 1)
  for (let tau = 1; tau <= maxTau; tau++) {
    let s = 0
    for (let i = 0; i < W; i++) {
      const v = buf[i] - buf[i + tau]
      s += v * v
    }
    d[tau] = s
  }
  let run = 0
  const cmnd = new Float32Array(maxTau + 1)
  cmnd[0] = 1
  for (let tau = 1; tau <= maxTau; tau++) {
    run += d[tau]
    cmnd[tau] = run > 0 ? (d[tau] * tau) / run : 1
  }
  let tau = -1
  for (let t = minTau; t <= maxTau; t++) {
    if (cmnd[t] < thresh) {
      while (t + 1 <= maxTau && cmnd[t + 1] < cmnd[t]) t++
      tau = t
      break
    }
  }
  if (tau < 0) return null
  const x0 = tau > 1 ? cmnd[tau - 1] : cmnd[tau]
  const x2 = tau < maxTau ? cmnd[tau + 1] : cmnd[tau]
  const denom = x0 + x2 - 2 * cmnd[tau]
  const better = denom !== 0 ? tau + (x0 - x2) / (2 * denom) : tau
  return { freq: fs / better, clarity: 1 - cmnd[tau] }
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
export function freqToNote(f) {
  const midi = 69 + 12 * Math.log2(f / 440)
  const r = Math.round(midi)
  return { name: NOTE_NAMES[((r % 12) + 12) % 12] + (Math.floor(r / 12) - 1), cents: Math.round((midi - r) * 100) }
}

// Distortion transfer curve. drive 0..10 -> soft clip to hard-ish clip, slightly asymmetric like a tube stage.
export function makeCurve(drive, n = 4096) {
  const k = 1 + drive * drive * 4
  const c = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1
    const xb = x + 0.08 * x * x // asymmetry adds even harmonics
    c[i] = Math.tanh(k * xb) / Math.tanh(k)
  }
  return c
}

export function rms(buf) {
  let s = 0
  for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i]
  return Math.sqrt(s / buf.length)
}

// One clipping stage for the two-stage distortion: soft tanh saturation with a little asymmetry
// (asymmetry = even harmonics, the "warm" part of a tube stage). k = how hard it clips.
export function makeStageCurve(k, asym = 0.1, n = 4096) {
  const c = new Float32Array(n)
  const norm = Math.tanh(k * (1 + asym))
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1
    c[i] = Math.tanh(k * (x + asym * x * x)) / norm
  }
  return c
}

// ---------- FFT + filter design for the acoustic → pickup match EQ ----------
export function fftInPlace(re, im, inverse = false) {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len
    const wr = Math.cos(ang)
    const wi = Math.sin(ang)
    for (let i = 0; i < n; i += len) {
      let cr = 1
      let ci = 0
      for (let k = 0; k < len / 2; k++) {
        const a = i + k
        const b = a + len / 2
        const tr = re[b] * cr - im[b] * ci
        const ti = re[b] * ci + im[b] * cr
        re[b] = re[a] - tr; im[b] = im[a] - ti
        re[a] += tr; im[a] += ti
        const ncr = cr * wr - ci * wi
        ci = cr * wi + ci * wr
        cr = ncr
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n }
}

// Moving average over +-w bands (smooths a per-band curve into an envelope).
export function smoothBands(arr, w) {
  return arr.map((_, i) => {
    let s = 0
    let c = 0
    for (let j = Math.max(0, i - w); j <= Math.min(arr.length - 1, i + w); j++) { s += arr[j]; c++ }
    return s / c
  })
}

// Minimum-phase FIR from a magnitude curve (dB at band centres), via the real cepstrum.
// Minimum phase = all the energy at the start, so it adds essentially no delay.
export function designMatchFIR(ctx, centers, gainsDb, taps = 1024) {
  const fs = ctx.sampleRate
  const N = 8192
  const re = new Float64Array(N)
  const im = new Float64Array(N)
  const lc = centers.map((c) => Math.log(c))
  for (let k = 0; k <= N / 2; k++) {
    const f = Math.max(1, (k * fs) / N)
    const lf = Math.log(f)
    let g
    if (lf <= lc[0]) g = gainsDb[0]
    else if (lf >= lc[lc.length - 1]) g = gainsDb[gainsDb.length - 1]
    else {
      let i = 1
      while (lc[i] < lf) i++
      const t = (lf - lc[i - 1]) / (lc[i] - lc[i - 1])
      g = gainsDb[i - 1] * (1 - t) + gainsDb[i] * t
    }
    const logMag = (g / 20) * Math.LN10
    re[k] = logMag
    if (k > 0 && k < N / 2) re[N - k] = logMag
  }
  fftInPlace(re, im, true) // real cepstrum
  for (let k = 1; k < N / 2; k++) { re[k] *= 2; im[k] = 0 }
  for (let k = N / 2 + 1; k < N; k++) { re[k] = 0; im[k] = 0 }
  im[0] = 0; im[N / 2] = 0
  fftInPlace(re, im, false) // log spectrum of the minimum-phase filter
  for (let k = 0; k < N; k++) {
    const m = Math.exp(re[k])
    const p = im[k]
    re[k] = m * Math.cos(p)
    im[k] = m * Math.sin(p)
  }
  fftInPlace(re, im, true)
  const buf = ctx.createBuffer(1, taps, fs)
  const d = buf.getChannelData(0)
  for (let i = 0; i < taps; i++) {
    const fade = i < taps * 0.75 ? 1 : 0.5 + 0.5 * Math.cos((Math.PI * (i - taps * 0.75)) / (taps * 0.25))
    d[i] = re[i] * fade
  }
  return buf
}
