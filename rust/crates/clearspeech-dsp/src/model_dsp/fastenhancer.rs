//! FastEnhancer-S / T / M (48 kHz) DSP framing wrapper matching
//! `src/worker/engines/fastenhancer-engine.ts`.

use crate::dual_mono::DualMonoTracker;
use crate::sanitize::{sanitize_f32, sanitize_slice};
use crate::{ModelId, NeuralSession};

const MAX_CACHES: usize = 6;

const FE_S_SIZES: &[usize] = &[512, 512, 48 * 48, 48 * 48, 48 * 48];
const FE_T_SIZES: &[usize] = &[512, 512, 24 * 20, 24 * 20];
const FE_M_SIZES: &[usize] = &[704, 704, 72 * 72, 72 * 72, 72 * 72, 72 * 72];

#[derive(Debug, Clone)]
struct FastEnhancerChannel {
    caches_a: Vec<Box<[f32]>>,
    caches_b: Vec<Box<[f32]>>,
    use_b: bool,
}

impl FastEnhancerChannel {
    fn new(sizes: &[usize]) -> Self {
        let caches_a = sizes
            .iter()
            .map(|&sz| vec![0.0_f32; sz].into_boxed_slice())
            .collect();
        let caches_b = sizes
            .iter()
            .map(|&sz| vec![0.0_f32; sz].into_boxed_slice())
            .collect();
        Self {
            caches_a,
            caches_b,
            use_b: false,
        }
    }

    fn reset(&mut self) {
        for b in &mut self.caches_a {
            b.fill(0.0);
        }
        for b in &mut self.caches_b {
            b.fill(0.0);
        }
        self.use_b = false;
    }

    fn copy_from(&mut self, other: &Self) {
        let src = if other.use_b {
            &other.caches_b
        } else {
            &other.caches_a
        };
        for (dst, s) in self.caches_a.iter_mut().zip(src.iter()) {
            dst.copy_from_slice(s);
        }
        self.use_b = false;
    }
}

/// Zero-allocation FastEnhancer-S / T / M streaming DSP wrapper.
pub struct FastEnhancerDsp {
    model_id: ModelId,
    hop_size: usize,
    num_caches: usize,
    ch_l: FastEnhancerChannel,
    ch_r: FastEnhancerChannel,
    dual_mono: DualMonoTracker,
    in_scratch: Box<[f32]>,
}

impl FastEnhancerDsp {
    /// Creates a new FastEnhancer DSP wrapper for `FastEnhancerS`, `FastEnhancerT`, or `FastEnhancerM`.
    pub fn new(variant: ModelId) -> Result<Self, &'static str> {
        let (hop_size, sizes) = match variant {
            ModelId::FastEnhancerS => (512, FE_S_SIZES),
            ModelId::FastEnhancerT => (512, FE_T_SIZES),
            ModelId::FastEnhancerM => (320, FE_M_SIZES),
            _ => return Err("invalid FastEnhancer variant"),
        };
        Ok(Self {
            model_id: variant,
            hop_size,
            num_caches: sizes.len(),
            ch_l: FastEnhancerChannel::new(sizes),
            ch_r: FastEnhancerChannel::new(sizes),
            dual_mono: DualMonoTracker::new(48_000, 2.5),
            in_scratch: vec![0.0_f32; hop_size].into_boxed_slice(),
        })
    }

    /// Returns the model variant identifier.
    pub fn model_id(&self) -> ModelId {
        self.model_id
    }

    /// Returns `true` when dual-mono deduplication is active.
    pub fn is_dual_mono_active(&self) -> bool {
        !self.dual_mono.is_diverged()
    }

    /// Returns the hop size in samples (`512` for S/T, `320` for M).
    pub fn hop_size(&self) -> usize {
        self.hop_size
    }

    /// Resets both channel caches and the dual-mono tracker.
    pub fn reset(&mut self) {
        self.ch_l.reset();
        self.ch_r.reset();
        self.dual_mono.reset();
    }

    /// Processes one stereo hop (`512` or `320` samples @ 48 kHz).
    ///
    /// Returns `Ok(true)` if dual-mono deduplication was active for this hop.
    pub fn process_hop<S: NeuralSession>(
        &mut self,
        session: &mut S,
        in_l: &[f32],
        in_r: &[f32],
        out_l: &mut [f32],
        out_r: &mut [f32],
    ) -> Result<bool, S::Error> {
        let hop = self.hop_size;
        if in_l.len() < hop || in_r.len() < hop || out_l.len() < hop || out_r.len() < hop {
            return Ok(false);
        }

        let decision = self.dual_mono.step(&in_l[..hop], &in_r[..hop]);
        if decision.sync_right_from_left {
            self.ch_r.copy_from(&self.ch_l);
        }

        run_fe_channel(
            session,
            self.num_caches,
            &mut self.in_scratch,
            &mut self.ch_l,
            &in_l[..hop],
            &mut out_l[..hop],
        )?;

        if decision.run_right {
            run_fe_channel(
                session,
                self.num_caches,
                &mut self.in_scratch,
                &mut self.ch_r,
                &in_r[..hop],
                &mut out_r[..hop],
            )?;
        } else {
            out_r[..hop].copy_from_slice(&out_l[..hop]);
        }

        Ok(!decision.run_right)
    }
}

fn run_fe_channel<S: NeuralSession>(
    session: &mut S,
    num_caches: usize,
    in_scratch: &mut [f32],
    ch: &mut FastEnhancerChannel,
    hop_in: &[f32],
    hop_out: &mut [f32],
) -> Result<(), S::Error> {
    for (dst, &src) in in_scratch.iter_mut().zip(hop_in.iter()) {
        *dst = sanitize_f32(src);
    }

    let (in_caches, out_caches) = if ch.use_b {
        (&ch.caches_b, &mut ch.caches_a)
    } else {
        (&ch.caches_a, &mut ch.caches_b)
    };

    let empty_in: &[f32] = &[];
    let mut inputs: [&[f32]; 1 + MAX_CACHES] = [empty_in; 1 + MAX_CACHES];
    inputs[0] = in_scratch;
    for i in 0..num_caches {
        inputs[1 + i] = &in_caches[i];
    }

    let mut out_iter = out_caches.iter_mut();
    let mut c0: &mut [f32] = &mut [];
    let mut c1: &mut [f32] = &mut [];
    let mut c2: &mut [f32] = &mut [];
    let mut c3: &mut [f32] = &mut [];
    let mut c4: &mut [f32] = &mut [];
    let mut c5: &mut [f32] = &mut [];
    if let Some(s) = out_iter.next() {
        c0 = s;
    }
    if let Some(s) = out_iter.next() {
        c1 = s;
    }
    if let Some(s) = out_iter.next() {
        c2 = s;
    }
    if let Some(s) = out_iter.next() {
        c3 = s;
    }
    if let Some(s) = out_iter.next() {
        c4 = s;
    }
    if let Some(s) = out_iter.next() {
        c5 = s;
    }

    let mut outputs: [&mut [f32]; 1 + MAX_CACHES] = [hop_out, c0, c1, c2, c3, c4, c5];
    session.run(&inputs[..1 + num_caches], &mut outputs[..1 + num_caches])?;
    ch.use_b = !ch.use_b;

    let mut bad = sanitize_slice(outputs[0]);
    for c in outputs[1..1 + num_caches].iter_mut() {
        if sanitize_slice(c) {
            bad = true;
        }
    }
    if bad {
        hop_out.fill(0.0);
        ch.reset();
    }
    Ok(())
}
