//! Synthetic acoustic scene generator.
//!
//! This module is a forward model, not a mock: it builds the received frame from real
//! time-shifted copies of the transmitted frame plus white noise. The engine never
//! touches it; `cargo test` and the Stage 4 replay harness use it to drive the real DSP.
//!
//! Delays are fractional, because a 1 mm chest move is a quarter of a range bin. A
//! fractional shift is applied with an 8-tap Hann-windowed sinc in the time domain: a
//! frequency-domain phase ramp is only valid for integer delays on a DFT grid.

use crate::waveforms::Pcg32;

/// How a reflector moves.
#[derive(Clone, Copy, Debug)]
pub enum Motion {
    Static,
    /// Sinusoidal breathing: displacement in metres, peak amplitude.
    Breath { bpm: f32, amp_m: f32, phase_rad: f32 },
    /// Any other periodic motion (fan blade, tremor, hand wave).
    Sine { hz: f32, amp_m: f32 },
    /// The reflector is gone (person left the bed).
    Absent,
}

/// One reflecting surface in the scene.
#[derive(Clone, Copy, Debug)]
pub struct Reflector {
    pub range_m: f32,
    pub amp: f32,
    pub motion: Motion,
    /// Wideband motion burst (a person turning over or standing up).
    pub burst: Option<Burst>,
}

#[derive(Clone, Copy, Debug)]
pub struct Burst {
    pub start_s: f32,
    pub len_s: f32,
    pub amp_m: f32,
}

impl Reflector {
    pub fn still(range_m: f32, amp: f32) -> Self {
        Reflector {
            range_m,
            amp,
            motion: Motion::Static,
            burst: None,
        }
    }

    pub fn breathing(range_m: f32, amp: f32, bpm: f32, amp_m: f32) -> Self {
        Reflector {
            range_m,
            amp,
            motion: Motion::Breath {
                bpm,
                amp_m,
                phase_rad: 0.0,
            },
            burst: None,
        }
    }

    /// Instantaneous one-way range at time `t`.
    pub fn range_at(&self, t: f32) -> Option<f32> {
        let base = match self.motion {
            Motion::Absent => return None,
            Motion::Static => self.range_m,
            Motion::Breath {
                bpm,
                amp_m,
                phase_rad,
            } => {
                let w = 2.0 * core::f32::consts::PI * bpm / 60.0;
                self.range_m + amp_m * (w * t + phase_rad).sin()
            }
            Motion::Sine { hz, amp_m } => {
                let w = 2.0 * core::f32::consts::PI * hz;
                self.range_m + amp_m * (w * t).sin()
            }
        };
        let mut out = base;
        if let Some(b) = self.burst {
            if t >= b.start_s && t < b.start_s + b.len_s {
                let u = (t - b.start_s) / b.len_s;
                out += b.amp_m * (2.0 * core::f32::consts::PI * 1.5 * u).sin();
            }
        }
        Some(out)
    }
}

/// A whole scene: direct path, reflectors, noise and hardware latency.
pub struct Scene {
    fs: f32,
    pub reflectors: Vec<Reflector>,
    pub noise: f32,
    /// Direct path position in samples (loopback latency).
    pub latency_bins: f32,
    /// Whole-frame echo lag: the received frame echoes the transmit frame from
    /// this many frames ago. 1 matches the original rig; 2..=7 models OS/HAL
    /// ring buffering and is what the engine now discovers at runtime.
    pub echo_lag_frames: usize,
    tx_hist: Vec<f32>,
    tx_head: usize,
    tx_filled: usize,
    /// Direct path amplitude: 1.0 normal, 0.0 for a muted speaker / blocked mic.
    pub direct_gain: f32,
    /// Standard deviation of the per-frame latency jitter, in samples.
    pub k0_jitter: f32,
    /// Body echo amplitude multiplier: 1.0 present, 0.0 the person left.
    pub body_gain: Vec<f32>,
    rng: Pcg32,
    n: usize,
    pub frame: u64,
}

/// 8-tap Hann-windowed sinc delay line, normalised to unit DC gain.
fn kernel(frac: f32, out: &mut [f32; 8]) {
    let mut sum = 0.0f32;
    for (j, k) in out.iter_mut().enumerate() {
        let m = j as f32 - 3.0;
        let x = frac - m;
        let s = if x.abs() < 1e-6 {
            1.0
        } else {
            (core::f32::consts::PI * x).sin() / (core::f32::consts::PI * x)
        };
        let w = 0.5 * (1.0 + (core::f32::consts::PI * m / 4.0).cos());
        *k = s * w;
        sum += *k;
    }
    if sum.abs() > 1e-6 {
        for k in out.iter_mut() {
            *k /= sum;
        }
    }
}

/// Add `amp` times `src` delayed by `delay` samples (fractional) into `dst`.
pub fn add_delayed(src: &[f32], dst: &mut [f32], delay: f32, amp: f32) {
    let n = src.len().min(dst.len());
    if n == 0 || amp == 0.0 {
        return;
    }
    let base = delay.floor();
    let frac = delay - base;
    let base = base as isize;
    let mut k = [0.0f32; 8];
    kernel(frac, &mut k);
    for i in 0..n {
        let mut acc = 0.0f32;
        for (j, kv) in k.iter().enumerate() {
            let back = base + (j as isize - 3);
            let idx = (i as isize - back).rem_euclid(n as isize) as usize;
            acc += src[idx] * *kv;
        }
        dst[i] += amp * acc;
    }
}

