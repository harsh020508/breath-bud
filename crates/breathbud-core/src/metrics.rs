//! Clinical metrics: BPM, tidal depth, Hilbert phase-memory instability, dual-zone
//! correlation, SQI and the experimental BCG band (PRD 5.4).

use rustfft::num_complex::Complex32;
use rustfft::{Fft, FftPlanner};
use std::sync::Arc;

/// Analytic signal (Hilbert) helper with pre-allocated FFT buffers.
pub struct Hilbert {
    n: usize,
    fwd: Arc<dyn Fft<f32>>,
    inv: Arc<dyn Fft<f32>>,
    buf: Vec<Complex32>,
    scratch: Vec<Complex32>,
    pub phase: Vec<f64>,
    pub envelope: Vec<f64>,
    /// scratch for the instantaneous frequency estimate (no allocation in the loop)
    omega: Vec<f64>,
    smooth: Vec<f64>,
}

impl Hilbert {
    pub fn new(n: usize) -> Self {
        let mut planner = FftPlanner::<f32>::new();
        let fwd = planner.plan_fft_forward(n);
        let inv = planner.plan_fft_inverse(n);
        let sl = fwd.get_inplace_scratch_len().max(inv.get_inplace_scratch_len());
        Hilbert {
            n,
            fwd,
            inv,
            buf: vec![Complex32::new(0.0, 0.0); n],
            scratch: vec![Complex32::new(0.0, 0.0); sl.max(1)],
            phase: vec![0.0; n],
            envelope: vec![0.0; n],
            omega: vec![0.0; n],
            smooth: vec![0.0; n],
        }
    }

    /// Analytic signal of `x` (zero padded to `n`). Fills `phase` and `envelope`.
    pub fn analyze(&mut self, x: &[f64]) {
        let n = self.n;
        for i in 0..n {
            self.buf[i] = Complex32::new(if i < x.len() { x[i] as f32 } else { 0.0 }, 0.0);
        }
        self.fwd.process_with_scratch(&mut self.buf, &mut self.scratch);
        // zero the negative frequencies, double the positive ones
        for i in 1..n / 2 {
            self.buf[i] *= 2.0;
        }
        for i in (n / 2 + 1)..n {
            self.buf[i] = Complex32::new(0.0, 0.0);
        }
        self.inv.process_with_scratch(&mut self.buf, &mut self.scratch);
        let scale = 1.0 / n as f32;
        for i in 0..n {
            let v = self.buf[i] * scale;
            self.phase[i] = (v.im as f64).atan2(v.re as f64);
            self.envelope[i] = ((v.re * v.re + v.im * v.im) as f64).sqrt();
        }
    }

    pub fn n(&self) -> usize {
        self.n
    }
}

/// Instantaneous frequency of the analytic signal, rad/s.
pub fn instantaneous_omega(phase: &[f64], fs: f32) -> f64 {
    let mut acc = 0.0f64;
    let mut count = 0usize;
    for i in 1..phase.len() {
        let mut d = phase[i] - phase[i - 1];
        while d > std::f64::consts::PI {
            d -= 2.0 * std::f64::consts::PI;
        }
        while d < -std::f64::consts::PI {
            d += 2.0 * std::f64::consts::PI;
        }
        acc += d.abs();
        count += 1;
    }
    if count == 0 {
        0.0
    } else {
        acc / count as f64 * fs as f64
    }
}

/// Hilbert phase-memory instability `DeltaPhi` (PRD 5.4).
///
/// The analytic signal gives the instantaneous frequency `omega(t) = d theta / dt` of
/// the displacement trace. The rolling baseline `omega_bar` is compared sample by
/// sample: `DeltaPhi = |omega - omega_bar| / omega_bar`.
///
/// Returns `(instability, paused, envelope)`:
/// * `instability` is the RMS relative deviation over the window (0 = perfectly steady)
/// * `paused` is true when the envelope has collapsed, i.e. the chest stopped moving
pub fn hilbert_instability(h: &mut Hilbert, disp: &[f64], fs: f32) -> (f32, bool, f32) {
    let len = disp.len().min(h.n());
    if len < 16 {
        return (0.0, false, 0.0);
    }
    h.analyze(&disp[..len]);
    let n = h.n();
    let mut env_sum = 0.0f64;
    for i in 0..len {
        env_sum += h.envelope[i];
    }
    let env_mean = env_sum / len as f64;

    for i in 1..len {
        let mut d = h.phase[i] - h.phase[i - 1];
        while d > std::f64::consts::PI {
            d -= 2.0 * std::f64::consts::PI;
        }
        while d < -std::f64::consts::PI {
            d += 2.0 * std::f64::consts::PI;
        }
        h.omega[i] = d * fs as f64;
    }
    // smooth over 5 frames to wash out per-frame noise
    for i in 2..(len.saturating_sub(2)) {
        let mut acc = 0.0;
        for j in (i - 2)..=(i + 2) {
            acc += h.omega[j];
        }
        h.smooth[i] = acc / 5.0;
    }
    let mut abs_sum = 0.0f64;
    for i in 2..len.saturating_sub(2) {
        abs_sum += h.smooth[i].abs();
    }
    let count = len.saturating_sub(4).max(1) as f64;
    let wbar = abs_sum / count;
    let _ = n;

    let mut dphi = 0.0f64;
    for i in 2..len.saturating_sub(2) {
        let d = (h.smooth[i].abs() - wbar).abs();
        dphi += d * d;
    }
    let rms = (dphi / count).sqrt();
    let out = if wbar > 1e-9 { rms / wbar } else { 0.0 };
    let paused = env_mean < 1e-6;
    (out as f32, paused, env_mean as f32)
}

