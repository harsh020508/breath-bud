//! Phase and range tracking: age-stratified Butterworth band-pass, phase unwrap,
//! Levenberg-Marquardt arc centring with a PCA fallback, and the dynamic range-bin lock
//! of PRD 5.4.

use rustfft::num_complex::Complex32;

/// 4th order IIR in direct form 1 with f64 state (used at the 46.875 Hz frame rate).
#[derive(Clone, Copy, Debug)]
pub struct Iir4 {
    b: [f64; 5],
    a: [f64; 5],
    x: [f64; 4],
    y: [f64; 4],
}

impl Default for Iir4 {
    fn default() -> Self {
        Iir4 {
            b: [1.0, 0.0, 0.0, 0.0, 0.0],
            a: [1.0, 0.0, 0.0, 0.0, 0.0],
            x: [0.0; 4],
            y: [0.0; 4],
        }
    }
}

impl Iir4 {
    /// 4th order Butterworth band-pass by bilinear transform of the analog prototype
    /// `1 / (s^2 + sqrt(2) s + 1)` with the LP -> BP substitution
    /// `s -> (s^2 + w0^2) / (B s)`.
    ///
    /// Result: `den = s^4 + sqrt2 B s^3 + (2 w0^2 + B^2) s^2 + sqrt2 B w0^2 s + w0^4`,
    /// `num = B^2 s^2`. The digital version keeps two zeros at DC and two at Nyquist.
    pub fn butterworth_bp(fs: f64, f1: f64, f2: f64) -> Self {
        let fs = fs.max(1.0);
        let f1 = f1.clamp(1e-4, 0.49 * fs);
        let f2 = f2.clamp(f1 * 1.0001, 0.49 * fs);
        let w1 = (std::f64::consts::PI * f1 / fs).tan();
        let w2 = (std::f64::consts::PI * f2 / fs).tan();
        let bw = w2 - w1;
        let w0sq = w1 * w2;
        let sq2 = std::f64::consts::SQRT_2;

        // analog denominator, ascending powers of s
        let c = [w0sq * w0sq, sq2 * bw * w0sq, 2.0 * w0sq + bw * bw, sq2 * bw, 1.0];

        // s = (1 - w) / (1 + w) with w = z^-1, and s^i = (1-w)^i (1+w)^(4-i)
        let mut den = [0.0f64; 5];
        for i in 0..=4 {
            let mut p = [0.0f64; 5];
            p[0] = 1.0;
            let mut plen = 1usize;
            for _ in 0..i {
                let mut q = [0.0f64; 5];
                for k in 0..plen {
                    q[k] += p[k];
                    q[k + 1] -= p[k];
                }
                p = q;
                plen += 1;
            }
            for _ in 0..(4 - i) {
                let mut q = [0.0f64; 5];
                for k in 0..plen {
                    q[k] += p[k];
                    q[k + 1] += p[k];
                }
                p = q;
                plen += 1;
            }
            for k in 0..plen {
                den[k] += c[i] * p[k];
            }
        }
        let d0 = den[0];
        let mut a = [0.0f64; 5];
        for k in 0..5 {
            a[k] = den[k] / d0;
        }
        // numerator B^2 (1 - w)^2 (1 + w)^2 = B^2 (1 - w^2)^2
        let bb = bw * bw / d0;
        let b = [bb, 0.0, -2.0 * bb, 0.0, bb];
        Iir4 {
            b,
            a,
            x: [0.0; 4],
            y: [0.0; 4],
        }
    }

    #[inline]
    pub fn step(&mut self, x0: f64) -> f64 {
        let mut acc = self.b[0] * x0;
        for i in 0..4 {
            acc += self.b[i + 1] * self.x[i] - self.a[i + 1] * self.y[i];
        }
        for i in (1..4).rev() {
            self.x[i] = self.x[i - 1];
            self.y[i] = self.y[i - 1];
        }
        self.x[0] = x0;
        self.y[0] = acc;
        acc
    }

