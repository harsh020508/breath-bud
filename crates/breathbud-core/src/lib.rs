//! BreathBud shared DSP and bedside sentinel core (PRD v3.1, Stage 2).
//!
//! One [`BreathBudEngine`] consumes 1024-sample full-duplex frames at `46.875 Hz`
//! (48 kHz) and returns one [`FrameTelemetry`] scalar bundle. The whole per-frame
//! path is allocation free: every FFT plan, scratch buffer, ring and filter state
//! is built in [`BreathBudEngine::new`]. The crate is pure Rust and builds for
//! `wasm32-unknown-unknown`.
//!
//! Pipeline per frame (PRD 5.3, 5.4):
//! 1. analytic IQ matched filter against the frame transmitted 1 frame ago,
//! 2. direct-path anchor `k0`, sub-bin alignment and `e^{-j angle h[k0]}`,
//! 3. slow-time MTI `B_m = 0.985 B_{m-1} + 0.015 h~_m`, `D_m = h~_m - B_m`,
//! 4. range-bin lock every 2 s over a 10 s history,
//! 5. LM/PCA arc centring, unwrapped phase -> displacement in mm,
//! 6. age-stratified zero-phase Butterworth, BPM, tidal depth, Hilbert dPhi,
//!    dual-zone paradox correlation, SQI, BCG,
//! 7. the 6-state sentinel with passive-audio fusion.

pub mod metrics;
pub mod phase_tracker;
pub mod range_engine;
pub mod sim;
pub mod state_machine;
pub mod waveforms;

use rustfft::num_complex::Complex32;

use metrics::{BpmResult, Hilbert};
use phase_tracker::{fit_arc, BinLock, Iir4};
use range_engine::{bins_to_m, m_to_bins, RangeEngine, MTI_ALPHA};
use state_machine::{Sentinel, SentinelInput, Timings};

pub use state_machine::{Event, FaultCode, SentinelState};

pub use metrics::{bpm_from_crossings, p2p, pearson, signal_quality};
pub use phase_tracker::unwrap_phase;
pub use state_machine::{SentinelOutput, Timings as SentinelTimings};

/// Speed of sound in air at 20 C, m/s.
pub const SPEED_OF_SOUND: f32 = 343.0;

/// Samples per frame: 512 chirp + 512 guard.
pub const FRAME_N: usize = range_engine::FRAME_N;

