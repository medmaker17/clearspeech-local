//! Pure MIT framing/state wrapper for StemgenRT Vocals (44.1 kHz, 128-sample sub-hops).
//!
//! No model weights are embedded or distributed in this crate; callers must load
//! user-supplied `stemgen_rt_vocals.onnx` weights only after explicit NC consent.

use crate::sanitize::{sanitize_f32, sanitize_slice};
use crate::NeuralSession;

const HOP_SIZE: usize = 128;
const HIST_LEN: usize = 2 * 896;
const LOCAL_LEN: usize = 2 * 20 * 96;
const GLOBAL_LEN: usize = 2 * 192;
const TAIL_LEN: usize = 2 * 128;

/// Zero-allocation StemgenRT Vocals framing and recurrent state manager.
pub struct StemgenDsp {
    hist_a: Box<[f32]>,
    hist_b: Box<[f32]>,
    local_a: Box<[f32]>,
    local_b: Box<[f32]>,
    global_a: Box<[f32]>,
    global_b: Box<[f32]>,
    tail_a: Box<[f32]>,
    tail_b: Box<[f32]>,
    use_b: bool,
    is_first_hop: bool,
    audio_chunk: [f32; 2 * HOP_SIZE],
    vocals_out: [f32; 2 * HOP_SIZE],
}

impl Default for StemgenDsp {
    fn default() -> Self {
        Self::new()
    }
}

impl StemgenDsp {
    /// Allocates all 4 recurrent state ping-pong buffers for StemgenRT Vocals.
    pub fn new() -> Self {
        Self {
            hist_a: vec![0.0_f32; HIST_LEN].into_boxed_slice(),
            hist_b: vec![0.0_f32; HIST_LEN].into_boxed_slice(),
            local_a: vec![0.0_f32; LOCAL_LEN].into_boxed_slice(),
            local_b: vec![0.0_f32; LOCAL_LEN].into_boxed_slice(),
            global_a: vec![0.0_f32; GLOBAL_LEN].into_boxed_slice(),
            global_b: vec![0.0_f32; GLOBAL_LEN].into_boxed_slice(),
            tail_a: vec![0.0_f32; TAIL_LEN].into_boxed_slice(),
            tail_b: vec![0.0_f32; TAIL_LEN].into_boxed_slice(),
            use_b: false,
            is_first_hop: true,
            audio_chunk: [0.0; 2 * HOP_SIZE],
            vocals_out: [0.0; 2 * HOP_SIZE],
        }
    }

    /// Resets all recurrent states and marks the next 128-sample sub-hop as preroll.
    pub fn reset(&mut self) {
        self.hist_a.fill(0.0);
        self.hist_b.fill(0.0);
        self.local_a.fill(0.0);
        self.local_b.fill(0.0);
        self.global_a.fill(0.0);
        self.global_b.fill(0.0);
        self.tail_a.fill(0.0);
        self.tail_b.fill(0.0);
        self.use_b = false;
        self.is_first_hop = true;
    }

    /// Processes a stereo block whose length is a multiple of `128` samples @ 44.1 kHz.
    pub fn process_hop<S: NeuralSession>(
        &mut self,
        session: &mut S,
        in_l: &[f32],
        in_r: &[f32],
        out_l: &mut [f32],
        out_r: &mut [f32],
    ) -> Result<(), S::Error> {
        let total = in_l.len().min(in_r.len()).min(out_l.len()).min(out_r.len());
        let sub_hops = total / HOP_SIZE;
        for k in 0..sub_hops {
            let off = k * HOP_SIZE;
            for i in 0..HOP_SIZE {
                self.audio_chunk[i] = sanitize_f32(in_l[off + i]);
                self.audio_chunk[HOP_SIZE + i] = sanitize_f32(in_r[off + i]);
            }

            {
                let (h_in, h_out, l_in, l_out, g_in, g_out, t_in, t_out) = if self.use_b {
                    (
                        &self.hist_b[..],
                        &mut self.hist_a[..],
                        &self.local_b[..],
                        &mut self.local_a[..],
                        &self.global_b[..],
                        &mut self.global_a[..],
                        &self.tail_b[..],
                        &mut self.tail_a[..],
                    )
                } else {
                    (
                        &self.hist_a[..],
                        &mut self.hist_b[..],
                        &self.local_a[..],
                        &mut self.local_b[..],
                        &self.global_a[..],
                        &mut self.global_b[..],
                        &self.tail_a[..],
                        &mut self.tail_b[..],
                    )
                };
                let inputs: [&[f32]; 5] = [&self.audio_chunk, h_in, l_in, g_in, t_in];
                let mut outputs: [&mut [f32]; 5] =
                    [&mut self.vocals_out, h_out, l_out, g_out, t_out];
                session.run(&inputs, &mut outputs)?;
            }
            self.use_b = !self.use_b;

            let (ha, la, ga, ta) = if self.use_b {
                (
                    &mut self.hist_b,
                    &mut self.local_b,
                    &mut self.global_b,
                    &mut self.tail_b,
                )
            } else {
                (
                    &mut self.hist_a,
                    &mut self.local_a,
                    &mut self.global_a,
                    &mut self.tail_a,
                )
            };
            let bad = sanitize_slice(&mut self.vocals_out)
                | sanitize_slice(ha)
                | sanitize_slice(la)
                | sanitize_slice(ga)
                | sanitize_slice(ta);
            if bad {
                self.reset();
                out_l[off..off + HOP_SIZE].fill(0.0);
                out_r[off..off + HOP_SIZE].fill(0.0);
                continue;
            }

            if self.is_first_hop {
                self.is_first_hop = false;
                out_l[off..off + HOP_SIZE].fill(0.0);
                out_r[off..off + HOP_SIZE].fill(0.0);
            } else {
                out_l[off..off + HOP_SIZE].copy_from_slice(&self.vocals_out[..HOP_SIZE]);
                out_r[off..off + HOP_SIZE].copy_from_slice(&self.vocals_out[HOP_SIZE..]);
            }
        }
        Ok(())
    }
}
