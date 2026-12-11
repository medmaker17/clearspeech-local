#![deny(missing_docs)]
//! Safe, zero-per-hop-allocation ONNX Runtime 1.22.0 FFI wrapper for ClearSpeech Local.
//!
//! Uses a thin C shim compiled directly against the pinned `onnxruntime_c_api.h`
//! header (`ORT_API_VERSION = 22`) and loads the shared library dynamically at runtime.

use libc::{c_char, c_float, c_int, c_void, size_t};
use std::ffi::CString;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const ERR_BUF_LEN: usize = 512;

extern "C" {
    fn cs_ort_init(lib_path: *const c_char, errbuf: *mut c_char, errlen: size_t) -> *mut c_void;
    fn cs_ort_close(handle: *mut c_void);
    fn cs_ort_new_session(
        handle: *mut c_void,
        model_bytes: *const c_void,
        model_len: size_t,
        in_names: *const *const c_char,
        in_elems: *const size_t,
        flat_in_shapes: *const i64,
        in_shape_lens: *const size_t,
        num_in: size_t,
        out_names: *const *const c_char,
        out_elems: *const size_t,
        flat_out_shapes: *const i64,
        out_shape_lens: *const size_t,
        num_out: size_t,
        errbuf: *mut c_char,
        errlen: size_t,
    ) -> *mut c_void;
    fn cs_ort_free_session(shandle: *mut c_void);
    fn cs_ort_run(
        shandle: *mut c_void,
        in_ptrs: *const *const c_float,
        out_ptrs: *const *mut c_float,
        errbuf: *mut c_char,
        errlen: size_t,
    ) -> c_int;
}

/// Errors returned by [`OrtRuntime`] and [`OrtSession`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrtError {
    /// Failed to locate or load the ONNX Runtime shared library.
    LibraryLoad(String),
    /// A file path or tensor name contained an interior NUL byte or invalid UTF-8.
    InvalidString(String),
    /// A [`TensorSpec`] or model byte slice was invalid.
    InvalidSpec(String),
    /// The number of input or output slices passed to `run_f32` did not match the session.
    TensorCountMismatch {
        /// Whether `"input"` or `"output"` count mismatched.
        kind: &'static str,
        /// Expected tensor count.
        expected: usize,
        /// Actual tensor count supplied.
        actual: usize,
    },
    /// A slice length passed to `run_f32` did not match the tensor's [`TensorSpec::num_elems`].
    LengthMismatch {
        /// Whether `"input"` or `"output"` length mismatched.
        kind: &'static str,
        /// Zero-based tensor index.
        index: usize,
        /// Tensor name.
        name: String,
        /// Expected element count.
        expected: usize,
        /// Actual slice length supplied.
        actual: usize,
    },
    /// ONNX Runtime C API reported a runtime error.
    Runtime(String),
}

impl fmt::Display for OrtError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::LibraryLoad(msg) => write!(f, "ONNX Runtime library load failed: {msg}"),
            Self::InvalidString(msg) => write!(f, "invalid string: {msg}"),
            Self::InvalidSpec(msg) => write!(f, "invalid tensor/model spec: {msg}"),
            Self::TensorCountMismatch {
                kind,
                expected,
                actual,
            } => write!(
                f,
                "{kind} tensor count mismatch: expected {expected}, got {actual}"
            ),
            Self::LengthMismatch {
                kind,
                index,
                name,
                expected,
                actual,
            } => write!(
                f,
                "{kind} tensor [{index}] ({name}) length mismatch: expected {expected} f32s, got {actual}"
            ),
            Self::Runtime(msg) => write!(f, "ONNX Runtime error: {msg}"),
        }
    }
}

impl std::error::Error for OrtError {}

/// Static metadata describing a single `f32` input or output tensor of an [`OrtSession`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TensorSpec {
    /// Exact ONNX graph tensor name.
    pub name: String,
    /// Tensor dimensions (all dimensions must be non-negative).
    pub shape: Vec<i64>,
    /// Total element count (product of `shape` dimensions).
    pub num_elems: usize,
}

