//! Windows WASAPI Loopback + Render audio backend via `windows_wasapi_shim.c`.

use crate::audio::{AudioBackend, AudioDevice, StereoRing};
use crate::runtime::NativeEngine;
use crate::state::AppState;
use libc::{c_char, c_float, c_int, c_void, size_t};
use std::ffi::{CStr, CString};
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

const ERR_BUF_LEN: usize = 512;
const MAX_HOST_HOP: usize = 768;
const RING_CAP: usize = 16_384;
const READ_CAP_FRAMES: usize = 4096;

type DevCb = Option<unsafe extern "C" fn(*const c_char, *const c_char, *mut c_void)>;

extern "C" {
    fn cs_wasapi_list_devices(
        cb: DevCb,
        userdata: *mut c_void,
        errbuf: *mut c_char,
        errlen: size_t,
    ) -> c_int;
    fn cs_wasapi_open(
        capture_dev_id: *const c_char,
        output_dev_id: *const c_char,
        errbuf: *mut c_char,
        errlen: size_t,
    ) -> *mut c_void;
    fn cs_wasapi_read(
        handle: *mut c_void,
        interleaved_out: *mut c_float,
        max_frames: size_t,
        out_frames: *mut size_t,
        errbuf: *mut c_char,
        errlen: size_t,
    ) -> c_int;
    fn cs_wasapi_write(
        handle: *mut c_void,
        interleaved_in: *const c_float,
        frames: size_t,
        errbuf: *mut c_char,
        errlen: size_t,
    ) -> c_int;
    fn cs_wasapi_close(handle: *mut c_void);
}

unsafe extern "C" fn collect_device_cb(
    id: *const c_char,
    name: *const c_char,
    userdata: *mut c_void,
) {
    if id.is_null() || userdata.is_null() {
        return;
    }
    // SAFETY: `userdata` points to `&mut Vec<AudioDevice>` alive on the caller's stack.
    let list = unsafe { &mut *(userdata as *mut Vec<AudioDevice>) };
    // SAFETY: `id` is a valid NUL-terminated UTF-8 C string from `cs_wasapi_list_devices`.
    let id_str = unsafe { CStr::from_ptr(id) }
        .to_string_lossy()
        .into_owned();
    let name_str = if !name.is_null() {
        // SAFETY: `name` is a valid NUL-terminated UTF-8 C string from `cs_wasapi_list_devices`.
        unsafe { CStr::from_ptr(name) }
            .to_string_lossy()
            .into_owned()
    } else {
        id_str.clone()
    };
    list.push(AudioDevice {
        id: id_str,
        name: name_str,
    });
}

