//! BreathBud Stage 6 C ABI for Android/Google Oboe.
//!
//! The Android audio engine holds an opaque [`BbHandle`] pointer. Every export
//! takes that pointer explicitly; there is no global state, so the host can own
//! more than one engine and the Rust side stays thread-safe by construction
//! (the caller serialises `process_frame` calls, exactly one audio DSP thread).
//!
//! ## Allocation contract
//!
//! [`bb_ffi_create`] allocates once. After it returns:
//!
//! * [`bb_ffi_process_frame`] performs **zero heap allocations** and takes no
//!   locks. It copies 1024 input samples, runs [`BreathBudEngine::process_frame`],
//!   and copies 1024 output samples and three fixed telemetry blocks.
//! * [`bb_ffi_set_passive_audio`], [`bb_ffi_set_imu_vibration`] and
//!   [`bb_ffi_ack_ok`] are scalar-only and allocation free.
//! * [`bb_ffi_copy_telemetry`], [`bb_ffi_copy_waterfall`] and
//!   [`bb_ffi_copy_waveform`] copy into caller memory and never allocate.
//!
//! Raw audio never leaves RAM: this ABI has no file, socket, logging or JNI
//! handle, only `f32` frames in and out. [`bb_ffi_destroy`] frees the engine.

use core::ptr;

use breathbud_core::{
    AgeProfile, BreathBudEngine, EmitterMode, EngineConfig, FrameTelemetry, FRAME_N,
};

/// Bumped whenever a buffer length or telemetry index changes.
pub const BB_FFI_ABI_VERSION: u32 = 5;

/// CIR bins exported to the waterfall: `0..1.83 m` at 48 kHz.
pub const BB_FFI_WATERFALL_BINS: usize = FRAME_N / 2;

/// Samples of band-passed displacement exported for the waveform view.
pub const BB_FFI_WAVEFORM_LEN: usize = 256;

/// Number of `f32` scalars in one telemetry block.
pub const BB_FFI_TELEM_LEN: usize = 40;

/// Status codes returned by the fallible exports.
pub const BB_OK: i32 = 0;
pub const BB_ERR_NULL: i32 = -1;
pub const BB_ERR_ARG: i32 = -2;

// ---------------------------------------------------------------------------
// Telemetry index map. `breathbud_ffi.h` mirrors this order exactly, and the
// Kotlin `Telemetry` data class reads it by name.
// ---------------------------------------------------------------------------

pub const TELEM_FRAME: usize = 0;
pub const TELEM_STATE: usize = 1;
pub const TELEM_EVENT: usize = 2;
pub const TELEM_FAULT: usize = 3;
pub const TELEM_TIER: usize = 4;
pub const TELEM_SQI: usize = 5;
pub const TELEM_SNR_DB: usize = 6;
pub const TELEM_BPM: usize = 7;
pub const TELEM_BREATH_INTERVALS: usize = 8;
pub const TELEM_DISPLACEMENT_MM: usize = 9;
pub const TELEM_TIDAL_PCT: usize = 10;
pub const TELEM_HILBERT: usize = 11;
pub const TELEM_PARADOX_CORR: usize = 12;
pub const TELEM_PARADOXICAL: usize = 13;
pub const TELEM_HYPOPNEA: usize = 14;
pub const TELEM_AGONAL: usize = 15;
pub const TELEM_APNEA_S: usize = 16;
pub const TELEM_MOTION_MM_S: usize = 17;
pub const TELEM_LOCKED_RANGE_CM: usize = 18;
pub const TELEM_LOCKED_BIN: usize = 19;
pub const TELEM_LOCKED: usize = 20;
pub const TELEM_K0_BIN: usize = 21;
pub const TELEM_K0_LEVEL_DB: usize = 22;
pub const TELEM_K0_CAL_DB: usize = 23;
pub const TELEM_K0_JITTER: usize = 24;
pub const TELEM_NEAR_DB: usize = 25;
pub const TELEM_FAR_DB: usize = 26;
pub const TELEM_NEAR_CAL_DB: usize = 27;
pub const TELEM_FAR_CAL_DB: usize = 28;
pub const TELEM_BCG: usize = 29;
pub const TELEM_COUGH_COUNT: usize = 30;
pub const TELEM_BG_DELTA: usize = 31;
pub const TELEM_BODY_PRESENT: usize = 32;
pub const TELEM_P2P_MM: usize = 33;
pub const TELEM_ARC_X: usize = 34;
pub const TELEM_ARC_Y: usize = 35;
pub const TELEM_ARC_RADIUS: usize = 36;
pub const TELEM_ARC_RMS: usize = 37;
pub const TELEM_ARC_CONVERGED: usize = 38;
pub const TELEM_FRAME_RATE_HZ: usize = 39;

