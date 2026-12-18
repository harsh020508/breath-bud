//! Per-frame range engine: analytic IQ matched filter, direct-path anchor `k0`,
//! phase normalisation and slow-time MTI clutter removal (PRD 5.3).
//!
//! Every buffer is allocated once in [`RangeEngine::new`]. `cir`, `align` and `mti`
//! allocate nothing.

use rustfft::num_complex::Complex32;
use rustfft::{Fft, FftPlanner};
use std::sync::Arc;

use crate::SPEED_OF_SOUND;

/// Number of samples per frame (512 chirp + 512 guard = 21.33 ms at 48 kHz).
pub const FRAME_N: usize = 1024;

/// Slow-time MTI forgetting factor from PRD 5.3.
pub const MTI_ALPHA: f32 = 0.015;

/// One-way range of a single CIR bin in metres.
pub fn bin_size_m(fs: f32) -> f32 {
    SPEED_OF_SOUND / (2.0 * fs)
}

pub fn bins_to_m(k: f32, fs: f32) -> f32 {
    k * SPEED_OF_SOUND / (2.0 * fs)
}

pub fn m_to_bins(d: f32, fs: f32) -> f32 {
    d * 2.0 * fs / SPEED_OF_SOUND
}

/// Analytic IQ range engine. Matched filter, `k0` anchor, and MTI in one place.
pub struct RangeEngine {
    n: usize,
    fs: f32,
    f_lo: f32,
    f_hi: f32,
    taper_hz: f32,
    fwd: Arc<dyn Fft<f32>>,
    inv: Arc<dyn Fft<f32>>,
    mask: Vec<f32>,
    spec_rx: Vec<Complex32>,
    spec_ref: Vec<Complex32>,
    prod: Vec<Complex32>,
    scratch: Vec<Complex32>,
    last_scale: f32,

    /// |h[k]| of the unaligned CIR.
    pub mag: Vec<f32>,
    /// Unaligned complex CIR.
    pub h: Vec<Complex32>,
    /// CIR after the `k0 -> 0` shift and the `e^-j angle h[k0]` phase normalisation.
    pub aligned: Vec<Complex32>,
    /// Slow-time MTI background estimate `B_m` (retained for bed-exit comparison).
    pub b: Vec<Complex32>,
    /// MTI residual `D_m = h~_m - B_m`.
    pub d: Vec<Complex32>,

    /// Smoothed sub-bin direct-path position in samples (the circular shift used).
    pub k0_sub: f32,
    /// Integer part of the anchor, for reporting.
    pub k0: i32,
    /// |h[k0]| in dBFS at calibration.
    pub k0_cal_db: f32,
    /// Near-field (< 15 cm) max at calibration, dB.
    pub near_cal_db: f32,
    /// Far-field (> 35 cm) max at calibration, dB.
    pub far_cal_db: f32,
    /// Running variance of the raw sub-bin estimate, in bins.
    pub k0_jitter_bins: f32,
    mti_init: bool,
    frac_init: bool,
}

impl RangeEngine {
    pub fn new(n: usize, fs: f32, f_lo: f32, f_hi: f32) -> Self {
        let mut planner = FftPlanner::<f32>::new();
        let fwd = planner.plan_fft_forward(n);
        let inv = planner.plan_fft_inverse(n);
        let scratch_len = fwd.get_inplace_scratch_len().max(inv.get_inplace_scratch_len());
        let mask = vec![0.0f32; n];
        // The `n` sized mask already zeros every negative frequency, so the buffer
        // starts silent and only the band is written by `build_mask`.
        let mut engine = RangeEngine {
            n,
            fs,
            f_lo,
            f_hi,
            taper_hz: 200.0,
            fwd,
            inv,
            mask,
            spec_rx: vec![Complex32::new(0.0, 0.0); n],
            spec_ref: vec![Complex32::new(0.0, 0.0); n],
            prod: vec![Complex32::new(0.0, 0.0); n],
            scratch: vec![Complex32::new(0.0, 0.0); scratch_len.max(1)],
            last_scale: 1.0,
            mag: vec![0.0f32; n],
            h: vec![Complex32::new(0.0, 0.0); n],
            aligned: vec![Complex32::new(0.0, 0.0); n],
            b: vec![Complex32::new(0.0, 0.0); n],
            d: vec![Complex32::new(0.0, 0.0); n],
            k0_sub: 0.0,
            k0: 0,
            k0_cal_db: -120.0,
            near_cal_db: -120.0,
            far_cal_db: -120.0,
            k0_jitter_bins: 0.0,
            mti_init: false,
            frac_init: false,
        };
        engine.build_mask();
        engine
    }