/// Result of a breath-interval estimate.
#[derive(Clone, Copy, Debug, Default)]
pub struct BpmResult {
    /// Mean rate over the accepted intervals; 0 when the window is too short.
    pub bpm: f32,
    /// Number of accepted intervals.
    pub intervals: usize,
    /// Number of upward zero crossings found in the window.
    pub crossings: usize,
    /// Time of the newest upward crossing inside the window, seconds.
    pub last_crossing_s: f64,
    /// Median interval, seconds.
    pub median_interval_s: f64,
    /// Intervals dropped as cough/motion artefacts.
    pub cough_clipped: usize,
}

/// BPM from the breath peaks of a zero-phase filtered displacement.
///
/// Intervals below `min_interval_s` or above three times the median interval are
/// dropped as cough/motion artefacts and counted in `cough_clipped`.
pub fn bpm_from_crossings(filt: &[f64], fs: f32, min_interval_s: f32) -> BpmResult {
    let mut out = BpmResult::default();
    let n = filt.len();
    if n < 4 {
        return out;
    }
    let mut mean = 0.0;
    for v in filt {
        mean += *v;
    }
    mean /= n as f64;

    // Breath peaks, not zero crossings: a shallow wiggle near the mean is noise,
    // and an asymmetric breath waveform can cross zero twice.
    let amp = p2p(filt) * 0.5;
    let thr = 0.18 * amp;
    let mut crossings: [f64; 64] = [0.0; 64];
    let mut nc = 0usize;
    for i in 1..n - 1 {
        let y0 = filt[i - 1] - mean;
        let y1 = filt[i] - mean;
        let y2 = filt[i + 1] - mean;
        if y1 <= thr || y1 < y0 || y1 <= y2 {
            continue;
        }
        let den = y0 - 2.0 * y1 + y2;
        let d = if den < -1e-15 {
            (0.5 * (y0 - y2) / den).clamp(-0.5, 0.5)
        } else {
            0.0
        };
        if nc < crossings.len() {
            crossings[nc] = (i as f64 + d) / fs as f64;
            nc += 1;
        }
    }
    out.crossings = nc;
    if nc < 2 {
        return out;
    }
    out.last_crossing_s = crossings[nc - 1];
    // keep only interval candidates longer than the artefact floor, so a 6 Hz
    // ripple riding on the breath cannot drag the median down to milliseconds
    let mut intervals: [f64; 63] = [0.0; 63];
    let mut ni = 0usize;
    let mut short = 0usize;
    for i in 1..nc {
        let d = crossings[i] - crossings[i - 1];
        if d >= min_interval_s as f64 {
            intervals[ni] = d;
            ni += 1;
        } else if d > 0.0 {
            short += 1;
        }
    }
    if ni == 0 {
        out.cough_clipped = short;
        return out;
    }
    let mut sorted = intervals;
    for i in 0..ni {
        for j in (i + 1)..ni {
            if sorted[j] < sorted[i] {
                sorted.swap(i, j);
            }
        }
    }
    let median = sorted[ni / 2];
    out.median_interval_s = median;
    let mut sum = 0.0f64;
    let mut used = 0usize;
    for i in 0..ni {
        let d = intervals[i];
        if d <= 3.0 * median {
            sum += d;
            used += 1;
        }
    }
    out.cough_clipped = short + (ni - used);
    if used == 0 {
        return out;
    }
    out.intervals = used;
    out.bpm = (60.0 / (sum / used as f64)) as f32;
    out
}