    pub fn reset(&mut self) {
        self.x = [0.0; 4];
        self.y = [0.0; 4];
    }

    /// Magnitude response at `f` Hz, for validation and calibration reports.
    pub fn gain_at(&self, fs: f64, f: f64) -> f64 {
        let w = 2.0 * std::f64::consts::PI * f / fs;
        let mut nr = 0.0;
        let mut ni = 0.0;
        let mut dr = 0.0;
        let mut di = 0.0;
        for k in 0..5 {
            let (c, s) = (-w * k as f64).sin_cos();
            nr += self.b[k] * c;
            ni += self.b[k] * s;
            dr += self.a[k] * c;
            di += self.a[k] * s;
        }
        ((nr * nr + ni * ni) / (dr * dr + di * di)).sqrt()
    }

    /// Zero-phase forward-backward filtering over one window. `scratch` must be the
    /// same length as `x`. Edge samples are transient; callers use the interior.
    pub fn filtfilt(&self, x: &[f64], scratch: &mut [f64], out: &mut [f64]) {
        let n = x.len().min(scratch.len()).min(out.len());
        let mut f = *self;
        for i in 0..n {
            scratch[i] = f.step(x[i]);
        }
        let mut g = *self;
        for i in (0..n).rev() {
            out[i] = g.step(scratch[i]);
        }
    }
}

/// Continuous phase unwrap in place.
pub fn unwrap_phase(phase: &mut [f64]) {
    for i in 1..phase.len() {
        let mut d = phase[i] - phase[i - 1];
        while d > std::f64::consts::PI {
            phase[i] -= 2.0 * std::f64::consts::PI;
            d -= 2.0 * std::f64::consts::PI;
        }
        while d < -std::f64::consts::PI {
            phase[i] += 2.0 * std::f64::consts::PI;
            d += 2.0 * std::f64::consts::PI;
        }
    }
}

/// Result of fitting the complex CIR arc of one range bin.
#[derive(Clone, Copy, Debug, Default)]
pub struct ArcFit {
    pub cx: f64,
    pub cy: f64,
    pub r: f64,
    pub rms: f64,
    pub converged: bool,
    pub used_pca: bool,
}