/// Engine + fixed scratch buffers. Fields are private so C only ever sees an
/// opaque pointer; the one allocation happens in [`bb_ffi_create`].
pub struct BbHandle {
    engine: BreathBudEngine,
    rx: [f32; FRAME_N],
    tx: [f32; FRAME_N],
    telemetry: [f32; BB_FFI_TELEM_LEN],
    waterfall: [f32; BB_FFI_WATERFALL_BINS],
    waveform: [f32; BB_FFI_WAVEFORM_LEN],
    frames: u64,
}

/// Create an engine. Returns null when a parameter is out of range.
///
/// * `mode`: `0` = LuckyChirp, `1` = WhiteNoise.
/// * `age`: `0` = Adult, `1` = Child, `2` = Infant.
/// * `cpap_mode`: `0`/`1`.
///
/// The returned pointer is owned by the caller and must be released with
/// [`bb_ffi_destroy`].
#[no_mangle]
pub extern "C" fn bb_ffi_create(
    sample_rate: u32,
    mode: u32,
    age: u32,
    f_low_hz: f32,
    f_high_hz: f32,
    apnea_threshold_sec: f32,
    cpap_mode: u32,
) -> *mut BbHandle {
    if !(8000..=192_000).contains(&sample_rate) {
        return ptr::null_mut();
    }
    let mode = match mode {
        0 => EmitterMode::LuckyChirp,
        1 => EmitterMode::WhiteNoise,
        _ => return ptr::null_mut(),
    };
    let age_profile = match age {
        0 => AgeProfile::Adult,
        1 => AgeProfile::Child,
        2 => AgeProfile::Infant,
        _ => return ptr::null_mut(),
    };
    if !(f_low_hz.is_finite() && f_high_hz.is_finite() && f_low_hz > 0.0 && f_high_hz > f_low_hz) {
        return ptr::null_mut();
    }
    let config = EngineConfig {
        sample_rate,
        mode,
        age_profile,
        f_low_hz,
        f_high_hz,
        apnea_threshold_sec: if apnea_threshold_sec > 0.0 {
            apnea_threshold_sec
        } else {
            15.0
        },
        cpap_mode: cpap_mode != 0,
    };
    Box::into_raw(Box::new(BbHandle {
        engine: BreathBudEngine::new(config),
        rx: [0.0; FRAME_N],
        tx: [0.0; FRAME_N],
        telemetry: [0.0; BB_FFI_TELEM_LEN],
        waterfall: [0.0; BB_FFI_WATERFALL_BINS],
        waveform: [0.0; BB_FFI_WAVEFORM_LEN],
        frames: 0,
    }))
}

/// Release an engine created by [`bb_ffi_create`]. Null is ignored.
///
/// # Safety
/// `handle` must be a pointer returned by [`bb_ffi_create`] that has not already
/// been destroyed.
#[no_mangle]
pub unsafe extern "C" fn bb_ffi_destroy(handle: *mut BbHandle) {
    if handle.is_null() {
        return;
    }
    drop(Box::from_raw(handle));
}

/// Copy the primed 1024-sample transmit waveform without advancing frames.
///
/// # Safety
/// `handle` must be live from [`bb_ffi_create`] and `tx_1024` must hold `FRAME_N` floats.
#[no_mangle]
pub unsafe extern "C" fn bb_ffi_prime_tx(handle: *const BbHandle, tx_1024: *mut f32) -> i32 {
    if handle.is_null() || tx_1024.is_null() {
        return BB_ERR_NULL;
    }
    let state = &*handle;
    let mut tmp = [0.0f32; FRAME_N];
    state.engine.copy_tx_frame(&mut tmp);
    ptr::copy_nonoverlapping(tmp.as_ptr(), tx_1024, FRAME_N);
    BB_OK
}