impl TensorSpec {
    /// Constructs a validated [`TensorSpec`] and computes `num_elems` with overflow checking.
    pub fn new(name: impl Into<String>, shape: Vec<i64>) -> Result<Self, OrtError> {
        let name = name.into();
        if name.is_empty() {
            return Err(OrtError::InvalidSpec(
                "tensor name must not be empty".to_string(),
            ));
        }
        let mut num_elems: usize = 1;
        for &dim in &shape {
            if dim < 0 {
                return Err(OrtError::InvalidSpec(format!(
                    "tensor '{name}' has negative dimension {dim}"
                )));
            }
            let dim_usize = usize::try_from(dim).map_err(|_| {
                OrtError::InvalidSpec(format!("tensor '{name}' dimension {dim} overflows usize"))
            })?;
            num_elems = num_elems.checked_mul(dim_usize).ok_or_else(|| {
                OrtError::InvalidSpec(format!("tensor '{name}' element count overflows usize"))
            })?;
        }
        Ok(Self {
            name,
            shape,
            num_elems,
        })
    }
}

struct OrtRuntimeInner {
    handle: *mut c_void,
}

// SAFETY: OrtEnv and OrtMemoryInfo in ONNX Runtime are thread-safe and immutable after creation;
// cs_ort_close is only called once in Drop when the last Arc<OrtRuntimeInner> is released.
unsafe impl Send for OrtRuntimeInner {}
// SAFETY: OrtEnv and OrtMemoryInfo are safe to share across threads for session creation.
unsafe impl Sync for OrtRuntimeInner {}

impl Drop for OrtRuntimeInner {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            // SAFETY: `self.handle` was returned by `cs_ort_init`, is non-null, and has not been
            // closed yet because `Drop` runs at most once when the final `Arc` drops.
            unsafe {
                cs_ort_close(self.handle);
            }
            self.handle = std::ptr::null_mut();
        }
    }
}

/// Dynamically loaded ONNX Runtime environment and CPU memory allocator.
#[derive(Clone)]
pub struct OrtRuntime {
    inner: Arc<OrtRuntimeInner>,
}

impl OrtRuntime {
    /// Loads ONNX Runtime from `lib_path` and initializes the runtime environment.
    pub fn new(lib_path: &Path) -> Result<Self, OrtError> {
        let path_str = lib_path.to_str().ok_or_else(|| {
            OrtError::InvalidString(format!("non-UTF-8 library path: {}", lib_path.display()))
        })?;
        let c_path = CString::new(path_str)
            .map_err(|_| OrtError::InvalidString("library path contains NUL byte".to_string()))?;

        let mut err_buf = [0 as c_char; ERR_BUF_LEN];
        // SAFETY: `c_path` is a valid NUL-terminated C string and `err_buf` is a writable
        // buffer of `ERR_BUF_LEN` bytes.
        let handle = unsafe { cs_ort_init(c_path.as_ptr(), err_buf.as_mut_ptr(), ERR_BUF_LEN) };
        if handle.is_null() {
            return Err(OrtError::LibraryLoad(err_buf_to_string(&err_buf)));
        }

        Ok(Self {
            inner: Arc::new(OrtRuntimeInner { handle }),
        })
    }

    /// Resolves the ONNX Runtime library path via [`resolve_ort_library_path`] and loads it.
    pub fn load_default(exe_dir: Option<&Path>) -> Result<Self, OrtError> {
        let path = resolve_ort_library_path(exe_dir)?;
        Self::new(&path)
    }