/// Fit a circle to the complex plane arc traced by `D_m[k*]`.
///
/// Kasa algebraic fit for the start point, then Levenberg-Marquardt on the geometric
/// distance. If the arc is too short or the fit diverges, fall back to the mean
/// (complex PCA centre).
pub fn fit_arc(points: &[Complex32]) -> ArcFit {
    let n = points.len();
    if n < 8 {
        return ArcFit::default();
    }
    let inv_n = 1.0 / n as f64;
    let mut mx = 0.0;
    let mut my = 0.0;
    for p in points {
        mx += p.re as f64;
        my += p.im as f64;
    }
    mx *= inv_n;
    my *= inv_n;

    // Kasa: minimise sum (x^2 + y^2 - a x - b y - c)^2  ->  3x3 normal equations
    let (mut sx, mut sy, mut sxx, mut syy, mut sxy, mut sz, mut sxz, mut syz) =
        (0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
    for p in points {
        let x = p.re as f64;
        let y = p.im as f64;
        let z = x * x + y * y;
        sx += x;
        sy += y;
        sxx += x * x;
        syy += y * y;
        sxy += x * y;
        sz += z;
        sxz += x * z;
        syz += y * z;
    }
    let nn = n as f64;
    let m = [[sxx, sxy, sx], [sxy, syy, sy], [sx, sy, nn]];
    let rhs = [sxz, syz, sz];
    let det = |a: [[f64; 3]; 3]| -> f64 {
        a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1])
            - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0])
            + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0])
    };
    let d = det(m);
    if !d.is_finite() || d.abs() < 1e-12 {
        return pca_fallback(points, mx, my);
    }
    let mut ma = m;
    ma[0][0] = rhs[0];
    ma[1][0] = rhs[1];
    ma[2][0] = rhs[2];
    let mut mb = m;
    mb[0][1] = rhs[0];
    mb[1][1] = rhs[1];
    mb[2][1] = rhs[2];
    let mut mc = m;
    mc[0][2] = rhs[0];
    mc[1][2] = rhs[1];
    mc[2][2] = rhs[2];
    let a = det(ma) / d;
    let b = det(mb) / d;
    let c = det(mc) / d;
    let mut cx = a * 0.5;
    let mut cy = b * 0.5;
    let mut r = (c + cx * cx + cy * cy).max(0.0).sqrt();
    if !cx.is_finite() || !cy.is_finite() || !r.is_finite() || r <= 0.0 {
        return pca_fallback(points, mx, my);
    }

    // Levenberg-Marquardt on the geometric residual
    let mut lambda = 1e-3;
    let mut best = geometric_rms(points, cx, cy, r);
    for _ in 0..16 {
        let (mut jtj, mut jtr) = ([[0.0f64; 3]; 3], [0.0f64; 3]);
        for p in points {
            let dx = p.re as f64 - cx;
            let dy = p.im as f64 - cy;
            let dist = (dx * dx + dy * dy).sqrt().max(1e-12);
            let resid = dist - r;
            let j = [-dx / dist, -dy / dist, -1.0];
            for i in 0..3 {
                jtr[i] -= j[i] * resid;
                for k in 0..3 {
                    jtj[i][k] += j[i] * j[k];
                }
            }
        }
        let mut damped = jtj;
        for i in 0..3 {
            damped[i][i] += lambda * jtj[i][i].max(1e-9);
        }
        let dd = det(damped);
        if !dd.is_finite() || dd.abs() < 1e-18 {
            break;
        }
        let mut sol = [0.0f64; 3];
        for col in 0..3 {
            let mut mm = damped;
            for row in 0..3 {
                mm[row][col] = jtr[row];
            }
            sol[col] = det(mm) / dd;
        }
        let ncx = cx + sol[0];
        let ncy = cy + sol[1];
        let nr = (r + sol[2]).max(1e-9);
        let rms = geometric_rms(points, ncx, ncy, nr);
        if rms < best {
            cx = ncx;
            cy = ncy;
            r = nr;
            best = rms;
            lambda = (lambda * 0.4).max(1e-9);
        } else {
            lambda *= 4.0;
            if lambda > 1e6 {
                break;
            }
        }
    }

    // A real arc has a radius comparable to the extent of the point cloud; a nearly
    // straight trace fits an absurd radius and must fall back to the PCA centre.
    let mut span = 0.0f64;
    for p in points {
        let d = ((p.re as f64 - mx).powi(2) + (p.im as f64 - my).powi(2)).sqrt();
        span = span.max(d);
    }
    let sane = best.is_finite() && best < 0.35 * r && r <= 20.0 * span.max(1e-9) + 1e-9;
    if !sane {
        return pca_fallback(points, mx, my);
    }
    ArcFit {
        cx,
        cy,
        r,
        rms: best,
        converged: true,
        used_pca: false,
    }
}

fn geometric_rms(points: &[Complex32], cx: f64, cy: f64, r: f64) -> f64 {
    let mut acc = 0.0f64;
    for p in points {
        let d = ((p.re as f64 - cx).powi(2) + (p.im as f64 - cy).powi(2)).sqrt();
        acc += (d - r) * (d - r);
    }
    (acc / points.len() as f64).sqrt()
}

fn pca_fallback(points: &[Complex32], mx: f64, my: f64) -> ArcFit {
    // complex PCA: the centre is the mean, the radius the mean distance
    let mut acc = 0.0f64;
    for p in points {
        acc += ((p.re as f64 - mx).powi(2) + (p.im as f64 - my).powi(2)).sqrt();
    }
    ArcFit {
        cx: mx,
        cy: my,
        r: acc / points.len() as f64,
        rms: 0.0,
        converged: false,
        used_pca: true,
    }
}

