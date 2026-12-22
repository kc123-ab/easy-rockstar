// The audio engine: builds the Web Audio "pedalboard" and runs it in real time.
// React never touches audio nodes directly; it only calls the methods below.
//
// Two amp engines (switchable):
//   NEURAL (default): ... gate → body cuts → SPECTRAL MATCH EQ (acoustic → pickup, learned from data)
//                     → input auto-level (pickup level) → NEURAL AMP (LSTM capture of a real amp, WebAssembly)
//   DSP:              the hand-built chain below (pickup EQ, compressor, 2-stage clipping)
// Both then go through the speaker cabinet, tone stack, auto level and limiter.
//
// Signal chain (wet / electric path, DSP engine):
//   input → high-pass 90 Hz → SPECTRAL NOISE REDUCTION (worklet) → whine notches/band → gate
//         → body cuts ×3 (LPC fingerprint) → "pickup" EQ (2.6 kHz resonance + top cut)
//         → compressor → pre-gain → tight high-pass → mid push
//         → DISTORTION STAGE 1 (soft, asymmetric) → inter-stage filter → DISTORTION STAGE 2
//         → SPEAKER CABINET (impulse response, open 2x12 or closed 4x12) → post noise reduction (driven by the gate)
//         → bass / mid / treble / presence → trim → auto level → master → limiter → headphones
//                                  ↘ reverb ↗
// Dry path (A/B "Original"): input → dry → master

import { makeStageCurve, lpc, lpcEnvelopeDb, decimate, pickPeaks, rms, designMatchFIR, smoothBands } from './dsp.js'
import { PRESETS, DEFAULT_CUTS, DEFAULT_STATE } from './presets.js'

function makeReverbIR(ctx, seconds = 1.8) {
  const len = Math.floor(ctx.sampleRate * seconds)
  const ir = ctx.createBuffer(2, len, ctx.sampleRate)
  for (let ch = 0; ch < 2; ch++) {
    const d = ir.getChannelData(ch)
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3)
  }
  return ir
}

async function loadIR(ctx, url) {
  const res = await fetch(url)
  return ctx.decodeAudioData(await res.arrayBuffer())
}

// Noise reduction modes.
//  denoise = spectral subtraction strength (alpha) and floor; gate = how far the expander turns down.
export const NOISE_MODES = {
  off: { label: 'Off', denoise: 0, floor: 1, range: 0, release: 0.2, pre: false },
  soft: { label: 'Soft', denoise: 2.0, floor: 0.1, range: 30, release: 0.5, pre: false }, // fades hiss AFTER the amp: never chops
  strong: { label: 'Strong', denoise: 2.4, floor: 0.05, range: 90, release: 0.15, pre: true },
}

// Frequencies (Hz) at which the LPC envelope is evaluated during calibration.
export const FP_FREQS = []
for (let f = 60; f <= 700; f += 2) FP_FREQS.push(f)

export class AudioEngine {
  constructor() {
    this.ctx = null
    this.n = null
    this.source = null
    this.micStream = null
    this.fileSource = null
    this.params = { ...DEFAULT_STATE }
    this.cutFreqs = [...DEFAULT_CUTS]
    this.recorders = null
    this.muted = false
    this.noiseGateFloor = -90 // raised by measureNoise()
    this.whineFreqs = []
    this.onHowl = null
    this.guard = null
    this._curveKey = ''
  }

  get running() {
    return !!(this.source || this.fileSource)
  }

