//! Dynamic `libpulse.so.0` (`dlopen`) audio backend for Linux PulseAudio / PipeWire.
//!
//! Never links `libpulse` at compile time so `--licenses`, `--self-test`, and
//! `--wav-in` work on headless machines without PulseAudio installed.

use crate::audio::{AudioBackend, AudioDevice, StereoRing};
use crate::runtime::NativeEngine;
use crate::state::AppState;
use libc::{c_char, c_int, c_void, dlclose, dlopen, dlsym, size_t, RTLD_LOCAL, RTLD_NOW};
use std::ffi::{CStr, CString};
use std::mem;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};

const PA_INVALID_INDEX: u32 = u32::MAX;
const PA_CHANNELS_MAX: usize = 32;
const PA_SAMPLE_FLOAT32LE: c_int = 5;
const PA_CONTEXT_READY: c_int = 4;
const PA_CONTEXT_FAILED: c_int = 5;
const PA_CONTEXT_TERMINATED: c_int = 6;
const PA_STREAM_READY: c_int = 2;
const PA_STREAM_FAILED: c_int = 3;
const PA_STREAM_TERMINATED: c_int = 4;
const PA_STREAM_DONT_MOVE: u32 = 0x0200;
const PA_STREAM_ADJUST_LATENCY: u32 = 0x2000;
const PA_SEEK_RELATIVE: c_int = 0;
const PA_OPERATION_RUNNING: c_int = 0;

const SINK_NAME: &str = "clearspeech_in";
const SINK_DESC: &str = "ClearSpeech_Input";
const MONITOR_SOURCE: &str = "clearspeech_in.monitor";
const MAX_HOST_HOP: usize = 768;
const RING_CAP: usize = 16_384;

#[repr(C)]
struct PaThreadedMainloop {
    _private: [u8; 0],
}

#[repr(C)]
struct PaMainloopApi {
    _private: [u8; 0],
}

#[repr(C)]
struct PaContext {
    _private: [u8; 0],
}

#[repr(C)]
struct PaStream {
    _private: [u8; 0],
}

#[repr(C)]
struct PaOperation {
    _private: [u8; 0],
}

#[repr(C)]
struct PaProplist {
    _private: [u8; 0],
}

#[repr(C)]
#[derive(Copy, Clone)]
struct PaSampleSpec {
    format: c_int,
    rate: u32,
    channels: u8,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct PaChannelMap {
    channels: u8,
    map: [c_int; PA_CHANNELS_MAX],
}

#[repr(C)]
#[derive(Copy, Clone)]
struct PaCvolume {
    channels: u8,
    values: [u32; PA_CHANNELS_MAX],
}

#[repr(C)]
struct PaSinkInfo {
    name: *const c_char,
    index: u32,
    description: *const c_char,
    sample_spec: PaSampleSpec,
    channel_map: PaChannelMap,
    owner_module: u32,
    volume: PaCvolume,
    mute: c_int,
    monitor_source: u32,
    monitor_source_name: *const c_char,
    latency: u64,
    driver: *const c_char,
}

#[repr(C)]
struct PaModuleInfo {
    index: u32,
    name: *const c_char,
    argument: *const c_char,
    n_used: u32,
    auto_unload: c_int,
    proplist: *mut PaProplist,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct PaBufferAttr {
    maxlength: u32,
    tlength: u32,
    prebuf: u32,
    minreq: u32,
    fragsize: u32,
}

type PaContextNotifyCb = Option<unsafe extern "C" fn(*mut PaContext, *mut c_void)>;
type PaContextSuccessCb = Option<unsafe extern "C" fn(*mut PaContext, c_int, *mut c_void)>;
type PaContextIndexCb = Option<unsafe extern "C" fn(*mut PaContext, u32, *mut c_void)>;
type PaSinkInfoCb =
    Option<unsafe extern "C" fn(*mut PaContext, *const PaSinkInfo, c_int, *mut c_void)>;
type PaModuleInfoCb =
    Option<unsafe extern "C" fn(*mut PaContext, *const PaModuleInfo, c_int, *mut c_void)>;
type PaStreamNotifyCb = Option<unsafe extern "C" fn(*mut PaStream, *mut c_void)>;
type PaStreamRequestCb = Option<unsafe extern "C" fn(*mut PaStream, size_t, *mut c_void)>;
type PaFreeCb = Option<unsafe extern "C" fn(*mut c_void)>;

struct PulseApi {
    handle: *mut c_void,
    threaded_mainloop_new: unsafe extern "C" fn() -> *mut PaThreadedMainloop,
    threaded_mainloop_free: unsafe extern "C" fn(*mut PaThreadedMainloop),
    threaded_mainloop_start: unsafe extern "C" fn(*mut PaThreadedMainloop) -> c_int,
    threaded_mainloop_stop: unsafe extern "C" fn(*mut PaThreadedMainloop),
    threaded_mainloop_lock: unsafe extern "C" fn(*mut PaThreadedMainloop),
    threaded_mainloop_unlock: unsafe extern "C" fn(*mut PaThreadedMainloop),
    threaded_mainloop_wait: unsafe extern "C" fn(*mut PaThreadedMainloop),
    threaded_mainloop_signal: unsafe extern "C" fn(*mut PaThreadedMainloop, c_int),
    threaded_mainloop_get_api: unsafe extern "C" fn(*mut PaThreadedMainloop) -> *mut PaMainloopApi,