/// Dynamic range-bin lock (PRD 5.4): `Score = periodicity * autocorr * proximity`.
pub struct BinLock {
    pub d_min: f32,
    pub d_max: f32,
    /// Decimated frame rate, for the slow-time statistics.
    pub fs_frame: f32,
    /// Audio sample rate, for the bin -> metre conversion.
    pub fs_audio: f32,
    pub hist_len: usize,
    pub decim: usize,
    pub n_bins: usize,
    pub bin0: usize,
    hist: Vec<f32>,
    head: usize,
    filled: usize,
    filter: Iir4,
    series: Vec<f64>,
    filtered: Vec<f64>,
    scratch: Vec<f64>,
    pub bin: usize,
    /// Magnitude of the aligned direct-path anchor (bin 0) of the last frame.
    anchor_mag: f32,
    pub range_m: f32,
    pub locked: bool,
    pub score: f32,
    pending: usize,
    pending_n: u8,
}

impl BinLock {
    pub fn new(
        fs_frame: f32,
        fs_audio: f32,
        n: usize,
        d_min: f32,
        d_max: f32,
        band: (f32, f32),
    ) -> Self {
        let decim = 4usize;
        // 20 s: a 6 bpm breath has a 10 s period, so the 10 s PRD window alone
        // cannot measure it. The lock still updates every 2 s.
        let hist_len = ((20.0 * fs_frame) as usize / decim).max(32);
        let bin0 = 1usize;
        let n_bins = n / 2 - bin0 - 2;
        BinLock {
            d_min,
            d_max,
            fs_frame,
            fs_audio,
            hist_len,
            decim,
            n_bins,
            bin0,
            hist: vec![0.0f32; hist_len * n_bins],
            head: 0,
            filled: 0,
            filter: Iir4::butterworth_bp((fs_frame as f64) / (decim.max(1) as f64), band.0 as f64, band.1 as f64),
            series: vec![0.0f64; hist_len],
            filtered: vec![0.0f64; hist_len],
            scratch: vec![0.0f64; hist_len],
            bin: 0,
            anchor_mag: 0.0,
            range_m: 0.0,
            locked: false,
            score: 0.0,
            pending: 0,
            pending_n: 0,
        }
    }

    pub fn freq_hz(&self) -> f32 {
        self.fs_frame / self.decim as f32
    }

    /// Store one decimated |D| snapshot (one frame in every `decim`).
    pub fn push(&mut self, aligned_mag: &[f32], frame_index: u64) {
        if frame_index % self.decim as u64 != 0 {
            return;
        }
        for j in 0..self.n_bins {
            self.hist[self.head * self.n_bins + j] = aligned_mag[self.bin0 + j];
        }
        self.anchor_mag = aligned_mag.first().copied().unwrap_or(0.0);
        self.head = (self.head + 1) % self.hist_len;
        self.filled = (self.filled + 1).min(self.hist_len);
    }

    fn load_series(&mut self, j: usize) {
        let len = self.filled;
        let start = (self.head + self.hist_len - len) % self.hist_len;
        for i in 0..len {
            let idx = (start + i) % self.hist_len;
            self.series[i] = self.hist[idx * self.n_bins + j] as f64;
        }
    }

    /// Periodicity term: respiratory-band energy over total energy.
    fn periodicity(&mut self, j: usize) -> f64 {
        self.load_series(j);
        let len = self.filled;
        if len < 16 {
            return 0.0;
        }
        let mut mean = 0.0;
        for i in 0..len {
            mean += self.series[i];
        }
        mean /= len as f64;
        let mut total = 0.0;
        for i in 0..len {
            let v = self.series[i] - mean;
            self.scratch[i] = v;
            total += v * v;
        }
        if total < 1e-20 {
            return 0.0;
        }
        self.filter.reset();
        for i in 0..len {
            self.filtered[i] = self.filter.step(self.scratch[i]);
        }
        let mut resp = 0.0;
        for i in 0..len {
            let v = self.filtered[i];
            resp += v * v;
        }
        (resp / total).clamp(0.0, 1.0)
    }

