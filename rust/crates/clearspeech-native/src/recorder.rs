//! Real-time non-blocking stereo WAV recorder.
//!
//! The audio thread only calls [`LiveWavRecorder::try_push_samples`], which
//! uses `try_lock()` into a pre-allocated ring buffer with zero disk I/O and
//! zero heap allocations. A background writer thread flushes 48 kHz Float32 WAV
//! frames to disk every ~80 ms and patches the RIFF/data sizes on `stop()`.

use std::fs::File;
use std::io::{BufWriter, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

const RING_CAPACITY_SAMPLES: usize = 48_000 * 4; // 4 seconds per channel safety buffer
const SAMPLE_RATE: u32 = 48_000;

struct RecorderRing {
    buf_l: Box<[f32]>,
    buf_r: Box<[f32]>,
    read_pos: usize,
    write_pos: usize,
    len: usize,
}

impl RecorderRing {
    fn new(cap: usize) -> Self {
        Self {
            buf_l: vec![0.0_f32; cap].into_boxed_slice(),
            buf_r: vec![0.0_f32; cap].into_boxed_slice(),
            read_pos: 0,
            write_pos: 0,
            len: 0,
        }
    }

    fn push(&mut self, l: &[f32], r: &[f32]) {
        let cap = self.buf_l.len();
        let n = l.len().min(r.len());
        for i in 0..n {
            if self.len == cap {
                self.read_pos = (self.read_pos + 1) % cap;
                self.len -= 1;
            }
            self.buf_l[self.write_pos] = l[i];
            self.buf_r[self.write_pos] = r[i];
            self.write_pos = (self.write_pos + 1) % cap;
            self.len += 1;
        }
    }

    fn pop_interleaved(&mut self, out: &mut Vec<f32>) -> usize {
        out.clear();
        let n = self.len;
        if n == 0 {
            return 0;
        }
        let cap = self.buf_l.len();
        out.reserve(n * 2);
        for _ in 0..n {
            out.push(self.buf_l[self.read_pos]);
            out.push(self.buf_r[self.read_pos]);
            self.read_pos = (self.read_pos + 1) % cap;
        }
        self.len = 0;
        n
    }
}

/// Active live WAV recording session.
pub struct LiveWavRecorder {
    path: PathBuf,
    ring: Arc<Mutex<RecorderRing>>,
    stop_flag: Arc<AtomicBool>,
    frames_written: Arc<AtomicU64>,
    writer_handle: Mutex<Option<JoinHandle<Result<(), String>>>>,
}

impl std::fmt::Debug for LiveWavRecorder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LiveWavRecorder")
            .field("path", &self.path)
            .finish()
    }
}

impl LiveWavRecorder {
    /// Starts recording 48 kHz Float32 stereo WAV into `path`.
    pub fn start(path: PathBuf) -> Result<Arc<Self>, String> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("failed to create recording dir: {e}"))?;
            }
        }
        let mut file = File::create(&path)
            .map_err(|e| format!("failed to create recording '{}': {e}", path.display()))?;
        write_wav_f32_header(&mut file, SAMPLE_RATE, 0)?;

        let ring = Arc::new(Mutex::new(RecorderRing::new(RING_CAPACITY_SAMPLES)));
        let stop_flag = Arc::new(AtomicBool::new(false));
        let frames_written = Arc::new(AtomicU64::new(0));

        let ring_w = Arc::clone(&ring);
        let stop_w = Arc::clone(&stop_flag);
        let frames_w = Arc::clone(&frames_written);

        let handle = thread::spawn(move || -> Result<(), String> {
            let mut bw = BufWriter::with_capacity(65_536, file);
            let mut scratch = Vec::<f32>::with_capacity(8192);
            let mut byte_buf = Vec::<u8>::with_capacity(32_768);

            loop {
                let drained = if let Ok(mut guard) = ring_w.lock() {
                    guard.pop_interleaved(&mut scratch)
                } else {
                    0
                };

                if drained > 0 {
                    byte_buf.clear();
                    for &s in &scratch {
                        let clamped = if s.is_finite() {
                            s.clamp(-1.0, 1.0)
                        } else {
                            0.0
                        };
                        byte_buf.extend_from_slice(&clamped.to_le_bytes());
                    }
                    bw.write_all(&byte_buf)
                        .map_err(|e| format!("recording write failed: {e}"))?;
                    frames_w.fetch_add(drained as u64, Ordering::Relaxed);
                } else if stop_w.load(Ordering::Relaxed) {
                    break;
                } else {
                    thread::sleep(Duration::from_millis(60));
                }
            }

            bw.flush()
                .map_err(|e| format!("recording flush failed: {e}"))?;
            let mut inner = bw
                .into_inner()
                .map_err(|e| format!("recording finalize failed: {e}"))?;
            let total_frames = frames_w.load(Ordering::Relaxed);
            inner
                .seek(SeekFrom::Start(0))
                .map_err(|e| format!("recording seek failed: {e}"))?;
            write_wav_f32_header(&mut inner, SAMPLE_RATE, total_frames)?;
            inner
                .flush()
                .map_err(|e| format!("recording header flush failed: {e}"))?;
            Ok(())
        });

        Ok(Arc::new(Self {
            path,
            ring,
            stop_flag,
            frames_written,
            writer_handle: Mutex::new(Some(handle)),
        }))
    }

    /// Non-blocking sample push called from the real-time audio thread.
    pub fn try_push_samples(&self, l: &[f32], r: &[f32]) {
        if self.stop_flag.load(Ordering::Relaxed) {
            return;
        }
        if let Ok(mut guard) = self.ring.try_lock() {
            guard.push(l, r);
        }
    }

    /// Current recorded duration in seconds.
    pub fn duration_secs(&self) -> f64 {
        self.frames_written.load(Ordering::Relaxed) as f64 / f64::from(SAMPLE_RATE)
    }

    /// Stops recording, finalizes the WAV header, and returns `(path, duration_secs)`.
    pub fn stop(&self) -> Result<(PathBuf, f64), String> {
        self.stop_flag.store(true, Ordering::Relaxed);
        if let Ok(mut slot) = self.writer_handle.lock() {
            if let Some(handle) = slot.take() {
                let res = handle
                    .join()
                    .map_err(|_| "recording writer thread panicked".to_string())?;
                res?;
            }
        }
        Ok((self.path.clone(), self.duration_secs()))
    }
}