    context_new: unsafe extern "C" fn(*mut PaMainloopApi, *const c_char) -> *mut PaContext,
    context_unref: unsafe extern "C" fn(*mut PaContext),
    context_set_state_callback:
        unsafe extern "C" fn(*mut PaContext, PaContextNotifyCb, *mut c_void),
    context_get_state: unsafe extern "C" fn(*const PaContext) -> c_int,
    context_errno: unsafe extern "C" fn(*const PaContext) -> c_int,
    context_connect:
        unsafe extern "C" fn(*mut PaContext, *const c_char, c_int, *const c_void) -> c_int,
    context_disconnect: unsafe extern "C" fn(*mut PaContext),
    context_get_sink_info_list:
        unsafe extern "C" fn(*mut PaContext, PaSinkInfoCb, *mut c_void) -> *mut PaOperation,
    context_get_module_info_list:
        unsafe extern "C" fn(*mut PaContext, PaModuleInfoCb, *mut c_void) -> *mut PaOperation,
    context_load_module: unsafe extern "C" fn(
        *mut PaContext,
        *const c_char,
        *const c_char,
        PaContextIndexCb,
        *mut c_void,
    ) -> *mut PaOperation,
    context_unload_module: unsafe extern "C" fn(
        *mut PaContext,
        u32,
        PaContextSuccessCb,
        *mut c_void,
    ) -> *mut PaOperation,

    operation_unref: unsafe extern "C" fn(*mut PaOperation),
    operation_get_state: unsafe extern "C" fn(*const PaOperation) -> c_int,

    stream_new: unsafe extern "C" fn(
        *mut PaContext,
        *const c_char,
        *const PaSampleSpec,
        *const PaChannelMap,
    ) -> *mut PaStream,
    stream_unref: unsafe extern "C" fn(*mut PaStream),
    stream_get_state: unsafe extern "C" fn(*const PaStream) -> c_int,
    stream_set_state_callback: unsafe extern "C" fn(*mut PaStream, PaStreamNotifyCb, *mut c_void),
    stream_set_read_callback: unsafe extern "C" fn(*mut PaStream, PaStreamRequestCb, *mut c_void),
    stream_connect_playback: unsafe extern "C" fn(
        *mut PaStream,
        *const c_char,
        *const PaBufferAttr,
        u32,
        *const PaCvolume,
        *mut PaStream,
    ) -> c_int,
    stream_connect_record:
        unsafe extern "C" fn(*mut PaStream, *const c_char, *const PaBufferAttr, u32) -> c_int,
    stream_disconnect: unsafe extern "C" fn(*mut PaStream) -> c_int,
    stream_peek: unsafe extern "C" fn(*mut PaStream, *mut *const c_void, *mut size_t) -> c_int,
    stream_drop: unsafe extern "C" fn(*mut PaStream) -> c_int,
    stream_write:
        unsafe extern "C" fn(*mut PaStream, *const c_void, size_t, PaFreeCb, i64, c_int) -> c_int,

    strerror: unsafe extern "C" fn(c_int) -> *const c_char,
}

// SAFETY: `PulseApi` contains only an immutable `dlopen` handle and resolved C function pointers.
unsafe impl Send for PulseApi {}
// SAFETY: `PulseApi` function pointers are safe to invoke from the thread holding `pa_threaded_mainloop_lock`.
unsafe impl Sync for PulseApi {}

impl Drop for PulseApi {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            // SAFETY: `self.handle` was returned by `dlopen` and is closed once on drop.
            unsafe {
                dlclose(self.handle);
            }
            self.handle = ptr::null_mut();
        }
    }
}

unsafe fn load_sym<T>(handle: *mut c_void, name: &CStr) -> Result<T, String> {
    // SAFETY: Caller guarantees `handle` is a valid `dlopen` handle and `T` matches the C symbol signature.
    let ptr = unsafe { dlsym(handle, name.as_ptr()) };
    if ptr.is_null() {
        return Err(format!(
            "missing PulseAudio symbol: {}",
            name.to_string_lossy()
        ));
    }
    // SAFETY: `T` is a function pointer whose size and ABI match `dlsym`'s non-null return value.
    Ok(unsafe { mem::transmute_copy(&ptr) })
}

impl PulseApi {
    fn load() -> Result<Self, String> {
        let candidates = [c"libpulse.so.0", c"libpulse.so"];
        let mut handle = ptr::null_mut();
        for name in candidates {
            // SAFETY: `name` is a static NUL-terminated C string.
            handle = unsafe { dlopen(name.as_ptr(), RTLD_NOW | RTLD_LOCAL) };
            if !handle.is_null() {
                break;
            }
        }
        if handle.is_null() {
            return Err("libpulse.so.0 not found (PulseAudio/PipeWire unavailable)".to_string());
        }

        let res = (|| -> Result<Self, String> {
            // SAFETY: Every symbol name and function pointer type matches `/usr/include/pulse/*.h`.
            unsafe {
                Ok(Self {
                    handle,
                    threaded_mainloop_new: load_sym(handle, c"pa_threaded_mainloop_new")?,
                    threaded_mainloop_free: load_sym(handle, c"pa_threaded_mainloop_free")?,
                    threaded_mainloop_start: load_sym(handle, c"pa_threaded_mainloop_start")?,
                    threaded_mainloop_stop: load_sym(handle, c"pa_threaded_mainloop_stop")?,
                    threaded_mainloop_lock: load_sym(handle, c"pa_threaded_mainloop_lock")?,
                    threaded_mainloop_unlock: load_sym(handle, c"pa_threaded_mainloop_unlock")?,
                    threaded_mainloop_wait: load_sym(handle, c"pa_threaded_mainloop_wait")?,
                    threaded_mainloop_signal: load_sym(handle, c"pa_threaded_mainloop_signal")?,
                    threaded_mainloop_get_api: load_sym(handle, c"pa_threaded_mainloop_get_api")?,
                    context_new: load_sym(handle, c"pa_context_new")?,
                    context_unref: load_sym(handle, c"pa_context_unref")?,
                    context_set_state_callback: load_sym(handle, c"pa_context_set_state_callback")?,
                    context_get_state: load_sym(handle, c"pa_context_get_state")?,
                    context_errno: load_sym(handle, c"pa_context_errno")?,
                    context_connect: load_sym(handle, c"pa_context_connect")?,
                    context_disconnect: load_sym(handle, c"pa_context_disconnect")?,
                    context_get_sink_info_list: load_sym(handle, c"pa_context_get_sink_info_list")?,
                    context_get_module_info_list: load_sym(
                        handle,
                        c"pa_context_get_module_info_list",
                    )?,
                    context_load_module: load_sym(handle, c"pa_context_load_module")?,
                    context_unload_module: load_sym(handle, c"pa_context_unload_module")?,
                    operation_unref: load_sym(handle, c"pa_operation_unref")?,
                    operation_get_state: load_sym(handle, c"pa_operation_get_state")?,
                    stream_new: load_sym(handle, c"pa_stream_new")?,
                    stream_unref: load_sym(handle, c"pa_stream_unref")?,
                    stream_get_state: load_sym(handle, c"pa_stream_get_state")?,
                    stream_set_state_callback: load_sym(handle, c"pa_stream_set_state_callback")?,
                    stream_set_read_callback: load_sym(handle, c"pa_stream_set_read_callback")?,
                    stream_connect_playback: load_sym(handle, c"pa_stream_connect_playback")?,
                    stream_connect_record: load_sym(handle, c"pa_stream_connect_record")?,
                    stream_disconnect: load_sym(handle, c"pa_stream_disconnect")?,
                    stream_peek: load_sym(handle, c"pa_stream_peek")?,
                    stream_drop: load_sym(handle, c"pa_stream_drop")?,
                    stream_write: load_sym(handle, c"pa_stream_write")?,
                    strerror: load_sym(handle, c"pa_strerror")?,
                })
            }
        })();

        if res.is_err() {
            // SAFETY: `handle` is non-null and failed initialization before `PulseApi` was constructed.
            unsafe {
                dlclose(handle);
            }
        }
        res
    }