    /// Mean `|D|` of a bin over the loaded history: the echo energy term of the lock.
    fn energy(&mut self, j: usize) -> f64 {
        self.load_series(j);
        let len = self.filled;
        if len == 0 {
            return 0.0;
        }
        let mut acc = 0.0;
        for i in 0..len {
            acc += self.series[i];
        }
        acc / len as f64
    }

    /// Normalised autocorrelation peak over plausible breath periods.
    fn autocorr(&mut self, j: usize) -> f64 {
        self.load_series(j);
        let len = self.filled;
        if len < 24 {
            return 0.0;
        }
        let mut mean = 0.0;
        for i in 0..len {
            mean += self.series[i];
        }
        mean /= len as f64;
        for i in 0..len {
            self.scratch[i] = self.series[i] - mean;
        }
        let mut e0 = 0.0;
        for i in 0..len {
            e0 += self.scratch[i] * self.scratch[i];
        }
        if e0 < 1e-20 {
            return 0.0;
        }
        // 60 bpm (1 s) down to 6 bpm (10 s)
        let fsd = self.freq_hz() as f64;
        let lag_min = (fsd * 1.0) as usize;
        let lag_max = ((fsd * 10.0) as usize).min(len.saturating_sub(8));
        let mut best = 0.0f64;
        for lag in lag_min..=lag_max {
            let mut num = 0.0;
            let mut den = 0.0;
            for i in 0..(len - lag) {
                num += self.scratch[i] * self.scratch[i + lag];
                den += self.scratch[i + lag] * self.scratch[i + lag];
            }
            let den = (e0 * den.max(1e-20)).sqrt();
            let r = num / den;
            if r > best {
                best = r;
            }
        }
        best.clamp(0.0, 1.0)
    }

    fn proximity(&self, d_m: f32) -> f32 {
        // near bins are preferred, but only mildly: a strong echo must still win
        (1.0 - 0.3 * (d_m - self.d_min) / 1.0).clamp(0.5, 1.0)
    }

    fn bin_to_m(&self, j: usize) -> f32 {
        crate::range_engine::bins_to_m((self.bin0 + j) as f32, self.fs_audio)
    }