fn write_wav_f32_header<W: Write>(w: &mut W, sample_rate: u32, frames: u64) -> Result<(), String> {
    let data_bytes = u32::try_from(frames.saturating_mul(8)).unwrap_or(u32::MAX - 36);
    let riff_size = 36_u32.saturating_add(data_bytes);
    let byte_rate = sample_rate * 8;

    let mut hdr = [0_u8; 44];
    hdr[0..4].copy_from_slice(b"RIFF");
    hdr[4..8].copy_from_slice(&riff_size.to_le_bytes());
    hdr[8..12].copy_from_slice(b"WAVE");
    hdr[12..16].copy_from_slice(b"fmt ");
    hdr[16..20].copy_from_slice(&16_u32.to_le_bytes());
    hdr[20..22].copy_from_slice(&3_u16.to_le_bytes()); // IEEE Float32
    hdr[22..24].copy_from_slice(&2_u16.to_le_bytes());
    hdr[24..28].copy_from_slice(&sample_rate.to_le_bytes());
    hdr[28..32].copy_from_slice(&byte_rate.to_le_bytes());
    hdr[32..34].copy_from_slice(&8_u16.to_le_bytes());
    hdr[34..36].copy_from_slice(&32_u16.to_le_bytes());
    hdr[36..40].copy_from_slice(b"data");
    hdr[40..44].copy_from_slice(&data_bytes.to_le_bytes());

    w.write_all(&hdr)
        .map_err(|e| format!("failed to write WAV header: {e}"))
}

/// Default recording output path in user's home/desktop/music folder.
pub fn default_recording_path() -> PathBuf {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let base = dirs_music_or_home();
    base.join(format!("ClearSpeech_{ts}.wav"))
}

fn dirs_music_or_home() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Some(up) = std::env::var_os("USERPROFILE") {
            let p = PathBuf::from(up);
            let music = p.join("Music");
            if music.is_dir() {
                return music;
            }
            return p;
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Some(home) = std::env::var_os("HOME") {
            let p = PathBuf::from(home);
            let music = p.join("Music");
            if music.is_dir() {
                return music;
            }
            return p;
        }
    }
    PathBuf::from(".")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_wav_recorder_writes_valid_float32_wav_header() {
        let tmp = std::env::temp_dir().join(format!(
            "cs_rec_test_{}.wav",
            std::process::id()
        ));
        let rec_res = LiveWavRecorder::start(tmp.clone());
        assert!(rec_res.is_ok());
        if let Ok(rec) = rec_res {
            let l = [0.25_f32; 480];
            let r = [-0.25_f32; 480];
            std::thread::sleep(Duration::from_millis(15));
            for _ in 0..10 {
                rec.try_push_samples(&l, &r);
            }
            std::thread::sleep(Duration::from_millis(100));
            let stop_res = rec.stop();
            assert!(stop_res.is_ok());
            if let Ok((out_path, dur)) = stop_res {
                assert_eq!(out_path, tmp);
                assert!(dur >= 0.05);
            }
            let bytes_res = std::fs::read(&tmp);
            assert!(bytes_res.is_ok());
            if let Ok(bytes) = bytes_res {
                assert_eq!(&bytes[0..4], b"RIFF");
                assert_eq!(&bytes[8..12], b"WAVE");
                assert_eq!(bytes.len(), 44 + 4800 * 8);
            }
        }
        let _ = std::fs::remove_file(&tmp);
    }
}