impl Scene {
    pub fn new(n: usize, fs: f32, seed: u64) -> Self {
        let count = 8usize;
        Scene {
            fs,
            reflectors: Vec::with_capacity(count),
            noise: 0.001,
            latency_bins: 40.0,
            echo_lag_frames: 1,
            tx_hist: vec![0.0f32; n * 8],
            tx_head: 0,
            tx_filled: 0,
            direct_gain: 1.0,
            k0_jitter: 0.0,
            body_gain: vec![1.0; count],
            rng: Pcg32::new(seed),
            n,
            frame: 0,
        }
    }

    pub fn add(&mut self, r: Reflector) -> usize {
        self.reflectors.push(r);
        self.body_gain.push(1.0);
        self.reflectors.len() - 1
    }

    pub fn set_body_gain(&mut self, idx: usize, g: f32) {
        if idx < self.body_gain.len() {
            self.body_gain[idx] = g;
        }
    }

    /// Render the echo of the transmit frame `echo_lag_frames` frames old at time `t`.
    /// The caller passes the frame it played one frame earlier; lag 1 echoes it as is.
    pub fn render(&mut self, tx: &[f32], t: f32, out: &mut [f32]) {
        let n = self.n.min(out.len()).min(tx.len());
        for v in out.iter_mut() {
            *v = 0.0;
        }

        // Push the input into the 8-frame history ring.
        let slot = self.tx_head;
        self.tx_hist[slot * n..(slot + 1) * n].copy_from_slice(&tx[..n]);
        self.tx_head = (slot + 1) % 8;
        self.tx_filled = (self.tx_filled + 1).min(8);

        let lag = self.echo_lag_frames.clamp(1, 8);
        if lag > self.tx_filled {
            // Not enough history yet: only noise.
            for v in out[..n].iter_mut() {
                *v += self.noise * self.rng.next_unit();
            }
            self.frame += 1;
            return;
        }
        let idx = (slot + 8 - (lag - 1)) % 8;
        let echoed = &self.tx_hist[idx * n..(idx + 1) * n];

        let jitter = if self.k0_jitter > 0.0 {
            self.k0_jitter * self.rng.next_unit()
        } else {
            0.0
        };
        let direct = self.latency_bins + jitter;
        if self.direct_gain > 0.0 {
            add_delayed(echoed, &mut out[..n], direct, self.direct_gain);
        }

        for i in 0..self.reflectors.len() {
            let r = self.reflectors[i];
            let gain = self.body_gain.get(i).copied().unwrap_or(1.0);
            if gain <= 0.0 {
                continue;
            }
            if let Some(range) = r.range_at(t) {
                let d = 2.0 * range / crate::SPEED_OF_SOUND * self.fs;
                add_delayed(echoed, &mut out[..n], direct + d, r.amp * gain);
            }
        }

        for v in out[..n].iter_mut() {
            *v += self.noise * self.rng.next_unit();
        }
        self.frame += 1;
    }

    pub fn dt(&self) -> f32 {
        self.n as f32 / self.fs
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::range_engine::{m_to_bins, RangeEngine, FRAME_N};
    use crate::waveforms::chirp_frame;

    fn chirp() -> [f32; FRAME_N] {
        let mut tx = [0.0f32; FRAME_N];
        chirp_frame(18200.0, 20500.0, 48000.0, FRAME_N / 2, 0.35, &mut tx);
        tx
    }

    #[test]
    fn a_static_reflector_shows_up_in_the_cir() {
        let mut s = Scene::new(FRAME_N, 48000.0, 1);
        s.noise = 0.0;
        s.add(Reflector::still(0.60, 0.5));
        let tx = chirp();
        let mut rx = [0.0f32; FRAME_N];
        s.render(&tx, 0.0, &mut rx);

        let mut eng = RangeEngine::new(FRAME_N, 48000.0, 18200.0, 20500.0);
        eng.cir(&rx, &tx);
        let k = (s.latency_bins + m_to_bins(0.60, 48000.0)).round() as usize;
        assert!(eng.mag[k] > 0.3, "echo missing at bin {k}");
    }

    #[test]
    fn a_breathing_echo_keeps_its_amplitude() {
        let mut s = Scene::new(FRAME_N, 48000.0, 1);
        s.noise = 0.001;
        s.add(Reflector::breathing(0.60, 0.5, 7.0, 0.012));
        let tx = chirp();
        let mut rx = [0.0f32; FRAME_N];
        let mut eng = RangeEngine::new(FRAME_N, 48000.0, 18200.0, 20500.0);
        let k = (s.latency_bins + m_to_bins(0.60, 48000.0)).round() as usize;

        let mut lo = f32::INFINITY;
        let mut t = 0.0f32;
        for _ in 0..300 {
            s.render(&tx, t, &mut rx);
            eng.cir(&rx, &tx);
            lo = lo.min(eng.mag[k]);
            t += s.dt();
        }
        assert!(lo > 0.25, "breathing echo faded to {lo}");
    }

    #[test]
    fn a_fractional_delay_keeps_the_energy() {
        let mut s = Scene::new(FRAME_N, 48000.0, 1);
        s.noise = 0.0;
        s.add(Reflector::still(0.60205, 0.5));
        let tx = chirp();
        let mut rx = [0.0f32; FRAME_N];
        s.render(&tx, 0.0, &mut rx);
        let energy: f32 = rx.iter().map(|v| v * v).sum();
        assert!(energy > 0.1, "fractional delay lost the frame: {energy}");
    }
}
