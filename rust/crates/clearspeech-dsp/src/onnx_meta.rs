//! Minimal, zero-dependency ONNX `ModelProto` protobuf wire parser to extract
//! `metadata_props` (field 14, repeated `StringStringEntryProto`) directly from
//! `.onnx` bytes matching `src/dsp/onnx-meta.ts`.

use core::fmt;

/// Extracted DPDFNet normalization and state initialization metadata.
#[derive(Debug, Clone, PartialEq)]
pub struct DpdfNetMeta {
    /// Total recurrent/normalization state vector length (`56436` or `90228`).
    pub state_size: usize,
    /// Number of ERB normalization elements (`481`).
    pub erb_norm_state_size: usize,
    /// Number of spectral normalization elements (`96`).
    pub spec_norm_state_size: usize,
    /// Initial ERB normalization state values.
    pub erb_norm_init: Vec<f32>,
    /// Initial spectral normalization state values.
    pub spec_norm_init: Vec<f32>,
}

/// Errors returned while scanning ONNX `ModelProto` metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OnnxMetaError {
    /// Varint exceeded 10 bytes or shifted beyond `u64`.
    InvalidVarint,
    /// Unexpected EOF while reading a varint.
    TruncatedVarint,
    /// Encountered an unsupported protobuf wire type.
    UnsupportedWireType(u8),
    /// Length-delimited `metadata_props` entry extended past EOF.
    TruncatedEntry,
    /// Field payload extended past EOF.
    TruncatedField,
    /// Required DPDFNet metadata keys were missing.
    MetadataMissing,
    /// Required DPDFNet metadata keys failed numeric parsing or length validation.
    MetadataInvalid,
}

impl fmt::Display for OnnxMetaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidVarint => write!(f, "ONNX_META_INVALID_VARINT"),
            Self::TruncatedVarint => write!(f, "ONNX_META_TRUNCATED_VARINT"),
            Self::UnsupportedWireType(w) => write!(f, "ONNX_META_UNSUPPORTED_WIRE_TYPE_{w}"),
            Self::TruncatedEntry => write!(f, "ONNX_META_TRUNCATED_ENTRY"),
            Self::TruncatedField => write!(f, "ONNX_META_TRUNCATED_FIELD"),
            Self::MetadataMissing => write!(f, "DPDFNET_ONNX_METADATA_MISSING"),
            Self::MetadataInvalid => write!(f, "DPDFNET_ONNX_METADATA_INVALID"),
        }
    }
}

impl std::error::Error for OnnxMetaError {}

fn read_varint(bytes: &[u8], offset: usize) -> Result<(u64, usize), OnnxMetaError> {
    let mut result = 0_u64;
    let mut shift = 0_u32;
    let mut pos = offset;
    while pos < bytes.len() {
        let b = bytes[pos];
        pos += 1;
        if shift >= 64 {
            return Err(OnnxMetaError::InvalidVarint);
        }
        let low = (b & 0x7f) as u64;
        result |= low << shift;
        if (b & 0x80) == 0 {
            return Ok((result, pos));
        }
        shift += 7;
        if pos - offset > 10 {
            return Err(OnnxMetaError::InvalidVarint);
        }
    }
    Err(OnnxMetaError::TruncatedVarint)
}

fn skip_field(bytes: &[u8], offset: usize, wire_type: u8) -> Result<usize, OnnxMetaError> {
    match wire_type {
        0 => {
            let (_, next) = read_varint(bytes, offset)?;
            Ok(next)
        }
        1 => offset.checked_add(8).ok_or(OnnxMetaError::TruncatedField),
        2 => {
            let (len_u64, start) = read_varint(bytes, offset)?;
            let len = usize::try_from(len_u64).map_err(|_| OnnxMetaError::TruncatedField)?;
            start.checked_add(len).ok_or(OnnxMetaError::TruncatedField)
        }
        5 => offset.checked_add(4).ok_or(OnnxMetaError::TruncatedField),
        other => Err(OnnxMetaError::UnsupportedWireType(other)),
    }
}