    /// Change the carrier band (calibration result from the Stage 1 sweep).
    pub fn set_band(&mut self, f_lo: f32, f_hi: f32) {
        self.f_lo = f_lo;
        self.f_hi = f_hi;
        self.build_mask();
    }

    pub fn band(&self) -> (f32, f32) {
        (self.f_lo, self.f_hi)
    }

    /// Analytic mask: positive frequencies only, doubled, with raised-cosine edges.
    fn build_mask(&mut self) {
        let n = self.n;
        let nb = n / 2;
        for m in self.mask.iter_mut() {
            *m = 0.0;
        }
        for k in 1..nb {
            let f = k as f32 * self.fs / n as f32;
            let mut m = 0.0f32;
            if f >= self.f_lo && f <= self.f_hi {
                m = 1.0;
            } else if f >= self.f_lo - self.taper_hz && f < self.f_lo {
                m = 0.5 * (1.0 + (core::f32::consts::PI * (self.f_lo - f) / self.taper_hz).cos());
            } else if f > self.f_hi && f <= self.f_hi + self.taper_hz {
                m = 0.5 * (1.0 + (core::f32::consts::PI * (f - self.f_hi) / self.taper_hz).cos());
            }
            self.mask[k] = 2.0 * m;
        }
    }

    /// Matched filter: `h[k] = IFFT(FFT(r) * conj(FFT(s))) / ||s||^2`.
    ///
    /// Both signals are band limited and taken in analytic form, so the result is the
    /// smooth CIR envelope of PRD 5.1 (width c / 2B).
    pub fn cir(&mut self, rx: &[f32], reference: &[f32]) {
        let n = self.n;
        for i in 0..n {
            self.spec_rx[i] = Complex32::new(rx[i], 0.0);
            self.spec_ref[i] = Complex32::new(reference[i], 0.0);
        }
        self.fwd.process_with_scratch(&mut self.spec_rx, &mut self.scratch);
        self.fwd.process_with_scratch(&mut self.spec_ref, &mut self.scratch);

        let mut energy_sum = 0.0f32;
        for k in 0..n {
            let m = self.mask[k];
            let ar = self.spec_rx[k] * m;
            let aref = self.spec_ref[k] * m;
            energy_sum += aref.norm_sqr();
            self.prod[k] = ar * aref.conj();
        }
        let scale = if energy_sum > 1e-24 {
            1.0 / energy_sum
        } else {
            0.0
        };
        self.last_scale = scale;

        self.h.copy_from_slice(&self.prod);
        self.inv.process_with_scratch(&mut self.h, &mut self.scratch);
        for v in self.h.iter_mut() {
            *v *= scale;
        }
        for i in 0..n {
            self.mag[i] = self.h[i].norm();
        }
    }

    /// Direct-path anchor: the dominant speaker-to-microphone peak inside the first
    /// 20 cm (PRD 5.3 step 3). A noise-only CIR does not lock. When the OS/HAL
    /// latency moves the direct path outside 20 cm, the global CIR peak is used
    /// (it is the only echo that is not weak or diffuse). Returns -1 when no
    /// convincing peak exists.
    pub fn acquire_k0(&self) -> i32 {
        let n = self.n;
        let half = n / 2;
        let limit = (crate::range_engine::m_to_bins(0.20, self.fs).round() as usize)
            .clamp(4, half)
            .min(64);
        let mut win_best = 0.0f32;
        let mut win_k = 0usize;
        for k in 0..limit {
            let v = self.mag[k];
            if v > win_best {
                win_best = v;
                win_k = k;
            }
        }
        // Global peak over the full circular CIR.
        let mut gbest = 0.0f32;
        let mut gk = 0usize;
        for k in 0..n {
            let v = self.mag[k];
            if v > gbest {
                gbest = v;
                gk = k;
            }
        }
        // Robust noise reference: median of ~128 evenly spaced CIR bins. On pure
        // noise the peak/median ratio is ~3; a real echo is far above 6.
        let stride = (n / 128).max(1);
        let mut vals = [0.0f32; 128];
        let mut cnt = 0usize;
        let mut k = 0usize;
        while k < n && cnt < vals.len() {
            vals[cnt] = self.mag[k];
            cnt += 1;
            k += stride;
        }
        for i in 1..cnt {
            let key = vals[i];
            let mut j = i;
            while j > 0 && vals[j - 1] > key {
                vals[j] = vals[j - 1];
                j -= 1;
            }
            vals[j] = key;
        }
        let median = if cnt > 0 { vals[cnt / 2] } else { 0.0 };
        let floor = (6.0 * median).max(1e-9);

        if win_best > floor && win_best >= 0.5 * gbest {
            return win_k as i32;
        }
        if gbest > floor {
            return gk as i32;
        }
        -1
    }