/// Run one 1024-sample full-duplex frame.
///
/// `rx_1024` is the microphone frame, `tx_1024` receives the next chirp frame.
/// Both must point to at least `bb_ffi_frame_n()` `f32` values. Returns
/// [`BB_OK`], [`BB_ERR_NULL`] or [`BB_ERR_ARG`]. This function allocates nothing.
///
/// # Safety
/// The pointers must be valid, non-overlapping, aligned `f32` buffers of
/// `FRAME_N` samples. The caller must serialise calls per handle.
#[no_mangle]
pub unsafe extern "C" fn bb_ffi_process_frame(
    handle: *mut BbHandle,
    rx_1024: *const f32,
    tx_1024: *mut f32,
) -> i32 {
    if handle.is_null() || rx_1024.is_null() || tx_1024.is_null() {
        return BB_ERR_NULL;
    }
    let state = &mut *handle;
    ptr::copy_nonoverlapping(rx_1024, state.rx.as_mut_ptr(), FRAME_N);
    let telemetry = state.engine.process_frame(&state.rx, &mut state.tx);
    state.frames = state.frames.wrapping_add(1);
    write_telemetry(&mut state.telemetry, &telemetry);
    fill_waterfall(&mut state.waterfall, &state.engine);
    fill_waveform(&mut state.waveform, &state.engine);
    ptr::copy_nonoverlapping(state.tx.as_ptr(), tx_1024, FRAME_N);
    BB_OK
}

/// Inject the scalar result of one passive-bioacoustics hop.
///
/// This is Stage 4's full 12-argument input. Raw audio never crosses this ABI;
/// the worker keeps the 2 s ring buffer and only these numbers arrive.
///
/// # Safety
/// `handle` must be a live pointer from [`bb_ffi_create`].
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn bb_ffi_set_passive_audio(
    handle: *mut BbHandle,
    gasp_prob: f32,
    gasp_event: u32,
    snore_prob: f32,
    wheeze_prob: f32,
    cough_prob: f32,
    cough_event: u32,
    speech_music_gate: u32,
    snore_dropout_s: f32,
    recovery_gasp: u32,
    cpap_leak: u32,
    hear_verified_wheeze: f32,
    has_hear_verified_wheeze: u32,
) -> i32 {
    if handle.is_null() {
        return BB_ERR_NULL;
    }
    let state = &mut *handle;
    state
        .engine
        .update_passive_audio(breathbud_core::PassiveAudioScores {
            gasp_prob: clamp_unit(gasp_prob),
            gasp_event: gasp_event != 0,
            snore_prob: clamp_unit(snore_prob),
            wheeze_prob: clamp_unit(wheeze_prob),
            cough_prob: clamp_unit(cough_prob),
            cough_event: cough_event != 0,
            speech_music_gate: speech_music_gate != 0,
            snore_dropout_s: if snore_dropout_s.is_finite() {
                snore_dropout_s.max(0.0)
            } else {
                0.0
            },
            recovery_gasp: recovery_gasp != 0,
            cpap_leak: cpap_leak != 0,
            hear_verified_wheeze: if has_hear_verified_wheeze != 0 {
                Some(clamp_unit(hear_verified_wheeze))
            } else {
                None
            },
        });
    BB_OK
}

/// Inject the 25 Hz chassis IMU linear-acceleration RMS (m/s²).
///
/// # Safety
/// `handle` must be a live pointer from [`bb_ffi_create`].
#[no_mangle]
pub unsafe extern "C" fn bb_ffi_set_imu_vibration(
    handle: *mut BbHandle,
    linear_accel_rms: f32,
) -> i32 {
    if handle.is_null() {
        return BB_ERR_NULL;
    }
    let rms = if linear_accel_rms.is_finite() {
        linear_accel_rms.max(0.0)
    } else {
        0.0
    };
    (*handle).engine.update_imu_vibration(rms);
    BB_OK
}