    /// Creates a new inference session from in-memory ONNX model bytes and pre-allocated tensor specs.
    pub fn new_session(
        &self,
        model_bytes: &[u8],
        inputs: &[TensorSpec],
        outputs: &[TensorSpec],
    ) -> Result<OrtSession, OrtError> {
        if model_bytes.is_empty() {
            return Err(OrtError::InvalidSpec("model_bytes is empty".to_string()));
        }
        if inputs.is_empty() || outputs.is_empty() {
            return Err(OrtError::InvalidSpec(
                "session must have at least one input and one output tensor".to_string(),
            ));
        }

        let in_c_names = specs_to_c_names(inputs)?;
        let out_c_names = specs_to_c_names(outputs)?;
        let in_name_ptrs: Vec<*const c_char> = in_c_names.iter().map(|s| s.as_ptr()).collect();
        let out_name_ptrs: Vec<*const c_char> = out_c_names.iter().map(|s| s.as_ptr()).collect();

        let in_elems: Vec<size_t> = inputs.iter().map(|s| s.num_elems).collect();
        let out_elems: Vec<size_t> = outputs.iter().map(|s| s.num_elems).collect();

        let in_shape_lens: Vec<size_t> = inputs.iter().map(|s| s.shape.len()).collect();
        let out_shape_lens: Vec<size_t> = outputs.iter().map(|s| s.shape.len()).collect();

        let flat_in_shapes: Vec<i64> = inputs
            .iter()
            .flat_map(|s| s.shape.iter().copied())
            .collect();
        let flat_out_shapes: Vec<i64> = outputs
            .iter()
            .flat_map(|s| s.shape.iter().copied())
            .collect();

        let mut err_buf = [0 as c_char; ERR_BUF_LEN];
        // SAFETY: All pointers reference valid slices/vectors alive across this synchronous call;
        // `self.inner.handle` is a valid `cs_ort_ctx*`; `flat_in_shapes`/`flat_out_shapes` may be
        // empty only if all shapes are 0-D scalars, in which case `in_shape_lens` entries are 0 and
        // the C shim does not dereference them.
        let shandle = unsafe {
            cs_ort_new_session(
                self.inner.handle,
                model_bytes.as_ptr().cast::<c_void>(),
                model_bytes.len(),
                in_name_ptrs.as_ptr(),
                in_elems.as_ptr(),
                if flat_in_shapes.is_empty() {
                    std::ptr::null()
                } else {
                    flat_in_shapes.as_ptr()
                },
                in_shape_lens.as_ptr(),
                inputs.len(),
                out_name_ptrs.as_ptr(),
                out_elems.as_ptr(),
                if flat_out_shapes.is_empty() {
                    std::ptr::null()
                } else {
                    flat_out_shapes.as_ptr()
                },
                out_shape_lens.as_ptr(),
                outputs.len(),
                err_buf.as_mut_ptr(),
                ERR_BUF_LEN,
            )
        };
        if shandle.is_null() {
            return Err(OrtError::Runtime(err_buf_to_string(&err_buf)));
        }

        Ok(OrtSession {
            _runtime: Arc::clone(&self.inner),
            shandle,
            input_specs: inputs.to_vec(),
            output_specs: outputs.to_vec(),
            in_ptrs_scratch: vec![std::ptr::null(); inputs.len()],
            out_ptrs_scratch: vec![std::ptr::null_mut(); outputs.len()],
        })
    }
}

/// A pre-bound ONNX Runtime inference session that performs zero Rust heap allocations per hop.
pub struct OrtSession {
    _runtime: Arc<OrtRuntimeInner>,
    shandle: *mut c_void,
    input_specs: Vec<TensorSpec>,
    output_specs: Vec<TensorSpec>,
    in_ptrs_scratch: Vec<*const c_float>,
    out_ptrs_scratch: Vec<*mut c_float>,
}

// SAFETY: `OrtSession` owns an exclusive `shandle` (`cs_ort_sess*`) and requires `&mut self` for
// `run_f32`, so it can be safely moved across threads (`Send`) without concurrent `Run` calls.
unsafe impl Send for OrtSession {}