    /// Sub-bin peak position around `k` from a parabola through log magnitudes.
    pub fn parabolic_peak(&self, k: i32) -> f32 {
        let n = self.n;
        let kk = k.rem_euclid(n as i32) as usize;
        let y0 = (self.mag[(kk + n - 1) % n] + 1e-20).ln();
        let y1 = (self.mag[kk] + 1e-20).ln();
        let y2 = (self.mag[(kk + 1) % n] + 1e-20).ln();
        let den = y0 - 2.0 * y1 + y2;
        // a local maximum has den < 0; a flat or inverted triple carries no sub-bin
        // information and the correction must never leave the bin
        if den > -1e-6 {
            return kk as f32;
        }
        let delta = 0.5 * (y0 - y2) / den;
        kk as f32 + delta.clamp(-0.5, 0.5)
    }

    /// Track the anchor inside a +-window around the calibrated bin.
    pub fn track_k0(&self, k0_ref: i32, window_cm: f32) -> i32 {
        let n = self.n as i32;
        let w = (m_to_bins(window_cm / 100.0, self.fs).round() as i32).max(1);
        let mut best_k = k0_ref.rem_euclid(n);
        let mut best_v = -1.0f32;
        for d in -w..=w {
            let k = (k0_ref + d).rem_euclid(n) as usize;
            if self.mag[k] > best_v {
                best_v = self.mag[k];
                best_k = (k0_ref + d).rem_euclid(n);
            }
        }
        best_k
    }

    /// Smooth the sub-bin anchor so estimation noise does not reach the unwrapped
    /// chest phase. A jump larger than one bin is treated as a real change.
    pub fn smooth_anchor(&mut self, k_sub_raw: f32) -> f32 {
        let n = self.n as f32;
        if !self.frac_init {
            self.k0_sub = k_sub_raw.rem_euclid(n);
            self.frac_init = true;
            return self.k0_sub;
        }
        let mut delta = k_sub_raw - self.k0_sub;
        if delta > n * 0.5 {
            delta -= n;
        } else if delta < -n * 0.5 {
            delta += n;
        }
        if delta.abs() > 1.0 {
            self.k0_sub = k_sub_raw.rem_euclid(n);
        } else {
            self.k0_sub = (self.k0_sub + 0.15 * delta).rem_euclid(n);
        }
        // running spread of the raw estimate, for the jitter readout
        self.k0_jitter_bins = 0.9 * self.k0_jitter_bins + 0.1 * delta.abs();
        self.k0_sub
    }

    /// Shift `k0 -> 0` by `shift` samples and divide out `e^{-j angle h[k0]}`.
    pub fn align(&mut self, shift: f32) {
        let n = self.n;
        let nf = n as f32;
        for k in 0..n {
            let ang = 2.0 * core::f32::consts::PI * shift * (k as f32) / nf;
            let (s, c) = ang.sin_cos();
            self.aligned[k] = self.prod[k] * Complex32::new(c, s);
        }
        self.inv.process_with_scratch(&mut self.aligned, &mut self.scratch);
        let scale = self.last_scale;
        for v in self.aligned.iter_mut() {
            *v *= scale;
        }
        let anchor = self.aligned[0];
        let m = anchor.norm();
        if m > 1e-20 {
            let rot = anchor.conj() / m;
            for v in self.aligned.iter_mut() {
                *v *= rot;
            }
        }
    }

    /// Slow-time MTI: `B_m = 0.985 B_{m-1} + 0.015 h~_m`, `D_m = h~_m - B_m`.
    pub fn mti(&mut self, alpha: f32) {
        let n = self.n;
        if !self.mti_init {
            self.b.copy_from_slice(&self.aligned);
            self.mti_init = true;
            for v in self.d.iter_mut() {
                *v = Complex32::new(0.0, 0.0);
            }
            return;
        }
        for i in 0..n {
            let bi = self.b[i];
            let hi = self.aligned[i];
            let nb = Complex32::new(
                bi.re + alpha * (hi.re - bi.re),
                bi.im + alpha * (hi.im - bi.im),
            );
            self.b[i] = nb;
            self.d[i] = hi - nb;
        }
    }

    pub fn reset_mti(&mut self) {
        self.mti_init = false;
    }

    /// `|| B_now - B_pre ||` (L2 norm, PRD 9.1) over a bin span.
    pub fn background_delta(&self, pre: &[Complex32], bin_lo: usize, bin_hi: usize) -> f32 {
        let mut acc = 0.0f64;
        for k in bin_lo..bin_hi {
            acc += (self.b[k] - pre[k]).norm_sqr() as f64;
        }
        acc.sqrt() as f32
    }

    pub fn n(&self) -> usize {
        self.n
    }

    pub fn fs(&self) -> f32 {
        self.fs
    }
}