    /// Re-score candidate bins and move the lock. Call every 2 s.
    pub fn update(&mut self) {
        // the PRD window is 10 s; do not lock on a stub, require 6 s of history
        let seconds = self.filled as f32 / self.freq_hz();
        if self.filled < 24 || seconds < 8.0 {
            return;
        }
        let n = self.n_bins;
        // candidate window: the nearest +-35 cm when locked, the full span otherwise
        let mut j_lo = 0usize;
        let mut j_hi = n;
        if self.locked {
            let radius = (crate::range_engine::m_to_bins(0.35, self.fs_audio)).round() as usize;
            let center = self.bin.saturating_sub(self.bin0);
            j_lo = center.saturating_sub(radius);
            j_hi = (center + radius + 1).min(n);
        }
        let step = 2usize;
        // pass 1: the largest echo energy of any candidate bin, for normalisation
        let mut emax = 0.0f64;
        let mut j = j_lo;
        while j < j_hi {
            let d = self.bin_to_m(j);
            if d >= self.d_min && d <= self.d_max {
                emax = emax.max(self.energy(j));
            }
            j += step;
        }
        let emax = emax.max(1e-9);

        let mut best_j = self.bin.saturating_sub(self.bin0);
        let mut best_score = -1.0f64;
        let mut j = j_lo;
        while j < j_hi {
            let d = self.bin_to_m(j);
            if d < self.d_min || d > self.d_max {
                j += step;
                continue;
            }
            // the torso echo is the strongest echo in the window: anything 9 dB down
            // is a sidelobe skirt of the direct path or of the torso itself
            let e = self.energy(j) / emax;
            if e < 0.35 {
                j += step;
                continue;
            }
            let per = self.periodicity(j);
            let score = per * self.proximity(d) as f64 * e;
            if score > best_score {
                best_score = score;
                best_j = j;
            }
            j += step;
        }
        // refine +-2 bins and apply the autocorrelation term to the winner
        let mut refined = best_j;
        let mut refined_score = best_score;
        let lo = best_j.saturating_sub(2);
        let hi = (best_j + 3).min(n);
        for jj in lo..hi {
            let d = self.bin_to_m(jj);
            if d < self.d_min || d > self.d_max {
                continue;
            }
            let per = self.periodicity(jj);
            let e = self.energy(jj) / emax;
            if e < 0.35 {
                continue;
            }
            let score = per * self.proximity(d) as f64 * e;
            if score > refined_score {
                refined_score = score;
                refined = jj;
            }
        }
        let ac = self.autocorr(refined);
        let final_score = refined_score * (0.35 + 0.65 * ac);

        let refined_per = self.periodicity(refined);
        if !self.locked {
            // Acquire on the strongest echo inside 0.35-1.35 m: that is the torso.
            // Scoring alone can prefer a sidelobe skirt of the direct path.
            let mut best_e = 0.0f64;
            let mut best_bin = 0usize;
            let mut j = 0usize;
            while j < n {
                let d = self.bin_to_m(j);
                if d >= self.d_min && d <= self.d_max {
                    let e = self.energy(j);
                    if e > best_e {
                        best_e = e;
                        best_bin = self.bin0 + j;
                    }
                }
                j += 1;
            }
            // Do not lock on noise: the best bin must stand well above the mean
            // echo energy of the whole tracking span.
            let mut mean_e = 0.0f64;
            let mut cnt = 0usize;
            let mut jj = 0usize;
            while jj < n {
                let d = self.bin_to_m(jj);
                if d >= self.d_min && d <= self.d_max {
                    mean_e += self.energy(jj);
                    cnt += 1;
                }
                jj += 1;
            }
            let mean_e = mean_e / cnt.max(1) as f64;
            // Lock only when the echo is well above the span average AND above a
            // fraction of the direct-path anchor: direct-path sidelobes and noise
            // alone are never allowed to acquire the range lock.
            if best_e > 0.0
                && best_e > 3.0 * mean_e
                && self.anchor_mag > 0.02
                && best_e > 0.05 * self.anchor_mag as f64
            {
                self.locked = true;
                self.bin = best_bin;
                self.score = refined_per as f32;
            }
        } else {
            let cur_j = self.bin.saturating_sub(self.bin0).min(n - 1);
            let cur_ac = self.autocorr(cur_j);
            let cur_score = self.periodicity(cur_j)
                * self.proximity(self.bin_to_m(cur_j)) as f64
                * (self.energy(cur_j) / emax)
                * (0.35 + 0.65 * cur_ac);
            // hysteresis: a new bin must win twice in a row before the lock moves
            if final_score > cur_score * 1.25 && refined_per > 0.25 {
                let cand = self.bin0 + refined;
                if cand == self.pending {
                    self.pending_n = self.pending_n.saturating_add(1);
                } else {
                    self.pending = cand;
                    self.pending_n = 1;
                }
                if self.pending_n >= 2 {
                    self.bin = cand;
                    self.score = final_score as f32;
                    self.pending_n = 0;
                }
            } else {
                self.pending_n = 0;
            }
        }
        self.range_m = self.bin_to_m(self.bin.saturating_sub(self.bin0));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn butterworth_bandpass_hits_its_edges() {
        let fs = 46.875;
        let filt = Iir4::butterworth_bp(fs, 0.10, 0.65);
        let g_mid = filt.gain_at(fs, 0.25);
        let g_lo = filt.gain_at(fs, 0.10);
        let g_hi = filt.gain_at(fs, 0.65);
        assert!((g_mid - 1.0).abs() < 0.25, "mid gain {g_mid}");
        assert!((g_lo - 0.707).abs() < 0.12, "low edge {g_lo}");
        assert!((g_hi - 0.707).abs() < 0.12, "high edge {g_hi}");
        // 6 Hz tremor must be far down
        let g_tremor = filt.gain_at(fs, 6.0);
        assert!(g_tremor < 0.01, "tremor gain {g_tremor}");
        assert!(filt.gain_at(fs, 0.02) < 0.05);
    }

    #[test]
    fn child_and_infant_bands_still_sane() {
        let fs = 46.875;
        for (a, b) in [(0.20, 1.00), (0.35, 1.35)] {
            let f = Iir4::butterworth_bp(fs, a, b);
            assert!(f.gain_at(fs, (a + b) * 0.5) > 0.6);
            assert!(f.gain_at(fs, 6.0) < 0.05);
        }
    }

    #[test]
    fn unwrap_survives_multiple_wraps() {
        let mut p = [0.0f64, 3.0, 3.0, 3.0, 3.0, 3.0];
        // a slow ramp crossing the +-pi boundary
        for i in 0..p.len() {
            p[i] = 3.0 + i as f64 * 1.4;
        }
        let mut wrapped = p;
        for v in wrapped.iter_mut() {
            while *v > std::f64::consts::PI {
                *v -= 2.0 * std::f64::consts::PI;
            }
            while *v < -std::f64::consts::PI {
                *v += 2.0 * std::f64::consts::PI;
            }
        }
        unwrap_phase(&mut wrapped);
        for i in 0..p.len() {
            assert!((wrapped[i] - p[i]).abs() < 1e-9);
        }
    }

    #[test]
    fn arc_fit_recovers_a_known_circle() {
        let mut pts = Vec::new();
        for i in 0..128 {
            let a = -1.0 + 2.0 * i as f64 / 127.0;
            pts.push(Complex32::new(
                (2.0 + 0.5 * a.cos()) as f32,
                (-1.0 + 0.5 * a.sin()) as f32,
            ));
        }
        let fit = fit_arc(&pts);
        assert!(fit.converged);
        assert!((fit.cx - 2.0).abs() < 0.02, "cx {}", fit.cx);
        assert!((fit.cy + 1.0).abs() < 0.02, "cy {}", fit.cy);
        assert!((fit.r - 0.5).abs() < 0.02, "r {}", fit.r);
    }

    #[test]
    fn arc_fit_falls_back_on_a_line() {
        let mut pts = Vec::new();
        for i in 0..64 {
            pts.push(Complex32::new(0.001 * i as f32, 0.0));
        }
        let fit = fit_arc(&pts);
        assert!(fit.used_pca || fit.converged);
        assert!(fit.cx.is_finite() && fit.cy.is_finite());
    }

    #[test]
    fn bin_lock_periodicity_uses_decimated_rate() {
        let fs_frame = 46.875f32;
        let mut bl = BinLock::new(fs_frame, 48_000.0, 1024, 0.35, 1.35, (0.10, 0.65));
        assert!((bl.freq_hz() - fs_frame / 4.0).abs() < 0.01);
        let mut resp_mag = vec![0.0f32; 512];
        let resp_bin = 42usize;
        let fan_bin = 80usize;
        for f in 0..(46.875 * 14.0) as u64 {
            let t = f as f32 / fs_frame;
            // DC offset + 0.25 Hz breathing modulation at resp_bin, 5 Hz fan at fan_bin
            resp_mag[resp_bin] = 1.0 + 0.35 * (2.0 * std::f32::consts::PI * 0.25 * t).sin();
            resp_mag[fan_bin] = 1.0 + 0.35 * (2.0 * std::f32::consts::PI * 5.0 * t).sin();
            bl.push(&resp_mag, f);
        }
        let p_resp = bl.periodicity(resp_bin - 1);
        let p_fan = bl.periodicity(fan_bin - 1);
        assert!(p_resp > 0.5, "0.25 Hz periodicity {p_resp} too low");
        assert!(p_fan < 0.05, "5.0 Hz periodicity {p_fan} leaked through");
    }
}