    fn err_str(&self, ctx: *mut PaContext) -> String {
        // SAFETY: `ctx` is a valid `pa_context*` and `pa_strerror` returns a static C string.
        unsafe {
            let code = (self.context_errno)(ctx);
            let msg = (self.strerror)(code);
            if msg.is_null() {
                format!("PulseAudio error {code}")
            } else {
                CStr::from_ptr(msg).to_string_lossy().into_owned()
            }
        }
    }
}

unsafe extern "C" fn context_state_cb(_c: *mut PaContext, userdata: *mut c_void) {
    if userdata.is_null() {
        return;
    }
    // SAFETY: `userdata` is `(api_ptr, mainloop_ptr)` passed when setting the callback and alive until disconnect.
    let (api, ml) = unsafe { &*(userdata as *const (&PulseApi, *mut PaThreadedMainloop)) };
    // SAFETY: Called from PulseAudio mainloop thread; `pa_threaded_mainloop_signal` is valid here.
    unsafe {
        (api.threaded_mainloop_signal)(*ml, 0);
    }
}

unsafe extern "C" fn stream_state_cb(_s: *mut PaStream, userdata: *mut c_void) {
    if userdata.is_null() {
        return;
    }
    // SAFETY: `userdata` is `(&PulseApi, *mut PaThreadedMainloop)` alive for stream lifetime.
    let (api, ml) = unsafe { &*(userdata as *const (&PulseApi, *mut PaThreadedMainloop)) };
    // SAFETY: Signals mainloop waiter without blocking.
    unsafe {
        (api.threaded_mainloop_signal)(*ml, 0);
    }
}

unsafe extern "C" fn stream_read_cb(_s: *mut PaStream, _nbytes: size_t, userdata: *mut c_void) {
    if userdata.is_null() {
        return;
    }
    // SAFETY: `userdata` is `(&PulseApi, *mut PaThreadedMainloop)` alive for stream lifetime.
    let (api, ml) = unsafe { &*(userdata as *const (&PulseApi, *mut PaThreadedMainloop)) };
    // SAFETY: Non-blocking signal waking the audio worker thread.
    unsafe {
        (api.threaded_mainloop_signal)(*ml, 0);
    }
}

struct SinkListCtx<'a> {
    api: &'a PulseApi,
    ml: *mut PaThreadedMainloop,
    devices: Vec<AudioDevice>,
}