/// Imaginary unit shortcut for tests that build analytic signals.
pub fn analytic_from_real(x: &[f32], out: &mut [Complex32]) {
    for (o, v) in out.iter_mut().zip(x.iter()) {
        *o = Complex32::new(*v, 0.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::waveforms::chirp_frame;

    fn scene_rx(fs: f32, f_lo: f32, f_hi: f32, latency: f32, echoes: &[(f32, f32)]) -> [f32; FRAME_N] {
        // circular composition of delayed copies of the transmit frame
        let mut tx = [0.0f32; FRAME_N];
        chirp_frame(f_lo, f_hi, fs, 512, 0.5, &mut tx);
        let mut spec = [Complex32::new(0.0, 0.0); FRAME_N];
        for (i, v) in tx.iter().enumerate() {
            spec[i] = Complex32::new(*v, 0.0);
        }
        // direct FFT by hand is heavy; use the engine's own planner through a copy
        let mut planner = FftPlanner::<f32>::new();
        let fwd = planner.plan_fft_forward(FRAME_N);
        let inv = planner.plan_fft_inverse(FRAME_N);
        let mut scratch = vec![Complex32::new(0.0, 0.0); fwd.get_inplace_scratch_len()];
        fwd.process_with_scratch(&mut spec, &mut scratch);
        let mut acc = vec![Complex32::new(0.0, 0.0); FRAME_N];
        for (amp, delay) in echoes {
            let d = *delay;
            for k in 0..FRAME_N {
                let n = FRAME_N as f32;
                let ang = -2.0 * core::f32::consts::PI * d * (k as f32) / n;
                let (s, c) = ang.sin_cos();
                acc[k] += spec[k] * Complex32::new(c, s) * *amp;
            }
        }
        let _ = latency;
        let mut inv_scratch = vec![Complex32::new(0.0, 0.0); inv.get_inplace_scratch_len()];
        inv.process_with_scratch(&mut acc, &mut inv_scratch);
        let mut out = [0.0f32; FRAME_N];
        for i in 0..FRAME_N {
            out[i] = acc[i].re / FRAME_N as f32;
        }
        out
    }

    #[test]
    fn cir_peak_lands_on_the_target_range() {
        let fs = 48000.0;
        let (f_lo, f_hi) = (18000.0, 20000.0);
        let mut tx = [0.0f32; FRAME_N];
        chirp_frame(f_lo, f_hi, fs, 512, 0.5, &mut tx);
        let k_target = m_to_bins(0.60, fs);
        let rx = scene_rx(fs, f_lo, f_hi, 0.0, &[(1.0, 40.0), (0.5, 40.0 + k_target)]);

        let mut eng = RangeEngine::new(FRAME_N, fs, f_lo, f_hi);
        eng.cir(&rx, &tx);
        let k0 = eng.acquire_k0();
        assert_eq!(k0, 40);
        let mut best = 0.0f32;
        let mut best_k = 0usize;
        let a = m_to_bins(0.3, fs) as usize;
        let b = m_to_bins(1.0, fs) as usize;
        for k in a..b {
            if eng.mag[k] > best {
                best = eng.mag[k];
                best_k = k;
            }
        }
        let est = bins_to_m(best_k as f32 - k0 as f32, fs);
        assert!((est - 0.60).abs() < 0.01, "range {est}");
    }

    #[test]
    fn alignment_and_mti_remove_a_static_wall() {
        let fs = 48000.0;
        let (f_lo, f_hi) = (18000.0, 20000.0);
        let mut tx = [0.0f32; FRAME_N];
        chirp_frame(f_lo, f_hi, fs, 512, 0.5, &mut tx);
        // direct path at 40 samples (~14 cm of loopback latency), wall at 1.1 m
        let lat = 40.0f32;
        let rx = scene_rx(fs, f_lo, f_hi, 0.0, &[(1.0, lat), (0.8, lat + m_to_bins(1.1, fs))]);
        let mut eng = RangeEngine::new(FRAME_N, fs, f_lo, f_hi);
        let mut last_wall = 0.0f32;
        let wall_bin = ((lat + m_to_bins(1.1, fs)) as usize) % FRAME_N;
        for _ in 0..600 {
            eng.cir(&rx, &tx);
            let k0 = eng.acquire_k0();
            let sub = eng.parabolic_peak(k0);
            let shift = eng.smooth_anchor(sub);
            eng.align(shift);
            eng.mti(MTI_ALPHA);
            last_wall = eng.d[wall_bin].norm();
        }
        let aligned = eng.aligned[wall_bin].norm();
        assert!(aligned > 0.2, "wall echo missing from the CIR: {aligned}");
        assert!(
            last_wall < aligned * 0.02,
            "wall not cancelled: residual {last_wall} of {aligned}"
        );
    }
}
