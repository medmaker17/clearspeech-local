//! Minimal WAV reader (PCM16 + IEEE Float32, skipping unknown RIFF chunks)
//! and writer (IEEE Float32 stereo).

use std::fs;
use std::path::Path;

/// Decoded stereo audio buffer from a WAV file.
#[derive(Debug, Clone)]
pub struct StereoWav {
    /// Sample rate in Hz.
    pub sample_rate: u32,
    /// Left channel samples in `[-1, 1]` (nominal).
    pub left: Vec<f32>,
    /// Right channel samples in `[-1, 1]` (nominal).
    pub right: Vec<f32>,
}

fn read_u16_le(bytes: &[u8], offset: usize) -> Result<u16, String> {
    let slice = bytes
        .get(offset..offset + 2)
        .ok_or_else(|| "unexpected EOF reading u16".to_string())?;
    Ok(u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_u32_le(bytes: &[u8], offset: usize) -> Result<u32, String> {
    let slice = bytes
        .get(offset..offset + 4)
        .ok_or_else(|| "unexpected EOF reading u32".to_string())?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

/// Reads a WAV file supporting PCM16 (format 1) and IEEE Float32 (format 3)
/// as well as `WAVE_FORMAT_EXTENSIBLE` (0xFFFE) wrapping format 1 or 3.
///
/// Unknown RIFF chunks (`LIST`, `fact`, `JUNK`, etc.) are skipped cleanly.
/// Mono inputs are duplicated to stereo.
pub fn read_stereo_wav(path: &Path) -> Result<StereoWav, String> {
    let data =
        fs::read(path).map_err(|e| format!("failed to read WAV '{}': {e}", path.display()))?;
    parse_stereo_wav(&data)
}

/// Parses WAV bytes into [`StereoWav`].
pub fn parse_stereo_wav(data: &[u8]) -> Result<StereoWav, String> {
    if data.len() < 12 {
        return Err("WAV file too short".to_string());
    }
    if &data[0..4] != b"RIFF" || &data[8..12] != b"WAVE" {
        return Err("not a RIFF/WAVE file".to_string());
    }

    let mut pos: usize = 12;
    let mut fmt_found = false;
    let mut audio_format: u16 = 0;
    let mut channels: u16 = 0;
    let mut sample_rate: u32 = 0;
    let mut bits_per_sample: u16 = 0;
    let mut data_slice: Option<&[u8]> = None;

    while pos + 8 <= data.len() {
        let chunk_id = &data[pos..pos + 4];
        let chunk_size = read_u32_le(data, pos + 4)? as usize;
        let payload_start = pos + 8;
        let payload_end = payload_start
            .checked_add(chunk_size)
            .ok_or_else(|| "WAV chunk size overflow".to_string())?;
        if payload_end > data.len() {
            return Err("WAV chunk extends past EOF".to_string());
        }
        let payload = &data[payload_start..payload_end];

        if chunk_id == b"fmt " {
            if payload.len() < 16 {
                return Err("WAV fmt chunk too short".to_string());
            }
            let raw_format = read_u16_le(payload, 0)?;
            channels = read_u16_le(payload, 2)?;
            sample_rate = read_u32_le(payload, 4)?;
            bits_per_sample = read_u16_le(payload, 14)?;
            audio_format = if raw_format == 0xFFFE {
                if payload.len() < 40 {
                    return Err("WAV extensible fmt chunk too short".to_string());
                }
                read_u16_le(payload, 24)?
            } else {
                raw_format
            };
            fmt_found = true;
        } else if chunk_id == b"data" {
            data_slice = Some(payload);
        }

        // RIFF chunks are padded to an even byte boundary.
        let padded = chunk_size.saturating_add(chunk_size & 1);
        pos = payload_start.saturating_add(padded);
    }

    if !fmt_found {
        return Err("missing WAV fmt chunk".to_string());
    }
    let raw_samples = data_slice.ok_or_else(|| "missing WAV data chunk".to_string())?;
    if channels != 1 && channels != 2 {
        return Err(format!("unsupported WAV channel count: {channels}"));
    }
    if sample_rate == 0 {
        return Err("invalid WAV sample rate: 0".to_string());
    }

    let bytes_per_sample = match (audio_format, bits_per_sample) {
        (1, 16) => 2usize,
        (3, 32) => 4usize,
        _ => {
            return Err(format!(
                "unsupported WAV format={audio_format} bits={bits_per_sample} (supported: PCM16, Float32)"
            ))
        }
    };

    let frame_bytes = bytes_per_sample * channels as usize;
    let frame_count = raw_samples.len() / frame_bytes;
    let mut left = Vec::with_capacity(frame_count);
    let mut right = Vec::with_capacity(frame_count);

    for frame_idx in 0..frame_count {
        let base = frame_idx * frame_bytes;
        let l = decode_sample(raw_samples, base, audio_format)?;
        let r = if channels == 2 {
            decode_sample(raw_samples, base + bytes_per_sample, audio_format)?
        } else {
            l
        };
        left.push(l);
        right.push(r);
    }

    Ok(StereoWav {
        sample_rate,
        left,
        right,
    })
}

fn decode_sample(bytes: &[u8], offset: usize, audio_format: u16) -> Result<f32, String> {
    match audio_format {
        1 => {
            let s = bytes
                .get(offset..offset + 2)
                .ok_or_else(|| "unexpected EOF in PCM16 data".to_string())?;
            let val = i16::from_le_bytes([s[0], s[1]]);
            Ok(val as f32 / 32768.0)
        }
        3 => {
            let s = bytes
                .get(offset..offset + 4)
                .ok_or_else(|| "unexpected EOF in Float32 data".to_string())?;
            let val = f32::from_le_bytes([s[0], s[1], s[2], s[3]]);
            Ok(if val.is_finite() { val } else { 0.0 })
        }
        _ => Err(format!("unsupported WAV format {audio_format}")),
    }
}

/// Writes stereo `f32` audio as IEEE Float32 WAV at `sample_rate` Hz.
pub fn write_stereo_wav_f32(
    path: &Path,
    sample_rate: u32,
    left: &[f32],
    right: &[f32],
) -> Result<(), String> {
    let n = left.len().min(right.len());
    let data_bytes = n
        .checked_mul(8)
        .ok_or_else(|| "WAV output size overflow".to_string())?;
    let data_u32 =
        u32::try_from(data_bytes).map_err(|_| "WAV output exceeds 4 GiB RIFF limit".to_string())?;
    let riff_size = data_u32
        .checked_add(36)
        .ok_or_else(|| "WAV RIFF size overflow".to_string())?;

    let mut out = Vec::with_capacity(44 + data_bytes);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&riff_size.to_le_bytes());
    out.extend_from_slice(b"WAVE");

    // fmt chunk (IEEE Float32, 2 channels)
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16_u32.to_le_bytes());
    out.extend_from_slice(&3_u16.to_le_bytes()); // WAVE_FORMAT_IEEE_FLOAT
    out.extend_from_slice(&2_u16.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&(sample_rate * 8).to_le_bytes());
    out.extend_from_slice(&8_u16.to_le_bytes());
    out.extend_from_slice(&32_u16.to_le_bytes());

    // data chunk
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_u32.to_le_bytes());
    for i in 0..n {
        let l = if left[i].is_finite() { left[i] } else { 0.0 };
        let r = if right[i].is_finite() { right[i] } else { 0.0 };
        out.extend_from_slice(&l.to_le_bytes());
        out.extend_from_slice(&r.to_le_bytes());
    }

    fs::write(path, out).map_err(|e| format!("failed to write WAV '{}': {e}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_float32_and_skip_unknown_chunks() {
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&0_u32.to_le_bytes());
        wav.extend_from_slice(b"WAVE");

        // JUNK chunk with odd length (3 bytes -> padded to 4)
        wav.extend_from_slice(b"JUNK");
        wav.extend_from_slice(&3_u32.to_le_bytes());
        wav.extend_from_slice(&[1, 2, 3, 0]);

        // fmt chunk (mono float32 48kHz)
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&16_u32.to_le_bytes());
        wav.extend_from_slice(&3_u16.to_le_bytes());
        wav.extend_from_slice(&1_u16.to_le_bytes());
        wav.extend_from_slice(&48_000_u32.to_le_bytes());
        wav.extend_from_slice(&(48_000_u32 * 4).to_le_bytes());
        wav.extend_from_slice(&4_u16.to_le_bytes());
        wav.extend_from_slice(&32_u16.to_le_bytes());

        // fact chunk
        wav.extend_from_slice(b"fact");
        wav.extend_from_slice(&4_u32.to_le_bytes());
        wav.extend_from_slice(&2_u32.to_le_bytes());

        // data chunk
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&8_u32.to_le_bytes());
        wav.extend_from_slice(&0.25_f32.to_le_bytes());
        wav.extend_from_slice(&(-0.5_f32).to_le_bytes());

        let parsed = parse_stereo_wav(&wav);
        assert!(parsed.is_ok());
        if let Ok(s) = parsed {
            assert_eq!(s.sample_rate, 48_000);
            assert_eq!(s.left, vec![0.25, -0.5]);
            assert_eq!(s.right, vec![0.25, -0.5]);
        }
    }
}