unsafe extern "C" fn sink_info_cb(
    _c: *mut PaContext,
    info: *const PaSinkInfo,
    eol: c_int,
    userdata: *mut c_void,
) {
    if userdata.is_null() {
        return;
    }
    // SAFETY: `userdata` points to `SinkListCtx` held on the caller's stack while waiting.
    let ctx = unsafe { &mut *(userdata as *mut SinkListCtx<'_>) };
    if eol != 0 || info.is_null() {
        // SAFETY: Signals completion to caller waiting on `ml`.
        unsafe {
            (ctx.api.threaded_mainloop_signal)(ctx.ml, 0);
        }
        return;
    }
    // SAFETY: `info` is non-null and valid for the duration of the callback.
    let sink = unsafe { &*info };
    if sink.name.is_null() {
        return;
    }
    // SAFETY: `sink.name` is a NUL-terminated PulseAudio string.
    let id = unsafe { CStr::from_ptr(sink.name) }
        .to_string_lossy()
        .into_owned();
    if id == SINK_NAME {
        return;
    }
    let name = if !sink.description.is_null() {
        // SAFETY: `sink.description` is a NUL-terminated PulseAudio string.
        let desc = unsafe { CStr::from_ptr(sink.description) }
            .to_string_lossy()
            .into_owned();
        if desc.is_empty() {
            id.clone()
        } else {
            desc
        }
    } else {
        id.clone()
    };
    ctx.devices.push(AudioDevice { id, name });
}

struct ModuleListCtx<'a> {
    api: &'a PulseApi,
    ml: *mut PaThreadedMainloop,
    stale_indices: Vec<u32>,
}

unsafe extern "C" fn module_info_cb(
    _c: *mut PaContext,
    info: *const PaModuleInfo,
    eol: c_int,
    userdata: *mut c_void,
) {
    if userdata.is_null() {
        return;
    }
    // SAFETY: `userdata` points to `ModuleListCtx` held on the caller's stack while waiting.
    let ctx = unsafe { &mut *(userdata as *mut ModuleListCtx<'_>) };
    if eol != 0 || info.is_null() {
        // SAFETY: Signals completion to caller waiting on `ml`.
        unsafe {
            (ctx.api.threaded_mainloop_signal)(ctx.ml, 0);
        }
        return;
    }
    // SAFETY: `info` is non-null and valid for this callback.
    let m = unsafe { &*info };
    if m.name.is_null() || m.argument.is_null() {
        return;
    }
    // SAFETY: `m.name` and `m.argument` are NUL-terminated PulseAudio strings.
    let mod_name = unsafe { CStr::from_ptr(m.name) }.to_string_lossy();
    // SAFETY: `m.argument` is NUL-terminated.
    let mod_arg = unsafe { CStr::from_ptr(m.argument) }.to_string_lossy();
    if mod_name == "module-null-sink" && mod_arg.contains("sink_name=clearspeech_in") {
        ctx.stale_indices.push(m.index);
    }
}

struct LoadModuleCtx<'a> {
    api: &'a PulseApi,
    ml: *mut PaThreadedMainloop,
    idx: u32,
    done: bool,
}

unsafe extern "C" fn load_module_cb(_c: *mut PaContext, idx: u32, userdata: *mut c_void) {
    if userdata.is_null() {
        return;
    }
    // SAFETY: `userdata` points to `LoadModuleCtx` held on the caller's stack while waiting.
    let ctx = unsafe { &mut *(userdata as *mut LoadModuleCtx<'_>) };
    ctx.idx = idx;
    ctx.done = true;
    // SAFETY: Signals completion to caller waiting on `ml`.
    unsafe {
        (ctx.api.threaded_mainloop_signal)(ctx.ml, 0);
    }
}

struct SuccessCtx<'a> {
    api: &'a PulseApi,
    ml: *mut PaThreadedMainloop,
    done: bool,
}

unsafe extern "C" fn success_cb(_c: *mut PaContext, _success: c_int, userdata: *mut c_void) {
    if userdata.is_null() {
        return;
    }
    // SAFETY: `userdata` points to `SuccessCtx` held on the caller's stack while waiting.
    let ctx = unsafe { &mut *(userdata as *mut SuccessCtx<'_>) };
    ctx.done = true;
    // SAFETY: Signals completion to caller waiting on `ml`.
    unsafe {
        (ctx.api.threaded_mainloop_signal)(ctx.ml, 0);
    }
}

struct PulseSession {
    api: Arc<PulseApi>,
    ml: *mut PaThreadedMainloop,
    ctx: *mut PaContext,
    _cb_data: Box<(*const PulseApi, *mut PaThreadedMainloop)>,
}

impl PulseSession {
    fn connect(api: Arc<PulseApi>) -> Result<Self, String> {
        // SAFETY: `pa_threaded_mainloop_new` takes no parameters and returns an owned mainloop.
        let ml = unsafe { (api.threaded_mainloop_new)() };
        if ml.is_null() {
            return Err("pa_threaded_mainloop_new failed".to_string());
        }
        // SAFETY: `ml` is non-null.
        let mainloop_api = unsafe { (api.threaded_mainloop_get_api)(ml) };
        // SAFETY: `mainloop_api` is valid and `c"ClearSpeech Local"` is NUL-terminated.
        let ctx = unsafe { (api.context_new)(mainloop_api, c"ClearSpeech Local".as_ptr()) };
        if ctx.is_null() {
            // SAFETY: `ml` was created above and must be freed on error.
            unsafe {
                (api.threaded_mainloop_free)(ml);
            }
            return Err("pa_context_new failed".to_string());
        }

        let mut cb_data = Box::new((Arc::as_ptr(&api), ml));
        let cb_ptr = (&mut *cb_data) as *mut (*const PulseApi, *mut PaThreadedMainloop);

        // SAFETY: `ctx` is valid, `cb_ptr` stays pinned inside `Box` for the lifetime of `PulseSession`.
        unsafe {
            (api.context_set_state_callback)(ctx, Some(context_state_cb), cb_ptr.cast());
            if (api.threaded_mainloop_start)(ml) != 0 {
                (api.context_unref)(ctx);
                (api.threaded_mainloop_free)(ml);
                return Err("pa_threaded_mainloop_start failed".to_string());
            }
            (api.threaded_mainloop_lock)(ml);
            if (api.context_connect)(ctx, ptr::null(), 0, ptr::null()) < 0 {
                let err = api.err_str(ctx);
                (api.threaded_mainloop_unlock)(ml);
                (api.threaded_mainloop_stop)(ml);
                (api.context_unref)(ctx);
                (api.threaded_mainloop_free)(ml);
                return Err(format!("pa_context_connect failed: {err}"));
            }

            loop {
                let st = (api.context_get_state)(ctx);
                if st == PA_CONTEXT_READY {
                    break;
                }
                if st == PA_CONTEXT_FAILED || st == PA_CONTEXT_TERMINATED {
                    let err = api.err_str(ctx);
                    (api.threaded_mainloop_unlock)(ml);
                    (api.threaded_mainloop_stop)(ml);
                    (api.context_unref)(ctx);
                    (api.threaded_mainloop_free)(ml);
                    return Err(format!("PulseAudio context failed: {err}"));
                }
                (api.threaded_mainloop_wait)(ml);
            }
            (api.threaded_mainloop_unlock)(ml);
        }

        Ok(Self {
            api,
            ml,
            ctx,
            _cb_data: cb_data,
        })
    }

    fn wait_op_locked(&self, op: *mut PaOperation) {
        if op.is_null() {
            return;
        }
        // SAFETY: Caller holds `pa_threaded_mainloop_lock` and `op` is non-null.
        unsafe {
            while (self.api.operation_get_state)(op) == PA_OPERATION_RUNNING {
                (self.api.threaded_mainloop_wait)(self.ml);
            }
            (self.api.operation_unref)(op);
        }
    }

    fn clean_stale_modules(&self) {
        if crate::app_router::get_default_sink().as_deref() == Some(SINK_NAME) {
            if let Ok(devs) = self.list_output_devices() {
                if let Some(first) = devs.first() {
                    let _ = crate::app_router::set_default_sink(&first.id);
                    crate::app_router::restore_clearspeech_apps_to_sink(&first.id);
                }
            }
        }
        let mut list_ctx = ModuleListCtx {
            api: &self.api,
            ml: self.ml,
            stale_indices: Vec::new(),
        };
        // SAFETY: Acquires mainloop lock, enumerates modules, and unloads any stale `clearspeech_in` null-sink.
        unsafe {
            (self.api.threaded_mainloop_lock)(self.ml);
            let op = (self.api.context_get_module_info_list)(
                self.ctx,
                Some(module_info_cb),
                (&mut list_ctx as *mut ModuleListCtx<'_>).cast(),
            );
            self.wait_op_locked(op);
            for idx in list_ctx.stale_indices {
                let mut sc = SuccessCtx {
                    api: &self.api,
                    ml: self.ml,
                    done: false,
                };
                let uop = (self.api.context_unload_module)(
                    self.ctx,
                    idx,
                    Some(success_cb),
                    (&mut sc as *mut SuccessCtx<'_>).cast(),
                );
                self.wait_op_locked(uop);
            }
            (self.api.threaded_mainloop_unlock)(self.ml);
        }
    }

    fn list_output_devices(&self) -> Result<Vec<AudioDevice>, String> {
        let mut sink_ctx = SinkListCtx {
            api: &self.api,
            ml: self.ml,
            devices: Vec::new(),
        };
        // SAFETY: Acquires mainloop lock and waits for sink enumeration to complete.
        unsafe {
            (self.api.threaded_mainloop_lock)(self.ml);
            let op = (self.api.context_get_sink_info_list)(
                self.ctx,
                Some(sink_info_cb),
                (&mut sink_ctx as *mut SinkListCtx<'_>).cast(),
            );
            if op.is_null() {
                let err = self.api.err_str(self.ctx);
                (self.api.threaded_mainloop_unlock)(self.ml);
                return Err(format!("pa_context_get_sink_info_list failed: {err}"));
            }
            self.wait_op_locked(op);
            (self.api.threaded_mainloop_unlock)(self.ml);
        }
        Ok(sink_ctx.devices)
    }
}

impl Drop for PulseSession {
    fn drop(&mut self) {
        // SAFETY: Unregisters callbacks, disconnects context, stops mainloop (without lock), and frees resources.
        unsafe {
            (self.api.threaded_mainloop_lock)(self.ml);
            (self.api.context_set_state_callback)(self.ctx, None, ptr::null_mut());
            (self.api.context_disconnect)(self.ctx);
            (self.api.threaded_mainloop_unlock)(self.ml);
            (self.api.threaded_mainloop_stop)(self.ml);
            (self.api.context_unref)(self.ctx);
            (self.api.threaded_mainloop_free)(self.ml);
        }
    }
}

struct WakeHandle {
    api: Arc<PulseApi>,
    ml: *mut PaThreadedMainloop,
}

// SAFETY: `pa_threaded_mainloop_lock`, `signal`, and `unlock` are thread-safe by PulseAudio contract,
// and the worker clears `WakeHandle` under the mutex before dropping `PulseSession`.
unsafe impl Send for WakeHandle {}

/// Linux PulseAudio / PipeWire audio backend.
pub struct LinuxPulseBackend {
    stop_flag: Arc<AtomicBool>,
    wake: Arc<Mutex<Option<WakeHandle>>>,
    worker: Option<JoinHandle<()>>,
}

impl LinuxPulseBackend {
    /// Creates a new [`LinuxPulseBackend`].
    pub fn new() -> Self {
        Self {
            stop_flag: Arc::new(AtomicBool::new(false)),
            wake: Arc::new(Mutex::new(None)),
            worker: None,
        }
    }
}

impl Default for LinuxPulseBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for LinuxPulseBackend {
    fn drop(&mut self) {
        self.stop();
    }
}

impl AudioBackend for LinuxPulseBackend {
    fn list_output_devices(&self) -> Result<Vec<AudioDevice>, String> {
        let api = Arc::new(PulseApi::load()?);
        let sess = PulseSession::connect(api)?;
        sess.list_output_devices()
    }

    fn start(
        &mut self,
        _capture_dev: Option<&str>,
        output_dev: Option<&str>,
        state: Arc<Mutex<AppState>>,
        mut engine: NativeEngine,
    ) -> Result<(), String> {
        self.stop();

        let api = Arc::new(PulseApi::load()?);
        let sess = PulseSession::connect(Arc::clone(&api))?;
        sess.clean_stale_modules();

        let real_output_sink = match output_dev {
            Some(d) if !d.is_empty() && d != SINK_NAME => d.to_string(),
            _ => {
                if let Some(def) = crate::app_router::get_default_sink() {
                    if def != SINK_NAME {
                        def
                    } else {
                        sess.list_output_devices()?
                            .into_iter()
                            .next()
                            .map(|d| d.id)
                            .ok_or_else(|| "No physical audio output device found".to_string())?
                    }
                } else {
                    sess.list_output_devices()?
                        .into_iter()
                        .next()
                        .map(|d| d.id)
                        .ok_or_else(|| "No physical audio output device found".to_string())?
                }
            }
        };
        let prev_default_sink = crate::app_router::get_default_sink()
            .filter(|s| s != SINK_NAME)
            .unwrap_or_else(|| real_output_sink.clone());

        let out_dev_c = Some(
            CString::new(real_output_sink.as_str())
                .map_err(|_| "output device name contains NUL byte".to_string())?,
        );

        // Load virtual null-sink `clearspeech_in`
        let mod_arg = CString::new(format!(
            "sink_name={SINK_NAME} sink_description={SINK_DESC}"
        ))
        .map_err(|_| "invalid sink argument".to_string())?;
        let mut load_ctx = LoadModuleCtx {
            api: &sess.api,
            ml: sess.ml,
            idx: PA_INVALID_INDEX,
            done: false,
        };

        // SAFETY: Acquires mainloop lock to load `module-null-sink` and open record/playback streams.
        let (mod_idx, rec_stream, play_stream) = unsafe {
            (sess.api.threaded_mainloop_lock)(sess.ml);
            let op = (sess.api.context_load_module)(
                sess.ctx,
                c"module-null-sink".as_ptr(),
                mod_arg.as_ptr(),
                Some(load_module_cb),
                (&mut load_ctx as *mut LoadModuleCtx<'_>).cast(),
            );
            sess.wait_op_locked(op);
            if !load_ctx.done || load_ctx.idx == PA_INVALID_INDEX {
                let err = sess.api.err_str(sess.ctx);
                (sess.api.threaded_mainloop_unlock)(sess.ml);
                return Err(format!("failed to load module-null-sink: {err}"));
            }
            let mod_idx = load_ctx.idx;

            let ss = PaSampleSpec {
                format: PA_SAMPLE_FLOAT32LE,
                rate: 48_000,
                channels: 2,
            };

            let rec =
                (sess.api.stream_new)(sess.ctx, c"ClearSpeech Capture".as_ptr(), &ss, ptr::null());
            let play =
                (sess.api.stream_new)(sess.ctx, c"ClearSpeech Playback".as_ptr(), &ss, ptr::null());
            if rec.is_null() || play.is_null() {
                if !rec.is_null() {
                    (sess.api.stream_unref)(rec);
                }
                if !play.is_null() {
                    (sess.api.stream_unref)(play);
                }
                let mut sc = SuccessCtx {
                    api: &sess.api,
                    ml: sess.ml,
                    done: false,
                };
                let uop = (sess.api.context_unload_module)(
                    sess.ctx,
                    mod_idx,
                    Some(success_cb),
                    (&mut sc as *mut SuccessCtx<'_>).cast(),
                );
                sess.wait_op_locked(uop);
                (sess.api.threaded_mainloop_unlock)(sess.ml);
                return Err("pa_stream_new failed".to_string());
            }

            let cb_ptr = (&*sess._cb_data) as *const (*const PulseApi, *mut PaThreadedMainloop)
                as *mut c_void;
            (sess.api.stream_set_state_callback)(rec, Some(stream_state_cb), cb_ptr);
            (sess.api.stream_set_read_callback)(rec, Some(stream_read_cb), cb_ptr);
            (sess.api.stream_set_state_callback)(play, Some(stream_state_cb), cb_ptr);

            // 10 ms capture chunks + 30 ms playback buffer (accommodates up to 768-sample GTCRN hops without underruns)
            let rec_frag_bytes: u32 = 480 * 8;
            let play_target_bytes: u32 = 1440 * 8;
            let rec_attr = PaBufferAttr {
                maxlength: u32::MAX,
                tlength: u32::MAX,
                prebuf: u32::MAX,
                minreq: u32::MAX,
                fragsize: rec_frag_bytes,
            };
            let play_attr = PaBufferAttr {
                maxlength: play_target_bytes * 4,
                tlength: play_target_bytes,
                prebuf: play_target_bytes,
                minreq: rec_frag_bytes,
                fragsize: u32::MAX,
            };

            let mon_c =
                CString::new(MONITOR_SOURCE).map_err(|_| "invalid monitor source".to_string())?;
            let rc_rec = (sess.api.stream_connect_record)(
                rec,
                mon_c.as_ptr(),
                &rec_attr,
                PA_STREAM_ADJUST_LATENCY | PA_STREAM_DONT_MOVE,
            );
            let dev_ptr = out_dev_c.as_ref().map_or(ptr::null(), |c| c.as_ptr());
            let rc_play = (sess.api.stream_connect_playback)(
                play,
                dev_ptr,
                &play_attr,
                PA_STREAM_ADJUST_LATENCY | PA_STREAM_DONT_MOVE,
                ptr::null(),
                ptr::null_mut(),
            );

            if rc_rec < 0 || rc_play < 0 {
                let err = sess.api.err_str(sess.ctx);
                (sess.api.stream_disconnect)(rec);
                (sess.api.stream_disconnect)(play);
                (sess.api.stream_unref)(rec);
                (sess.api.stream_unref)(play);
                let mut sc = SuccessCtx {
                    api: &sess.api,
                    ml: sess.ml,
                    done: false,
                };
                let uop = (sess.api.context_unload_module)(
                    sess.ctx,
                    mod_idx,
                    Some(success_cb),
                    (&mut sc as *mut SuccessCtx<'_>).cast(),
                );
                sess.wait_op_locked(uop);
                (sess.api.threaded_mainloop_unlock)(sess.ml);
                return Err(format!("failed to connect PulseAudio streams: {err}"));
            }

            loop {
                let rs = (sess.api.stream_get_state)(rec);
                let ps = (sess.api.stream_get_state)(play);
                let cs = (sess.api.context_get_state)(sess.ctx);
                if rs == PA_STREAM_READY && ps == PA_STREAM_READY {
                    break;
                }
                if rs == PA_STREAM_FAILED
                    || rs == PA_STREAM_TERMINATED
                    || ps == PA_STREAM_FAILED
                    || ps == PA_STREAM_TERMINATED
                    || cs == PA_CONTEXT_FAILED
                    || cs == PA_CONTEXT_TERMINATED
                {
                    let err = sess.api.err_str(sess.ctx);
                    (sess.api.stream_disconnect)(rec);
                    (sess.api.stream_disconnect)(play);
                    (sess.api.stream_unref)(rec);
                    (sess.api.stream_unref)(play);
                    let mut sc = SuccessCtx {
                        api: &sess.api,
                        ml: sess.ml,
                        done: false,
                    };
                    let uop = (sess.api.context_unload_module)(
                        sess.ctx,
                        mod_idx,
                        Some(success_cb),
                        (&mut sc as *mut SuccessCtx<'_>).cast(),
                    );
                    sess.wait_op_locked(uop);
                    (sess.api.threaded_mainloop_unlock)(sess.ml);
                    return Err(format!("PulseAudio stream failed to become ready: {err}"));
                }
                (sess.api.threaded_mainloop_wait)(sess.ml);
            }
            (sess.api.threaded_mainloop_unlock)(sess.ml);
            (mod_idx, rec, play)
        };

        self.stop_flag.store(false, Ordering::SeqCst);
        let stop_flag = Arc::clone(&self.stop_flag);

        // Automatically capture system-wide audio: set `clearspeech_in` as default sink
        // and move already-playing apps into it (playback stream is explicitly pinned to `real_output_sink`).
        let _ = crate::app_router::set_default_sink(SINK_NAME);
        let moved_apps = crate::app_router::route_all_apps_to_sink(SINK_NAME).unwrap_or(0);
        if let Ok(mut st) = state.lock() {
            st.active_output_sink = real_output_sink.clone();
            st.routed_app_count = moved_apps;
        }

        // Wrap raw pointers in Send wrapper for transfer into the dedicated audio worker thread.
        struct StreamHandles {
            sess: PulseSession,
            rec: *mut PaStream,
            play: *mut PaStream,
            mod_idx: u32,
        }
        // SAFETY: `StreamHandles` transfers exclusive ownership of `PulseSession` and its streams to the worker thread.
        unsafe impl Send for StreamHandles {}

        if let Ok(mut guard) = self.wake.lock() {
            *guard = Some(WakeHandle {
                api: Arc::clone(&api),
                ml: sess.ml,
            });
        }
        let wake_worker = Arc::clone(&self.wake);

        let handles = StreamHandles {
            sess,
            rec: rec_stream,
            play: play_stream,
            mod_idx,
        };

        let join = thread::spawn(move || {
            let handles = handles;
            let mut ring = StereoRing::new(RING_CAP);
            let mut hop_l = vec![0.0_f32; MAX_HOST_HOP].into_boxed_slice();
            let mut hop_r = vec![0.0_f32; MAX_HOST_HOP].into_boxed_slice();
            let mut out_l = vec![0.0_f32; MAX_HOST_HOP].into_boxed_slice();
            let mut out_r = vec![0.0_f32; MAX_HOST_HOP].into_boxed_slice();
            let mut interleaved = vec![0.0_f32; MAX_HOST_HOP * 2].into_boxed_slice();
            let mut failed_model_switch: Option<clearspeech_dsp::ModelId> = None;

            while !stop_flag.load(Ordering::Relaxed) {
                // SAFETY: Locks mainloop, checks context/stream health, peeks available capture audio, and waits if empty.
                let disconnected = unsafe {
                    (handles.sess.api.threaded_mainloop_lock)(handles.sess.ml);
                    let cs = (handles.sess.api.context_get_state)(handles.sess.ctx);
                    let rs = (handles.sess.api.stream_get_state)(handles.rec);
                    let ps = (handles.sess.api.stream_get_state)(handles.play);
                    if cs == PA_CONTEXT_FAILED
                        || cs == PA_CONTEXT_TERMINATED
                        || rs == PA_STREAM_FAILED
                        || rs == PA_STREAM_TERMINATED
                        || ps == PA_STREAM_FAILED
                        || ps == PA_STREAM_TERMINATED
                    {
                        (handles.sess.api.threaded_mainloop_unlock)(handles.sess.ml);
                        true
                    } else {
                        let mut data_ptr: *const c_void = ptr::null();
                        let mut nbytes: size_t = 0;
                        let mut got_data = false;
                        while (handles.sess.api.stream_peek)(
                            handles.rec,
                            &mut data_ptr,
                            &mut nbytes,
                        ) == 0
                            && nbytes > 0
                        {
                            if !data_ptr.is_null() {
                                let floats = nbytes / 4;
                                let slice =
                                    std::slice::from_raw_parts(data_ptr.cast::<f32>(), floats);
                                ring.push_interleaved(slice);
                                got_data = true;
                            }
                            (handles.sess.api.stream_drop)(handles.rec);
                        }
                        if !got_data
                            && ring.len() < engine.hop_size()
                            && !stop_flag.load(Ordering::Relaxed)
                        {
                            (handles.sess.api.threaded_mainloop_wait)(handles.sess.ml);
                        }
                        (handles.sess.api.threaded_mainloop_unlock)(handles.sess.ml);
                        false
                    }
                };

                if disconnected {
                    if let Ok(mut st) = state.lock() {
                        st.running = false;
                        st.error = "PulseAudio/PipeWire stream disconnected".to_string();
                    }
                    break;
                }

                // Apply control updates and process all ready hops.
                loop {
                    let hop = engine.hop_size();
                    if !ring.pop_hop(&mut hop_l[..hop], &mut hop_r[..hop], hop) {
                        break;
                    }

                    let mut switching_model = false;
                    let mut output_gain_db = 0.0_f32;
                    let mut recorder_handle = None;
                    if let Ok(mut st) = state.try_lock() {
                        engine.set_bypass(st.bypass);
                        engine.set_wet_mix(st.wet_mix);
                        engine.set_music_strength(st.music_strength);
                        engine.set_sfx_mode(st.sfx_mode);
                        engine.set_voice_clarity(st.voice_clarity);
                        output_gain_db = st.output_gain_db;
                        recorder_handle = st.active_recorder.clone();
                        let desired_model = st.model;
                        let guard_enabled = st.smart_scenes && st.clean_speech_guard;
                        if desired_model != engine.model_id()
                            && failed_model_switch != Some(desired_model)
                        {
                            st.model_switching = true;
                            switching_model = true;
                            drop(st);
                            let sw_res = engine.switch_model(desired_model, guard_enabled);
                            if let Ok(mut st2) = state.lock() {
                                st2.model_switching = false;
                                match sw_res {
                                    Ok(()) => {
                                        failed_model_switch = None;
                                        st2.error.clear();
                                        st2.latency_ms = engine.latency_ms();
                                    }
                                    Err(err) => {
                                        // Keep running audio loop truthful and synced on previous model.
                                        failed_model_switch = Some(desired_model);
                                        st2.model = engine.model_id();
                                        st2.error = err;
                                    }
                                }
                            }
                        } else {
                            engine.set_guard_enabled(guard_enabled);
                        }
                    }
                    let _ = switching_model;

                    let hop_now = engine.hop_size();
                    // Note: if model switched, `hop_l` has `hop` samples; if `hop_now != hop`,
                    // process with `hop_now` only if `hop_l` had enough, otherwise pad/wait next.
                    let proc_len = hop.min(hop_now);
                    if proc_len == hop_now {
                        match engine.process_hop(
                            &hop_l[..hop_now],
                            &hop_r[..hop_now],
                            &mut out_l[..hop_now],
                            &mut out_r[..hop_now],
                        ) {
                            Ok(infer_ms) => {
                                if output_gain_db.abs() > 0.05 {
                                    let lin = 10_f32.powf(output_gain_db.clamp(-6.0, 6.0) / 20.0);
                                    for i in 0..hop_now {
                                        let gl = out_l[i] * lin;
                                        let gr = out_r[i] * lin;
                                        out_l[i] = if gl.abs() > 0.92 { gl.tanh() } else { gl };
                                        out_r[i] = if gr.abs() > 0.92 { gr.tanh() } else { gr };
                                    }
                                }
                                if let Some(ref rec) = recorder_handle {
                                    rec.try_push_samples(&out_l[..hop_now], &out_r[..hop_now]);
                                }
                                let mut in_sq = 0.0_f64;
                                let mut out_sq = 0.0_f64;
                                for i in 0..hop_now {
                                    let dm = 0.5 * (hop_l[i] as f64 + hop_r[i] as f64);
                                    let om = 0.5 * (out_l[i] as f64 + out_r[i] as f64);
                                    in_sq += dm * dm;
                                    out_sq += om * om;
                                    interleaved[2 * i] = out_l[i];
                                    interleaved[2 * i + 1] = out_r[i];
                                }
                                let in_rms = (in_sq / hop_now as f64).sqrt() as f32;
                                let out_rms = (out_sq / hop_now as f64).sqrt() as f32;
                                let byte_len = hop_now * 8;
                                // SAFETY: Locks mainloop and writes `byte_len` bytes of interleaved f32le stereo.
                                unsafe {
                                    (handles.sess.api.threaded_mainloop_lock)(handles.sess.ml);
                                    (handles.sess.api.stream_write)(
                                        handles.play,
                                        interleaved.as_ptr().cast(),
                                        byte_len,
                                        None,
                                        0,
                                        PA_SEEK_RELATIVE,
                                    );
                                    (handles.sess.api.threaded_mainloop_unlock)(handles.sess.ml);
                                }
                                if let Ok(mut st) = state.try_lock() {
                                    let hop_ms = hop_now as f64 / 48.0;
                                    st.last_infer_ms = infer_ms;
                                    st.last_rtf =
                                        if hop_ms > 0.0 { infer_ms / hop_ms } else { 0.0 };
                                    st.latency_ms = engine.latency_ms();
                                    let sc = engine.scene_telemetry();
                                    let red_db = engine.music_reduction_db();
                                    let sfx_r = sc.map(|s| s.sfx_restore as f32).unwrap_or(0.0);
                                    st.scene_telemetry = sc;
                                    st.music_reduction_db = red_db;
                                    st.peak_limiter_active = engine.peak_limiter_active();
                                    st.dual_mono_active = engine.dual_mono_active();
                                    st.underrun_recovery = false;
                                    st.push_visualizer_hop(in_rms, out_rms, red_db as f32, sfx_r);
                                    if let Some(ref rec) = st.active_recorder {
                                        st.recording_secs = rec.duration_secs();
                                    }
                                }
                            }
                            Err(err) => {
                                if let Ok(mut st) = state.try_lock() {
                                    st.error = err;
                                }
                            }
                        }
                    }
                }
            }

            // Clear wake handle BEFORE destroying `PulseSession` so `stop()` can never touch a freed `ml`.
            if let Ok(mut guard) = wake_worker.lock() {
                *guard = None;
            }

            // Restore system default sink and move streams back off `clearspeech_in`.
            let _ = crate::app_router::set_default_sink(&prev_default_sink);
            crate::app_router::restore_clearspeech_apps_to_sink(&prev_default_sink);
            if let Ok(mut st) = state.lock() {
                st.active_output_sink.clear();
                st.routed_app_count = 0;
            }

            // Clean up streams and unload virtual sink module before `PulseSession` drops.
            // SAFETY: Acquires mainloop lock, disconnects/unrefs streams, and unloads `mod_idx`.
            unsafe {
                (handles.sess.api.threaded_mainloop_lock)(handles.sess.ml);
                (handles.sess.api.stream_set_read_callback)(handles.rec, None, ptr::null_mut());
                (handles.sess.api.stream_set_state_callback)(handles.rec, None, ptr::null_mut());
                (handles.sess.api.stream_set_state_callback)(handles.play, None, ptr::null_mut());
                (handles.sess.api.stream_disconnect)(handles.rec);
                (handles.sess.api.stream_disconnect)(handles.play);
                (handles.sess.api.stream_unref)(handles.rec);
                (handles.sess.api.stream_unref)(handles.play);
                let mut sc = SuccessCtx {
                    api: &handles.sess.api,
                    ml: handles.sess.ml,
                    done: false,
                };
                let uop = (handles.sess.api.context_unload_module)(
                    handles.sess.ctx,
                    handles.mod_idx,
                    Some(success_cb),
                    (&mut sc as *mut SuccessCtx<'_>).cast(),
                );
                handles.sess.wait_op_locked(uop);
                (handles.sess.api.threaded_mainloop_unlock)(handles.sess.ml);
            }
        });

        self.worker = Some(join);
        Ok(())
    }

    fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        if let Ok(guard) = self.wake.lock() {
            if let Some(ref w) = *guard {
                // SAFETY: `wake` mutex is held while worker keeps `w.ml` alive until clearing it under the same mutex.
                unsafe {
                    (w.api.threaded_mainloop_lock)(w.ml);
                    (w.api.threaded_mainloop_signal)(w.ml, 0);
                    (w.api.threaded_mainloop_unlock)(w.ml);
                }
            }
        }
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }

    fn is_running(&self) -> bool {
        self.worker.as_ref().is_some_and(|h| !h.is_finished())
    }
}
