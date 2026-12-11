//! NaN, infinity, and IEEE-754 subnormal hygiene helpers for real-time audio.

/// Maps `NaN`, `±Inf`, and IEEE-754 subnormal `f32` values (as well as `±0.0`) to `+0.0`.
#[inline]
pub fn sanitize_f32(x: f32) -> f32 {
    if !x.is_finite() || (x.to_bits() & 0x7f80_0000) == 0 {
        0.0
    } else {
        x
    }
}

/// Sanitizes every sample in `buf` in place.
///
/// Returns `true` if any sample was non-finite (`NaN` or `±Inf`).
#[inline]
pub fn sanitize_slice(buf: &mut [f32]) -> bool {
    let mut had_non_finite = false;
    for x in buf.iter_mut() {
        if !x.is_finite() {
            had_non_finite = true;
            *x = 0.0;
        } else if (x.to_bits() & 0x7f80_0000) == 0 {
            *x = 0.0;
        }
    }
    had_non_finite
}

/// Flushes IEEE-754 subnormal, `NaN`, and `±Inf` `f64` values to `+0.0`.
#[inline]
pub fn flush_denormal_f64(x: f64) -> f64 {
    if !x.is_finite() || (x.to_bits() & 0x7ff0_0000_0000_0000) == 0 {
        0.0
    } else {
        x
    }
}