fn decode_string_entry(bytes: &[u8]) -> Result<(String, String), OnnxMetaError> {
    let mut key = String::new();
    let mut value = String::new();
    let mut pos = 0;
    while pos < bytes.len() {
        let (tag, after_tag) = read_varint(bytes, pos)?;
        let field = tag >> 3;
        let wire = (tag & 7) as u8;
        if wire == 2 && (field == 1 || field == 2) {
            let (len_u64, str_start) = read_varint(bytes, after_tag)?;
            let len = usize::try_from(len_u64).map_err(|_| OnnxMetaError::TruncatedEntry)?;
            let str_end = str_start
                .checked_add(len)
                .ok_or(OnnxMetaError::TruncatedEntry)?;
            let slice = bytes
                .get(str_start..str_end)
                .ok_or(OnnxMetaError::TruncatedEntry)?;
            let text = String::from_utf8_lossy(slice).into_owned();
            if field == 1 {
                key = text;
            } else {
                value = text;
            }
            pos = str_end;
        } else {
            pos = skip_field(bytes, after_tag, wire)?;
            if pos > bytes.len() {
                return Err(OnnxMetaError::TruncatedEntry);
            }
        }
    }
    Ok((key, value))
}

/// Scans an ONNX `ModelProto` byte buffer and returns all `metadata_props` `(key, value)` pairs.
pub fn parse_onnx_metadata_props(bytes: &[u8]) -> Result<Vec<(String, String)>, OnnxMetaError> {
    let mut props = Vec::new();
    let mut pos = 0;
    while pos < bytes.len() {
        let (tag, after_tag) = read_varint(bytes, pos)?;
        let field = tag >> 3;
        let wire = (tag & 7) as u8;
        if field == 14 && wire == 2 {
            let (len_u64, entry_start) = read_varint(bytes, after_tag)?;
            let len = usize::try_from(len_u64).map_err(|_| OnnxMetaError::TruncatedEntry)?;
            let entry_end = entry_start
                .checked_add(len)
                .ok_or(OnnxMetaError::TruncatedEntry)?;
            let entry_bytes = bytes
                .get(entry_start..entry_end)
                .ok_or(OnnxMetaError::TruncatedEntry)?;
            let (k, v) = decode_string_entry(entry_bytes)?;
            if !k.is_empty() {
                props.push((k, v));
            }
            pos = entry_end;
        } else {
            pos = skip_field(bytes, after_tag, wire)?;
            if pos > bytes.len() {
                return Err(OnnxMetaError::TruncatedField);
            }
        }
    }
    Ok(props)
}

fn parse_csv_f32(raw: &str) -> Result<Vec<f32>, OnnxMetaError> {
    if raw.trim().is_empty() {
        return Err(OnnxMetaError::MetadataInvalid);
    }
    let mut out = Vec::new();
    for part in raw.split(',') {
        let val = part
            .trim()
            .parse::<f32>()
            .map_err(|_| OnnxMetaError::MetadataInvalid)?;
        if !val.is_finite() {
            return Err(OnnxMetaError::MetadataInvalid);
        }
        out.push(val);
    }
    Ok(out)
}

/// Extracts [`DpdfNetMeta`] from an ONNX `ModelProto` byte slice.
pub fn extract_dpdfnet_meta(bytes: &[u8]) -> Result<DpdfNetMeta, OnnxMetaError> {
    let props = parse_onnx_metadata_props(bytes)?;
    let find_prop = |name: &str| -> Option<&str> {
        props
            .iter()
            .rev()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    };

    let state_size_raw = find_prop("state_size").ok_or(OnnxMetaError::MetadataMissing)?;
    let erb_init_raw = find_prop("erb_norm_init").ok_or(OnnxMetaError::MetadataMissing)?;
    let spec_init_raw = find_prop("spec_norm_init").ok_or(OnnxMetaError::MetadataMissing)?;

    let state_size = state_size_raw
        .trim()
        .parse::<usize>()
        .map_err(|_| OnnxMetaError::MetadataMissing)?;
    if state_size == 0 {
        return Err(OnnxMetaError::MetadataMissing);
    }

    let erb_norm_init = parse_csv_f32(erb_init_raw)?;
    let spec_norm_init = parse_csv_f32(spec_init_raw)?;

    let erb_norm_state_size = find_prop("erb_norm_state_size")
        .and_then(|s| s.trim().parse::<usize>().ok())
        .unwrap_or(erb_norm_init.len());
    let spec_norm_state_size = find_prop("spec_norm_state_size")
        .and_then(|s| s.trim().parse::<usize>().ok())
        .unwrap_or(spec_norm_init.len());

    if erb_norm_state_size + spec_norm_state_size > state_size {
        return Err(OnnxMetaError::MetadataInvalid);
    }

    Ok(DpdfNetMeta {
        state_size,
        erb_norm_state_size,
        spec_norm_state_size,
        erb_norm_init,
        spec_norm_init,
    })
}
