// The four amp modes. nn = neural engine: which real-amp capture (GuitarML ToneLibrary) and how the Gain knob drives it.
// The four amp modes (DSP engine fields below). trim = output level (when Auto level is off), cab = speaker cabinet (open 2x12 / closed 4x12),
// tight = low cut before distortion (Hz), boom = low-shelf cut of the acoustic body before distortion (dB),
// preLp = treble cut BEFORE distortion (Hz). decay = smart decay gate range in dB (0 = off): how far a note may fade
// below the last note before the gate closes. noise = default noise-reduction mode for the mode.
// (From Nov 23 these will also be stored in the backend database.)
export const PRESETS = {
  clean: { label: 'Clean', hint: 'Glassy, no grit', gain: 1.2, bass: -1, mid: 0, treble: 2, presence: 2, reverb: 0.25, gate: -75, decay: 0, noise: 'soft', trim: 0.088, nn: { model: 'PrincetonAmp_Clean', knob: false, drive: -2, out: 0.24, cab: 'none', label: 'Fender Princeton (clean)' }, cab: 'open', tight: 80, boom: -3, preLp: 7500 },
  crunch: { label: 'Crunch', hint: 'Classic rock', gain: 4.5, bass: 1, mid: 3, treble: 1, presence: 3, reverb: 0.15, gate: -65, decay: 45, noise: 'soft', trim: 0.031, nn: { model: 'BluesJrAmp_VolKnob', knob: true, drive: 0, out: 0.272, cab: 'open', label: 'Fender Blues Jr. (Volume knob)' }, cab: 'closed', tight: 120, boom: -7, preLp: 6000 },
  overdrive: { label: 'Overdrive', hint: 'Thick, singing', gain: 5.5, bass: 1, mid: 4, treble: 0, presence: 2, reverb: 0.12, gate: -60, decay: 28, noise: 'strong', trim: 0.029, nn: { model: 'Mesa_IICplus_DriveKnob_DirectOut', knob: true, drive: 0, out: 0.076, cab: 'closed', label: 'Mesa Boogie Mark IIC+ (Drive knob)' }, cab: 'closed', tight: 150, boom: -8, preLp: 5600 },
  metal: { label: 'Metal', hint: 'High gain, tight', gain: 8.0, bass: 2, mid: -2, treble: 0, presence: 2, reverb: 0.08, gate: -52, decay: 28, noise: 'strong', trim: 0.034, nn: { model: '6505Plus_Red_DirectOut', knob: false, drive: 0, out: 0.1, cab: 'closed', label: 'Peavey 6505+ red channel' }, cab: 'closed', tight: 160, boom: -9, preLp: 5200 },
}

// Typical acoustic body resonances, used until the guitar is calibrated.
export const DEFAULT_CUTS = [110, 220, 400]

export const DEFAULT_STATE = {
  preset: 'crunch',
  gain: 4.5,
  bass: 3,
  mid: 3,
  treble: 1,
  presence: 3,
  body: 7,
  gate: -65,
  reverb: 0.15,
  volume: 0.4, // start quiet; raise slowly with headphones on
  electric: true,
  noiseMode: 'soft', // off | soft | strong
  inputChannel: 'both', // '1' | '2' | 'both' (audio interface: input 1 = left, input 2 = right)
  engine: 'neural', // neural (real-amp captures) | dsp (hand-built)
  lowLatency: false, // skip the spectral noise reduction (saves ~5 ms, a little more hiss)
  autoLevel: true, // electric volume follows your dry guitar loudness
}