  async init() {
    if (this.ctx) return
    const ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 0 }) // smallest buffers the system allows
    this.ctx = ctx
    if (this.outputId && ctx.setSinkId) ctx.setSinkId(this.outputId).catch((e) => console.warn('Output device', e))
    const n = {}
    const biq = (type, f, q = 0.707, g = 0) => {
      const b = ctx.createBiquadFilter()
      b.type = type
      b.frequency.value = f
      b.Q.value = q
      b.gain.value = g
      return b
    }

    n.input = ctx.createGain()
    // Input channel picker: interface input 1 = left, input 2 = right. Both = sum (works for any mono mic too).
    n.chSplit = ctx.createChannelSplitter(2)
    n.ch1 = ctx.createGain()
    n.ch2 = ctx.createGain()
    n.chSplit.connect(n.ch1, 0)
    n.chSplit.connect(n.ch2, 1)
    n.ch1.connect(n.input)
    n.ch2.connect(n.input)
    n.input.channelCount = 1
    n.input.channelCountMode = 'explicit'
    n.anIn = ctx.createAnalyser()
    n.anIn.fftSize = 4096
    n.anIn.smoothingTimeConstant = 0.6
    n.input.connect(n.anIn)
    n.anCal = ctx.createAnalyser() // long window for body analysis
    n.anCal.fftSize = 16384
    n.input.connect(n.anCal)

    // Dry path (A/B)
    n.dry = ctx.createGain()
    n.dry.gain.value = 0
    n.input.connect(n.dry)

    // Worklets: noise gate + spectral noise reduction (fall back to plain gains if unavailable)
    try {
      await ctx.audioWorklet.addModule('/gate-worklet.js') // served from frontend/public/
      n.gate = new AudioWorkletNode(ctx, 'gate', { numberOfOutputs: 2, outputChannelCount: [1, 1] })
    } catch (e) {
      console.warn('Gate worklet unavailable', e)
      n.gate = ctx.createGain()
      n.gateMissing = true
    }
    try {
      await ctx.audioWorklet.addModule('/denoise-worklet.js')
      n.denoise = new AudioWorkletNode(ctx, 'denoise')
    } catch (e) {
      console.warn('Denoise worklet unavailable', e)
      n.denoise = ctx.createGain()
      n.denoiseMissing = true
    }

    // Neural amp: WebAssembly LSTM core + real-amp models + reference electric-guitar spectrum
    try {
      await ctx.audioWorklet.addModule('/amp-worklet.js')
      const [wasmBytes, ref] = await Promise.all([
        fetch('/lstm.wasm').then((r) => r.arrayBuffer()),
        fetch('/electric-reference.json').then((r) => r.json()),
      ])
      n.amp = new AudioWorkletNode(ctx, 'neural-amp')
      n.amp.port.onmessage = (ev) => {
        if (ev.data.type === 'error') console.warn('Neural amp:', ev.data.message)
        if (ev.data.type === 'loaded') this.ampReady = ev.data.name
      }
      n.amp.port.postMessage({ type: 'module', bytes: wasmBytes })
      this.reference = ref
    } catch (e) {
      console.warn('Neural amp unavailable, using DSP engine', e)
      n.ampMissing = true
    }

    n.hp = biq('highpass', 90, 0.7)
    n.hp2 = biq('highpass', 90, 0.7) // 4th-order rumble cut (laptop mics pick up desk/fan rumble)
    // Whine notches: up to 4 narrow cuts on electrical whine (fan/charger/coil noise). Flat until found.
    n.notches = [0, 1, 2, 3].map(() => biq('peaking', 1000, 12, 0)) // Q 12 ≈ ±175 Hz at 4 kHz: tolerates drift
    // Whine band: one wide cut used when several whine tones cluster together (a wandering whine).
    n.whineBand = biq('peaking', 4000, 2, 0)
    n.cuts = this.cutFreqs.map((f) => biq('peaking', f, 2.2, -this.params.body))
    // What the gate "hears" (same 1.5 kHz sidechain low-pass as in the gate worklet), for the noise floor.
    n.anGate = ctx.createAnalyser()
    n.anGate.fftSize = 4096
    // "Pickup" EQ: magnetic pickups have a resonant peak around 2.5–3 kHz and little above ~5 kHz.
    n.pickupRes = biq('peaking', 2600, 1.2, 4)
    n.deQuack = biq('lowpass', 5000, 0.6)
    n.deQuack2 = biq('lowpass', 5000, 0.7) // together: steeper (4th-order) cut of mic hiss before distortion
    n.comp = ctx.createDynamicsCompressor()
    n.comp.threshold.value = -30
    n.comp.ratio.value = 3
    n.comp.attack.value = 0.005
    n.comp.release.value = 0.2
    n.comp.knee.value = 12
    n.pre = ctx.createGain()
    n.preTight = biq('highpass', 140, 0.7) // tight low end into the clipper
    // Acoustic-body boom cut before the clipper: an acoustic has far more low end than an electric pickup,
    // and low end into distortion = mud. (Per mode: 0 dB for clean, about -8 dB for the drive modes.)
    n.boomCut = biq('lowshelf', 230, 0.7, 0)
    n.preMid = biq('peaking', 800, 0.8, 4) // mid push, like an overdrive pedal in front of the amp
    // Two softer clipping stages instead of one very hard one: smoother, less fizzy, more "tube-like".
    n.shaper1 = ctx.createWaveShaper()
    n.shaper1.oversample = '4x'
    n.inter = biq('lowpass', 7000, 0.7) // between stages, like the coupling network in a tube amp
    n.interHp = biq('highpass', 90, 0.7)
    n.shaper2 = ctx.createWaveShaper()
    n.shaper2.oversample = '4x'
    // Tone controls sit AFTER the cabinet so every knob is clearly audible (±12 dB each).
    n.bass = biq('lowshelf', 200, 0.707, 0)
    n.mid = biq('peaking', 700, 0.7, 0)
    n.treble = biq('highshelf', 2200, 0.707, 0)
    n.presence = biq('peaking', 3800, 0.8, 0) // the "bite/air" control found on real amps
    // Speaker cabinets: impulse responses (generated for this project, see tools/make_cab.py),
    // two convolvers in parallel so switching mode crossfades instead of clicking.
    n.cabIn = ctx.createGain()
    n.cabOut = ctx.createGain()
    n.cabOpen = ctx.createConvolver()
    n.cabClosed = ctx.createConvolver()
    n.cabOpen.normalize = false
    n.cabClosed.normalize = false
    n.cabOpenG = ctx.createGain()
    n.cabClosedG = ctx.createGain()
    n.cabIn.connect(n.cabOpen); n.cabOpen.connect(n.cabOpenG); n.cabOpenG.connect(n.cabOut)
    n.cabIn.connect(n.cabClosed); n.cabClosed.connect(n.cabClosedG); n.cabClosedG.connect(n.cabOut)
    n.cabNoneG = ctx.createGain() // for amp captures that already include a speaker
    n.cabIn.connect(n.cabNoneG); n.cabNoneG.connect(n.cabOut)
    try {
      const [o, c] = await Promise.all([loadIR(ctx, '/cab-open-2x12.wav'), loadIR(ctx, '/cab-closed-4x12.wav')])
      n.cabOpen.buffer = o
      n.cabClosed.buffer = c
    } catch (e) {
      // fall back to a simple filter "cabinet" if the IR files can't be loaded
      console.warn('Cabinet IRs unavailable', e)
      n.cabIn.disconnect()
      const lp = biq('lowpass', 5000, 0.9)
      n.cabIn.connect(lp); lp.connect(n.cabOut)
    }
    // Post-distortion noise reduction: its gain is driven sample-by-sample by the gate's envelope.
    n.postGate = ctx.createGain()
    if (!n.gateMissing) {
      n.postGate.gain.value = 0
      n.gate.connect(n.postGate.gain, 1) // output #1 = gain envelope
    }
    n.trim = ctx.createGain()
    n.autoLevel = ctx.createGain() // auto level-matching: electric follows the loudness of your dry guitar
    n.wet = ctx.createGain()
    n.verb = ctx.createConvolver()
    n.verb.buffer = makeReverbIR(ctx)
    n.verbGain = ctx.createGain()

    // Spectral noise reduction can be bypassed ("Low latency" switch): it needs a 256-sample window (~5 ms).
    n.dnWet = ctx.createGain()
    n.dnDry = ctx.createGain()
    n.dnDry.gain.value = 0
    n.input.connect(n.hp); n.hp.connect(n.hp2)
    n.hp2.connect(n.denoise); n.denoise.connect(n.dnWet); n.dnWet.connect(n.notches[0])
    n.hp2.connect(n.dnDry); n.dnDry.connect(n.notches[0])
    const common = [...n.notches, n.whineBand, n.gate, ...n.cuts]
    for (let i = 0; i < common.length - 1; i++) common[i].connect(common[i + 1])
    const lastCut = n.cuts[n.cuts.length - 1]
    n.ampSum = ctx.createGain()
    // DSP engine
    n.dspSel = ctx.createGain()
    const dsp = [lastCut, n.dspSel, n.pickupRes, n.deQuack, n.deQuack2, n.comp, n.pre, n.preTight, n.boomCut, n.preMid,
      n.shaper1, n.inter, n.interHp, n.shaper2, n.ampSum]
    for (let i = 0; i < dsp.length - 1; i++) dsp[i].connect(dsp[i + 1])
    // Neural engine
    n.nnSel = ctx.createGain()
    n.matchEQ = ctx.createConvolver() // acoustic → pickup spectral match (min-phase FIR, designed from data)
    n.matchEQ.normalize = false
    n.nnInGain = ctx.createGain() // input auto-level: brings your signal to a real pickup's level (≈ -26.5 dB RMS)
    n.anAmpIn = ctx.createAnalyser()
    n.anAmpIn.fftSize = 2048
    n.nnOut = ctx.createGain()
    lastCut.connect(n.nnSel)
    n.nnSel.connect(n.matchEQ)
    n.matchEQ.connect(n.nnInGain)
    n.nnInGain.connect(n.anAmpIn)
    if (!n.ampMissing) { n.nnInGain.connect(n.amp); n.amp.connect(n.nnOut) } else n.nnInGain.connect(n.nnOut)
    n.nnOut.connect(n.ampSum)
    n.ampSum.connect(n.cabIn)
    this.modelCache = {}
    this.loadedModel = null
    n.cabOut.connect(n.postGate)
    n.postGate.connect(n.bass)
    n.bass.connect(n.mid)
    n.mid.connect(n.treble)
    n.treble.connect(n.presence)
    n.presence.connect(n.trim)
    n.trim.connect(n.autoLevel)
    n.autoLevel.connect(n.wet)
    n.scFilter = biq('lowpass', 1500, 0.707)
    n.whineBand.connect(n.scFilter)
    n.scFilter.connect(n.anGate)
    // Reverb send is filtered (200 Hz – 5 kHz) so the room sound doesn't add mud or fizz.
    n.verbHp = biq('highpass', 200, 0.7)
    n.verbLp = biq('lowpass', 5000, 0.7)
    n.autoLevel.connect(n.verbHp)
    n.verbHp.connect(n.verbLp)
    n.verbLp.connect(n.verb)
    n.anWet = ctx.createAnalyser()
    n.anWet.fftSize = 2048
    n.autoLevel.connect(n.anWet)
    n.verb.connect(n.verbGain)

    n.master = ctx.createGain()
    n.wet.connect(n.master)
    n.verbGain.connect(n.master)
    n.dry.connect(n.master)
    // EAR PROTECTION: a brick-wall limiter caps the loudest possible output,
    // and `safety` is a gain the howl guard can slam to 0 (it also fades in on start).
    n.limiter = ctx.createDynamicsCompressor()
    n.limiter.threshold.value = -10
    n.limiter.knee.value = 4
    n.limiter.ratio.value = 20
    n.limiter.attack.value = 0.001
    n.limiter.release.value = 0.1
    n.safety = ctx.createGain()
    n.safety.gain.value = 0
    n.master.connect(n.limiter)
    n.limiter.connect(n.safety)
    n.anOut = ctx.createAnalyser()
    n.anOut.fftSize = 4096
    n.anOut.smoothingTimeConstant = 0.6
    n.safety.connect(n.anOut)
    n.safety.connect(ctx.destination)

    // Recording taps: electric output and raw (acoustic) input, taken from the same graph so they line up.
    n.recElectric = ctx.createMediaStreamDestination()
    n.limiter.connect(n.recElectric)
    n.recRaw = ctx.createMediaStreamDestination()
    n.input.connect(n.recRaw)

    this.n = n
    if (this.reference) this.setMatchCurve(this.reference.defaultMatch)
    this.setParams({})
  }

  // Update any subset of { gain, bass, mid, treble, body, gate, reverb, volume, electric, preset, noiseMode, autoLevel }.
  setParams(p) {
    this.params = { ...this.params, ...p }
    const n = this.n
    if (!n) return
    const s = this.params
    const t = this.ctx.currentTime
    const preset = PRESETS[s.preset] || PRESETS.crunch
    n.ch1.gain.setTargetAtTime(s.inputChannel === '2' ? 0 : 1, t, 0.01)
    n.ch2.gain.setTargetAtTime(s.inputChannel === '1' ? 0 : 1, t, 0.01)

    // Distortion: gain knob 0..10 spreads over two stages.
    n.pre.gain.setTargetAtTime(Math.pow(10, (s.gain * 2.2) / 20), t, 0.02) // 0..22 dB into stage 1
    const key = s.gain.toFixed(2)
    if (key !== this._curveKey) { // rebuilding curves is costly; only when Gain changes
      this._curveKey = key
      n.shaper1.curve = makeStageCurve(1 + s.gain * 1.4, 0.15)
      n.shaper2.curve = makeStageCurve(1 + s.gain * s.gain * 0.45, 0.05)
    }
    n.preTight.frequency.setTargetAtTime(preset.tight, t, 0.02)
    n.bass.gain.setTargetAtTime(s.bass, t, 0.02)
    n.mid.gain.setTargetAtTime(s.mid, t, 0.02)
    n.treble.gain.setTargetAtTime(s.treble, t, 0.02)
    n.presence.gain.setTargetAtTime(s.presence, t, 0.02)
    n.boomCut.gain.setTargetAtTime(preset.boom, t, 0.02)
    n.cuts.forEach((c, i) => c.gain.setTargetAtTime(i < this.cutFreqs.length ? -s.body : 0, t, 0.02))
    n.deQuack.frequency.setTargetAtTime(preset.preLp, t, 0.02) // cut mic hiss before distortion turns it into fizz
    n.deQuack2.frequency.setTargetAtTime(preset.preLp, t, 0.02)
    // engine + cabinet
    const neural = s.engine === 'neural' && !n.ampMissing
    n.nnSel.gain.setTargetAtTime(neural ? 1 : 0, t, 0.03)
    n.dspSel.gain.setTargetAtTime(neural ? 0 : 1, t, 0.03)
    const cab = neural ? preset.nn.cab : preset.cab
    n.cabOpenG.gain.setTargetAtTime(cab === 'open' ? 1 : 0, t, 0.03)
    n.cabClosedG.gain.setTargetAtTime(cab === 'closed' ? 1 : 0, t, 0.03)
    n.cabNoneG.gain.setTargetAtTime(cab === 'none' ? 1 : 0, t, 0.03)
    if (neural) {
      this.loadModel(preset.nn.model)
      const conditioned = preset.nn.knob
      n.amp.parameters.get('knob').setValueAtTime(conditioned ? Math.min(1, Math.max(0, s.gain / 10)) : 0, t)
      // snapshot models: Gain = how hard you hit the amp's input; conditioned models: Gain turns the captured knob
      n.amp.parameters.get('drive').setTargetAtTime(conditioned ? preset.nn.drive : preset.nn.drive + (s.gain - preset.gain) * 1.5, t, 0.03)
      n.nnOut.gain.setTargetAtTime(preset.nn.out, t, 0.03)
    }

    const nr = NOISE_MODES[s.noiseMode] || NOISE_MODES.soft
    n.dnWet.gain.setTargetAtTime(s.lowLatency ? 0 : 1, t, 0.02)
    n.dnDry.gain.setTargetAtTime(s.lowLatency ? 1 : 0, t, 0.02)
    if (!n.denoiseMissing) {
      n.denoise.parameters.get('strength').setValueAtTime(nr.denoise, t)
      n.denoise.parameters.get('floor').setValueAtTime(nr.floor, t)
    }
    if (!n.gateMissing) {
      const thr = s.noiseMode === 'off' ? -140 : Math.max(s.gate, this.noiseGateFloor)
      n.gate.parameters.get('threshold').setValueAtTime(thr, t)
      n.gate.parameters.get('range').setValueAtTime(nr.range, t)
      n.gate.parameters.get('release').setValueAtTime(nr.release, t)
      n.gate.parameters.get('applyPre').setValueAtTime(nr.pre ? 1 : 0, t)
    }
    // fixed level for when Auto level is off (the neural engine's level is set by preset.nn.out instead)
    n.trim.gain.setTargetAtTime((neural ? 1 : preset.trim) * Math.pow(10, (-(s.gain - preset.gain) * 1.2) / 20), t, 0.02)
    n.master.gain.setTargetAtTime(s.volume, t, 0.02)
    n.wet.gain.setTargetAtTime(s.electric ? 1 : 0, t, 0.015)
    n.verbGain.gain.setTargetAtTime(s.electric ? s.reverb * 5.5 : 0, t, 0.015) // convolver output is ~10 dB below its input; max ≈ as loud as the guitar
    n.dry.gain.setTargetAtTime(s.electric ? 0 : (s.autoLevel && this.dryDb !== undefined ? Math.pow(10, this.dryDb / 20) : 1.6), t, 0.015)
  }

  // Load a GuitarML/Proteus model (json) into the neural amp worklet. Cached after the first fetch.
  async loadModel(name) {
    if (!this.n || this.n.ampMissing || this.loadedModel === name) return
    this.loadedModel = name
    let w = this.modelCache[name]
    if (!w) {
      const d = await (await fetch(`/models/${name}.json`)).json()
      const sd = d.state_dict
      const Hn = d.model_data.hidden_size
      const Gn = 4 * Hn
      const whhT = new Float32Array(Hn * Gn)
      for (let k = 0; k < Hn; k++) for (let r = 0; r < Gn; r++) whhT[k * Gn + r] = sd['rec.weight_hh_l0'][r][k]
      const wih = sd['rec.weight_ih_l0']
      w = {
        name, whhT,
        wih0: Float32Array.from(wih, (row) => row[0]),
        wihk: Float32Array.from(wih, (row) => row[1] || 0),
        bias: Float32Array.from(sd['rec.bias_ih_l0'], (v, i) => v + sd['rec.bias_hh_l0'][i]),
        wl: Float32Array.from(sd['lin.weight'][0]),
        bl: sd['lin.bias'][0],
        skip: d.model_data.skip ? 1 : 0,
        conditioned: d.model_data.input_size > 1,
      }
      this.modelCache[name] = w
    }
    if (this.loadedModel === name) this.n.amp.port.postMessage({ type: 'model', weights: w })
  }

  // Set the acoustic→pickup match EQ from a correction curve (dB per 1/6-octave band, reference.centers).
  setMatchCurve(correctionDb) {
    if (!this.n || !this.reference) return
    this.matchCurve = correctionDb
    this.n.matchEQ.buffer = designMatchFIR(this.ctx, this.reference.centers, correctionDb)
  }

  // Effective gate threshold (dB) and the level the gate currently hears (dB peak), for the UI light.
  gateStatus() {
    if (!this.n) return null
    const an = this.n.anGate
    if (!this._gbuf) this._gbuf = new Float32Array(an.fftSize)
    an.getFloatTimeDomainData(this._gbuf)
    let pk = 0
    for (let i = 0; i < this._gbuf.length; i++) pk = Math.max(pk, Math.abs(this._gbuf[i]))
    return { levelDb: 20 * Math.log10(pk + 1e-9), thresholdDb: Math.max(this.params.gate, this.noiseGateFloor), auto: this.noiseGateFloor > -90 }
  }

  // Move the body-cut filters to new frequencies (from calibration or a saved guitar profile).
  setBodyCuts(freqs) {
    this.cutFreqs = freqs.slice(0, 3)
    if (!this.n) return
    const t = this.ctx.currentTime
    this.n.cuts.forEach((c, i) => {
      if (i < this.cutFreqs.length) c.frequency.setTargetAtTime(this.cutFreqs[i], t, 0.05)
    })
    this.setParams({})
  }

  async startMic(deviceId) {
    await this.init()
    await this.ctx.resume()
    this.disconnectSource()
    // Hard rule: no echo cancellation / noise suppression / auto gain — they wreck guitar tone and add delay.
    // Ask for stereo when available: audio interfaces deliver input 1 on the left channel and input 2 on the right.
    const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 }, latency: 0 }
    if (deviceId) audio.deviceId = { exact: deviceId }
    if (this.lastDeviceId !== undefined && this.lastDeviceId !== (deviceId || '')) this.resetNoiseProfile()
    this.lastDeviceId = deviceId || ''
    this.micStream = await navigator.mediaDevices.getUserMedia({ audio })
    this.source = this.ctx.createMediaStreamSource(this.micStream)
    this.source.connect(this.n.chSplit)
    this.fadeIn()
    return this.micStream.getAudioTracks()[0].getSettings().deviceId
  }

  // Loop an audio file through the chain (testing without a guitar).
  async startFile(file) {
    await this.init()
    await this.ctx.resume()
    this.disconnectSource()
    const buf = await this.ctx.decodeAudioData(await file.arrayBuffer())
    this.fileSource = this.ctx.createBufferSource()
    this.fileSource.buffer = buf
    this.fileSource.loop = true
    this.fileSource.connect(this.n.input)
    this.fileSource.start()
    this.fadeIn()
  }

  disconnectSource() {
    if (this.fileSource) {
      try { this.fileSource.stop() } catch { /* already stopped */ }
      this.fileSource.disconnect()
      this.fileSource = null
    }
    if (this.source) {
      this.source.disconnect()
      this.source = null
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach((t) => t.stop())
      this.micStream = null
    }
  }

  stop() {
    this.disconnectSource()
    this.stopGuard()
    this.stopAutoLevel()
    if (this.n) this.n.safety.gain.setTargetAtTime(0, this.ctx.currentTime, 0.01)
  }

  // Start silent and fade up over ~1.5 s, so a bad setup never hits your ears at full volume.
  fadeIn() {
    this.muted = false
    const g = this.n.safety.gain
    const t = this.ctx.currentTime
    g.cancelScheduledValues(t)
    g.setValueAtTime(0, t)
    g.linearRampToValueAtTime(1, t + 1.5)
    this.startGuard()
    this.startAutoLevel()
  }

  // Un-mute after the howl guard tripped (user pressed the button).
  unmute() {
    this.fadeIn()
  }

  // HOWL GUARD: feedback squeal = one strong, narrow frequency that keeps ringing at the mic
  // without fading. We watch the INPUT spectrum (before distortion squashes everything flat):
  // a plucked string always fades by a few dB within a second, feedback does not.
  // If the same peak stands 30+ dB above the typical level and hasn't faded for ~1 s, mute instantly.
  startGuard() {
    this.stopGuard()
    const an = this.n.anIn
    const spec = new Float32Array(an.frequencyBinCount)
    const binHz = this.ctx.sampleRate / an.fftSize
    let strikes = 0
    let firstBin = -1
    let firstLevel = 0
    this.guard = setInterval(() => {
      if (this.muted) return
      an.getFloatFrequencyData(spec)
      const lo = Math.floor(250 / binHz)
      const hi = Math.min(spec.length - 1, Math.floor(12000 / binHz))
      let peak = -Infinity
      let peakI = lo
      for (let i = lo; i <= hi; i++) if (spec[i] > peak) { peak = spec[i]; peakI = i }
      const slice = Array.from(spec.subarray(lo, hi + 1)).sort((x, y) => x - y)
      const median = slice[Math.floor(slice.length / 2)]
      const candidate = peak > -45 && peak - median > 30
      if (candidate && strikes > 0 && Math.abs(peakI - firstBin) <= 2 && peak > firstLevel - 1.5) {
        strikes++
        firstLevel = Math.max(firstLevel, peak) // compare against the loudest point so far
      }
      else if (candidate) { strikes = 1; firstBin = peakI; firstLevel = peak }
      else strikes = 0
      if (strikes >= 20) { // ~1 s of steady, non-fading ringing
        this.muted = true
        this.n.safety.gain.cancelScheduledValues(this.ctx.currentTime)
        this.n.safety.gain.setValueAtTime(0, this.ctx.currentTime)
        strikes = 0
        this.onHowl?.(Math.round(peakI * binHz))
      }
    }, 50)
  }

  // AUTO LEVEL MATCH: every 100 ms compare the loudness of the dry guitar (what "Original" plays)
  // with the electric signal, and slowly steer the electric volume so both are equally loud.
  // Slow (~2 s) so it never pumps on single notes; only adapts while you're actually playing.
  startAutoLevel() {
    this.stopAutoLevel()
    const a = this.n.anIn
    const w = this.n.anWet
    const bi = new Float32Array(a.fftSize)
    const bw = new Float32Array(w.fftSize)
    const rmsDb = (b) => { let s2 = 0; for (let i = 0; i < b.length; i++) s2 += b[i] * b[i]; return 10 * Math.log10(s2 / b.length + 1e-12) }
    if (this.levelDb === undefined) this.levelDb = -12
    this.autoTimer = setInterval(() => {
      this.trackNoiseFloor()
      this.decayGate()
      if (!this.params.autoLevel) { this.n.autoLevel.gain.setTargetAtTime(1, this.ctx.currentTime, 0.3); return }
      a.getFloatTimeDomainData(bi)
      w.getFloatTimeDomainData(bw)
      const rawDb = rmsDb(bi)
      let pk = 0
      for (let i = 0; i < bi.length; i++) pk = Math.max(pk, Math.abs(bi[i]))
      const peakDb = 20 * Math.log10(pk + 1e-9)
      // "Playing" is judged against YOUR measured noise floor (works for a loud laptop mic and a quiet pickup alike).
      const floor = this.noiseGateFloor > -90 ? this.noiseGateFloor : -66
      const playing = peakDb > floor + 3
      if (!playing) return
      const t = this.ctx.currentTime
      // PEAK-HOLD levels: each level below is the LOUDEST value over the last ~3 s of playing, so a fading
      // note (or the hiss under it) never makes Auto level turn the volume back up. No pumping, no drone.
      const hold = (key, v) => {
        const h = this._hold || (this._hold = {})
        const arr = h[key] || (h[key] = [])
        arr.push(v)
        if (arr.length > 30) arr.shift()
        return Math.max(...arr)
      }
      // Neural engine input auto-level: bring the amp's input to a real pickup's playing level (-26.5 dB RMS).
      if (this.params.engine === 'neural' && this.n.amp) {
        this.n.anAmpIn.getFloatTimeDomainData(this._ampBuf || (this._ampBuf = new Float32Array(this.n.anAmpIn.fftSize)))
        const cur = hold('amp', rmsDb(this._ampBuf) - 20 * Math.log10(this.n.nnInGain.gain.value + 1e-9))
        const want = Math.min(36, Math.max(-30, -26.5 - cur))
        this.inLevelDb = (this.inLevelDb ?? 0) + (want - (this.inLevelDb ?? 0)) * 0.03
        this.n.nnInGain.gain.setTargetAtTime(Math.pow(10, this.inLevelDb / 20), t, 0.2)
      }
      // Output auto-level: Electric AND Original both go to the same fixed loudness (-20 dB RMS before Volume).
      const TARGET = -20
      const wetDb = hold('wet', rmsDb(bw) - 20 * Math.log10(this.n.autoLevel.gain.value + 1e-9))
      const want = Math.min(30, Math.max(-36, TARGET - wetDb))
      this.levelDb += (want - this.levelDb) * 0.03 // slow (~3 s), and only from note peaks
      this.n.autoLevel.gain.setTargetAtTime(Math.pow(10, this.levelDb / 20), t, 0.2)
      const dryWant = Math.min(36, Math.max(-20, TARGET - hold('dry', rawDb)))
      this.dryDb = (this.dryDb ?? 4) + (dryWant - (this.dryDb ?? 4)) * 0.03
      if (!this.params.electric) this.n.dry.gain.setTargetAtTime(Math.pow(10, this.dryDb / 20), t, 0.2)
    }, 100)
  }

  // SMART DECAY GATE (high-gain modes): the gate threshold also follows the last note you played:
  // threshold = loudest recent note - `decay` dB. A note may fade that far, then the gate closes, so
  // ringing strings / the distorted "drone" between phrases are cut, like a real high-gain rig's gate.
  decayGate() {
    const n = this.n
    if (n.gateMissing) return
    const preset = PRESETS[this.params.preset] || PRESETS.crunch
    const an = n.anGate
    const b = this._dgBuf || (this._dgBuf = new Float32Array(an.fftSize))
    an.getFloatTimeDomainData(b)
    let pk = 0
    for (let i = 0; i < b.length; i++) pk = Math.max(pk, Math.abs(b[i]))
    // Anchor = level of the last note: jumps up instantly on a new note, then fades only 1 dB per second,
    // so a long ringing tail keeps falling under it and the gate closes.
    const pkDb = 20 * Math.log10(pk + 1e-9)
    this._dgAnchor = Math.max(pkDb, (this._dgAnchor ?? -140) - 0.1)
    const base = this.params.noiseMode === 'off' ? -140 : Math.max(this.params.gate, this.noiseGateFloor)
    let thr = base
    if (this.params.noiseMode !== 'off' && preset.decay) thr = Math.max(base, this._dgAnchor - preset.decay)
    if (Math.abs(thr - (this._dgThr ?? -999)) >= 0.5) {
      this._dgThr = thr
      n.gate.parameters.get('threshold').setTargetAtTime(thr, this.ctx.currentTime, 0.05)
    }
  }

  // AUTOMATIC NOISE TRACKING (time domain): the quietest moments over the last ~4 s tell us the noise floor,
  // so the gate works even without calibration and follows the room if the noise changes (fan, AC...).
  trackNoiseFloor() {
    const an = this.n.anGate
    const b = this._trkBuf || (this._trkBuf = new Float32Array(an.fftSize))
    an.getFloatTimeDomainData(b)
    let pk = 0
    for (let i = 0; i < b.length; i++) pk = Math.max(pk, Math.abs(b[i]))
    const hist = this._trkHist || (this._trkHist = [])
    hist.push(20 * Math.log10(pk + 1e-9))
    if (hist.length > 80) hist.shift() // last 8 s
    if (hist.length < 30) return
    const tracked = Math.min(...hist) + 9 // ≈ noise peaks + margin
    // Safety limits so long continuous playing is never mistaken for noise:
    // after calibration tracking may only RAISE the gate by up to 6 dB; without calibration it stays below -40 dB.
    const cal = this.calibratedGate
    const floor = cal !== undefined ? Math.max(cal, Math.min(tracked, cal + 6)) : Math.max(-80, Math.min(tracked, -40))
    if (Math.abs(floor - this.noiseGateFloor) >= 1) { this.noiseGateFloor = floor; this.setParams({}) }
  }

  stopAutoLevel() {
    if (this.autoTimer) clearInterval(this.autoTimer)
    this.autoTimer = null
  }

  stopGuard() {
    if (this.guard) clearInterval(this.guard)
    this.guard = null
  }

  async listInputs() {
    const devs = await navigator.mediaDevices.enumerateDevices()
    return devs.filter((d) => d.kind === 'audioinput').map((d, i) => ({ id: d.deviceId, label: d.label || `Input ${i + 1}` }))
  }

  async listOutputs() {
    const devs = await navigator.mediaDevices.enumerateDevices()
    return devs.filter((d) => d.kind === 'audiooutput').map((d, i) => ({ id: d.deviceId, label: d.label || `Output ${i + 1}` }))
  }

  // Send the sound to a specific output (e.g. the Scarlett's headphone socket), independent of Windows' default.
  async setOutput(id) {
    this.outputId = id
    if (this.ctx && this.ctx.setSinkId) await this.ctx.setSinkId(id || '')
    return !!(this.ctx && this.ctx.setSinkId)
  }

  // Forget the noise profile and gate level (each input has its own noise). Automatic tracking takes over.
  resetNoiseProfile() {
    if (!this.n) return
    this.calibratedGate = undefined
    this._trkHist = []
    this.applyNoiseProfile({ gateDb: -90, whineFreqs: [] })
    if (!this.n.denoiseMissing) this.n.denoise.port.postMessage({ type: 'reset' })
  }

  // Delay the browser reports for its own buffers (the mic/driver adds a little more on top).
  latencyMs() {
    if (!this.ctx) return null
    const tr = this.micStream && this.micStream.getAudioTracks()[0]
    const st = tr ? tr.getSettings() : {}
    const inMs = (st.latency || 0) * 1000 // input buffer (Chrome/Edge report it on the track)
    const outMs = ((this.ctx.baseLatency || 0) + (this.ctx.outputLatency || 0)) * 1000
    const procMs = this.params.lowLatency ? 0 : (256 / this.ctx.sampleRate) * 1000 // spectral noise reduction window
    const ms = inMs + outMs + procMs
    return ms > 0 ? Math.round(ms) : null
  }

  // Sample rates of the input device and of the audio engine: if they differ, the browser resamples (more delay).
  rates() {
    const tr = this.micStream && this.micStream.getAudioTracks()[0]
    return { device: tr ? tr.getSettings().sampleRate : null, engine: this.ctx ? this.ctx.sampleRate : null }
  }

  // ---------- Session recording: raw acoustic + electric output ----------
  startRecording() {
    if (!this.n) throw new Error('Engine not started')
    const make = (stream) => {
      const rec = { chunks: [], mr: new MediaRecorder(stream) }
      rec.mr.ondataavailable = (e) => e.data.size && rec.chunks.push(e.data)
      return rec
    }
    this.recorders = { raw: make(this.n.recRaw.stream), electric: make(this.n.recElectric.stream), t0: performance.now() }
    this.recorders.raw.mr.start()
    this.recorders.electric.mr.start()
  }

  get recording() {
    return !!this.recorders
  }

  async stopRecording() {
    if (!this.recorders) return null
    const { raw, electric, t0 } = this.recorders
    this.recorders = null
    const finish = (rec) => new Promise((resolve) => {
      rec.mr.onstop = () => resolve(new Blob(rec.chunks, { type: rec.mr.mimeType || 'audio/webm' }))
      rec.mr.stop()
    })
    const [rawBlob, electricBlob] = await Promise.all([finish(raw), finish(electric)])
    return { raw: rawBlob, electric: electricBlob, duration: (performance.now() - t0) / 1000 }
  }

  // Spectral envelope matching: compare the player's long-term spectrum with a REAL electric guitar
  // pickup (reference data), and build a filter that makes the acoustic look like a pickup signal.
  learnMatch(ltas, frames) {
    if (!this.reference || frames < 4) return null
    const { centers, electricDI } = this.reference
    const binHz = this.ctx.sampleRate / this.n.anCal.fftSize
    const user = centers.map((c) => {
      const lo = Math.max(1, Math.floor((c * Math.pow(2, -1 / 12)) / binHz))
      const hi = Math.max(lo + 1, Math.ceil((c * Math.pow(2, 1 / 12)) / binHz))
      let sum = 0
      for (let i = lo; i < hi && i < ltas.length; i++) sum += ltas[i] / frames
      return 10 * Math.log10(sum / (hi - lo) + 1e-20)
    })
    const norm = (arr) => {
      const idx = centers.map((c, i) => (c >= 200 && c <= 2000 ? i : -1)).filter((i) => i >= 0)
      const m = idx.reduce((a, i) => a + arr[i], 0) / idx.length
      return arr.map((v) => v - m)
    }
    const u = norm(user)
    const raw = electricDI.map((v, i) => Math.min(18, Math.max(-24, v - u[i])))
    const corr = smoothBands(raw, 3) // ~1 octave smoothing = spectral ENVELOPE, not individual notes
    this.setMatchCurve(corr)
    return corr
  }

  // ---------- Noise profile (stay silent) ----------
  // Speech-processing style noise estimation: while the player is silent we measure
  //  (1) the noise floor -> the gate is set just above it, so silence stays silent;
  //  (2) tonal peaks in the noise spectrum (electrical whine) -> narrow notch filters.
  measureNoise({ durationMs = 5000, onTick } = {}) {
    if (!this.n) return Promise.reject(new Error('Start the mic first'))
    // Phase A (first ~45%): average the noise spectrum and find whine tones -> place notches.
    // Phase B (rest): measure peak level of what the gate hears (after high-pass + notches) -> gate threshold.
    const anIn = this.n.anIn
    const anG = this.n.anGate
    const td = new Float32Array(anG.fftSize)
    const fd = new Float32Array(anIn.frequencyBinCount)
    const power = new Float64Array(anIn.frequencyBinCount)
    const binHz = this.ctx.sampleRate / anIn.fftSize
    const splitMs = durationMs * 0.45
    const peaks = []
    let frames = 0
    let whines = null
    const t0 = performance.now()
    this.applyNoiseProfile({ gateDb: -90, whineFreqs: [] }) // start from a clean slate
    if (!this.n.denoiseMissing) this.n.denoise.port.postMessage({ type: 'learnStart' }) // learn the noise spectrum
    return new Promise((resolve) => {
      const iv = setInterval(() => {
        const elapsed = performance.now() - t0
        onTick?.(Math.max(0, Math.ceil((durationMs - elapsed) / 1000)))
        if (elapsed < splitMs) {
          anIn.getFloatFrequencyData(fd)
          for (let i = 0; i < fd.length; i++) power[i] += Math.pow(10, fd[i] / 10)
          frames++
          return
        }
        if (!whines) {
          if (!this.n.denoiseMissing) this.n.denoise.port.postMessage({ type: 'learnStop' })
          // Tonal whine: bins standing 8+ dB above the local median of the noise spectrum (1–12 kHz).
          const spec = Array.from(power, (v) => 10 * Math.log10(v / Math.max(1, frames) + 1e-20))
          const half = 15
          const cands = []
          for (let i = Math.floor(1000 / binHz); i < Math.min(spec.length - half, 12000 / binHz); i++) {
            if (!(spec[i] > spec[i - 1] && spec[i] >= spec[i + 1])) continue
            const win = spec.slice(i - half, i + half + 1).sort((x, y) => x - y)
            const prom = spec[i] - win[half]
            if (prom > 8) cands.push({ f: Math.round(i * binHz), prom })
          }
          cands.sort((x, y) => y.prom - x.prom)
          whines = []
          for (const c of cands) {
            if (whines.every((w) => Math.abs(w.f - c.f) > 60)) whines.push(c)
            if (whines.length === 4) break
          }
          this.applyNoiseProfile({ gateDb: -90, whineFreqs: whines.map((w) => w.f) })
          return // let the notches settle for one tick
        }
        anG.getFloatTimeDomainData(td)
        let pk = 0
        for (let i = 0; i < td.length; i++) pk = Math.max(pk, Math.abs(td[i]))
        peaks.push(20 * Math.log10(pk + 1e-9))
        if (elapsed < durationMs) return
        clearInterval(iv)
        peaks.sort((x, y) => x - y)
        const noisePeakDb = peaks[Math.floor(peaks.length * 0.95)]
        // If it's very loud, the player probably wasn't silent; don't trust it.
        if (noisePeakDb > -25) {
          this.applyNoiseProfile({ gateDb: -90, whineFreqs: [] })
          return resolve({ ok: false, reason: 'It was too loud. Mute the strings with your hand and stay silent, then try again.' })
        }
        // Gate opens 6 dB above the noise peaks and closes right at them (hysteresis = 6 dB).
        const gateDb = Math.min(-30, Math.max(-80, Math.round(noisePeakDb + 6)))
        this.applyNoiseProfile({ gateDb, whineFreqs: whines.map((w) => w.f) })
        this.calibratedGate = gateDb
        this._trkHist = []
        resolve({ ok: true, noiseDb: Math.round(noisePeakDb), gateDb, whines: whines.map((w) => ({ f: w.f, prom: Math.round(w.prom) })), band: this.whineBand })
      }, 100)
    })
  }

  applyNoiseProfile({ gateDb, whineFreqs }) {
    this.noiseGateFloor = gateDb
    const freqs = [...whineFreqs].sort((x, y) => x - y)
    // If 2+ whine tones sit within ~1.2 kHz of each other, treat that span as one wandering whine band
    // and cover it with a single wide cut; the narrow notches handle the remaining isolated tones.
    let band = null
    for (let i = 0; i < freqs.length; i++) {
      const group = freqs.filter((f) => f >= freqs[i] && f <= freqs[i] + 1200)
      if (group.length >= 2 && (!band || group.length > band.length)) band = group
    }
    const singles = band ? freqs.filter((f) => !band.includes(f)) : freqs
    this.whineFreqs = freqs
    this.whineBand = band ? { lo: band[0], hi: band[band.length - 1] } : null
    if (this.n) {
      const t = this.ctx.currentTime
      this.n.notches.forEach((b, i) => {
        if (i < singles.length) { b.frequency.setValueAtTime(singles[i], t); b.gain.setTargetAtTime(-30, t, 0.02) }
        else b.gain.setTargetAtTime(0, t, 0.02)
      })
      if (this.whineBand) {
        const { lo, hi } = this.whineBand
        const fc = Math.sqrt(lo * hi)
        const bw = Math.max(hi - lo + 500, 600) // cover the span plus a margin
        this.n.whineBand.frequency.setValueAtTime(fc, t)
        this.n.whineBand.Q.setValueAtTime(fc / bw, t)
        this.n.whineBand.gain.setTargetAtTime(-24, t, 0.02)
      } else this.n.whineBand.gain.setTargetAtTime(0, t, 0.02)
    }
    this.setParams({})
  }

  // ---------- LPC calibration ("guitar fingerprint") ----------
  // Listens for `durationMs`, computes an LPC envelope for every loud-enough frame, averages them,
  // and picks the 3 strongest body resonances between 60 and 700 Hz.
  calibrate({ durationMs = 6000, onTick } = {}) {
    if (!this.n) return Promise.reject(new Error('Start the mic first'))
    const fs = this.ctx.sampleRate
    // Decimate to ~2 kHz (two stages) so a modest LPC order can resolve low body resonances.
    const D1 = Math.max(1, Math.round(fs / 8000))
    const D2 = 4
    const fsd = fs / (D1 * D2)
    const P = 20
    const buf = new Float32Array(this.n.anCal.fftSize)
    const acc = new Float64Array(FP_FREQS.length)
    let frames = 0
    // long-term spectrum of the playing, for the acoustic→pickup match EQ
    const fd = new Float32Array(this.n.anCal.frequencyBinCount)
    const ltas = new Float64Array(fd.length)
    let ltasFrames = 0
    const t0 = performance.now()
    return new Promise((resolve) => {
      const iv = setInterval(() => {
        const elapsed = performance.now() - t0
        onTick?.(Math.max(0, Math.ceil((durationMs - elapsed) / 1000)))
        this.n.anCal.getFloatTimeDomainData(buf)
        const minRms = this.noiseGateFloor > -90 ? Math.pow(10, (this.noiseGateFloor - 8) / 20) : 0.004
        if (rms(buf) > minRms) {
          const { a, g } = lpc(decimate(decimate(buf, D1), D2), P)
          const env = lpcEnvelopeDb(a, g, FP_FREQS, fsd)
          for (let i = 0; i < env.length; i++) acc[i] += env[i]
          frames++
          this.n.anCal.getFloatFrequencyData(fd)
          for (let i = 0; i < fd.length; i++) ltas[i] += Math.pow(10, fd[i] / 10)
          ltasFrames++
        }
        if (elapsed >= durationMs) {
          clearInterval(iv)
          if (frames < 8) return resolve({ ok: false, frames, reason: 'Not enough guitar was heard. Strum harder or move the laptop closer to the sound hole, then try again.' })
          const env = Array.from(acc, (v) => v / frames)
          const peaks = pickPeaks(FP_FREQS, env, 3, 45)
          if (!peaks.length) return resolve({ ok: false, frames, env, reason: 'No clear body resonance found; keeping the current cuts.' })
          const freqs = peaks.map((p) => Math.round(p.f))
          this.setBodyCuts(freqs)
          const match = this.learnMatch(ltas, ltasFrames)
          resolve({ ok: true, frames, env, peaks: freqs, lpcOrder: P, sampleRate: fsd, match })
        }
      }, 150)
    })
  }
}

// One shared engine for the whole app.
export const engine = new AudioEngine()

// Exposed in development only, for automated testing.
if (import.meta.env.DEV) window.__engine = engine
