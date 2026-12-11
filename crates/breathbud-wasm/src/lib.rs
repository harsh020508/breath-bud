//! Stage 3 WASM bridge: a small, zero-glue `extern "C"` ABI over
//! [`breathbud_core::BreathBudEngine`].
//!
//! The PWA does not use `wasm-bindgen`. `wasm-bindgen` glue needs `TextDecoder`,
//! `fetch`, `URL` and a DOM, and none of these exist in
//! `AudioWorkletGlobalScope`. Instead this crate exports plain functions and
//! fixed linear-memory buffers, so the `AudioWorkletProcessor` can:
//!
//! 1. `bb_init(...)` once, after the browser reports the real sample rate,
//! 2. write 8 x 128 microphone samples into `bb_rx_ptr()`,
//! 3. call `bb_process_frame()`,
//! 4. read 8 x 128 samples of transmit audio from `bb_tx_ptr()`,
//! 5. read the scalar frame from `bb_telemetry_ptr()` and the range-time row
//!    from `bb_waterfall_ptr()`.
//!
//! Nothing on the per-frame path allocates. `bb_init` is the only allocating
//! call: the engine builds its FFT plans and rings there, once.
//!
//! All pointers are stable until the next `bb_init`. The buffers live inside
//! [`AbiState`], which is boxed, so its address does not change while the
//! engine runs.

use std::cell::UnsafeCell;

use breathbud_core::{AgeProfile, BreathBudEngine, EmitterMode, EngineConfig, FrameTelemetry, FRAME_N};

/// Bumped whenever a buffer length or a telemetry index changes.
///
/// v4 adds the split Stage 4 passive-audio channels (gasp/cough events, snore
/// dropout, recovery gasp, CPAP leak) to `bb_set_passive_audio`.
pub const ABI_VERSION: u32 = 4;

/// CIR bins exported to the waterfall: `0..1.83 m` at 48 kHz.
pub const WATERFALL_BINS: usize = FRAME_N / 2;

/// Samples of band-passed displacement exported for the waveform view (5.5 s).
pub const WAVEFORM_LEN: usize = 256;

/// Number of `f32` scalars in one telemetry block.
pub const TELEM_LEN: usize = 40;

// ---------------------------------------------------------------------------
// Telemetry index map. The TypeScript mirror lives in web/src/wasm/abi.ts and
// must stay in this exact order.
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

/// Names in index order. Used by the layout test and by `bb_telemetry_names`.
pub const TELEM_LAYOUT: [&str; TELEM_LEN] = [
    "frame",
    "state",
    "event",
    "fault",
    "tier",
    "sqi",
    "snr_db",
    "bpm",
    "breath_intervals",
    "displacement_mm",
    "tidal_pct",
    "hilbert",
    "paradox_corr",
    "paradoxical",
    "hypopnea",
    "agonal",
    "apnea_s",
    "motion_mm_s",
    "locked_range_cm",
    "locked_bin",
    "locked",
    "k0_bin",
    "k0_level_db",
    "k0_cal_db",
    "k0_jitter",
    "near_db",
    "far_db",
    "near_cal_db",
    "far_cal_db",
    "bcg",
    "cough_count",
    "bg_delta",
    "body_present",
    "p2p_mm",
    "arc_x",
    "arc_y",
    "arc_radius",
    "arc_rms",
    "arc_converged",
    "frame_rate_hz",
];

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

struct AbiState {
    engine: BreathBudEngine,
    rx: [f32; FRAME_N],
    tx: [f32; FRAME_N],
    telemetry: [f32; TELEM_LEN],
    waterfall: [f32; WATERFALL_BINS],
    waveform: [f32; WAVEFORM_LEN],
    frames: u64,
}

struct Global(UnsafeCell<Option<Box<AbiState>>>);

// The Web Audio thread is the only caller, single threaded by construction.
unsafe impl Sync for Global {}

static STATE: Global = Global(UnsafeCell::new(None));

#[inline]
fn state_mut() -> Option<&'static mut AbiState> {
    unsafe { (*STATE.0.get()).as_deref_mut() }
}

#[inline]
fn state_ref() -> Option<&'static AbiState> {
    unsafe { (*STATE.0.get()).as_deref() }
}

fn clear_state() {
    // Dropping frees the engine's Vecs. Only `bb_init` does this.
    unsafe {
        *STATE.0.get() = None;
    }
}