impl Drop for OrtSession {
    fn drop(&mut self) {
        if !self.shandle.is_null() {
            // SAFETY: `self.shandle` was returned by `cs_ort_new_session`, is non-null, and
            // `_runtime` keeps the underlying `OrtEnv` and `dlopen` handle alive until after drop.
            unsafe {
                cs_ort_free_session(self.shandle);
            }
            self.shandle = std::ptr::null_mut();
        }
    }
}

impl OrtSession {
    /// Returns the input tensor specifications configured for this session.
    pub fn input_specs(&self) -> &[TensorSpec] {
        &self.input_specs
    }

    /// Returns the output tensor specifications configured for this session.
    pub fn output_specs(&self) -> &[TensorSpec] {
        &self.output_specs
    }

    /// Executes one inference hop, reading `inputs` and writing directly into `outputs`.
    ///
    /// Performs zero Rust heap allocations on the call path. Validates exact tensor counts
    /// and element lengths before invoking ONNX Runtime.
    pub fn run_f32(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
    ) -> Result<(), OrtError> {
        if inputs.len() != self.input_specs.len() {
            return Err(OrtError::TensorCountMismatch {
                kind: "input",
                expected: self.input_specs.len(),
                actual: inputs.len(),
            });
        }
        if outputs.len() != self.output_specs.len() {
            return Err(OrtError::TensorCountMismatch {
                kind: "output",
                expected: self.output_specs.len(),
                actual: outputs.len(),
            });
        }

        for (i, (spec, slice)) in self.input_specs.iter().zip(inputs.iter()).enumerate() {
            if slice.len() != spec.num_elems {
                return Err(OrtError::LengthMismatch {
                    kind: "input",
                    index: i,
                    name: spec.name.clone(),
                    expected: spec.num_elems,
                    actual: slice.len(),
                });
            }
            self.in_ptrs_scratch[i] = slice.as_ptr();
        }

        for (i, (spec, slice)) in self.output_specs.iter().zip(outputs.iter_mut()).enumerate() {
            if slice.len() != spec.num_elems {
                return Err(OrtError::LengthMismatch {
                    kind: "output",
                    index: i,
                    name: spec.name.clone(),
                    expected: spec.num_elems,
                    actual: slice.len(),
                });
            }
            self.out_ptrs_scratch[i] = slice.as_mut_ptr();
        }

        let mut err_buf = [0 as c_char; ERR_BUF_LEN];
        // SAFETY: `self.shandle` is a valid `cs_ort_sess*`. Every pointer in `in_ptrs_scratch` and
        // `out_ptrs_scratch` points to a valid slice of at least `num_elems` `f32`s whose borrow
        // remains alive for the entire synchronous `cs_ort_run` call, and `out_ptrs_scratch`
        // pointers are derived from exclusive `&mut [f32]` borrows.
        let rc = unsafe {
            cs_ort_run(
                self.shandle,
                self.in_ptrs_scratch.as_ptr(),
                self.out_ptrs_scratch.as_ptr(),
                err_buf.as_mut_ptr(),
                ERR_BUF_LEN,
            )
        };
        if rc != 0 {
            return Err(OrtError::Runtime(err_buf_to_string(&err_buf)));
        }
        Ok(())
    }
}

impl clearspeech_dsp::NeuralSession for OrtSession {
    type Error = OrtError;

    fn run(&mut self, inputs: &[&[f32]], outputs: &mut [&mut [f32]]) -> Result<(), Self::Error> {
        self.run_f32(inputs, outputs)
    }
}

