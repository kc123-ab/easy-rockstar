// Neural amp core (GuitarML/Proteus format): LSTM (hidden H) -> Dense, with skip connection.
// Compiled to WebAssembly with SIMD (f32x4): 4 gate rows are updated per instruction.
// Memory layout is fixed; JS writes the weights into it once, then calls process() per 128-sample block.

const H: i32 = 40
const G: i32 = 4 * H // 160 gate rows: input, forget, cell, output

// offsets (bytes) in linear memory
export const OFF_WHHT: i32 = 1024                    // Whh transposed: [k][r], H x G floats
export const OFF_WIH0: i32 = OFF_WHHT + H * G * 4    // input weights for the audio sample, G floats
export const OFF_WIHK: i32 = OFF_WIH0 + G * 4        // input weights for the knob (0 if not conditioned), G floats
export const OFF_B: i32 = OFF_WIHK + G * 4           // bias_ih + bias_hh, G floats
export const OFF_WL: i32 = OFF_B + G * 4             // dense weights, H floats
export const OFF_H: i32 = OFF_WL + H * 4             // hidden state
export const OFF_C: i32 = OFF_H + H * 4              // cell state
export const OFF_Z: i32 = OFF_C + H * 4              // gate pre-activations, G floats
export const OFF_BK: i32 = OFF_Z + G * 4             // bias + knob term, G floats
export const OFF_IN: i32 = OFF_BK + G * 4            // input block (128 floats)
export const OFF_OUT: i32 = OFF_IN + 128 * 4         // output block (128 floats)

let bl: f32 = 0
let skip: f32 = 1

@inline function tanhf(v: f32): f32 {
  if (v > 4.97) return 1
  if (v < -4.97) return -1
  const v2 = v * v
  return v * (135135.0 + v2 * (17325.0 + v2 * (378.0 + v2))) / (135135.0 + v2 * (62370.0 + v2 * (3150.0 + v2 * 28.0)))
}
@inline function sigf(v: f32): f32 { return 0.5 + 0.5 * tanhf(0.5 * v) }

export function setScalars(denseBias: f32, useSkip: f32): void { bl = denseBias; skip = useSkip }

// precompute bias + knob * Wk (call when the knob changes)
export function setKnob(knob: f32): void {
  for (let r = 0; r < G; r++) {
    store<f32>(OFF_BK + r * 4, load<f32>(OFF_B + r * 4) + knob * load<f32>(OFF_WIHK + r * 4))
  }
}

export function reset(): void {
  for (let k = 0; k < H; k++) { store<f32>(OFF_H + k * 4, 0); store<f32>(OFF_C + k * 4, 0) }
}

export function process(n: i32): void {
  for (let t = 0; t < n; t++) {
    const x = load<f32>(OFF_IN + t * 4)
    const xv = f32x4.splat(x)
    // z = bk + Wih0 * x
    for (let r = 0; r < G; r += 4) {
      v128.store(OFF_Z + r * 4, f32x4.add(v128.load(OFF_BK + r * 4), f32x4.mul(v128.load(OFF_WIH0 + r * 4), xv)))
    }
    // z += Whh * h   (column by column: broadcast h[k], add k-th column of Whh = k-th row of Whh^T)
    for (let k = 0; k < H; k++) {
      const hk = f32x4.splat(load<f32>(OFF_H + k * 4))
      const col = OFF_WHHT + k * G * 4
      for (let r = 0; r < G; r += 4) {
        v128.store(OFF_Z + r * 4, f32x4.add(v128.load(OFF_Z + r * 4), f32x4.mul(v128.load(col + r * 4), hk)))
      }
    }
    // gates -> state -> output
    let y: f32 = bl + skip * x
    for (let k = 0; k < H; k++) {
      const i = sigf(load<f32>(OFF_Z + k * 4))
      const f = sigf(load<f32>(OFF_Z + (H + k) * 4))
      const g = tanhf(load<f32>(OFF_Z + (2 * H + k) * 4))
      const o = sigf(load<f32>(OFF_Z + (3 * H + k) * 4))
      const c = f * load<f32>(OFF_C + k * 4) + i * g
      store<f32>(OFF_C + k * 4, c)
      const h = o * tanhf(c)
      store<f32>(OFF_H + k * 4, h)
      y += load<f32>(OFF_WL + k * 4) * h
    }
    store<f32>(OFF_OUT + t * 4, y)
  }
}