// ---------------------------------------------------------------------------
// Exported ABI
// ---------------------------------------------------------------------------

/// ABI revision, so the worklet can refuse a stale `.wasm` from the service worker.
#[no_mangle]
pub extern "C" fn bb_abi_version() -> u32 {
    ABI_VERSION
}

/// Build the engine. `mode`: 0 = LuckyChirp, 1 = WhiteNoise.
/// `age`: 0 = Adult, 1 = Child, 2 = Infant. Returns 0 on success.
#[no_mangle]
pub extern "C" fn bb_init(
    sample_rate: u32,
    mode: u32,
    age: u32,
    f_low_hz: f32,
    f_high_hz: f32,
    apnea_threshold_sec: f32,
    cpap_mode: u32,
) -> i32 {
    if !(8000..=192_000).contains(&sample_rate) {
        return -1;
    }
    let mode = match mode {
        0 => EmitterMode::LuckyChirp,
        1 => EmitterMode::WhiteNoise,
        _ => return -1,
    };
    let age_profile = match age {
        0 => AgeProfile::Adult,
        1 => AgeProfile::Child,
        2 => AgeProfile::Infant,
        _ => return -1,
    };
    if !(f_low_hz.is_finite() && f_high_hz.is_finite() && f_low_hz > 0.0 && f_high_hz > f_low_hz) {
        return -1;
    }

    clear_state();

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

    let st = Box::new(AbiState {
        engine: BreathBudEngine::new(config),
        rx: [0.0; FRAME_N],
        tx: [0.0; FRAME_N],
        telemetry: [0.0; TELEM_LEN],
        waterfall: [0.0; WATERFALL_BINS],
        waveform: [0.0; WAVEFORM_LEN],
        frames: 0,
    });
    unsafe {
        *STATE.0.get() = Some(st);
    }
    0
}

/// Pointer to the 1024 `f32` microphone frame the caller fills.
#[no_mangle]
pub extern "C" fn bb_rx_ptr() -> *mut f32 {
    match state_mut() {
        Some(s) => s.rx.as_mut_ptr(),
        None => core::ptr::null_mut(),
    }
}

/// Pointer to the 1024 `f32` transmit frame produced by the engine.
#[no_mangle]
pub extern "C" fn bb_tx_ptr() -> *const f32 {
    match state_ref() {
        Some(s) => s.tx.as_ptr(),
        None => core::ptr::null(),
    }
}

/// Process the frame in the RX buffer. Returns 0 on success, -2 when the engine
/// is not initialised.
#[no_mangle]
pub extern "C" fn bb_process_frame() -> i32 {
    let Some(s) = state_mut() else {
        return -2;
    };

    // `process_frame` needs `&[f32; N]`; take a copy so the caller keeps its view.
    let rx = s.rx;
    let t = s.engine.process_frame(&rx, &mut s.tx);
    s.frames += 1;
    write_telemetry(&mut s.telemetry, &t);

    let wf = s.engine.waterfall();
    let n = wf.len().min(WATERFALL_BINS);
    for k in 0..n {
        s.waterfall[k] = 20.0 * wf[k].max(1e-9).log10();
    }
    for k in n..WATERFALL_BINS {
        s.waterfall[k] = -180.0;
    }

    let tail = s.engine.filtered_tail(WAVEFORM_LEN);
    for i in 0..WAVEFORM_LEN {
        s.waveform[i] = tail.get(i).copied().unwrap_or(0.0) as f32;
    }
    0
}

/// Pointer to the telemetry block, valid after the first `bb_process_frame`.
#[no_mangle]
pub extern "C" fn bb_telemetry_ptr() -> *const f32 {
    match state_ref() {
        Some(s) => s.telemetry.as_ptr(),
        None => core::ptr::null(),
    }
}

/// Pointer to the range-time row: `|D_m[k]|` in dB for bins `0..512`.
#[no_mangle]
pub extern "C" fn bb_waterfall_ptr() -> *const f32 {
    match state_ref() {
        Some(s) => s.waterfall.as_ptr(),
        None => core::ptr::null(),
    }
}

/// Pointer to the band-passed displacement tail, mm.
#[no_mangle]
pub extern "C" fn bb_waveform_ptr() -> *const f32 {
    match state_ref() {
        Some(s) => s.waveform.as_ptr(),
        None => core::ptr::null(),
    }
}