/// Number of transmitted frames kept so the reference can lag the receive frame.
const TX_HIST: usize = 8;
/// Valid echo-lag candidates, in frames (1..=TX_HIST-1). The real lag depends on
/// the OS/HAL ring buffering and is found at runtime (PRD 5.3 step 4).
const LAG_MIN: usize = 1;
const LAG_MAX: usize = TX_HIST - 1;
/// Transmit RMS level before the adaptive gain (PRD 5.1: hard cap 75 %).
const TX_LEVEL: f32 = 0.35;
/// Adaptive gain limits (PRD 5.1): 5 %..75 % RMS.
const TX_GAIN_MIN: f32 = 0.05;
const TX_GAIN_MAX: f32 = 0.75;
/// Motion gate on the chest velocity, mm/s.
const MOTION_MM_S: f32 = 100.0;
/// Displacement p2p below this is too weak to trust the BPM estimate, mm.
const WEAK_P2P_MM: f32 = 3.0;
/// SQI cap while the signal is weak. Stays above the 25-point fault floor.
const WEAK_SQI_CAP: u8 = 34;
/// Minimum range-lock periodicity score that confirms a body in bed.
/// Still reflectors in an empty room score up to 0.20; real 1-8 mm breaths
/// score 0.29-0.82, so 0.25 keeps a margin on both sides.
const BODY_LOCK_SCORE_MIN: f32 = 0.25;
/// Heavy analysis period, frames (0.512 s).
const ANALYZE_EVERY: u64 = 24;
/// Range-lock period, frames (2 s at 46.875 Hz).
const LOCK_EVERY: u64 = 94;

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum EmitterMode {
    /// Pulsed compression C-FMCW (`LuckyChirp`).
    #[default]
    LuckyChirp,
    /// Deterministic band-limited white noise (`BreathJunior`).
    WhiteNoise,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum AgeProfile {
    #[default]
    Adult,
    Child,
    Infant,
}

impl AgeProfile {
    /// Age-stratified band-pass from PRD 5.4.
    pub fn band_hz(self) -> (f32, f32) {
        match self {
            AgeProfile::Adult => (0.10, 0.65),
            AgeProfile::Child => (0.20, 1.00),
            AgeProfile::Infant => (0.35, 1.35),
        }
    }

    pub fn brady_bpm(self) -> f32 {
        match self {
            AgeProfile::Adult => 8.0,
            AgeProfile::Child => 12.0,
            AgeProfile::Infant => 25.0,
        }
    }

    pub fn tachy_bpm(self) -> f32 {
        match self {
            AgeProfile::Adult => 28.0,
            AgeProfile::Child => 38.0,
            AgeProfile::Infant => 65.0,
        }
    }

    /// Highest rate the BPM estimator accepts as a breath interval. Anything
    /// faster is clipped as an artefact. Infant tachypnea reaches ~81 bpm, so the
    /// floor must sit above that (60 / 85 = 0.71 s).
    pub fn max_bpm(self) -> f32 {
        match self {
            AgeProfile::Adult => 50.0,
            AgeProfile::Child => 60.0,
            AgeProfile::Infant => 85.0,
        }
    }

    /// Default emitter: adults get the ultrasonic chirp, children and infants the
    /// `6-16 kHz` white noise (pets, hearing aids, budget mics).
    pub fn default_mode(self) -> EmitterMode {
        match self {
            AgeProfile::Adult => EmitterMode::LuckyChirp,
            _ => EmitterMode::WhiteNoise,
        }
    }

    /// Carrier band in Hz, with the 44.1 kHz fallback of PRD 5.1.
    pub fn default_band_hz(self, sample_rate: u32, mode: EmitterMode) -> (f32, f32) {
        match mode {
            EmitterMode::WhiteNoise => (6000.0, 16000.0),
            EmitterMode::LuckyChirp => {
                if sample_rate >= 46000 {
                    (18200.0, 20500.0)
                } else {
                    (17500.0, 19500.0)
                }
            }
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct EngineConfig {
    pub sample_rate: u32,
    pub mode: EmitterMode,
    pub age_profile: AgeProfile,
    pub f_low_hz: f32,
    pub f_high_hz: f32,
    pub apnea_threshold_sec: f32,
    pub cpap_mode: bool,
}

impl Default for EngineConfig {
    fn default() -> Self {
        let age = AgeProfile::Adult;
        let mode = age.default_mode();
        let (lo, hi) = age.default_band_hz(48000, mode);
        EngineConfig {
            sample_rate: 48000,
            mode,
            age_profile: age,
            f_low_hz: lo,
            f_high_hz: hi,
            apnea_threshold_sec: 15.0,
            cpap_mode: false,
        }
    }
}

impl EngineConfig {
    /// Production timings: 15 s apnea floor, 10-minute fall timer.
    pub fn production() -> Self {
        EngineConfig::default()
    }

    /// Demo timing preset: flatline gate 12 s, ladder Tier 1/2/3 at
    /// T+12 / T+18 / T+24 s.
    pub fn demo() -> Self {
        EngineConfig {
            apnea_threshold_sec: 12.0,
            ..Default::default()
        }
    }

    pub fn infant() -> Self {
        EngineConfig {
            age_profile: AgeProfile::Infant,
            mode: EmitterMode::WhiteNoise,
            f_low_hz: 6000.0,
            f_high_hz: 16000.0,
            apnea_threshold_sec: 10.0,
            ..Default::default()
        }
    }
}

/// Asynchronous scores from the passive bioacoustics worker (PRD 6).
///
/// The worker owns all raw audio. Only these scalars and one-shot event flags
/// ever cross into the Rust DSP core; no sample buffer is passed to the engine.
#[derive(Clone, Copy, Debug, Default)]
pub struct PassiveAudioScores {
    pub gasp_prob: f32,
    /// A distinct gasp onset in this hop. Combined with `gasp_prob` rising edges,
    /// this is what the agonal counter counts.
    pub gasp_event: bool,
    pub snore_prob: f32,
    pub wheeze_prob: f32,
    pub cough_prob: f32,
    /// A distinct cough onset in this hop.
    pub cough_event: bool,
    pub speech_music_gate: bool,
    /// Seconds the OSA snore-dropout tracker has been silent.
    pub snore_dropout_s: f32,
    /// The dropout ended in a snort/gasp: the OSA recovery signature.
    pub recovery_gasp: bool,
    /// CPAP companion hiss detector reports a mask leak / disconnection.
    pub cpap_leak: bool,
    pub hear_verified_wheeze: Option<f32>,
}

/// One frame of scalar telemetry, the `25 Hz` local UI payload of PRD 11.1.
#[derive(Clone, Copy, Debug, Default)]
pub struct FrameTelemetry {
    pub frame: u64,
    pub state: SentinelState,
    pub event: Event,
    pub fault: FaultCode,
    pub tier: u8,
    /// 0..100 signal quality index.
    pub sqi: u8,
    /// In-band CIR peak-to-floor SNR, dB.
    pub snr_db: f32,
    /// Respiration rate, breaths per minute.
    pub bpm: f32,
    /// Number of accepted breath intervals in the last window.
    pub breath_intervals: u8,
    /// Instantaneous chest displacement, mm.
    pub displacement_mm: f32,
    /// Tidal depth as a percentage of the 10-minute baseline.
    pub tidal_pct_baseline: f32,
    /// Hilbert phase-memory instability.
    pub hilbert_instability: f32,
    /// Pearson r between the chest and abdomen zones.
    pub paradoxical_corr: f32,
    pub paradoxical: bool,
    pub hypopnea: bool,
    pub agonal: bool,
    /// Seconds since the last detected breath.
    pub apnea_s: f32,
    /// Chest velocity of this frame, mm/s.
    pub motion_mm_s: f32,
    pub locked_range_cm: f32,
    pub locked_bin: usize,
    pub locked: bool,
    pub k0_bin: i32,
    pub k0_level_db: f32,
    pub k0_cal_db: f32,
    pub k0_jitter_bins: f32,
    /// Near field (0-15 cm) and far field (35-160 cm) peak levels, dB.
    pub near_db: f32,
    pub far_db: f32,
    /// Calibration references for the same two levels, dB.
    pub near_cal_db: f32,
    pub far_cal_db: f32,
    pub bcg_present: bool,
    pub cough_count: u32,
    /// `||B_now - B_pre||` of the exit signature.
    pub bg_delta: f32,
    /// The retained background still shows a body echo.
    pub body_present: bool,
    /// Peak-to-peak of the filtered displacement over the last 8 s, mm.
    pub p2p_mm: f32,
    /// Arc centre used for phase centring, and its radius / residual.
    pub arc_centre: [f32; 2],
    pub arc_radius: f32,
    pub arc_rms: f32,
    pub arc_converged: bool,
    pub frame_rate_hz: f32,
}

// ---------------------------------------------------------------------------
// Small fixed-size rings
// ---------------------------------------------------------------------------

struct Ring {
    buf: Vec<f64>,
    head: usize,
    filled: usize,
}

impl Ring {
    fn new(n: usize) -> Self {
        Ring {
            buf: vec![0.0; n.max(1)],
            head: 0,
            filled: 0,
        }
    }

    #[inline]
    fn push(&mut self, v: f64) {
        self.buf[self.head] = v;
        self.head = (self.head + 1) % self.buf.len();
        if self.filled < self.buf.len() {
            self.filled += 1;
        }
    }

    /// Copy the oldest -> newest values into `out`, return the count written.
    fn ordered(&self, out: &mut [f64]) -> usize {
        let cap = self.buf.len();
        let m = self.filled.min(out.len());
        let start = (self.head + cap - self.filled) % cap;
        let start = start + (self.filled - m);
        for i in 0..m {
            out[i] = self.buf[(start + i) % cap];
        }
        m
    }
}

struct CRing {
    buf: Vec<Complex32>,
    head: usize,
    filled: usize,
}

impl CRing {
    fn new(n: usize) -> Self {
        CRing {
            buf: vec![Complex32::new(0.0, 0.0); n.max(1)],
            head: 0,
            filled: 0,
        }
    }

    #[inline]
    fn push(&mut self, v: Complex32) {
        self.buf[self.head] = v;
        self.head = (self.head + 1) % self.buf.len();
        if self.filled < self.buf.len() {
            self.filled += 1;
        }
    }

    fn ordered(&self, out: &mut [Complex32]) -> usize {
        let cap = self.buf.len();
        let m = self.filled.min(out.len());
        let start = (self.head + cap - self.filled) % cap;
        let start = start + (self.filled - m);
        for i in 0..m {
            out[i] = self.buf[(start + i) % cap];
        }
        m
    }
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

pub struct BreathBudEngine {
    pub config: EngineConfig,

    fs: f32,
    fps: f32,
    f_lo: f32,
    f_hi: f32,
    /// Metres of range per radian of unwrapped phase.
    m_per_rad: f32,

    rg: RangeEngine,
    bl: BinLock,
    sentinel: Sentinel,
    filt_age: Iir4,
    filt_stream: Iir4,
    filt_bcg: Iir4,
    hilbert: Hilbert,
    noise: waveforms::WhiteNoiseGen,

    tx_hist: Vec<[f32; FRAME_N]>,
    tx_head: usize,
    tx_buf: [f32; FRAME_N],
    ref_buf: [f32; FRAME_N],

    /// `|D_m[k]|`, the waterfall input.
    d_mag: Vec<f32>,
    /// `|h~_m[k]|`, the range-lock input: the MTI residual absorbs slow breathing,
    /// the aligned envelope does not.
    h_mag: Vec<f32>,
    /// `B` snapshot captured when the subject left the tracking window.
    bg_pre: Vec<Complex32>,
    /// Noise floor of the empty room, latched at calibration.
    cal_floor: f32,
    /// RMS of `|B|` over the tracking span: the "body present" factor.
    body_rms: f32,
    /// Same, latched at calibration.
    cal_body_rms: f32,

    series: Vec<f64>,
    filtered: Vec<f64>,
    scratch: Vec<f64>,
    buf_a: Vec<f64>,
    buf_b: Vec<f64>,
    cpts_a: Vec<Complex32>,
    cpts_b: Vec<Complex32>,

    disp: Ring,
    chest_disp: Ring,
    abdo_disp: Ring,
    chest_cplx: CRing,
    abdo_cplx: CRing,
    p2p_hist: Vec<f32>,
    p2p_head: usize,
    p2p_filled: usize,

    frame: u64,
    /// Selected echo lag in frames and its locked matched-filter score.
    tx_lag: usize,
    lag_score: f32,
    lag_bad: u8,
    /// Adaptive transmit gain, RMS (PRD 5.1).
    tx_gain: f32,
    k0_locked: i32,
    calibrated: bool,
    cal_max: [f32; 3],
    cal_ref: [f32; 3],

    chest_bin: usize,
    chest_c: (f32, f32),
    chest_phase: f64,
    chest_wrap: f64,
    abdo_bin: usize,
    abdo_c: (f32, f32),
    abdo_phase: f64,
    abdo_wrap: f64,

    prev_disp_mm: f32,
    motion_hist: [f32; 16],
    motion_head: usize,
    /// Seconds since the last motion burst above the gate.
    burst_age: f32,
    /// Seconds the body echo has been missing.
    body_gone_s: f32,
    body_ok: bool,
    /// The torso echo was confirmed by a breath or a motion burst. A static
    /// reflector in an empty room must not count as a body.
    body_seen: bool,
    stream_filt: f64,
    stream_prev: f64,
    apnea_s: f32,
    breath_this_frame: bool,

    bpm: f32,
    bpm_intervals: u8,
    tidal_pct: f32,
    instability: f32,
    corr: f32,
    sqi: u8,
    snr_db: f32,
    p2p8: f32,
    /// Peak-to-peak over the last 4 s: the breath-detector gate.
    p2p_gate: f32,
    bcg: bool,
    cough_count: u32,
    cough_last_frame: i64,
    arc_r: f32,
    arc_rms: f32,
    arc_ok: bool,

    motion_mm_s: f32,
    k0_level_db: f32,
    k0_jitter: f32,
    near_db: f32,
    far_db: f32,
    bg_delta: f32,
    exit_signature: bool,

    prev_state: SentinelState,
    agonal_now: bool,
    agonal_active: bool,
    passive: PassiveAudioScores,
    imu_rms: f32,
    gasp_frames: [u64; 8],
    gasp_n: usize,
}

impl BreathBudEngine {
    pub fn new(config: EngineConfig) -> Self {
        let fs = config.sample_rate.max(8000) as f32;
        let fps = fs / FRAME_N as f32;
        let nyq = 0.5 * fs;

        let (mut f_lo, mut f_hi) = (config.f_low_hz, config.f_high_hz);
        f_lo = f_lo.clamp(200.0, nyq * 0.9);
        f_hi = f_hi.clamp(f_lo + 200.0, nyq * 0.98);

        let bpm_win = (40.0 * fps).round().max(64.0) as usize;
        let short_win = (8.0 * fps).round().max(32.0) as usize;
        let arc_win = (20.0 * fps).round().max(64.0) as usize;

        let band = config.age_profile.band_hz();
        let timings = if config.apnea_threshold_sec <= 12.0 {
            let mut t = Timings::demo_preset();
            t.apnea_s = config.apnea_threshold_sec;
            t
        } else {
            let mut t = Timings::production();
            t.apnea_s = config.apnea_threshold_sec;
            t
        };

        let rg = RangeEngine::new(FRAME_N, fs, f_lo, f_hi);
        let f_carrier = 0.5 * (f_lo + f_hi);
        let lam = SPEED_OF_SOUND / f_carrier;

        let mut eng = BreathBudEngine {
            config,
            fs,
            fps,
            f_lo,
            f_hi,
            m_per_rad: lam / (4.0 * core::f32::consts::PI),

            rg,
            bl: BinLock::new(fps, fs, FRAME_N, 0.35, 1.35, band),
            sentinel: Sentinel::new(timings),
            filt_age: Iir4::butterworth_bp(fps as f64, band.0 as f64, band.1 as f64),
            filt_stream: Iir4::butterworth_bp(fps as f64, band.0 as f64, band.1 as f64),
            filt_bcg: Iir4::butterworth_bp(fps as f64, 0.8, 2.5),
            hilbert: Hilbert::new(512),
            noise: waveforms::WhiteNoiseGen::new(fs, 6000.0, 16000.0, 0x5EED_1234, TX_LEVEL),

            tx_hist: vec![[0.0f32; FRAME_N]; TX_HIST],
            tx_head: 0,
            tx_buf: [0.0f32; FRAME_N],
            ref_buf: [0.0f32; FRAME_N],

            d_mag: vec![0.0f32; FRAME_N],
            h_mag: vec![0.0f32; FRAME_N],
            bg_pre: vec![Complex32::new(0.0, 0.0); FRAME_N],
            cal_floor: 0.0,
            body_rms: 0.0,
            cal_body_rms: 0.0,

            series: vec![0.0f64; bpm_win],
            filtered: vec![0.0f64; bpm_win],
            scratch: vec![0.0f64; bpm_win],
            buf_a: vec![0.0f64; short_win],
            buf_b: vec![0.0f64; short_win],
            cpts_a: vec![Complex32::new(0.0, 0.0); arc_win],
            cpts_b: vec![Complex32::new(0.0, 0.0); arc_win],

            disp: Ring::new(bpm_win),
            chest_disp: Ring::new(short_win),
            abdo_disp: Ring::new(short_win),
            chest_cplx: CRing::new(arc_win),
            abdo_cplx: CRing::new(arc_win),
            p2p_hist: vec![0.0f32; 1200],
            p2p_head: 0,
            p2p_filled: 0,

            frame: 0,
            tx_lag: 1,
            lag_score: 0.0,
            lag_bad: 0,
            tx_gain: TX_LEVEL,
            k0_locked: -1,
            calibrated: false,
            cal_max: [-120.0; 3],
            cal_ref: [-120.0; 3],

            chest_bin: m_to_bins(0.60, fs) as usize,
            chest_c: (0.0, 0.0),
            chest_phase: 0.0,
            chest_wrap: 0.0,
            abdo_bin: m_to_bins(0.74, fs) as usize,
            abdo_c: (0.0, 0.0),
            abdo_phase: 0.0,
            abdo_wrap: 0.0,

            prev_disp_mm: 0.0,
            motion_hist: [0.0; 16],
            motion_head: 0,
            burst_age: 100.0,
            body_gone_s: 0.0,
            body_ok: false,
            body_seen: false,
            stream_filt: 0.0,
            stream_prev: 0.0,
            apnea_s: 0.0,
            breath_this_frame: false,

            bpm: 0.0,
            bpm_intervals: 0,
            tidal_pct: 100.0,
            instability: 0.0,
            corr: 0.0,
            sqi: 0,
            snr_db: 0.0,
            p2p8: 0.0,
            p2p_gate: 0.0,
            bcg: false,
            cough_count: 0,
            cough_last_frame: -1_000_000,
            arc_r: 0.0,
            arc_rms: 0.0,
            arc_ok: false,

            motion_mm_s: 0.0,
            k0_level_db: -120.0,
            k0_jitter: 0.0,
            near_db: -120.0,
            far_db: -120.0,
            bg_delta: 0.0,
            exit_signature: false,

            prev_state: SentinelState::Calibrating,
            agonal_now: false,
            agonal_active: false,
            passive: PassiveAudioScores::default(),
            imu_rms: 0.0,
            gasp_frames: [0; 8],
            gasp_n: 0,
        };

        // Prime the transmit history so the first frame has a reference.
        for _ in 0..TX_HIST {
            eng.fill_tx();
            let head = eng.tx_head;
            eng.tx_hist[head].copy_from_slice(&eng.tx_buf);
            eng.tx_head = (head + 1) % TX_HIST;
        }
        eng
    }

    // -- public, allocation free ------------------------------------------------

    /// Copy the primed transmit waveform without advancing the frame counter.
    pub fn copy_tx_frame(&self, tx_out: &mut [f32; FRAME_N]) {
        tx_out.copy_from_slice(&self.tx_buf);
    }

    /// Fill `tx_out` with the next transmit frame and process `rx_in`.
    ///
    /// `rx_in` is the echo of a frame emitted an unknown `tx_lag` frames earlier;
    /// the lag is found at runtime during calibration (PRD 5.3 step 4).
    pub fn process_frame(&mut self, rx_in: &[f32; FRAME_N], tx_out: &mut [f32; FRAME_N]) -> FrameTelemetry {
        self.frame += 1;
        let fps = self.fps;
        let dt = 1.0 / fps;

        // 1. matched filter against the transmitted frame with the locked echo lag.
        // During calibration (and after a sudden score collapse) search every lag
        // and lock the one whose CIR has the highest peak-to-floor ratio.
        let search = (!self.calibrated && (self.frame <= 2 || self.frame % 8 == 1)) || self.lag_bad >= 10;
        if search {
            let mut best_lag = self.tx_lag;
            let mut best_score = -1.0f32;
            for lag in LAG_MIN..=LAG_MAX {
                self.cir_with_lag(rx_in, lag);
                let s = self.lag_score_ratio();
                if s > best_score {
                    best_score = s;
                    best_lag = lag;
                }
            }
            self.cir_with_lag(rx_in, best_lag);
            self.tx_lag = best_lag;
            self.lag_score = best_score.max(1.0);
            self.lag_bad = 0;
        } else {
            self.cir_with_lag(rx_in, self.tx_lag);
            let s = self.lag_score_ratio();
            if self.calibrated {
                if s < 0.5 * self.lag_score {
                    self.lag_bad = self.lag_bad.saturating_add(1);
                } else {
                    self.lag_bad = 0;
                    self.lag_score = 0.99 * self.lag_score + 0.01 * s;
                }
            } else {
                self.lag_bad = 0;
                if s > self.lag_score {
                    self.lag_score = s;
                }
            }
        }

        // 2. direct-path anchor, sub-bin alignment, phase normalisation.
        // The integer bin is latched once: re-searching it every frame lets it hop
        // by one bin, which would inject a 2.5 rad phase step into every echo.
        // Re-acquire until calibration has passed: on the very first frames the
        // microphone still holds silence and the peak would latch on noise.
        if self.k0_locked < 0 || !self.calibrated {
            self.k0_locked = self.rg.acquire_k0();
        } else if self.k0_locked >= 0 {
            // Slow drift tracking around the anchor with hysteresis, so noise or
            // a single jittered frame never moves it.
            let cand = self.rg.track_k0(self.k0_locked, 2.0);
            if cand != self.k0_locked {
                let n = FRAME_N as i32;
                let cur = self.rg.mag[self.k0_locked.rem_euclid(n) as usize];
                let new = self.rg.mag[cand.rem_euclid(n) as usize];
                if new > 1.5 * cur {
                    self.k0_locked = cand;
                }
            }
        }
        let sub = self.rg.parabolic_peak(self.k0_locked.max(0));
        let shift = self.rg.smooth_anchor(sub);
        self.rg.align(shift);
        self.rg.mti(MTI_ALPHA);
        self.k0_jitter = self.rg.k0_jitter_bins;

        // 3. levels: anchor, near field, far field (relative to the direct path)
        let near_hi = m_to_bins(0.15, self.fs).round() as usize;
        let far_lo = m_to_bins(0.35, self.fs).round() as usize;
        let far_hi = (m_to_bins(1.60, self.fs).round() as usize).min(FRAME_N / 2 - 1);

        let k0_mag = self.rg.aligned[0].norm();
        self.k0_level_db = 20.0 * (k0_mag.max(1e-9)).log10();

        // Skip the anchor's own main lobe (the fractional-delay kernel of the
        // simulator and of a real speaker smears it over ~8 bins): the direct path
        // itself is not an occluder, only coupling in front of it is.
        let mut near = 0.0f32;
        for k in 12..near_hi.min(FRAME_N / 2) {
            near = near.max(self.rg.aligned[k].norm());
        }
        let mut far = 0.0f32;
        for k in far_lo..far_hi {
            far = far.max(self.rg.aligned[k].norm());
        }
        self.near_db = 20.0 * (near.max(1e-9)).log10();
        self.far_db = 20.0 * (far.max(1e-9)).log10();
        if !self.calibrated {
            self.cal_max[0] = self.cal_max[0].max(self.k0_level_db);
            self.cal_max[1] = self.cal_max[1].max(self.near_db);
            self.cal_max[2] = self.cal_max[2].max(self.far_db);
            self.cal_body_rms = self.cal_body_rms.max(self.body_rms);
        }

        // SNR: track-window peak over the far floor
        let mut peak = 0.0f32;
        for k in m_to_bins(0.30, self.fs) as usize..far_hi {
            peak = peak.max(self.rg.aligned[k].norm());
        }
        let floor = self.noise_floor().max(0.5 * self.cal_floor);
        self.snr_db = (20.0 * (peak.max(1e-9) / floor.max(1e-12)).log10()).clamp(0.0, 90.0);

        // 4. |D| waterfall input and the 2 s range lock
        for k in 0..FRAME_N {
            self.d_mag[k] = self.rg.d[k].norm();
            self.h_mag[k] = self.rg.aligned[k].norm();
        }
        self.bl.push(&self.h_mag, self.frame);
        if self.frame % LOCK_EVERY == 0 {
            self.bl.update();
        }

        // 5. displacement from the locked bin (LM/PCA arc centring + unwrap)
        if self.bl.locked {
            self.chest_bin = self.bl.bin.min(FRAME_N / 2 - 2);
        }
        let abdo_span = m_to_bins(0.14, self.fs).round() as usize;
        self.abdo_bin = (self.chest_bin + abdo_span).min(FRAME_N / 2 - 2);

        let disp_mm = self.update_phase_mm();
        // Velocity over 0.256 s: a one-frame phase slip cannot trip it, a turn can.
        let lag = 12usize;
        let prev = self.motion_hist[(self.motion_head + 16 - lag % 16) % 16];
        self.motion_hist[self.motion_head] = disp_mm;
        self.motion_head = (self.motion_head + 1) % 16;
        self.motion_mm_s = ((disp_mm - prev).abs() / (lag as f32 / fps)).max(0.0);
        if self.motion_mm_s > MOTION_MM_S {
            self.burst_age = 0.0;
        } else {
            self.burst_age += dt;
        }
        self.prev_disp_mm = disp_mm;
        self.disp.push(disp_mm as f64);

        // 6. breath gate on the streaming band-passed trace
        self.stream_filt = self.filt_stream.step(disp_mm as f64);
        self.breath_this_frame = false;
        if self.p2p_gate > 0.6 && self.stream_prev <= 0.0 && self.stream_filt > 0.0 {
            self.breath_this_frame = true;
            self.apnea_s = 0.0;
        }
        self.stream_prev = self.stream_filt;
        if !self.breath_this_frame {
            self.apnea_s += dt;
        }

        // 7. 2-factor exit signature: a motion burst AND the body echo is gone
        self.bg_delta = self.rg.background_delta(&self.bg_pre, far_lo.max(1), far_hi);
        let mut body_sum = 0.0f64;
        let mut body_n = 0usize;
        for k in far_lo.max(1)..far_hi {
            body_sum += self.rg.aligned[k].norm_sqr() as f64;
            body_n += 1;
        }
        self.body_rms = (body_sum / body_n.max(1) as f64).sqrt() as f32;
        self.body_ok = self.cal_body_rms > 0.0 && self.body_rms > 0.50 * self.cal_body_rms;
        if self.body_ok {
            self.body_gone_s = 0.0;
            // Confirm a body only when the range lock sees breathing periodicity,
            // so a static reflector in an empty room cannot count as one.
            if self.bl.locked && self.bl.score >= BODY_LOCK_SCORE_MIN {
                self.body_seen = true;
            }
        } else {
            self.body_gone_s += dt;
            if self.body_gone_s > 1.0 {
                self.body_seen = false;
            }
        }
        let body_lost = self.body_gone_s > 1.0;
        // factor 1: the multi-bin body echo is gone (debounced)
        // factor 2: the retained background moved away from the pre-exit state
        self.exit_signature = matches!(
            self.prev_state,
            SentinelState::MotionPause | SentinelState::BedEmpty
        ) && body_lost
            && self.bg_delta > 0.02;
        // keep the pre-exit background fresh while the subject is in bed
        if self.body_ok && self.prev_state == SentinelState::Monitoring {
            self.bg_pre.copy_from_slice(&self.rg.b);
            self.bg_delta = 0.0;
        }

        // 7b. adaptive transmit gain: ramp up until SNR >= 15 dB, ease down
        // when the echo is very strong (PRD 5.1, hard cap 75 %).
        if self.frame % 8 == 0 {
            if self.snr_db < 15.0 {
                self.tx_gain = (self.tx_gain * 1.02).min(TX_GAIN_MAX);
            } else if self.snr_db > 30.0 {
                self.tx_gain = (self.tx_gain * 0.998).max(TX_GAIN_MIN);
            }
        }

        // 8. heavy analysis every 24 frames
        if self.frame % ANALYZE_EVERY == 0 {
            self.analyze();
        }

        // 9. calibration latch
        if !self.calibrated && self.sentinel.state == SentinelState::Monitoring {
            self.calibrated = true;
            self.cal_ref = self.cal_max;
            self.cal_floor = self.noise_floor();
            self.cal_body_rms = self.cal_body_rms.max(1e-6);
        }

        // 10. sentinel step
        let muted = self.calibrated && self.k0_level_db < self.cal_ref[0] - 15.0;
        // A soft occluder sits inside the direct path's resolution cell (the 2 kHz
        // chirp spans ~24 bins), so it can only lift the near level, not resolve:
        // 4 dB of lift together with a 15 dB collapse of the body echo is the pair.
        let occluded = self.calibrated
            && self.near_db > self.cal_ref[1] + 4.0
            && self.far_db < self.cal_ref[2] - 15.0;

        let agonal = self.agonal_now;
        self.agonal_now = false;
        if agonal {
            self.agonal_active = true;
        }

        let tachypnea = self.bpm > self.config.age_profile.tachy_bpm();
        let paradoxical = self.corr < -0.5;
        let gate = self.passive.speech_music_gate;
        // CPAP Companion: the blower dominates the 4-7.5 kHz band, so snore
        // dropout is not a usable OSA feature. The hiss detector covers leak.
        let snore_dropout_s = if self.config.cpap_mode || gate {
            0.0
        } else {
            self.passive.snore_dropout_s
        };
        let recovery_gasp = self.passive.recovery_gasp && !gate;
        let cpap_leak = self.config.cpap_mode && self.passive.cpap_leak;

        let input = SentinelInput {
            dt,
            motion: if self.motion_mm_s > MOTION_MM_S {
                self.motion_mm_s
            } else if body_lost && self.prev_state == SentinelState::Monitoring {
                // the torso echo vanished: that is an exit event for the sentinel
                1.0
            } else {
                0.0
            },
            // once the body echo is back the exit residual no longer applies
            bg_delta: if self.body_ok { 0.0 } else { self.bg_delta },
            exit_signature: self.exit_signature,
            sqi: self.sqi,
            body_present: self.body_ok && self.body_seen,
            muted,
            occluded,
            route_hijack: false,
            imu_vibration: self.imu_bad(),
            apnea_s: self.apnea_s,
            bpm: self.bpm,
            brady_bpm: self.config.age_profile.brady_bpm(),
            breath_detected: self.breath_this_frame,
            paradoxical,
            tachypnea,
            agonal,
            wheeze_verified: self.wheeze_verified(),
            snore_dropout_s,
            recovery_gasp,
            speech_music_gate: gate,
            cpap_leak,
        };
        let out = self.sentinel.step(&input);

        // 10b. entering a sensor fault clears the calibration latch, so the
        // anchor is re-acquired and cal_ref is refreshed on the 3 s recalibration.
        if out.state == SentinelState::SensorFault && self.prev_state != SentinelState::SensorFault {
            self.calibrated = false;
            self.k0_locked = -1;
            self.cal_max = [-120.0; 3];
            self.cal_body_rms = 0.0;
            self.body_seen = false;
        }

        // 11. background snapshot on the way out of the bed
        if out.state == SentinelState::MotionPause && self.prev_state != SentinelState::MotionPause {
            self.bg_pre.copy_from_slice(&self.rg.b);
        }
        if out.state == SentinelState::Monitoring && self.prev_state == SentinelState::MotionPause {
            self.agonal_active = false;
        }
        if out.state == SentinelState::BedEmpty
            || (out.state == SentinelState::Monitoring && self.prev_state == SentinelState::BedEmpty)
        {
            self.apnea_s = 0.0;
        }
        self.prev_state = out.state;

        // 12. next transmit frame
        self.fill_tx();
        let head = self.tx_head;
        self.tx_hist[head].copy_from_slice(&self.tx_buf);
        self.tx_head = (head + 1) % TX_HIST;
        tx_out.copy_from_slice(&self.tx_buf);

        self.telemetry(out)
    }

    /// Inject passive-audio scores from the bioacoustics worker (YAMNet / HeAR).
    pub fn update_passive_audio(&mut self, scores: PassiveAudioScores) {
        let gate = scores.speech_music_gate;
        let rising = scores.gasp_prob >= 0.6 && self.passive.gasp_prob < 0.6;
        let gasp_edge = (scores.gasp_event || rising) && !gate;
        let cough_edge = scores.cough_event && !self.passive.cough_event && !gate;
        self.passive = scores;

        if gasp_edge {
            self.gasp_frames[self.gasp_n % 8] = self.frame;
            self.gasp_n = self.gasp_n.wrapping_add(1);
        }
        // Acoustic cough count: rising edge only, 1 s refractory.
        if cough_edge && (self.frame as i64 - self.cough_last_frame) as f32 >= self.fps {
            self.cough_count = self.cough_count.saturating_add(1);
            self.cough_last_frame = self.frame as i64;
        }

        // Agonal bypass: >=2 distinct gasps inside 30 s, speech/music gate OFF,
        // and irregular or collapsed sonar. This is an OR with the flatline
        // timer, not a replacement for it.
        let window = 30.0 * self.fps;
        let mut recent = 0usize;
        for i in 0..8usize {
            let f = self.gasp_frames[i];
            if f > 0 && (self.frame as f32 - f as f32) <= window {
                recent += 1;
            }
        }
        let collapsed_sonar = self.apnea_s >= 3.0 || self.instability >= 0.35;
        if recent >= 2 && !gate && collapsed_sonar {
            self.agonal_now = true;
            self.gasp_frames = [0; 8];
            self.gasp_n = 0;
        }
    }

    /// Inject 25 Hz chassis IMU acceleration magnitude (Android).
    pub fn update_imu_vibration(&mut self, linear_accel_rms: f32) {
        self.imu_rms = linear_accel_rms;
    }

    /// Cancel an active escalation after a vocal reply or a screen tap.
    pub fn acknowledge_user_ok(&mut self) {
        self.sentinel.acknowledge();
        self.agonal_active = false;
    }

    // -- accessors --------------------------------------------------------------

    pub fn frame_rate_hz(&self) -> f32 {
        self.fps
    }

    pub fn state(&self) -> SentinelState {
        self.sentinel.state
    }

    pub fn sentinel(&self) -> &Sentinel {
        &self.sentinel
    }

    /// Locked one-way range in metres (relative to the direct path), 0 if unlocked.
    pub fn locked_range_m(&self) -> f32 {
        if self.bl.locked {
            bins_to_m(self.bl.bin as f32, self.fs)
        } else {
            0.0
        }
    }

    /// Diagnostic: range-lock state and its periodicity score.
    pub fn debug_lock(&self) -> (bool, f32) {
        (self.bl.locked, self.bl.score)
    }

    /// `|D_m[k]|` of the last frame, for the waterfall view.
    pub fn waterfall(&self) -> &[f32] {
        &self.d_mag
    }

    /// Diagnostic: the sub-bin anchor shift used for alignment, in bins.
    pub fn k0_sub_bins(&self) -> f32 {
        self.rg.k0_sub
    }

    /// Diagnostic: `|h|` at the locked chest bin of the aligned CIR.
    pub fn chest_mag(&self) -> f32 {
        self.rg.aligned[self.chest_bin].norm()
    }

    /// Diagnostic: `|h|` at one bin of the aligned CIR.
    pub fn aligned_mag_at(&self, k: usize) -> f32 {
        self.rg.aligned[k].norm()
    }

    /// Diagnostic: largest `|h|` and its bin in `0..512` of the aligned CIR.
    pub fn aligned_peak(&self) -> (usize, f32) {
        let mut best = 0usize;
        let mut v = 0.0f32;
        for k in 0..FRAME_N / 2 {
            let m = self.rg.aligned[k].norm();
            if m > v {
                v = m;
                best = k;
            }
        }
        (best, v)
    }

    /// Diagnostic: `|h|` at one bin of the raw CIR.
    pub fn raw_mag_at(&self, k: usize) -> f32 {
        self.rg.mag[k]
    }

    /// Diagnostic: largest `|h|` and its bin in `0..512` of the raw CIR.
    pub fn raw_peak(&self) -> (usize, f32) {
        let mut best = 0usize;
        let mut v = 0.0f32;
        for k in 0..FRAME_N / 2 {
            if self.rg.mag[k] > v {
                v = self.rg.mag[k];
                best = k;
            }
        }
        (best, v)
    }

    /// Diagnostic: unwrapped chest phase in radians.
    pub fn chest_phase_rad(&self) -> f64 {
        self.chest_phase
    }

    /// Diagnostic: the last `n` samples of the zero-phase band-passed displacement.
    pub fn filtered_tail(&self, n: usize) -> &[f64] {
        let len = self.filtered.len();
        let n = n.min(len);
        &self.filtered[len - n..]
    }

    // -- internals --------------------------------------------------------------

    fn fill_tx(&mut self) {
        match self.config.mode {
            EmitterMode::LuckyChirp => waveforms::chirp_frame(
                self.f_lo,
                self.f_hi,
                self.fs,
                FRAME_N / 2,
                TX_LEVEL,
                &mut self.tx_buf,
            ),
            EmitterMode::WhiteNoise => {
                self.noise.fill(&mut self.tx_buf);
            }
        }
        let gain = (self.tx_gain / TX_LEVEL).clamp(TX_GAIN_MIN / TX_LEVEL, TX_GAIN_MAX / TX_LEVEL);
        if (gain - 1.0).abs() > 1e-6 {
            for v in self.tx_buf.iter_mut() {
                *v *= gain;
            }
        }
    }

    /// Run the matched filter against the transmit frame emitted `lag` frames ago.
    fn cir_with_lag(&mut self, rx_in: &[f32; FRAME_N], lag: usize) {
        let ref_idx = (self.tx_head + TX_HIST - lag.clamp(LAG_MIN, LAG_MAX)) % TX_HIST;
        self.ref_buf.copy_from_slice(&self.tx_hist[ref_idx]);
        self.rg.cir(rx_in, &self.ref_buf);
    }

    /// Peak-to-mean ratio of the raw CIR: high only when rx matches the reference.
    fn lag_score_ratio(&self) -> f32 {
        let n = self.rg.n();
        let mut peak = 0.0f32;
        let mut sum = 0.0f64;
        for k in 0..n {
            let v = self.rg.mag[k];
            if v > peak {
                peak = v;
            }
            sum += v as f64;
        }
        let mean = (sum / n as f64) as f32;
        peak / mean.max(1e-12)
    }

    fn imu_bad(&self) -> bool {
        self.imu_rms > 0.20
    }

    fn wheeze_verified(&self) -> bool {
        if self.passive.speech_music_gate {
            return false;
        }
        match self.passive.hear_verified_wheeze {
            Some(v) => v > 0.5,
            None => self.passive.wheeze_prob > 0.75,
        }
    }

    /// Noise floor estimate: mean `|h|` over the 1.6-3.2 m band of the aligned
    /// CIR (the raw CIR can contain the direct path at any loopback latency).
    fn noise_floor(&self) -> f32 {
        let lo = m_to_bins(1.60, self.fs) as usize;
        let hi = (m_to_bins(3.20, self.fs) as usize).min(FRAME_N / 2 - 1);
        let mut acc = 0.0f64;
        let mut count = 0usize;
        for k in lo..hi.max(lo + 1) {
            acc += self.rg.aligned[k].norm() as f64;
            count += 1;
        }
        (acc / count.max(1) as f64) as f32
    }

    /// Update the chest and abdomen complex rings and return the chest displacement.
    fn update_phase_mm(&mut self) -> f32 {
        // The chest echo lives in the ALIGNED CIR: MTI removes anything slower than
        // its 1.4 s memory, so `D` would compress a slow 7 bpm breath. Arc centring
        // translates the static vector away and the unwrapped phase is monotone.
        let h_chest = self.rg.aligned[self.chest_bin];
        self.chest_cplx.push(h_chest);
        self.abdo_cplx.push(self.rg.aligned[self.abdo_bin]);

        let c_mag = (self.chest_c.0 * self.chest_c.0 + self.chest_c.1 * self.chest_c.1).sqrt();
        let v_chest = Complex32::new(h_chest.re - self.chest_c.0, h_chest.im - self.chest_c.1);
        // amplitude gate: a scene without motion stays put instead of amplifying noise
        let trusted = v_chest.norm() > 0.06 * c_mag.max(1e-6) && h_chest.norm() > 1e-7;

        let mut disp = self.prev_disp_mm;
        if trusted {
            let p = (v_chest.im as f64).atan2(v_chest.re as f64);
            let mut delta = p - self.chest_wrap;
            if delta > core::f64::consts::PI {
                delta -= 2.0 * core::f64::consts::PI;
            } else if delta < -core::f64::consts::PI {
                delta += 2.0 * core::f64::consts::PI;
            }
            self.chest_wrap = p;
            self.chest_phase += delta;
            disp = (self.chest_phase * self.m_per_rad as f64 * 1000.0) as f32;
        }

        // abdomen: same code on its own centre, used only for the paradox check
        let h_abdo = self.rg.aligned[self.abdo_bin];
        let a_mag = (self.abdo_c.0 * self.abdo_c.0 + self.abdo_c.1 * self.abdo_c.1).sqrt();
        let v_abdo = Complex32::new(h_abdo.re - self.abdo_c.0, h_abdo.im - self.abdo_c.1);
        if v_abdo.norm() > 0.06 * a_mag.max(1e-6) && h_abdo.norm() > 1e-7 {
            let p = (v_abdo.im as f64).atan2(v_abdo.re as f64);
            let mut delta = p - self.abdo_wrap;
            if delta > core::f64::consts::PI {
                delta -= 2.0 * core::f64::consts::PI;
            } else if delta < -core::f64::consts::PI {
                delta += 2.0 * core::f64::consts::PI;
            }
            self.abdo_wrap = p;
            self.abdo_phase += delta;
        }
        let abdo_mm = (self.abdo_phase * self.m_per_rad as f64 * 1000.0) as f32;

        self.chest_disp.push(disp as f64);
        self.abdo_disp.push(abdo_mm as f64);
        disp
    }

    fn analyze(&mut self) {
        let fps = self.fps;
        let len = self.disp.ordered(&mut self.series);
        if len < 64 {
            return;
        }
        let short = ((8.0 * fps) as usize).min(len).max(16);

        // zero-phase age band-pass
        let f = self.filt_age;
        f.filtfilt(
            &self.series[..len],
            &mut self.scratch[..len],
            &mut self.filtered[..len],
        );

        // BPM with outlier clipping. The interval floor is age-aware so infant
        // tachypnea (up to ~81 bpm) is not clipped away as an artefact.
        let min_interval_s = 60.0 / self.config.age_profile.max_bpm();
        let res: BpmResult = metrics::bpm_from_crossings(&self.filtered[..len], fps, min_interval_s);
        if res.intervals >= 2 && res.bpm.is_finite() {
            self.bpm = res.bpm;
        }
        self.bpm_intervals = res.intervals.min(255) as u8;

        // tidal depth against the 10-minute baseline
        self.p2p8 = metrics::p2p(&self.filtered[len - short..len]) as f32;
        let gate = ((4.0 * fps) as usize).min(len).max(8);
        self.p2p_gate = metrics::p2p(&self.filtered[len - gate..len]) as f32;
        self.p2p_hist[self.p2p_head] = self.p2p8;
        self.p2p_head = (self.p2p_head + 1) % self.p2p_hist.len();
        if self.p2p_filled < self.p2p_hist.len() {
            self.p2p_filled += 1;
        }
        let base = if self.p2p_filled >= 8 {
            let mut acc = 0.0f64;
            for v in self.p2p_hist.iter().take(self.p2p_filled) {
                acc += *v as f64;
            }
            (acc / self.p2p_filled as f64) as f32
        } else {
            self.p2p8
        };
        self.tidal_pct = if base > 1e-3 {
            (100.0 * self.p2p8 / base).clamp(0.0, 300.0)
        } else {
            100.0
        };

        // Hilbert instability on the same window
        let (inst, _paused, _env) =
            metrics::hilbert_instability(&mut self.hilbert, &self.filtered[len - short..len], fps);
        self.instability = inst;

        // arc centring for the chest and the abdomen
        let nc = self.chest_cplx.ordered(&mut self.cpts_a);
        if nc >= 16 {
            let fit = fit_arc(&self.cpts_a[..nc]);
            self.arc_r = fit.r as f32;
            self.arc_rms = fit.rms as f32;
            self.arc_ok = fit.converged;
            if fit.converged || fit.used_pca {
                // a wild fit must not step the phase: limit the move per update
                let step = 0.2 * ((fit.cx as f32).powi(2) + (fit.cy as f32).powi(2)).sqrt()
                    .max(0.01);
                let dx = (fit.cx as f32) - self.chest_c.0;
                let dy = (fit.cy as f32) - self.chest_c.1;
                let mag = (dx * dx + dy * dy).sqrt();
                let k = if mag > step { step / mag } else { 1.0 };
                self.chest_c = (self.chest_c.0 + 0.25 * dx * k, self.chest_c.1 + 0.25 * dy * k);
            }
        }
        let na = self.abdo_cplx.ordered(&mut self.cpts_b);
        if na >= 16 {
            let fit = fit_arc(&self.cpts_b[..na]);
            if fit.converged || fit.used_pca {
                let dx = (fit.cx as f32) - self.abdo_c.0;
                let dy = (fit.cy as f32) - self.abdo_c.1;
                let mag = (dx * dx + dy * dy).sqrt();
                let step = 0.2 * mag.max(0.01);
                let k = if mag > step { step / mag } else { 1.0 };
                self.abdo_c = (self.abdo_c.0 + 0.25 * dx * k, self.abdo_c.1 + 0.25 * dy * k);
            }
        }

        // dual-zone paradox correlation
        let nch = self.chest_disp.ordered(&mut self.buf_a);
        let nab = self.abdo_disp.ordered(&mut self.buf_b);
        let nmin = nch.min(nab);
        if nmin >= 32 {
            self.corr = metrics::pearson(&self.buf_a[..nmin], &self.buf_b[..nmin]);
        }

        // SQI: in-band SNR plus lag-1 autocorrelation
        let lag1 = metrics::lag1_autocorr(&self.filtered[len - short..len]);
        self.sqi = metrics::signal_quality(self.snr_db, lag1);
        // Low-confidence gate: a chest motion under 3 mm peak-to-peak is too
        // weak to trust the rate estimate. Report no BPM and cap SQI so the UI
        // shows a weak signal instead of a wrong number.
        if self.calibrated && self.p2p8 < WEAK_P2P_MM {
            self.bpm = 0.0;
            self.sqi = self.sqi.min(WEAK_SQI_CAP);
        }

        // experimental BCG in the 0.8-2.5 Hz band
        let fb = self.filt_bcg;
        fb.filtfilt(
            &self.filtered[len - short..len],
            &mut self.buf_a[..short],
            &mut self.buf_b[..short],
        );
        let mut acc = 0.0f64;
        for v in self.buf_b[..short].iter() {
            acc += v * v;
        }
        let rms = (acc / short as f64).sqrt();
        // BCG is only meaningful inside an apnea / low-motion window (PRD 5.4).
        self.bcg = self.apnea_s >= 3.0 && self.motion_mm_s <= MOTION_MM_S && rms > 0.03;
    }

    fn telemetry(&mut self, out: SentinelOutput) -> FrameTelemetry {
        FrameTelemetry {
            frame: self.frame,
            state: out.state,
            event: out.event,
            fault: out.fault,
            tier: out.tier,
            sqi: self.sqi,
            snr_db: self.snr_db,
            bpm: self.bpm,
            breath_intervals: self.bpm_intervals,
            displacement_mm: self.prev_disp_mm,
            tidal_pct_baseline: self.tidal_pct,
            hilbert_instability: self.instability,
            paradoxical_corr: self.corr,
            paradoxical: self.corr < -0.5,
            hypopnea: self.tidal_pct < 50.0 && self.p2p8 > 0.6,
            agonal: self.agonal_active,
            apnea_s: self.apnea_s,
            motion_mm_s: self.motion_mm_s,
            locked_range_cm: self.locked_range_m() * 100.0,
            locked_bin: self.bl.bin,
            locked: self.bl.locked,
            k0_bin: self.k0_locked,
            k0_level_db: self.k0_level_db,
            k0_cal_db: self.cal_ref[0],
            k0_jitter_bins: self.k0_jitter,
            near_db: self.near_db,
            far_db: self.far_db,
            near_cal_db: self.cal_ref[1],
            far_cal_db: self.cal_ref[2],
            bcg_present: self.bcg,
            cough_count: self.cough_count,
            bg_delta: self.bg_delta,
            body_present: self.body_ok && self.body_seen,
            p2p_mm: self.p2p8,
            arc_centre: [self.chest_c.0, self.chest_c.1],
            arc_radius: self.arc_r,
            arc_rms: self.arc_rms,
            arc_converged: self.arc_ok,
            frame_rate_hz: self.fps,
        }
    }
}

/// One-line description of a telemetry frame, for the live harness.
pub fn describe(t: &FrameTelemetry) -> String {
    use std::fmt::Write as _;
    let mut s = String::new();
    let _ = write!(
        s,
        "{} {:.1}cm sqi={} bpm={:.1} d={:.2}mm phi={:.2} r={:.2} apnea={:.1}s",
        t.state.as_str(),
        t.locked_range_cm,
        t.sqi,
        t.bpm,
        t.displacement_mm,
        t.hilbert_instability,
        t.paradoxical_corr,
        t.apnea_s
    );
    s
}