/// Resolves the ONNX Runtime shared library path following ClearSpeech's bundle layout.
///
/// Search order:
/// 1. `ORT_LIB_PATH` environment variable (if set and existing)
/// 2. `<exe_dir>/../lib/<lib>` (AppImage layout)
/// 3. `<exe_dir>/<lib>` (adjacent binary layout)
/// 4. `<exe_dir>/../.native-cache/ort-1.22.0/<plat>/<lib>`
/// 5. `<exe_dir>/../../../.native-cache/ort-1.22.0/<plat>/<lib>`
/// 6. `.native-cache/ort-1.22.0/<plat>/<lib>` (relative to CWD)
/// 7. System library name (`libonnxruntime.so` / `onnxruntime.dll`)
pub fn resolve_ort_library_path(exe_dir: Option<&Path>) -> Result<PathBuf, OrtError> {
    #[cfg(target_os = "windows")]
    const LIB_NAME: &str = "onnxruntime.dll";
    #[cfg(not(target_os = "windows"))]
    const LIB_NAME: &str = "libonnxruntime.so";

    #[cfg(target_os = "windows")]
    const CACHE_SUBDIR: &str = ".native-cache/ort-1.22.0/win-x64";
    #[cfg(not(target_os = "windows"))]
    const CACHE_SUBDIR: &str = ".native-cache/ort-1.22.0/linux-x64";

    if let Some(env_path) = std::env::var_os("ORT_LIB_PATH") {
        if !env_path.is_empty() {
            let p = PathBuf::from(env_path);
            if p.is_file() {
                return Ok(p);
            }
        }
    }

    let resolved_exe_dir = exe_dir.map(Path::to_path_buf).or_else(|| {
        std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(Path::to_path_buf))
    });

    if let Some(dir) = resolved_exe_dir {
        let candidates = [
            dir.join("../lib").join(LIB_NAME),
            dir.join(LIB_NAME),
            dir.join("..").join(CACHE_SUBDIR).join(LIB_NAME),
            dir.join("../../..").join(CACHE_SUBDIR).join(LIB_NAME),
        ];
        for cand in candidates {
            if cand.is_file() {
                return Ok(cand);
            }
        }
    }

    let cwd_cache = PathBuf::from(CACHE_SUBDIR).join(LIB_NAME);
    if cwd_cache.is_file() {
        return Ok(cwd_cache);
    }

    Ok(PathBuf::from(LIB_NAME))
}

fn specs_to_c_names(specs: &[TensorSpec]) -> Result<Vec<CString>, OrtError> {
    let mut out = Vec::with_capacity(specs.len());
    for s in specs {
        let cs = CString::new(s.name.as_str()).map_err(|_| {
            OrtError::InvalidString(format!("tensor name '{}' contains NUL byte", s.name))
        })?;
        out.push(cs);
    }
    Ok(out)
}

fn err_buf_to_string(buf: &[c_char; ERR_BUF_LEN]) -> String {
    let bytes: Vec<u8> = buf
        .iter()
        .take_while(|&&c| c != 0)
        .map(|&c| c as u8)
        .collect();
    if bytes.is_empty() {
        return "unknown ONNX Runtime error".to_string();
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tensor_spec_validates_name_dims_and_overflow() {
        assert!(matches!(
            TensorSpec::new("", vec![1, 512]),
            Err(OrtError::InvalidSpec(_))
        ));
        assert!(matches!(
            TensorSpec::new("wav_in", vec![1, -1]),
            Err(OrtError::InvalidSpec(_))
        ));
        assert!(matches!(
            TensorSpec::new("huge", vec![i64::MAX, 3]),
            Err(OrtError::InvalidSpec(_))
        ));

        let ok = TensorSpec::new("spec", vec![1, 1, 481, 2]);
        assert!(matches!(ok, Ok(ref s) if s.num_elems == 962));
    }

    #[test]
    fn resolve_library_path_falls_back_to_system_name() {
        let non_existent = Path::new("/tmp/clearspeech-nonexistent-ort-dir-12345");
        let resolved = resolve_ort_library_path(Some(non_existent));
        assert!(resolved.is_ok());
        if let Ok(path) = resolved {
            #[cfg(not(target_os = "windows"))]
            assert_eq!(path, PathBuf::from("libonnxruntime.so"));
            #[cfg(target_os = "windows")]
            assert_eq!(path, PathBuf::from("onnxruntime.dll"));
        }
    }
}