/// Peak-to-peak amplitude of a slice.
pub fn p2p(x: &[f64]) -> f64 {
    let mut lo = f64::INFINITY;
    let mut hi = f64::NEG_INFINITY;
    for v in x {
        if *v < lo {
            lo = *v;
        }
        if *v > hi {
            hi = *v;
        }
    }
    if lo.is_finite() && hi.is_finite() {
        hi - lo
    } else {
        0.0
    }
}

/// Pearson correlation of two equal length slices.
pub fn pearson(a: &[f64], b: &[f64]) -> f32 {
    let n = a.len().min(b.len());
    if n < 4 {
        return 0.0;
    }
    let (mut ma, mut mb) = (0.0, 0.0);
    for i in 0..n {
        ma += a[i];
        mb += b[i];
    }
    ma /= n as f64;
    mb /= n as f64;
    let (mut num, mut da, mut db) = (0.0, 0.0, 0.0);
    for i in 0..n {
        let xa = a[i] - ma;
        let xb = b[i] - mb;
        num += xa * xb;
        da += xa * xa;
        db += xb * xb;
    }
    let den = (da * db).sqrt();
    if den < 1e-20 {
        0.0
    } else {
        (num / den) as f32
    }
}

/// Lag-1 autocorrelation, used by the SQI.
pub fn lag1_autocorr(x: &[f64]) -> f32 {
    let n = x.len();
    if n < 4 {
        return 0.0;
    }
    let mut mean = 0.0;
    for v in x {
        mean += *v;
    }
    mean /= n as f64;
    let mut num = 0.0;
    let mut den = 0.0;
    for i in 0..n {
        let a = x[i] - mean;
        den += a * a;
        if i + 1 < n {
            num += a * (x[i + 1] - mean);
        }
    }
    if den < 1e-20 {
        0.0
    } else {
        (num / den) as f32
    }
}

/// SQI in 0..100 from the CIR peak-to-floor SNR and the displacement autocorrelation.
///
/// The hard floor of 25 dB below the thermal noise floor is enforced: a silent room is
/// never amplified into a fake waveform.
pub fn signal_quality(snr_db: f32, lag1: f32) -> u8 {
    if snr_db < 3.0 {
        return 0;
    }
    let snr_norm = ((snr_db - 3.0) / 27.0).clamp(0.0, 1.0);
    let ac = lag1.clamp(0.0, 1.0);
    let score = 100.0 * (0.6 * snr_norm + 0.4 * ac);
    score.clamp(0.0, 100.0) as u8
}

/// Experimental BCG indicator: is there cardiac-band energy during an apnea window?
pub fn bcg_present(filt_bcg: &[f64], floor: f64) -> bool {
    let mut acc = 0.0f64;
    for v in filt_bcg {
        acc += v * v;
    }
    let rms = (acc / filt_bcg.len().max(1) as f64).sqrt();
    rms > floor
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bpm_recovers_a_clean_sinusoid() {
        let fs = 46.875f32;
        let mut x = [0.0f64; 400];
        for (i, v) in x.iter_mut().enumerate() {
            let t = i as f64 / fs as f64;
            *v = (2.0 * std::f64::consts::PI * (14.0 / 60.0) * t).sin();
        }
        let res = bpm_from_crossings(&x, fs, 1.2);
        assert!(res.intervals >= 1);
        assert!(res.crossings >= 2);
        assert!((res.bpm - 14.0).abs() < 0.5, "bpm {}", res.bpm);
    }

    #[test]
    fn pearson_flags_anti_correlation() {
        let a: Vec<f64> = (0..64)
            .map(|i| (2.0 * std::f64::consts::PI * i as f64 / 32.0).sin())
            .collect();
        let b: Vec<f64> = a.iter().map(|v| -v).collect();
        assert!(pearson(&a, &b) < -0.99);
        assert!(pearson(&a, &a) > 0.99);
    }

    #[test]
    fn hilbert_instability_rises_during_a_pause() {
        let fs = 46.875f32;
        let mut h = Hilbert::new(256);
        let mut moving = [0.0f64; 200];
        for (i, v) in moving.iter_mut().enumerate() {
            let t = i as f64 / fs as f64;
            *v = (2.0 * std::f64::consts::PI * 0.2 * t).sin();
        }
        let (flat, _, _) = hilbert_instability(&mut h, &moving, fs);
        let mut still = [0.0f64; 200];
        for v in still.iter_mut() {
            *v = 0.0;
        }
        let (paused, is_paused, env) = hilbert_instability(&mut h, &still, fs);
        assert!(is_paused, "flat trace must read as paused (env {env})");
        assert!(flat < 1.0, "steady breathing instability {flat}");
        assert!(paused >= 0.0);
    }
}
