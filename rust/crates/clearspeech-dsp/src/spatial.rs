//! Mid/side evidence for the DPDFNet post-filter, mirrored in src/dsp/spatial.ts.

use crate::fft960::FREQ_BINS_960;

const END: usize = 180; // 9 kHz at 50 Hz per bin

/// One frame of shared stereo evidence. The original L/R spectra remain independent.
pub struct SpatialGuide {
    confidence: f64,
    center: [f64; END],
}

impl Default for SpatialGuide {
    fn default() -> Self {
        Self {
            confidence: 0.0,
            center: [0.0; END],
        }
    }
}

impl SpatialGuide {
    /// Analyzes aligned, interleaved real/imaginary spectra before either ring advances.
    pub fn analyze(&mut self, left: &[f32], right: &[f32]) {
        self.confidence = 0.0;
        if left.len() < END * 2 || right.len() < END * 2 {
            return;
        }
        let mut mid_sum = 0.0;
        let mut side_sum = 0.0;
        let mut balance = 0.0;
        for k in 3..END {
            let lr = left[2 * k] as f64;
            let li = left[2 * k + 1] as f64;
            let rr = right[2 * k] as f64;
            let ri = right[2 * k + 1] as f64;
            // The common 1/4 power factor cancels in every ratio.
            let mid = (lr + rr) * (lr + rr) + (li + ri) * (li + ri);
            let side = (lr - rr) * (lr - rr) + (li - ri) * (li - ri);
            mid_sum += mid;
            side_sum += side;
            balance += lr * lr + li * li - rr * rr - ri * ri;
            // A high threshold reserves reconstruction for tightly centered bins.
            self.center[k] = mid / (mid + 200.0 * side + 1e-12);
        }
        let total = mid_sum + side_sum + 1e-12;
        if !total.is_finite() {
            return;
        }
        let width = side_sum / total;
        let imbalance = 2.0 * balance / total;
        // Normalized correlation rejects a mono voice panned by unequal channel gains.
        // Very wide, anti-phase or one-sided scenes have no reliable center either.
        let corr = (1.0 - 2.0 * width) / (1.0 - imbalance * imbalance).max(1e-12).sqrt();
        self.confidence = ((1.0 - corr - 0.002) / 0.012).clamp(0.0, 1.0)
            * ((0.24 - width) / 0.14).clamp(0.0, 1.0)
            * ((0.65 - imbalance.abs()) / 0.40).clamp(0.0, 1.0);
    }

    /// Reliability of the spatial cues in this frame, in [0, 1].
    pub fn confidence(&self) -> f64 {
        self.confidence
    }

    /// Refines one channel after speech-aware filtering and before overlap-add.
    /// Power and gain describe the neural estimate before any post-filtering.
    pub fn refine(
        &self,
        delayed: &[f32; FREQ_BINS_960 * 2],
        filtered: &mut [f32; FREQ_BINS_960 * 2],
        power: &[f64; FREQ_BINS_960],
        gain: &[f64; FREQ_BINS_960],
        speech: f64,
        frame_gate: f64,
    ) {
        if self.confidence <= 0.0 || frame_gate <= 0.0 {
            return;
        }
        // An isolated narrow tone at 800–4000 Hz with no lower voice harmonics
        // can fool the speech detector. Leave broadband consonants alone.
        let low = power[3..16].iter().sum::<f64>();
        let high = power[16..80].iter().sum::<f64>() + 1e-12;
        let peak = power[16..80].iter().copied().fold(0.0_f64, f64::max);
        let body = ((low / high - 0.20) / 0.80).clamp(0.0, 1.0);
        let tonal = ((peak / high - 0.23) / 0.22).clamp(0.0, 1.0)
            * ((0.42 - low / high) / 0.25).clamp(0.0, 1.0);
        let cut = 0.80 * tonal * frame_gate * self.confidence;
        let support = self.confidence * speech * frame_gate * body;
        for k in 3..END {
            let evidence = self.center[k] * support;
            let mut scale = 1.0 + 0.25 * evidence * (1.0 - gain[k]);
            if (16..80).contains(&k) {
                scale *= 1.0 - cut * (power[k] / (peak * 0.15 + 1e-12)).min(1.0);
            }
            // Never reintroduce rejected bins or dry bass. Blend both complex
            // components with the same coefficient to preserve phase continuity.
            let repair = if k >= 5 {
                0.55 * evidence * (gain[k] / 0.25).min(1.0)
            } else {
                0.0
            };
            for i in [2 * k, 2 * k + 1] {
                let wet = filtered[i] as f64 * scale;
                filtered[i] = (wet + repair * (delayed[i] as f64 - wet)) as f32;
            }
        }
    }
}