/// Cancel an active escalation: screen tap, spoken "I'm okay", or movement.
///
/// # Safety
/// `handle` must be a live pointer from [`bb_ffi_create`].
#[no_mangle]
pub unsafe extern "C" fn bb_ffi_ack_ok(handle: *mut BbHandle) -> i32 {
    if handle.is_null() {
        return BB_ERR_NULL;
    }
    (*handle).engine.acknowledge_user_ok();
    BB_OK
}

/// Copy the latest telemetry block (`bb_ffi_telemetry_len()` floats).
///
/// Returns the number of floats written, or 0 when an argument is null. The
/// caller may pass a shorter `capacity`; the tail is simply not written.
///
/// # Safety
/// `out` must point to at least `min(capacity, bb_ffi_telemetry_len())` floats.
#[no_mangle]
pub unsafe extern "C" fn bb_ffi_copy_telemetry(
    handle: *const BbHandle,
    out: *mut f32,
    capacity: u32,
) -> u32 {
    copy_block(handle, out, capacity, |s| &s.telemetry)
}

/// Copy the latest waterfall row (`bb_ffi_waterfall_len()` floats, dB).
///
/// # Safety
/// `out` must point to at least `min(capacity, bb_ffi_waterfall_len())` floats.
#[no_mangle]
pub unsafe extern "C" fn bb_ffi_copy_waterfall(
    handle: *const BbHandle,
    out: *mut f32,
    capacity: u32,
) -> u32 {
    copy_block(handle, out, capacity, |s| &s.waterfall)
}

/// Copy the latest band-passed displacement tail (`bb_ffi_waveform_len()` floats, mm).
///
/// # Safety
/// `out` must point to at least `min(capacity, bb_ffi_waveform_len())` floats.
#[no_mangle]
pub unsafe extern "C" fn bb_ffi_copy_waveform(
    handle: *const BbHandle,
    out: *mut f32,
    capacity: u32,
) -> u32 {
    copy_block(handle, out, capacity, |s| &s.waveform)
}

#[no_mangle]
pub extern "C" fn bb_ffi_abi_version() -> u32 {
    BB_FFI_ABI_VERSION
}

#[no_mangle]
pub extern "C" fn bb_ffi_frame_n() -> u32 {
    FRAME_N as u32
}

#[no_mangle]
pub extern "C" fn bb_ffi_telemetry_len() -> u32 {
    BB_FFI_TELEM_LEN as u32
}

#[no_mangle]
pub extern "C" fn bb_ffi_waterfall_len() -> u32 {
    BB_FFI_WATERFALL_BINS as u32
}

#[no_mangle]
pub extern "C" fn bb_ffi_waveform_len() -> u32 {
    BB_FFI_WAVEFORM_LEN as u32
}

