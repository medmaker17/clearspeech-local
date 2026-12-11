//! Analysis/synthesis COLA windows matching the TypeScript DSP reference.

use core::f64::consts::PI;

/// Creates the 960-sample Vorbis COLA window matching `src/dsp/fft960.ts:12-20`.
pub fn vorbis_window_960() -> [f32; 960] {
    let mut win = [0.0_f32; 960];
    let half = 480.0_f64;
    for (i, slot) in win.iter_mut().enumerate() {
        let s = ((0.5 * PI * (i as f64 + 0.5)) / half).sin();
        *slot = (0.5 * PI * s * s).sin() as f32;
    }
    win
}

/// Creates the 512-sample periodic sqrt-Hann COLA window matching `src/dsp/fft512.ts:12-19`.
pub fn sqrt_hann_window_512() -> [f32; 512] {
    let mut win = [0.0_f32; 512];
    for (i, slot) in win.iter_mut().enumerate() {
        let hann = 0.5 - 0.5 * ((2.0 * PI * i as f64) / 512.0).cos();
        *slot = hann.max(0.0).sqrt() as f32;
    }
    win
}
