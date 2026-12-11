//! Stateful dual-mono deduplication tracker matching `src/dsp/dual-mono.ts`.

/// Decision returned by [`DualMonoTracker::step`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DualMonoDecision {
    /// `false` if the right channel can copy the left channel's output.
    pub run_right: bool,
    /// `true` when transitioning from deduplicated mono to stereo so the caller
    /// must clone the left channel's state into the right channel before running right.
    pub sync_right_from_left: bool,
}

/// Tracks stereo divergence and mono re-convergence with hysteresis.
#[derive(Debug, Clone)]
pub struct DualMonoTracker {
    diverged: bool,
    mono_samples_run: usize,
    rejoin_threshold_samples: usize,
}

impl DualMonoTracker {
    /// Creates a new tracker for `sample_rate` with `rejoin_seconds` mono hysteresis.
    pub fn new(sample_rate: u32, rejoin_seconds: f64) -> Self {
        Self {
            diverged: false,
            mono_samples_run: 0,
            rejoin_threshold_samples: (sample_rate as f64 * rejoin_seconds).round().max(1.0)
                as usize,
        }
    }

    /// Resets the tracker to initial deduplicated mono state.
    pub fn reset(&mut self) {
        self.diverged = false;
        self.mono_samples_run = 0;
    }

    /// Returns `true` when stereo channels have diverged and both are processed independently.
    #[inline]
    pub fn is_diverged(&self) -> bool {
        self.diverged
    }

    /// Returns `true` if every sample pair `(l, r)` differs by at most `eps`.
    pub fn is_hop_mono(left: &[f32], right: &[f32], eps: f32) -> bool {
        if left.len() != right.len() {
            return false;
        }
        for (&l, &r) in left.iter().zip(right.iter()) {
            if (l - r).abs() > eps {
                return false;
            }
        }
        true
    }

    /// Evaluates one stereo hop and returns whether to run the right channel and/or sync state.
    pub fn step(&mut self, left: &[f32], right: &[f32]) -> DualMonoDecision {
        let mono = Self::is_hop_mono(left, right, 1e-6);
        if !self.diverged {
            if mono {
                return DualMonoDecision {
                    run_right: false,
                    sync_right_from_left: false,
                };
            }
            self.diverged = true;
            self.mono_samples_run = 0;
            return DualMonoDecision {
                run_right: true,
                sync_right_from_left: true,
            };
        }

        if mono {
            self.mono_samples_run = self.mono_samples_run.saturating_add(left.len());
            if self.mono_samples_run >= self.rejoin_threshold_samples {
                self.diverged = false;
                self.mono_samples_run = 0;
                return DualMonoDecision {
                    run_right: false,
                    sync_right_from_left: false,
                };
            }
        } else {
            self.mono_samples_run = 0;
        }

        DualMonoDecision {
            run_right: true,
            sync_right_from_left: false,
        }
    }
}
