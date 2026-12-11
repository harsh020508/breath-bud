//! Transmit waveforms (PRD 5.1) and the deterministic PRNG noise source (Mode B).
//!
//! Nothing here allocates: every generator writes into a caller slice.

/// linear chirp, Hann (sin^2) tapered, zero phase aligned at the frame start.
///
/// ```text
/// s(t) = sin(2*pi*(f0 + B/(2*tau)*t)*t) * sin^2(pi*t/tau),  0 <= t < tau
/// ```
pub fn lucky_chirp_pulse(f_lo: f32, f_hi: f32, fs: f32, out: &mut [f32]) {
    let n = out.len();
    if n == 0 {
        return;
    }
    let tau = n as f32 / fs;
    let slope = (f_hi - f_lo) / (2.0 * tau);
    for (i, s) in out.iter_mut().enumerate() {
        let t = i as f32 / fs;
        let phase = 2.0 * core::f32::consts::PI * (f_lo + slope * t) * t;
        let window = (core::f32::consts::PI * t / tau).sin();
        *s = phase.sin() * window * window;
    }
}

/// Fill one full transmit frame: chirp pulse (first `pulse_n` samples), then a silent
/// guard interval. Scaled to the requested RMS level and peak limited to 0.999.
pub fn chirp_frame(f_lo: f32, f_hi: f32, fs: f32, pulse_n: usize, level: f32, out: &mut [f32]) {
    let n = out.len();
    for s in out.iter_mut() {
        *s = 0.0;
    }
    let pulse_len = pulse_n.min(n);
    lucky_chirp_pulse(f_lo, f_hi, fs, &mut out[..pulse_len]);

    let mut sum_sq = 0.0f64;
    for s in out[..pulse_len].iter() {
        sum_sq += (*s as f64) * (*s as f64);
    }
    let rms = (sum_sq / pulse_len.max(1) as f64).sqrt().max(1e-12);
    let gain = (level.clamp(0.0, 0.75) as f64) / rms;
    let mut peak = 0.0f64;
    for s in out[..pulse_len].iter_mut() {
        let v = (*s as f64) * gain;
        *s = v as f32;
        peak = peak.max(v.abs());
    }
    if peak > 0.999 {
        let extra = 0.999 / peak;
        for s in out[..pulse_len].iter_mut() {
            *s = (*s as f64 * extra) as f32;
        }
    }
}

/// PCG32: small deterministic PRNG (seedable, same output on every platform).
#[derive(Clone, Copy, Debug)]
pub struct Pcg32 {
    state: u64,
    inc: u64,
}

impl Pcg32 {
    pub fn new(seed: u64) -> Self {
        let mut r = Pcg32 {
            state: 0,
            inc: (seed << 1) | 1,
        };
        r.next_u32();
        r.state = r.state.wrapping_add(seed);
        r.next_u32();
        r
    }

    #[inline]
    pub fn next_u32(&mut self) -> u32 {
        let old = self.state;
        self.state = old
            .wrapping_mul(6364136223846793005)
            .wrapping_add(self.inc);
        let xorshifted = (((old >> 18) ^ old) >> 27) as u32;
        let rot = (old >> 59) as u32;
        xorshifted.rotate_right(rot)
    }

    /// Uniform in [-1, 1).
    #[inline]
    pub fn next_unit(&mut self) -> f32 {
        (self.next_u32() as f32 / 2147483648.0) - 1.0
    }
}

/// One biquad section, direct form 1, f64 state. Used to shape the Mode B noise band.
#[derive(Clone, Copy, Debug, Default)]
struct Biquad {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    x1: f64,
    x2: f64,
    y1: f64,
    y2: f64,
}

impl Biquad {
    /// RBJ cookbook high-pass.
    fn highpass(fs: f64, f0: f64, q: f64) -> Self {
        let w0 = 2.0 * std::f64::consts::PI * f0 / fs;
        let (sn, cs) = w0.sin_cos();
        let alpha = sn / (2.0 * q);
        let a0 = 1.0 + alpha;
        Biquad {
            b0: (1.0 + cs) / 2.0 / a0,
            b1: -(1.0 + cs) / a0,
            b2: (1.0 + cs) / 2.0 / a0,
            a1: -2.0 * cs / a0,
            a2: (1.0 - alpha) / a0,
            ..Default::default()
        }
    }

    /// RBJ cookbook low-pass.
    fn lowpass(fs: f64, f0: f64, q: f64) -> Self {
        let w0 = 2.0 * std::f64::consts::PI * f0 / fs;
        let (sn, cs) = w0.sin_cos();
        let alpha = sn / (2.0 * q);
        let a0 = 1.0 + alpha;
        Biquad {
            b0: (1.0 - cs) / 2.0 / a0,
            b1: (1.0 - cs) / a0,
            b2: (1.0 - cs) / 2.0 / a0,
            a1: -2.0 * cs / a0,
            a2: (1.0 - alpha) / a0,
            ..Default::default()
        }
    }