#[no_mangle]
pub extern "C" fn bb_waterfall_bins() -> u32 {
    WATERFALL_BINS as u32
}

#[no_mangle]
pub extern "C" fn bb_waveform_len() -> u32 {
    WAVEFORM_LEN as u32
}

#[no_mangle]
pub extern "C" fn bb_frame_n() -> u32 {
    FRAME_N as u32
}

#[no_mangle]
pub extern "C" fn bb_telemetry_len() -> u32 {
    TELEM_LEN as u32
}

#[no_mangle]
pub extern "C" fn bb_frames_processed() -> f64 {
    state_ref().map(|s| s.frames as f64).unwrap_or(0.0)
}

/// Cancel an active escalation (screen tap or a confirmed vocal reply).
#[no_mangle]
pub extern "C" fn bb_ack_ok() {
    if let Some(s) = state_mut() {
        s.engine.acknowledge_user_ok();
    }
}

/// Stage 4: inject the scalar passive-audio result of one bioacoustics hop.
///
/// Raw audio never enters this ABI. `snore_dropout_s` is the OSA tracker's
/// silence duration, `recovery_gasp` marks the recovery snort/gasp, and
/// `cpap_leak` is the 4.0-7.5 kHz mask-leak flag. All are gated in the core.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn bb_set_passive_audio(
    gasp: f32,
    gasp_event: u32,
    snore: f32,
    wheeze: f32,
    cough: f32,
    cough_event: u32,
    speech_music_gate: u32,
    snore_dropout_s: f32,
    recovery_gasp: u32,
    cpap_leak: u32,
    hear_wheeze: f32,
    has_hear: u32,
) {
    if let Some(s) = state_mut() {
        s.engine.update_passive_audio(breathbud_core::PassiveAudioScores {
            gasp_prob: gasp.clamp(0.0, 1.0),
            gasp_event: gasp_event != 0,
            snore_prob: snore.clamp(0.0, 1.0),
            wheeze_prob: wheeze.clamp(0.0, 1.0),
            cough_prob: cough.clamp(0.0, 1.0),
            cough_event: cough_event != 0,
            speech_music_gate: speech_music_gate != 0,
            snore_dropout_s: snore_dropout_s.max(0.0),
            recovery_gasp: recovery_gasp != 0,
            cpap_leak: cpap_leak != 0,
            hear_verified_wheeze: if has_hear != 0 {
                Some(hear_wheeze.clamp(0.0, 1.0))
            } else {
                None
            },
        });
    }
}

/// Stage 6 hook: inject the 25 Hz chassis IMU RMS.
#[no_mangle]
pub extern "C" fn bb_set_imu(linear_accel_rms: f32) {
    if let Some(s) = state_mut() {
        s.engine.update_imu_vibration(linear_accel_rms.max(0.0));
    }
}

/// True when the engine exists.
#[no_mangle]
pub extern "C" fn bb_ready() -> i32 {
    i32::from(state_ref().is_some())
}