/// Frames processed so far. Useful for a watchdog that detects a stalled DSP
/// thread without allocating.
///
/// # Safety
/// `handle` must be a live pointer from [`bb_ffi_create`].
#[no_mangle]
pub unsafe extern "C" fn bb_ffi_frames_processed(handle: *const BbHandle) -> f64 {
    if handle.is_null() {
        return 0.0;
    }
    (*handle).frames as f64
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

#[inline]
fn clamp_unit(v: f32) -> f32 {
    if v.is_finite() {
        v.clamp(0.0, 1.0)
    } else {
        0.0
    }
}

#[inline]
fn bool_f(b: bool) -> f32 {
    if b {
        1.0
    } else {
        0.0
    }
}

#[inline]
fn fill_waterfall(out: &mut [f32; BB_FFI_WATERFALL_BINS], engine: &BreathBudEngine) {
    let wf = engine.waterfall();
    let n = wf.len().min(BB_FFI_WATERFALL_BINS);
    for k in 0..n {
        out[k] = 20.0 * wf[k].max(1e-9).log10();
    }
    for k in n..BB_FFI_WATERFALL_BINS {
        out[k] = -180.0;
    }
}

#[inline]
fn fill_waveform(out: &mut [f32; BB_FFI_WAVEFORM_LEN], engine: &BreathBudEngine) {
    let tail = engine.filtered_tail(BB_FFI_WAVEFORM_LEN);
    for (i, slot) in out.iter_mut().enumerate() {
        *slot = tail.get(i).copied().unwrap_or(0.0) as f32;
    }
}

fn write_telemetry(out: &mut [f32; BB_FFI_TELEM_LEN], t: &FrameTelemetry) {
    out[TELEM_FRAME] = t.frame as f32;
    out[TELEM_STATE] = t.state as u8 as f32;
    out[TELEM_EVENT] = t.event as u8 as f32;
    out[TELEM_FAULT] = t.fault as u8 as f32;
    out[TELEM_TIER] = t.tier as f32;
    out[TELEM_SQI] = t.sqi as f32;
    out[TELEM_SNR_DB] = t.snr_db;
    out[TELEM_BPM] = t.bpm;
    out[TELEM_BREATH_INTERVALS] = t.breath_intervals as f32;
    out[TELEM_DISPLACEMENT_MM] = t.displacement_mm;
    out[TELEM_TIDAL_PCT] = t.tidal_pct_baseline;
    out[TELEM_HILBERT] = t.hilbert_instability;
    out[TELEM_PARADOX_CORR] = t.paradoxical_corr;
    out[TELEM_PARADOXICAL] = bool_f(t.paradoxical);
    out[TELEM_HYPOPNEA] = bool_f(t.hypopnea);
    out[TELEM_AGONAL] = bool_f(t.agonal);
    out[TELEM_APNEA_S] = t.apnea_s;
    out[TELEM_MOTION_MM_S] = t.motion_mm_s;
    out[TELEM_LOCKED_RANGE_CM] = t.locked_range_cm;
    out[TELEM_LOCKED_BIN] = t.locked_bin as f32;
    out[TELEM_LOCKED] = bool_f(t.locked);
    out[TELEM_K0_BIN] = t.k0_bin as f32;
    out[TELEM_K0_LEVEL_DB] = t.k0_level_db;
    out[TELEM_K0_CAL_DB] = t.k0_cal_db;
    out[TELEM_K0_JITTER] = t.k0_jitter_bins;
    out[TELEM_NEAR_DB] = t.near_db;
    out[TELEM_FAR_DB] = t.far_db;
    out[TELEM_NEAR_CAL_DB] = t.near_cal_db;
    out[TELEM_FAR_CAL_DB] = t.far_cal_db;
    out[TELEM_BCG] = bool_f(t.bcg_present);
    out[TELEM_COUGH_COUNT] = t.cough_count as f32;
    out[TELEM_BG_DELTA] = t.bg_delta;
    out[TELEM_BODY_PRESENT] = bool_f(t.body_present);
    out[TELEM_P2P_MM] = t.p2p_mm;
    out[TELEM_ARC_X] = t.arc_centre[0];
    out[TELEM_ARC_Y] = t.arc_centre[1];
    out[TELEM_ARC_RADIUS] = t.arc_radius;
    out[TELEM_ARC_RMS] = t.arc_rms;
    out[TELEM_ARC_CONVERGED] = bool_f(t.arc_converged);
    out[TELEM_FRAME_RATE_HZ] = t.frame_rate_hz;
}

unsafe fn copy_block<const N: usize>(
    handle: *const BbHandle,
    out: *mut f32,
    capacity: u32,
    pick: impl Fn(&BbHandle) -> &[f32; N],
) -> u32 {
    if handle.is_null() || out.is_null() || capacity == 0 {
        return 0;
    }
    let src = pick(&*handle);
    let n = src.len().min(capacity as usize);
    ptr::copy_nonoverlapping(src.as_ptr(), out, n);
    n as u32
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use breathbud_core::sim::{Reflector, Scene};
    use breathbud_core::waveforms::chirp_frame;

    fn config() -> EngineConfig {
        EngineConfig {
            sample_rate: 48_000,
            mode: EmitterMode::LuckyChirp,
            age_profile: AgeProfile::Adult,
            f_low_hz: 18_200.0,
            f_high_hz: 20_500.0,
            apnea_threshold_sec: 15.0,
            cpap_mode: false,
        }
    }

    fn handle(cfg: EngineConfig) -> *mut BbHandle {
        let p = bb_ffi_create(
            cfg.sample_rate,
            match cfg.mode {
                EmitterMode::LuckyChirp => 0,
                EmitterMode::WhiteNoise => 1,
            },
            match cfg.age_profile {
                AgeProfile::Adult => 0,
                AgeProfile::Child => 1,
                AgeProfile::Infant => 2,
            },
            cfg.f_low_hz,
            cfg.f_high_hz,
            cfg.apnea_threshold_sec,
            u32::from(cfg.cpap_mode),
        );
        assert!(!p.is_null());
        p
    }

    fn echo_frames(count: usize) -> Vec<[f32; FRAME_N]> {
        let mut scene = Scene::new(FRAME_N, 48_000.0, 7);
        scene.noise = 0.0005;
        scene.add(Reflector::breathing(0.62, 0.55, 14.0, 0.012));
        let mut tx = [0.0f32; FRAME_N];
        chirp_frame(18_200.0, 20_500.0, 48_000.0, FRAME_N / 2, 0.35, &mut tx);
        let mut t = 0.0f32;
        let mut frames = Vec::with_capacity(count);
        for _ in 0..count {
            let mut rx = [0.0f32; FRAME_N];
            scene.render(&tx, t, &mut rx);
            frames.push(rx);
            t += scene.dt();
        }
        frames
    }

    #[test]
    fn abi_dimensions_are_stable() {
        assert_eq!(bb_ffi_frame_n() as usize, FRAME_N);
        assert_eq!(bb_ffi_telemetry_len() as usize, BB_FFI_TELEM_LEN);
        assert_eq!(bb_ffi_waterfall_len() as usize, BB_FFI_WATERFALL_BINS);
        assert_eq!(bb_ffi_waveform_len() as usize, BB_FFI_WAVEFORM_LEN);
        assert_eq!(bb_ffi_abi_version(), BB_FFI_ABI_VERSION);
    }

    #[test]
    fn create_rejects_invalid_configuration() {
        assert!(bb_ffi_create(0, 0, 0, 18_200.0, 20_500.0, 15.0, 0).is_null());
        assert!(bb_ffi_create(48_000, 9, 0, 18_200.0, 20_500.0, 15.0, 0).is_null());
        assert!(bb_ffi_create(48_000, 0, 9, 18_200.0, 20_500.0, 15.0, 0).is_null());
        assert!(bb_ffi_create(48_000, 0, 0, 20_500.0, 18_200.0, 15.0, 0).is_null());
    }

    #[test]
    fn null_arguments_are_rejected_without_crashing() {
        let h = handle(config());
        let frame = [0.0f32; FRAME_N];
        let mut out = [0.0f32; FRAME_N];
        unsafe {
            assert_eq!(bb_ffi_process_frame(ptr::null_mut(), frame.as_ptr(), out.as_mut_ptr()), BB_ERR_NULL);
            assert_eq!(bb_ffi_process_frame(h, ptr::null(), out.as_mut_ptr()), BB_ERR_NULL);
            assert_eq!(bb_ffi_process_frame(h, frame.as_ptr(), ptr::null_mut()), BB_ERR_NULL);
            assert_eq!(bb_ffi_copy_telemetry(ptr::null(), out.as_mut_ptr(), 40), 0);
            assert_eq!(bb_ffi_copy_telemetry(h, ptr::null_mut(), 40), 0);
            assert_eq!(bb_ffi_set_imu_vibration(ptr::null_mut(), 0.1), BB_ERR_NULL);
            assert_eq!(bb_ffi_ack_ok(ptr::null_mut()), BB_ERR_NULL);
            bb_ffi_destroy(h);
            bb_ffi_destroy(ptr::null_mut());
        }
    }

    #[test]
    fn telemetry_matches_the_direct_engine_frame_for_frame() {
        let frames = echo_frames(220);
        let cfg = config();
        let mut direct = BreathBudEngine::new(cfg);
        let h = handle(cfg);
        let mut expected = [0.0f32; BB_FFI_TELEM_LEN];
        let mut actual = [0.0f32; BB_FFI_TELEM_LEN];
        let mut tx_direct = [0.0f32; FRAME_N];
        let mut tx_ffi = [0.0f32; FRAME_N];
        unsafe {
            for (i, rx) in frames.iter().enumerate() {
                let t = direct.process_frame(rx, &mut tx_direct);
                write_telemetry(&mut expected, &t);
                assert_eq!(
                    bb_ffi_process_frame(h, rx.as_ptr(), tx_ffi.as_mut_ptr()),
                    BB_OK,
                    "frame {i}"
                );
                assert_eq!(bb_ffi_copy_telemetry(h, actual.as_mut_ptr(), BB_FFI_TELEM_LEN as u32), BB_FFI_TELEM_LEN as u32);
                assert_eq!(actual, expected, "telemetry diverged at frame {i}");
                assert_eq!(tx_ffi, tx_direct, "transmit frame diverged at frame {i}");
            }
            assert!((bb_ffi_frames_processed(h) - frames.len() as f64).abs() < f64::EPSILON);
            bb_ffi_destroy(h);
        }
    }

    #[test]
    fn passive_imu_and_ack_are_scalar_only() {
        let h = handle(config());
        unsafe {
            assert_eq!(
                bb_ffi_set_passive_audio(
                    h, 0.8, 1, 0.2, 0.6, 0.1, 1, 0, 12.5, 1, 0, 0.4, 1
                ),
                BB_OK
            );
            assert_eq!(bb_ffi_set_passive_audio(h, f32::NAN, 0, f32::NAN, -1.0, 9.0, 0, 0, -5.0, 0, 0, 0.0, 0), BB_OK);
            assert_eq!(bb_ffi_set_imu_vibration(h, 0.31), BB_OK);
            assert_eq!(bb_ffi_set_imu_vibration(h, f32::INFINITY), BB_OK);
            assert_eq!(bb_ffi_ack_ok(h), BB_OK);
            bb_ffi_destroy(h);
        }
    }

    #[test]
    fn copy_functions_respect_short_capacity() {
        let h = handle(config());
        let frames = echo_frames(4);
        let mut tx = [0.0f32; FRAME_N];
        let mut small = [0.0f32; 7];
        unsafe {
            for rx in &frames {
                bb_ffi_process_frame(h, rx.as_ptr(), tx.as_mut_ptr());
            }
            assert_eq!(bb_ffi_copy_telemetry(h, small.as_mut_ptr(), 7), 7);
            assert_eq!(bb_ffi_copy_waterfall(h, small.as_mut_ptr(), 0), 0);
            assert_eq!(bb_ffi_copy_waveform(h, small.as_mut_ptr(), 7), 7);
            bb_ffi_destroy(h);
        }
    }

    #[test]
    fn telemetry_state_advances_out_of_calibration() {
        let h = handle(EngineConfig::demo());
        let frames = echo_frames(1200);
        let mut tx = [0.0f32; FRAME_N];
        let mut telem = [0.0f32; BB_FFI_TELEM_LEN];
        unsafe {
            for rx in &frames {
                bb_ffi_process_frame(h, rx.as_ptr(), tx.as_mut_ptr());
            }
            bb_ffi_copy_telemetry(h, telem.as_mut_ptr(), BB_FFI_TELEM_LEN as u32);
            bb_ffi_destroy(h);
        }
        // Enum order: Calibrating = 0. The synthetic echo must eventually leave it.
        assert!(telem[TELEM_STATE] > 0.0, "state stayed CALIBRATING");
        assert!(telem[TELEM_FRAME_RATE_HZ] > 0.0);
    }

    #[test]
    fn prime_tx_copies_chirp_without_advancing_frames() {
        let h = handle(config());
        let mut tx = [0.0f32; FRAME_N];
        unsafe {
            assert_eq!(bb_ffi_prime_tx(ptr::null(), tx.as_mut_ptr()), BB_ERR_NULL);
            assert_eq!(bb_ffi_prime_tx(h, ptr::null_mut()), BB_ERR_NULL);
            assert_eq!(bb_ffi_prime_tx(h, tx.as_mut_ptr()), BB_OK);
            assert!((bb_ffi_frames_processed(h) - 0.0).abs() < f64::EPSILON);
            let energy: f32 = tx.iter().map(|v| v * v).sum();
            assert!(energy > 1.0, "primed chirp should carry non-zero energy");
            bb_ffi_destroy(h);
        }
    }
}