    #[inline]
    fn process(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.b1 * self.x1 + self.b2 * self.x2
            - self.a1 * self.y1
            - self.a2 * self.y2;
        self.x2 = self.x1;
        self.x1 = x;
        self.y2 = self.y1;
        self.y1 = y;
        y
    }

    fn reset(&mut self) {
        self.x1 = 0.0;
        self.x2 = 0.0;
        self.y1 = 0.0;
        self.y2 = 0.0;
    }
}

/// Deterministic band-limited white-noise transmitter (BreathJunior, PRD 5.1 Mode B).
///
/// A PCG32 stream runs through a Butterworth high-pass at `f_lo` and low-pass at
/// `f_hi`. The state carries across frames, so the emitted noise is continuous: no
/// click at the 21.33 ms frame boundary.
pub struct WhiteNoiseGen {
    rng: Pcg32,
    hp: Biquad,
    lp: Biquad,
    level: f32,
}

impl WhiteNoiseGen {
    pub fn new(fs: f32, f_lo: f32, f_hi: f32, seed: u64, level: f32) -> Self {
        let fsd = fs as f64;
        WhiteNoiseGen {
            rng: Pcg32::new(seed),
            // 4th-order Butterworth slope from two cascaded 2nd-order sections
            hp: Biquad::highpass(fsd, (f_lo as f64).clamp(200.0, 0.45 * fsd), 0.7071),
            lp: Biquad::lowpass(fsd, (f_hi as f64).clamp(400.0, 0.45 * fsd), 0.7071),
            level: level.clamp(0.0, 0.75),
        }
    }

    /// Write the next `out.len()` noise samples. The RMS settles at `level`.
    pub fn fill(&mut self, out: &mut [f32]) {
        // the cascade removes ~bias; scale by 3 to restore a usable RMS from
        // the unit-variance uniform input, then clamp the peak.
        let gain = 3.0 * self.level as f64;
        let mut peak = 0.0f64;
        for s in out.iter_mut() {
            let x = self.rng.next_unit() as f64;
            let y = self.lp.process(self.hp.process(x));
            let v = y * gain;
            *s = v as f32;
            peak = peak.max(v.abs());
        }
        if peak > 0.999 {
            let extra = (0.999 / peak) as f32;
            for s in out.iter_mut() {
                *s *= extra;
            }
        }
    }

    pub fn reset(&mut self, seed: u64) {
        self.rng = Pcg32::new(seed);
        self.hp.reset();
        self.lp.reset();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chirp_tapers_to_zero_and_sweeps_the_band() {
        let mut pulse = [0.0f32; 512];
        lucky_chirp_pulse(18000.0, 20000.0, 48000.0, &mut pulse);
        assert!(pulse[0].abs() < 1e-6);
        assert!(pulse[511].abs() < 1e-3);
        let peak = pulse.iter().fold(0.0f32, |a, b| a.max(b.abs()));
        assert!(peak > 0.5, "pulse peak {peak}");
    }

    #[test]
    fn chirp_frame_has_silent_guard() {
        let mut frame = [0.0f32; 1024];
        // 0.4 keeps the crest factor (2.31) under the 0.999 peak limit
        chirp_frame(18000.0, 20000.0, 48000.0, 512, 0.4, &mut frame);
        assert!(frame[512..].iter().all(|v| *v == 0.0));
        let rms = (frame[..512].iter().map(|v| (v * v) as f64).sum::<f64>() / 512.0).sqrt();
        assert!((rms - 0.4).abs() < 0.02, "rms {rms}");
        let peak = frame[..512].iter().fold(0.0f32, |a, b| a.max(b.abs()));
        assert!(peak <= 0.999, "peak {peak}");
    }

    #[test]
    fn white_noise_is_deterministic_and_band_limited() {
        let mut a = WhiteNoiseGen::new(48000.0, 6000.0, 16000.0, 7, 0.4);
        let mut b = WhiteNoiseGen::new(48000.0, 6000.0, 16000.0, 7, 0.4);
        let mut x = [0.0f32; 4096];
        let mut y = [0.0f32; 4096];
        a.fill(&mut x);
        b.fill(&mut y);
        assert_eq!(x, y);
        assert!(x.iter().any(|v| *v != 0.0));

        // crude band check: count zero crossings, expect a few kHz not a few hundred Hz
        let mut zc = 0;
        for w in x.windows(2) {
            if (w[0] < 0.0) != (w[1] < 0.0) {
                zc += 1;
            }
        }
        let rate = zc as f32 * 48000.0 / 2.0 / x.len() as f32;
        assert!(rate > 2000.0 && rate < 21000.0, "noise crossing rate {rate}");
    }
}