fn err_buf_to_string(buf: &[c_char; ERR_BUF_LEN]) -> String {
    let bytes: Vec<u8> = buf
        .iter()
        .take_while(|&&c| c != 0)
        .map(|&c| c as u8)
        .collect();
    if bytes.is_empty() {
        return "unknown WASAPI error".to_string();
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// Windows WASAPI Loopback audio backend.
pub struct WindowsWasapiBackend {
    stop_flag: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl WindowsWasapiBackend {
    /// Creates a new [`WindowsWasapiBackend`].
    pub fn new() -> Self {
        Self {
            stop_flag: Arc::new(AtomicBool::new(false)),
            worker: None,
        }
    }
}

impl Default for WindowsWasapiBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for WindowsWasapiBackend {
    fn drop(&mut self) {
        self.stop();
    }
}

impl AudioBackend for WindowsWasapiBackend {
    fn list_output_devices(&self) -> Result<Vec<AudioDevice>, String> {
        let mut devs: Vec<AudioDevice> = Vec::new();
        let mut err_buf = [0 as c_char; ERR_BUF_LEN];
        // SAFETY: `devs` outlives the synchronous `cs_wasapi_list_devices` call and `err_buf` is
        // a valid writable buffer of `ERR_BUF_LEN` bytes.
        let rc = unsafe {
            cs_wasapi_list_devices(
                Some(collect_device_cb),
                (&mut devs as *mut Vec<AudioDevice>).cast(),
                err_buf.as_mut_ptr(),
                ERR_BUF_LEN,
            )
        };
        if rc != 0 {
            return Err(err_buf_to_string(&err_buf));
        }
        Ok(devs)
    }

    fn start(
        &mut self,
        capture_dev: Option<&str>,
        output_dev: Option<&str>,
        state: Arc<Mutex<AppState>>,
        mut engine: NativeEngine,
    ) -> Result<(), String> {
        self.stop();

        let cap_c = match capture_dev {
            Some(d) if !d.is_empty() => {
                Some(CString::new(d).map_err(|_| "capture device ID contains NUL".to_string())?)
            }
            _ => None,
        };
        let out_c = match output_dev {
            Some(d) if !d.is_empty() => {
                Some(CString::new(d).map_err(|_| "output device ID contains NUL".to_string())?)
            }
            _ => None,
        };

        self.stop_flag.store(false, Ordering::SeqCst);
        let stop_flag = Arc::clone(&self.stop_flag);
        let (init_tx, init_rx) = mpsc::sync_channel::<Result<(), String>>(1);

        let join = thread::spawn(move || {
            let mut err_buf = [0 as c_char; ERR_BUF_LEN];
            let cap_ptr = cap_c.as_ref().map_or(ptr::null(), |c| c.as_ptr());
            let out_ptr = out_c.as_ref().map_or(ptr::null(), |c| c.as_ptr());

            // SAFETY: `cs_wasapi_open` runs on this dedicated audio worker thread so COM apartment
            // initialization/uninitialization and interface calls remain strictly thread-affine.
            let handle =
                unsafe { cs_wasapi_open(cap_ptr, out_ptr, err_buf.as_mut_ptr(), ERR_BUF_LEN) };
            if handle.is_null() {
                let _ = init_tx.send(Err(err_buf_to_string(&err_buf)));
                return;
            }
            let _ = init_tx.send(Ok(()));

            let mut ring = StereoRing::new(RING_CAP);
            let mut read_buf = vec![0.0_f32; READ_CAP_FRAMES * 2].into_boxed_slice();
            let mut hop_l = vec![0.0_f32; MAX_HOST_HOP].into_boxed_slice();
            let mut hop_r = vec![0.0_f32; MAX_HOST_HOP].into_boxed_slice();
            let mut out_l = vec![0.0_f32; MAX_HOST_HOP].into_boxed_slice();
            let mut out_r = vec![0.0_f32; MAX_HOST_HOP].into_boxed_slice();
            let mut interleaved = vec![0.0_f32; MAX_HOST_HOP * 2].into_boxed_slice();
            let mut failed_model_switch: Option<clearspeech_dsp::ModelId> = None;

            while !stop_flag.load(Ordering::Relaxed) {
                let mut got_frames: size_t = 0;
                // SAFETY: `handle` is valid on this thread and `read_buf` holds `READ_CAP_FRAMES * 2` f32s.
                let rc = unsafe {
                    cs_wasapi_read(
                        handle,
                        read_buf.as_mut_ptr(),
                        READ_CAP_FRAMES,
                        &mut got_frames,
                        err_buf.as_mut_ptr(),
                        ERR_BUF_LEN,
                    )
                };
                if rc != 0 {
                    if let Ok(mut st) = state.lock() {
                        st.running = false;
                        st.error = err_buf_to_string(&err_buf);
                    }
                    break;
                }

                if got_frames > 0 {
                    let count = got_frames.min(READ_CAP_FRAMES) * 2;
                    ring.push_interleaved(&read_buf[..count]);
                } else if ring.len() < engine.hop_size() {
                    thread::sleep(Duration::from_millis(3));
                    continue;
                }

                loop {
                    let hop = engine.hop_size();
                    if !ring.pop_hop(&mut hop_l[..hop], &mut hop_r[..hop], hop) {
                        break;
                    }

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

                    let hop_now = engine.hop_size();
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
                                // SAFETY: `handle` is valid on this thread and `interleaved` has `hop_now * 2` f32s.
                                let wrc = unsafe {
                                    cs_wasapi_write(
                                        handle,
                                        interleaved.as_ptr(),
                                        hop_now,
                                        err_buf.as_mut_ptr(),
                                        ERR_BUF_LEN,
                                    )
                                };
                                if wrc != 0 {
                                    if let Ok(mut st) = state.try_lock() {
                                        st.error = err_buf_to_string(&err_buf);
                                    }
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

            // SAFETY: `handle` was opened on this same worker thread and has not been closed yet.
            unsafe {
                cs_wasapi_close(handle);
            }
        });

        match init_rx.recv() {
            Ok(Ok(())) => {
                self.worker = Some(join);
                Ok(())
            }
            Ok(Err(e)) => {
                let _ = join.join();
                Err(e)
            }
            Err(_) => {
                let _ = join.join();
                Err("WASAPI worker thread terminated during initialization".to_string())
            }
        }
    }

    fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }

    fn is_running(&self) -> bool {
        self.worker.as_ref().is_some_and(|h| !h.is_finished())
    }
}