fn write_telemetry(out: &mut [f32; TELEM_LEN], t: &FrameTelemetry) {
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

#[inline]
fn bool_f(b: bool) -> f32 {
    if b {
        1.0
    } else {
        0.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use breathbud_core::waveforms::Pcg32;
    use std::sync::Mutex;

    /// The ABI is a singleton, so the tests that touch it run one at a time.
    static LOCK: Mutex<()> = Mutex::new(());

    fn test_config() -> EngineConfig {
        EngineConfig {
            sample_rate: 48000,
            mode: EmitterMode::LuckyChirp,
            age_profile: AgeProfile::Adult,
            f_low_hz: 18200.0,
            f_high_hz: 20500.0,
            apnea_threshold_sec: 10.0,
            cpap_mode: false,
        }
    }

    fn frame_stream(n: usize, seed: u64) -> Vec<[f32; FRAME_N]> {
        let mut rng = Pcg32::new(seed);
        let mut frames = Vec::with_capacity(n);
        for _ in 0..n {
            let mut f = [0.0f32; FRAME_N];
            for v in f.iter_mut() {
                *v = 0.02 * rng.next_unit();
            }
            // a slow moving echo so the range lock has something to find
            let idx = frames.len() as f32;
            f[96] += 0.05 * (0.5 * idx).sin();
            frames.push(f);
        }
        frames
    }

    fn snapshot(t: &FrameTelemetry) -> [f32; TELEM_LEN] {
        let mut o = [0.0f32; TELEM_LEN];
        o[0] = t.frame as f32;
        o[1] = t.state as u8 as f32;
        o[2] = t.event as u8 as f32;
        o[3] = t.fault as u8 as f32;
        o[4] = t.tier as f32;
        o[5] = t.sqi as f32;
        o[6] = t.snr_db;
        o[7] = t.bpm;
        o[8] = t.breath_intervals as f32;
        o[9] = t.displacement_mm;
        o[10] = t.tidal_pct_baseline;
        o[11] = t.hilbert_instability;
        o[12] = t.paradoxical_corr;
        o[13] = bool_f(t.paradoxical);
        o[14] = bool_f(t.hypopnea);
        o[15] = bool_f(t.agonal);
        o[16] = t.apnea_s;
        o[17] = t.motion_mm_s;
        o[18] = t.locked_range_cm;
        o[19] = t.locked_bin as f32;
        o[20] = bool_f(t.locked);
        o[21] = t.k0_bin as f32;
        o[22] = t.k0_level_db;
        o[23] = t.k0_cal_db;
        o[24] = t.k0_jitter_bins;
        o[25] = t.near_db;
        o[26] = t.far_db;
        o[27] = t.near_cal_db;
        o[28] = t.far_cal_db;
        o[29] = bool_f(t.bcg_present);
        o[30] = t.cough_count as f32;
        o[31] = t.bg_delta;
        o[32] = bool_f(t.body_present);
        o[33] = t.p2p_mm;
        o[34] = t.arc_centre[0];
        o[35] = t.arc_centre[1];
        o[36] = t.arc_radius;
        o[37] = t.arc_rms;
        o[38] = bool_f(t.arc_converged);
        o[39] = t.frame_rate_hz;
        o
    }

    #[test]
    fn layout_table_matches_len() {
        let _g = LOCK.lock().unwrap();
        assert_eq!(TELEM_LAYOUT.len(), TELEM_LEN);
        assert_eq!(TELEM_LAYOUT[TELEM_BPM], "bpm");
        assert_eq!(TELEM_LAYOUT[TELEM_STATE], "state");
        assert_eq!(TELEM_LAYOUT[TELEM_FRAME_RATE_HZ], "frame_rate_hz");
        assert_eq!(bb_telemetry_len(), TELEM_LEN as u32);
        assert_eq!(bb_waterfall_bins() as usize, WATERFALL_BINS);
        assert_eq!(bb_waveform_len() as usize, WAVEFORM_LEN);
        assert_eq!(bb_frame_n(), FRAME_N as u32);
        assert_eq!(bb_abi_version(), 4);
    }

    #[test]
    fn init_validates_arguments() {
        let _g = LOCK.lock().unwrap();
        assert_eq!(bb_init(0, 0, 0, 18000.0, 20000.0, 10.0, 0), -1);
        assert_eq!(bb_init(48000, 9, 0, 18000.0, 20000.0, 10.0, 0), -1);
        assert_eq!(bb_init(48000, 0, 7, 18000.0, 20000.0, 10.0, 0), -1);
        assert_eq!(bb_init(48000, 0, 0, 21000.0, 20000.0, 10.0, 0), -1);
        assert_eq!(bb_init(48000, 0, 0, 18200.0, 20500.0, 10.0, 0), 0);
        assert_eq!(bb_ready(), 1);
        clear_state();
        assert_eq!(bb_ready(), 0);
        assert_eq!(bb_process_frame(), -2);
        assert!(bb_telemetry_ptr().is_null());
    }

    #[test]
    fn buffers_are_stable_and_disjoint() {
        let _g = LOCK.lock().unwrap();
        assert_eq!(bb_init(48000, 0, 0, 18200.0, 20500.0, 10.0, 0), 0);
        let rx = bb_rx_ptr();
        let tx = bb_tx_ptr();
        let telem = bb_telemetry_ptr();
        let wf = bb_waterfall_ptr();
        let wave = bb_waveform_ptr();
        for p in [rx, tx as *mut f32, telem as *mut f32, wf as *mut f32, wave as *mut f32] {
            assert!(!p.is_null());
            assert_eq!((p as usize) % 4, 0, "buffer is not f32 aligned");
        }
        // RX and TX must not overlap: the worklet writes one while reading the other.
        let rx_span = (rx as usize, rx as usize + FRAME_N * 4);
        let tx_span = (tx as usize, tx as usize + FRAME_N * 4);
        assert!(rx_span.1 <= tx_span.0 || tx_span.1 <= rx_span.0, "rx and tx overlap");
        clear_state();
    }

    #[test]
    fn ffi_layout_matches_engine() {
        let _g = LOCK.lock().unwrap();
        let n = 220;
        let frames = frame_stream(n, 0xC0FF_EE01);

        // reference: the core API used directly
        let mut direct = BreathBudEngine::new(test_config());
        let mut tx = [0.0f32; FRAME_N];
        let mut reference: Vec<[f32; TELEM_LEN]> = Vec::with_capacity(n);
        for f in &frames {
            let t = direct.process_frame(f, &mut tx);
            reference.push(snapshot(&t));
        }

        // same input through the C ABI
        assert_eq!(bb_init(48000, 0, 0, 18200.0, 20500.0, 10.0, 0), 0);
        let rx = bb_rx_ptr();
        for (i, f) in frames.iter().enumerate() {
            unsafe {
                core::ptr::copy_nonoverlapping(f.as_ptr(), rx, FRAME_N);
            }
            assert_eq!(bb_process_frame(), 0, "frame {i} failed");
        }

        let telem = unsafe { core::slice::from_raw_parts(bb_telemetry_ptr(), TELEM_LEN) };
        let last = &reference[n - 1];
        for i in 0..TELEM_LEN {
            assert_eq!(
                telem[i],
                last[i],
                "telemetry index {i} ({}) differs: abi {} vs core {}",
                TELEM_LAYOUT[i],
                telem[i],
                last[i]
            );
        }
        assert_eq!(telem[TELEM_FRAME], n as f32);
        assert_eq!(telem[TELEM_FRAME_RATE_HZ], 46875.0 / 1000.0);

        // waterfall and waveform buffers carry the live rows
        let wf = unsafe { core::slice::from_raw_parts(bb_waterfall_ptr(), WATERFALL_BINS) };
        assert!(wf.iter().all(|v| v.is_finite()));
        assert!(wf.iter().any(|v| *v > -180.0));
        let wave = unsafe { core::slice::from_raw_parts(bb_waveform_ptr(), WAVEFORM_LEN) };
        assert!(wave.iter().all(|v| v.is_finite()));

        clear_state();
    }

    #[test]
    fn tx_buffer_holds_the_chirp() {
        let _g = LOCK.lock().unwrap();
        assert_eq!(bb_init(48000, 0, 0, 18200.0, 20500.0, 10.0, 0), 0);
        let rx = bb_rx_ptr();
        let tx = bb_tx_ptr();
        assert_eq!(bb_process_frame(), 0);
        let tx = unsafe { core::slice::from_raw_parts(tx, FRAME_N) };
        let rms = (tx[..512].iter().map(|v| (v * v) as f64).sum::<f64>() / 512.0).sqrt();
        assert!(rms > 0.2 && rms < 0.5, "tx rms {rms}");
        assert!(tx[512..].iter().all(|v| *v == 0.0), "guard is not silent");
        assert!(!rx.is_null());
        clear_state();
    }

    #[test]
    fn ack_and_hooks_are_safe_without_engine() {
        let _g = LOCK.lock().unwrap();
        clear_state();
        bb_ack_ok();
        bb_set_passive_audio(0.9, 1, 0.1, 0.2, 0.0, 0, 0, 0.0, 0, 0, 0.0, 0);
        bb_set_imu(0.1);
        assert_eq!(bb_frames_processed(), 0.0);

        assert_eq!(bb_init(48000, 1, 2, 6000.0, 16000.0, 10.0, 1), 0);
        bb_set_passive_audio(0.9, 1, 0.1, 0.2, 0.0, 0, 0, 0.0, 0, 1, 0.0, 0);
        bb_set_imu(0.05);
        assert_eq!(bb_process_frame(), 0);
        assert_eq!(bb_frames_processed(), 1.0);
        // mode B tx is continuous noise, not a chirp with a guard
        let tx = unsafe { core::slice::from_raw_parts(bb_tx_ptr(), FRAME_N) };
        assert!(tx[512..].iter().any(|v| v.abs() > 1e-4));
        clear_state();
    }
}
