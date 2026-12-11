#!/usr/bin/env python3
"""BreathBud Stage 1 hardware proof bench (PRD v3.1, Section 13).

Modes
-----
--sweep      Passive 500 ms Listen-Before-Talk, then a 16.5-21.5 kHz loopback
             frequency-response / SNR sweep in 500 Hz steps, then a 10 s k0
             stability run. Prints a per-band SNR table and recommends the best
             2.0-2.5 kHz ultrasonic window, or WHITE_NOISE if the ultrasonic
             band is dead.
--waterfall  Live LuckyChirp (or --mode white_noise) Range-Time Waterfall with
             slow-time MTI cancellation, plus a live k0 amplitude/jitter readout.

Privacy
-------
Raw microphone samples live only in RAM (a bounded queue of float32 frames).
Nothing in this file opens a file for audio, so 0 bytes of audio reach disk.

DSP is the real math from the PRD:
  * LuckyChirp  : 512-sample Hann (sin^2) tapered linear chirp + 512 silent guard
  * Matched CIR : h_m[k] = IFFT(FFT(r_m) * conj(FFT(s))) / ||s||^2
  * k0 anchor   : direct-path bin, circular shift to 0, e^{-j angle h[k0]} phase norm
  * MTI         : B_m = 0.985 B_{m-1} + 0.015 h~_m , D_m = h~_m - B_m
"""

from __future__ import annotations

import argparse
import math
import os
import queue
import shlex
import subprocess
import sys
import threading
import time
from collections import deque
from dataclasses import dataclass

import numpy as np

# --------------------------------------------------------------------------------------
# Constants (PRD Section 5.1 / 5.3)
# --------------------------------------------------------------------------------------
SPEED_OF_SOUND = 343.0          # m/s
FS_NATIVE = 48000               # Hz, native raw duplex rate
FS_FALLBACK = 44100             # Hz, hardware clamp fallback
FRAME_N = 1024                  # samples per frame (21.33 ms @ 48 kHz)
CHIRP_N = 512                   # samples of chirp (10.67 ms)
GUARD_N = 512                   # samples of silent guard (10.67 ms)
MTI_ALPHA = 0.015               # slow-time MTI forgetting factor
DEFAULT_F0 = 18200.0            # Hz, default carrier low
DEFAULT_F1 = 20500.0            # Hz, default carrier high
SWEEP_START = 16500.0           # Hz, LBT / sweep floor
SWEEP_STOP = 21500.0            # Hz, LBT / sweep ceiling
SWEEP_STEP = 500.0              # Hz, sweep resolution
BAND_TAPER_HZ = 200.0           # Hz, raised-cosine edge of the RX band limiter
TX_LEVEL_DEFAULT = 0.50         # RMS of the transmitted pulse
TX_LEVEL_CAP = 0.75             # PRD hard cap on TX RMS
WHITE_LO = 6000.0               # Hz, BreathJunior noise band
WHITE_HI = 16000.0              # Hz, BreathJunior noise band
WF_MIN_M = 0.25                 # waterfall range floor
WF_MAX_M = 1.80                 # waterfall range ceiling
MUTE_DROP_DB = 15.0             # k0 drop that means "muted speaker"
OCCLUSION_NEAR_CM = 15.0        # occlusion: near-window ceiling
OCCLUSION_FAR_CM = 35.0         # occlusion: far-window floor
OCCLUSION_DROP_DB = 12.0        # occlusion: far-window collapse
OCCLUSION_RISE_DB = 3.0         # occlusion: near-window saturation rise


# --------------------------------------------------------------------------------------
# Geometry
# --------------------------------------------------------------------------------------
def bin_size_m(fs: int) -> float:
    """One-way range per CIR bin, in metres (c / (2 fs))."""
    return SPEED_OF_SOUND / (2.0 * fs)


def m_to_bins(d_m: float, fs: int) -> float:
    return d_m * 2.0 * fs / SPEED_OF_SOUND


def bins_to_m(k: float, fs: int) -> float:
    return k * SPEED_OF_SOUND / (2.0 * fs)


def frame_rate_hz(fs: int) -> float:
    return fs / float(FRAME_N)


# --------------------------------------------------------------------------------------
# Waveforms
# --------------------------------------------------------------------------------------
def _band_mask(freqs: np.ndarray, f_lo: float, f_hi: float, taper_hz: float) -> np.ndarray:
    """Unit band-pass mask with raised-cosine edges (zero-phase, circular)."""
    m = np.zeros_like(freqs)
    m[(freqs >= f_lo) & (freqs <= f_hi)] = 1.0
    if taper_hz > 0.0:
        lo = (freqs >= f_lo - taper_hz) & (freqs < f_lo)
        m[lo] = 0.5 * (1.0 + np.cos(np.pi * (f_lo - freqs[lo]) / taper_hz))
        hi = (freqs > f_hi) & (freqs <= f_hi + taper_hz)
        m[hi] = 0.5 * (1.0 + np.cos(np.pi * (freqs[hi] - f_hi) / taper_hz))
    return m


def bandpass(x: np.ndarray, fs: int, f_lo: float, f_hi: float,
             taper_hz: float = BAND_TAPER_HZ) -> np.ndarray:
    """Circular zero-phase band-pass: RX band limiter of PRD 5.3 step 1."""
    x = np.asarray(x, dtype=np.float64)
    n = x.shape[0]
    X = np.fft.rfft(x)
    f = np.fft.rfftfreq(n, 1.0 / fs)
    return np.fft.irfft(X * _band_mask(f, f_lo, f_hi, taper_hz), n)


def lucky_chirp_pulse(f0: float, f1: float, fs: int, n: int = CHIRP_N) -> np.ndarray:
    """Hann-windowed linear chirp, PRD 5.1:
    s(t) = sin(2 pi (f0 + B/(2 tau) t) t) * sin^2(pi t / tau), 0 <= t < tau.
    """
    t = np.arange(n, dtype=np.float64) / fs
    tau = n / float(fs)
    phase = 2.0 * np.pi * (f0 + (f1 - f0) / (2.0 * tau) * t) * t
    window = np.sin(np.pi * t / tau) ** 2  # Hann (sin^2) taper
    return np.sin(phase) * window


def chirp_frame(f0: float, f1: float, fs: int, level: float = TX_LEVEL_DEFAULT,
                n: int = FRAME_N) -> np.ndarray:
    """One full 512+512 TX frame: chirp pulse, then silent guard, scaled to RMS level."""
    level = float(np.clip(level, 0.0, TX_LEVEL_CAP))
    pulse = lucky_chirp_pulse(f0, f1, fs, CHIRP_N)
    rms = math.sqrt(float(np.mean(pulse ** 2)) + 1e-30)
    frame = np.zeros(n, dtype=np.float64)
    frame[:CHIRP_N] = pulse * (level / rms)
    peak = float(np.max(np.abs(frame)))
    if peak > 0.999:  # never clip the DAC; RMS stays at or below the level
        frame *= 0.999 / peak
    return frame


class WhiteNoiseSource:
    """Deterministic PRNG band-limited white noise (BreathJunior, PRD 5.1 Mode B).

    Same seed -> identical sample stream. The noise is generated in long blocks and
    band-limited once per block, so consecutive 1024-sample frames stay continuous.
    """

    def __init__(self, fs: int, f_lo: float = WHITE_LO, f_hi: float = WHITE_HI,
                 seed: int = 0x0B4EA7, level: float = TX_LEVEL_DEFAULT,
                 block_frames: int = 64):
        self.fs = int(fs)
        self.f_lo = float(f_lo)
        self.f_hi = float(f_hi)
        self.level = float(np.clip(level, 0.0, TX_LEVEL_CAP))
        self.rng = np.random.default_rng(seed)
        self.block_frames = int(block_frames)
        self._buf = None
        self._pos = 0

    def _refill(self) -> None:
        n = self.block_frames * FRAME_N
        w = self.rng.standard_normal(n)
        W = np.fft.rfft(w)
        f = np.fft.rfftfreq(n, 1.0 / self.fs)
        x = np.fft.irfft(W * _band_mask(f, self.f_lo, self.f_hi, BAND_TAPER_HZ), n)
        rms = math.sqrt(float(np.mean(x ** 2)) + 1e-30)
        gain = self.level / rms
        peak = float(np.max(np.abs(x))) * gain
        if peak > 0.999:
            gain *= 0.999 / peak
        self._buf = x * gain
        self._pos = 0

    def next_frame(self, n: int = FRAME_N) -> np.ndarray:
        if self._buf is None or self._pos + n > self._buf.shape[0]:
            self._refill()
        out = self._buf[self._pos:self._pos + n].copy()
        self._pos += n
        return out


# --------------------------------------------------------------------------------------
# Per-frame matched filter, k0 anchor, MTI
# --------------------------------------------------------------------------------------
def analytic_spectrum(x: np.ndarray, fs: int, f_lo: float, f_hi: float,
                      taper_hz: float = BAND_TAPER_HZ) -> np.ndarray:
    """Analytic (IQ) spectrum of x, band-limited to [f_lo, f_hi].

    Only the positive-frequency band is kept and doubled, as in a quadrature
    down-conversion. Correlating analytic signals gives the CIR envelope directly:
    no carrier-phase ripple inside the pulse, so the peak is smooth and its width is
    the range resolution c / (2B) of PRD 5.1.
    """
    x = np.asarray(x, dtype=np.float64)
    n = x.shape[0]
    f = np.fft.fftfreq(n, 1.0 / fs)
    A = 2.0 * np.fft.fft(x) * _band_mask(f, f_lo, f_hi, taper_hz)
    A[(f <= 0.0) | (f >= 0.5 * fs)] = 0.0
    return A


def matched_filter_cir(rx: np.ndarray, ref: np.ndarray, fs: int,
                       f_lo: float, f_hi: float,
                       taper_hz: float = BAND_TAPER_HZ) -> np.ndarray:
    """Pulse compression, PRD 5.3:  h_m[k] = IFFT(FFT(r_m) * conj(FFT(s))) / ||s||^2.

    Both signals pass the same RX band limiter and are taken in analytic form, so the
    output magnitude is the CIR envelope. The result is normalised so that a single
    echo of complex amplitude `a` at delay `k` gives h[k] ~= a.
    """
    n = rx.shape[0]
    Ar = analytic_spectrum(rx, fs, f_lo, f_hi, taper_hz)
    As = analytic_spectrum(ref, fs, f_lo, f_hi, taper_hz)
    # ifft carries 1/n and energy is the mean analytic power, so an echo of complex
    # amplitude `a` comes out as h[k0] = a.
    H = np.fft.ifft(Ar * np.conj(As))
    energy = float(np.sum(np.abs(As) ** 2)) / n
    return H / (energy + 1e-30)


def magnitude_db(x: np.ndarray) -> np.ndarray:
    return 20.0 * np.log10(np.abs(x) + 1e-20)


def parabolic_peak(mag: np.ndarray, k: int) -> float:
    """Sub-bin peak location from a parabola through log-magnitudes."""
    n = mag.shape[0]
    k = int(k) % n
    if n < 3:
        return float(k)
    y0 = math.log(float(mag[(k - 1) % n]) + 1e-20)
    y1 = math.log(float(mag[k]) + 1e-20)
    y2 = math.log(float(mag[(k + 1) % n]) + 1e-20)
    den = y0 - 2.0 * y1 + y2
    if abs(den) < 1e-12:
        return float(k)
    return k + 0.5 * (y0 - y2) / den


def acquire_k0(mag: np.ndarray, fs: int, tie_db: float = 3.0) -> int:
    """Direct-path anchor k0 (PRD 5.3 step 3).

    Scans the unambiguous half of the CIR and returns the earliest local maximum that
    is within `tie_db` of the global peak. The earliest strong return is the direct
    speaker-to-mic path (a wall echo arrives later and is never earlier). This also
    absorbs unknown OS buffer latency: every later bin is measured relative to k0.
    """
    n = mag.shape[0]
    half = n // 2
    if half < 3:
        return 0
    k_peak = int(np.argmax(mag[:half]))
    threshold = float(mag[k_peak]) * 10.0 ** (-tie_db / 20.0)
    for k in range(0, half - 1):
        if (mag[k] >= threshold and mag[k] >= mag[(k - 1) % n] and mag[k] >= mag[k + 1]):
            return k
    return k_peak


def track_k0(mag: np.ndarray, k0_ref: int, fs: int, window_cm: float = 1.5) -> int:
    """Re-find k0 in a narrow window around the calibrated bin (drift tracking)."""
    n = mag.shape[0]
    w = max(1, int(round(m_to_bins(window_cm / 100.0, fs))))
    best_k = int(k0_ref) % n
    best_v = -1.0
    for d in range(-w, w + 1):
        k = (int(k0_ref) + d) % n
        if mag[k] > best_v:
            best_v = float(mag[k])
            best_k = k
    return best_k


def align_cir(h: np.ndarray, k0: float) -> np.ndarray:
    """Circular shift k0 -> 0 and phase-normalise: h~[k] = h[(k+k0) mod N] e^{-j angle h[k0]}.

    k0 may be a sub-bin position. The shift is then a phase ramp in the frequency
    domain, which is the exact sinc interpolation of a 1024-point frame. Phase
    normalisation turns the direct path into a constant, so the MTI can erase it.
    """
    n = h.shape[0]
    k0 = float(k0)
    if abs(k0 - round(k0)) < 1e-9:
        hs = np.roll(h, -int(round(k0)))
    else:
        k = np.fft.fftfreq(n, 1.0 / n)
        hs = np.fft.ifft(np.fft.fft(h) * np.exp(2j * np.pi * k0 * k / n))
    return hs * np.exp(-1j * float(np.angle(hs[0])))


class MTIFilter:
    """Slow-time MTI clutter filter (PRD 5.3 step 4)."""

    def __init__(self, n: int = FRAME_N, alpha: float = MTI_ALPHA):
        self.alpha = float(alpha)
        self.B = None

    def reset(self) -> None:
        self.B = None

    def update(self, h: np.ndarray) -> np.ndarray:
        h = np.asarray(h, dtype=np.complex128)
        if self.B is None:
            self.B = h.copy()          # first frame: no history yet, zero output
            return np.zeros_like(h)
        self.B += self.alpha * (h - self.B)   # B_m = (1-a) B_{m-1} + a h_m
        return h - self.B


# --------------------------------------------------------------------------------------
# Spectrum helpers (passive LBT floor, in-band SNR)
# --------------------------------------------------------------------------------------
def welch_psd(x: np.ndarray, fs: int, nperseg: int = FRAME_N) -> tuple[np.ndarray, np.ndarray]:
    """Hann-windowed averaged periodogram. PSD in units^2 / Hz."""
    x = np.asarray(x, dtype=np.float64)
    nperseg = min(int(nperseg), x.shape[0])
    w = np.hanning(nperseg)
    step = max(1, nperseg // 2)
    starts = range(0, max(1, x.shape[0] - nperseg + 1), step)
    acc = np.zeros(nperseg // 2 + 1)
    count = 0
    for i in starts:
        seg = x[i:i + nperseg]
        if seg.shape[0] < nperseg:
            break
        acc += np.abs(np.fft.rfft(seg * w)) ** 2
        count += 1
    if count == 0:
        acc = np.abs(np.fft.rfft(x[:nperseg] * w[:x[:nperseg].shape[0]])) ** 2
        count = 1
    acc /= (count * fs * float(np.sum(w ** 2)))
    freqs = np.fft.rfftfreq(nperseg, 1.0 / fs)
    return freqs, acc


def band_power_lin(x: np.ndarray, fs: int, f_lo: float, f_hi: float,
                   nperseg: int = FRAME_N) -> float:
    """Total linear power inside [f_lo, f_hi] (full-scale sine ~ 0.5)."""
    freqs, psd = welch_psd(x, fs, nperseg)
    sel = (freqs >= f_lo) & (freqs <= f_hi)
    if not np.any(sel):
        return 1e-30
    df = fs / float(nperseg)
    return float(np.sum(psd[sel]) * df) + 1e-30


def band_power_db(x: np.ndarray, fs: int, f_lo: float, f_hi: float,
                  nperseg: int = FRAME_N) -> float:
    return 10.0 * math.log10(band_power_lin(x, fs, f_lo, f_hi, nperseg))


def band_snr_db(active_frames, passive_frames, fs: int, f_lo: float, f_hi: float) -> tuple[float, float, float]:
    """Loopback echo-to-noise SNR for one band. Returns (snr_db, echo_db, noise_db).

    P_noise comes from the passive Listen-Before-Talk capture, P_active from the
    frames transmitted in this band. Echo power is the part of the active power
    that the passive capture cannot explain.
    """
    if len(passive_frames) > 0:
        p_noise = float(np.mean([band_power_lin(f, fs, f_lo, f_hi) for f in passive_frames]))
    else:
        p_noise = 1e-30
    p_noise = max(p_noise, 1e-30)
    p_active = float(np.mean([band_power_lin(f, fs, f_lo, f_hi) for f in active_frames]))
    p_echo = max(p_active - p_noise, 1e-30)
    return (10.0 * math.log10(p_echo / p_noise),
            10.0 * math.log10(p_echo),
            10.0 * math.log10(p_noise))


def sweep_bands(fs: int, start: float = SWEEP_START, stop: float = SWEEP_STOP,
                step: float = SWEEP_STEP) -> list[tuple[float, float]]:
    """500 Hz analysis bands from start to stop, clipped below Nyquist."""
    nyquist = 0.5 * fs
    bands = []
    f = start
    while f + step <= stop + 1e-9:
        hi = f + step
        if hi <= nyquist - 200.0:
            bands.append((round(f, 3), round(hi, 3)))
        f += step
    return bands


# --------------------------------------------------------------------------------------
# Frame processor
# --------------------------------------------------------------------------------------
@dataclass
class FrameResult:
    k0: int
    k0_db: float
    k0_latency_ms: float
    status: str
    d_mag: np.ndarray
    h_aligned: np.ndarray
    peak_motion_m: float


class SonarProcessor:
    """LuckyChirp / white-noise frame pipeline: CIR -> k0 -> phase norm -> MTI."""

    def __init__(self, fs: int, f_lo: float = DEFAULT_F0, f_hi: float = DEFAULT_F1,
                 alpha: float = MTI_ALPHA, tau_hz: float = BAND_TAPER_HZ):
        self.fs = int(fs)
        self.f_lo = float(f_lo)
        self.f_hi = float(f_hi)
        self.tau_hz = float(tau_hz)
        self.mti = MTIFilter(FRAME_N, alpha)
        self.tx_hist: deque[np.ndarray] = deque(maxlen=32)
        self.tx_lag = 0
        self.k0 = None
        self.k0_cal_db = None
        self.near_cal_db = None
        self.far_cal_db = None
        self.k0_hist: deque[float] = deque(maxlen=1024)
        self.frames = 0

    # ---- calibration -----------------------------------------------------------------
    def cir_of(self, rx: np.ndarray, ref: np.ndarray) -> np.ndarray:
        return matched_filter_cir(rx, ref, self.fs, self.f_lo, self.f_hi, self.tau_hz)

    def calibrate(self, pairs, lag: int = 0):
        """pairs = [(rx, tx_tail), ...]. Locks k0 and the mute/occlusion references."""
        self.tx_lag = int(lag)
        txs = [np.asarray(tx, dtype=np.float64) for _, tx in pairs]
        mags = []
        for i, (rx, _) in enumerate(pairs):
            j = i - self.tx_lag
            if j < 0:
                continue
            mags.append(np.abs(self.cir_of(np.asarray(rx, dtype=np.float64), txs[j])))
        if not mags:
            raise ValueError("calibration needs at least lag+1 frame pairs")
        mag = np.mean(np.asarray(mags), axis=0)

        self.k0 = acquire_k0(mag, self.fs)
        self.k0_cal_db = float(magnitude_db(np.array([mag[self.k0]]))[0])
        self.near_cal_db = float(self._near_db(mag, self.k0))
        self.far_cal_db = float(self._far_db(mag, self.k0))
        self.mti.reset()
        self.k0_hist.clear()
        for tx in txs:
            self.tx_hist.append(tx)
        return {
            "k0": self.k0,
            "k0_db": self.k0_cal_db,
            "latency_ms": self.k0 * 1000.0 / self.fs,
            "near_db": self.near_cal_db,
            "far_db": self.far_cal_db,
            "peak_to_floor_db": 20.0 * math.log10(float(mag[self.k0]) / (float(np.median(mag)) + 1e-20) + 1e-20),
        }

    def _window(self, mag: np.ndarray, k0: int, d0_m: float, d1_m: float) -> np.ndarray:
        a = int(round(m_to_bins(d0_m, self.fs)))
        b = int(round(m_to_bins(d1_m, self.fs)))
        n = mag.shape[0]
        return mag[(k0 + np.arange(a, b + 1)) % n]

    def _near_db(self, aligned_mag: np.ndarray, k0: int) -> float:
        w = self._window(aligned_mag, k0, 0.0, OCCLUSION_NEAR_CM / 100.0)
        return 20.0 * math.log10(float(np.max(w)) + 1e-20)

    def _far_db(self, aligned_mag: np.ndarray, k0: int) -> float:
        w = self._window(aligned_mag, k0, OCCLUSION_FAR_CM / 100.0, WF_MAX_M)
        return 20.0 * math.log10(float(np.max(w)) + 1e-20)

    # ---- live ------------------------------------------------------------------------
    def push_tx(self, tx: np.ndarray) -> None:
        self.tx_hist.append(np.asarray(tx, dtype=np.float64))

    def _reference(self) -> np.ndarray | None:
        if len(self.tx_hist) < self.tx_lag + 1:
            return None
        return self.tx_hist[-1 - self.tx_lag]

    def process(self, rx: np.ndarray, tx_tail: np.ndarray) -> FrameResult | None:
        self.push_tx(tx_tail)
        ref = self._reference()
        if ref is None or self.k0 is None:
            return None
        rx = np.asarray(rx, dtype=np.float64)
        h = self.cir_of(rx, ref)
        mag = np.abs(h)
        k0 = track_k0(mag, self.k0, self.fs)
        k0_sub = parabolic_peak(mag, k0)   # sub-bin anchor keeps the phase reference smooth
        self.k0_hist.append(k0_sub)
        k0_db = 20.0 * math.log10(float(mag[k0]) + 1e-20)
        h_al = align_cir(h, k0_sub)
        d = self.mti.update(h_al)
        self.frames += 1

        status = "OK"
        if self.k0_cal_db is not None and k0_db < self.k0_cal_db - MUTE_DROP_DB:
            status = "MUTED"
        elif self.near_cal_db is not None and self.far_cal_db is not None:
            near_db = self._near_db(mag, k0)
            far_db = self._far_db(mag, k0)
            if (near_db > self.near_cal_db + OCCLUSION_RISE_DB
                    and far_db < self.far_cal_db - OCCLUSION_DROP_DB):
                status = "OCCLUDED"

        d_mag = np.abs(d)
        window = self._window(d_mag, k0, WF_MIN_M, WF_MAX_M)
        peak_rel = int(np.argmax(window))
        peak_m = bins_to_m(int(round(m_to_bins(WF_MIN_M, self.fs))) + peak_rel, self.fs)

        return FrameResult(k0=k0, k0_db=k0_db,
                           k0_latency_ms=k0 * 1000.0 / self.fs,
                           status=status, d_mag=d_mag, h_aligned=h_al,
                           peak_motion_m=peak_m)

    def k0_jitter_mm(self) -> float:
        if len(self.k0_hist) < 2:
            return 0.0
        return float(np.std(np.fromiter(self.k0_hist, dtype=np.float64))) * bin_size_m(self.fs) * 1000.0


def estimate_tx_lag(pairs, fs: int, f_lo: float, f_hi: float, max_lag: int = 15):
    """Find how many frames back the TX history the received echo belongs to.

    Needed for Mode B: every white-noise frame is different, so the matched filter
    must use the exact transmitted frame. Returns (lag, score_db).
    """
    n = len(pairs)
    best_lag, best_score = 0, -1e9
    for lag in range(0, min(max_lag + 1, max(1, n - 1))):
        scores = []
        for i in range(lag + 1, n):
            rx = np.asarray(pairs[i][0], dtype=np.float64)
            ref = np.asarray(pairs[i - lag][1], dtype=np.float64)
            mag = np.abs(matched_filter_cir(rx, ref, fs, f_lo, f_hi))
            scores.append(20.0 * math.log10(float(np.max(mag)) / (float(np.median(mag)) + 1e-20) + 1e-20))
        if not scores:
            continue
        score = float(np.mean(scores))
        if score > best_score:
            best_lag, best_score = lag, score
    return best_lag, best_score


# --------------------------------------------------------------------------------------
# Audio I/O: full-duplex raw stream, RAM only
# --------------------------------------------------------------------------------------
BT_HINTS = ("bluetooth", "airpods", "buds", "hands-free", "handsfree", "headset",
            "headphone", "earphone", "earbuds", "jabra", "wh-1000", "beats")
ENHANCEMENT_HINTS = ("nahimic", "thx", "dolby", "waves maxx", "realtek")


def clean_name(name: str) -> str:
    """Strip the CR/LF noise some Windows audio drivers put in device names."""
    return " ".join((name or "").replace("\r", " ").replace("\n", " ").split())


def route_flags(name: str) -> list[str]:
    low = clean_name(name).lower()
    flags = []
    if any(h in low for h in BT_HINTS):
        flags.append("BT/HEADPHONE")
    if any(h in low for h in ENHANCEMENT_HINTS):
        flags.append("ENHANCED-ROUTE")
    return flags


def list_devices() -> None:
    import sounddevice as sd

    print("PortAudio version:", sd.get_portaudio_version()[1])
    hostapis = sd.query_hostapis()
    print("\nHost APIs:")
    for i, api in enumerate(hostapis):
        n_dev = len(api.get("devices", ()))
        print(f"  [{i}] {api['name']:<22} devices={n_dev:<3} "
              f"default_in={api['default_input_device']} default_out={api['default_output_device']}")
    print("\nDevices:")
    header = (f"  {'idx':>3}  {'host API':<22} {'in':>3} {'out':>3} {'rate':>7}  name")
    print(header)
    print("  " + "-" * (len(header) - 2))
    default_in, default_out = sd.default.device
    for i, dev in enumerate(sd.query_devices()):
        api = hostapis[dev["hostapi"]]["name"]
        mark = ""
        if i == default_in:
            mark += " [DEF IN]"
        if i == default_out:
            mark += " [DEF OUT]"
        flags = route_flags(dev["name"])
        flagstr = ("  " + ",".join(flags)) if flags else ""
        print(f"  {i:>3}  {api:<22} {dev['max_input_channels']:>3} {dev['max_output_channels']:>3} "
              f"{dev['default_samplerate']:>7.0f}  {clean_name(dev['name'])}{mark}{flagstr}")
    print("\nBluetooth and headphone routes are blocked for capture (PRD 5.2 audio-route guard).")
    print("On Windows, disable 'Audio Enhancements' for the mic: they suppress output above 18 kHz.")


class ChirpTx:
    """TX source: silent, or the 512+512 LuckyChirp frame, continuous by index."""

    def __init__(self, fs: int, f_lo: float = DEFAULT_F0, f_hi: float = DEFAULT_F1,
                 level: float = TX_LEVEL_DEFAULT):
        self.fs = int(fs)
        self.frame = np.zeros(FRAME_N, dtype=np.float32)
        self.pos = 0
        self.level = float(np.clip(level, 0.0, TX_LEVEL_CAP))
        self.set_chirp(f_lo, f_hi)

    def set_chirp(self, f_lo: float, f_hi: float, level: float | None = None) -> None:
        if level is not None:
            self.level = float(np.clip(level, 0.0, TX_LEVEL_CAP))
        self.frame = chirp_frame(f_lo, f_hi, self.fs, self.level).astype(np.float32)

    def silence(self) -> None:
        self.frame = np.zeros(FRAME_N, dtype=np.float32)

    def next(self, frames: int) -> np.ndarray:
        if frames == FRAME_N and self.pos == 0:
            return self.frame.copy()
        idx = (self.pos + np.arange(frames)) % FRAME_N
        out = self.frame[idx].copy()
        self.pos = (self.pos + frames) % FRAME_N
        return out


class WhiteTx:
    """TX source: continuous deterministic white noise, safe for pets and children."""

    def __init__(self, fs: int, level: float = TX_LEVEL_DEFAULT, seed: int = 0x0B4EA7):
        self.src = WhiteNoiseSource(fs, WHITE_LO, WHITE_HI, seed=seed, level=level)
        self.tail = np.zeros(FRAME_N, dtype=np.float64)

    def next(self, frames: int) -> np.ndarray:
        out = self.src.next_frame(frames)
        tail = np.concatenate([self.tail, out])[-FRAME_N:]
        self.tail = tail
        return out.astype(np.float32)

    def silence(self) -> None:
        pass


class DuplexIO:
    """Full-duplex raw stream. RX frames go to a bounded RAM queue only."""

    def __init__(self, stream, fs: int, tx_source, note: str):
        self.stream = stream
        self.fs = int(fs)
        self.tx = tx_source
        self.note = note
        self.q: queue.Queue = queue.Queue(maxsize=256)
        self.lost = 0
        self.status_msgs: deque[str] = deque(maxlen=64)
        self.tx_tail = np.zeros(FRAME_N, dtype=np.float32)

    def _callback(self, indata, outdata, frames, time_info, status):
        if status:
            self.status_msgs.append(str(status))
        tx = self.tx.next(frames)
        outdata[:, 0] = tx
        self.tx_tail = np.concatenate([self.tx_tail, tx])[-FRAME_N:]
        try:
            self.q.put_nowait((indata[:, 0].copy(), self.tx_tail.copy()))
        except queue.Full:
            self.lost += 1

    def read(self, timeout: float = 2.0):
        return self.q.get(timeout=timeout)

    def drain(self, n: int) -> None:
        for _ in range(n):
            try:
                self.read(timeout=1.0)
            except queue.Empty:
                break

    def collect(self, n: int) -> list:
        out = []
        deadline = time.time() + 10.0 + n / 46.875
        while len(out) < n:
            remaining = deadline - time.time()
            if remaining <= 0:
                raise RuntimeError(
                    f"audio capture stalled after {len(out)}/{n} frames "
                    f"(lost={self.lost}, status={list(self.status_msgs)[-2:]})")
            try:
                out.append(self.read(timeout=min(remaining, 2.0)))
            except queue.Empty:
                continue
        return out

    def stats(self) -> str:
        return f"dropped={self.lost}"


def _candidate_devices(sd, device_in, device_out):
    hostapis = sd.query_hostapis()
    order = ["Windows WASAPI", "MME", "Windows DirectSound", "ALSA", "Core Audio", "PulseAudio"]
    ranked = sorted(range(len(hostapis)),
                    key=lambda i: order.index(hostapis[i]["name"]) if hostapis[i]["name"] in order else 99)
    for i in ranked:
        api = hostapis[i]
        din = device_in if device_in is not None else api["default_input_device"]
        dout = device_out if device_out is not None else api["default_output_device"]
        if din is None or dout is None or din < 0 or dout < 0:
            continue
        yield api["name"], din, dout


def print_route_report(dev_in: dict, dev_out: dict, api_name: str) -> None:
    fi = route_flags(dev_in["name"])
    fo = route_flags(dev_out["name"])
    print(f"  host API : {api_name}")
    print(f"  input    : [{clean_name(dev_in['name'])}]  ch={dev_in['max_input_channels']}  "
          f"flags={','.join(fi) if fi else 'none'}")
    print(f"  output   : [{clean_name(dev_out['name'])}]  ch={dev_out['max_output_channels']}  "
          f"flags={','.join(fo) if fo else 'none'}")
    if any("BT/HEADPHONE" in f for f in fi + fo):
        print("  WARNING  : a Bluetooth or headphone route is active. Use the built-in")
        print("             speaker and microphone, or the 18-21 kHz band will be dead.")
    if any("ENHANCED-ROUTE" in f for f in fi + fo):
        print("  WARNING  : vendor audio enhancement found (Nahimic/Realtek/Dolby).")
        print("             Disable microphone 'Audio Enhancements' if the sweep is flat.")


def open_duplex(fs_pref: int | None, device_in=None, device_out=None,
                tx: str = "chirp", mode_f_lo: float = DEFAULT_F0,
                mode_f_hi: float = DEFAULT_F1, level: float = TX_LEVEL_DEFAULT,
                latency: str = "low") -> DuplexIO:
    """Open a raw full-duplex stream at 48000 Hz, falling back to 44100 Hz."""
    try:
        import sounddevice as sd
    except Exception as exc:  # pragma: no cover - host dependency
        raise RuntimeError(
            "sounddevice is not installed. Run: python -m pip install -r bench/requirements.txt"
        ) from exc

    rates = [FS_NATIVE, FS_FALLBACK] if fs_pref in (None, 0) else [int(fs_pref)]
    attempts = []
    for api_name, din, dout in _candidate_devices(sd, device_in, device_out):
        for fs in rates:
            variants = [("shared", None)]
            if sys.platform == "win32" and "WASAPI" in api_name:
                variants = [("exclusive", sd.WasapiSettings(exclusive=True)),
                            ("shared", sd.WasapiSettings(exclusive=False))]
            for label, extra in variants:
                tx_source = ChirpTx(fs, mode_f_lo, mode_f_hi, level) if tx == "chirp" else WhiteTx(fs, level)
                io_ref = {}

                def callback(indata, outdata, frames, time_info, status, _io=io_ref):
                    _io["io"]._callback(indata, outdata, frames, time_info, status)

                try:
                    stream = sd.Stream(samplerate=fs, blocksize=FRAME_N, channels=(1, 1),
                                       dtype="float32", device=(din, dout),
                                       latency=latency, extra_settings=extra,
                                       callback=callback)
                    io = DuplexIO(stream, fs, tx_source, f"{api_name} {label}")
                    io_ref["io"] = io
                    stream.start()
                    dev_in = sd.query_devices(din)
                    dev_out = sd.query_devices(dout)
                    print("[audio] stream opened")
                    print_route_report(dev_in, dev_out, f"{api_name} ({label})")
                    native = "NATIVE 48000 Hz" if fs == FS_NATIVE else f"FALLBACK {fs} Hz"
                    print(f"  sample rate: {fs} Hz ({native})")
                    return io
                except Exception as exc:
                    attempts.append(f"{api_name}/{label}/{fs}: {exc}")
                    try:
                        if "stream" in locals() and stream is not None:
                            stream.close()
                    except Exception:
                        pass
                    continue
    raise RuntimeError("could not open a full-duplex stream:\n  " + "\n  ".join(attempts))


# --------------------------------------------------------------------------------------
# --sweep
# --------------------------------------------------------------------------------------
def _fmt_row(cols, widths) -> str:
    return "  ".join(str(c).rjust(w) for c, w in zip(cols, widths))


def cmd_sweep(args) -> int:
    io = open_duplex(args.fs, args.device_in, args.device_out, tx="chirp",
                     level=args.level, latency=args.latency)
    fs = io.fs
    fr = frame_rate_hz(fs)
    bin_mm = bin_size_m(fs) * 1000.0
    print(f"\n[bench] frame {FRAME_N} samples = {CHIRP_N}+{GUARD_N} | "
          f"{1000.0 * FRAME_N / fs:.2f} ms | {fr:.3f} Hz | bin {bin_mm:.3f} mm | "
          f"unambiguous range {bins_to_m(FRAME_N, fs):.3f} m")
    print("[privacy] raw microphone frames stay in RAM; this tool writes no audio to disk")

    try:
        # ---- 1. passive Listen-Before-Talk -------------------------------------------
        n_lbt = max(4, int(round(0.5 * fs / FRAME_N)))
        io.tx.silence()
        io.drain(4)
        lbt_pairs = io.collect(n_lbt)
        passive = [rx for rx, _ in lbt_pairs]
        passive_cat = np.concatenate(passive)
        print(f"\n[LBT] passive 500 ms capture: {len(passive)} frames, "
              f"overall RMS {20.0 * math.log10(float(np.sqrt(np.mean(passive_cat ** 2))) + 1e-20):.1f} dBFS")

        bands = sweep_bands(fs)
        floors = [band_power_db(passive_cat, fs, lo, hi) for lo, hi in bands]
        floor_median = float(np.median(floors))

        # ---- 2. loopback SNR sweep ---------------------------------------------------
        rows = []
        n_avg = max(8, args.frames)
        for (lo, hi), floor_db in zip(bands, floors):
            io.tx.set_chirp(lo, hi, args.level)
            io.drain(3)
            pairs = io.collect(n_avg)
            actives = [rx for rx, _ in pairs]
            snr_db, echo_db, noise_db = band_snr_db(actives, passive, fs, lo, hi)

            mags = []
            for rx, tx in pairs:
                mags.append(np.abs(matched_filter_cir(np.asarray(rx, np.float64),
                                                      np.asarray(tx, np.float64),
                                                      fs, lo, hi)))
            mag = np.mean(np.asarray(mags), axis=0)
            k0 = acquire_k0(mag, fs)
            peak = float(mag[k0])
            floor_mag = float(np.median(mag))
            cir_db = 20.0 * math.log10(peak / (floor_mag + 1e-20) + 1e-20)
            busy = "busy" if (floor_db - floor_median) > 6.0 else "-"
            verdict = "ok" if snr_db >= 10.0 else ("weak" if snr_db >= 0.0 else "-none")
            rows.append(dict(lo=lo, hi=hi, snr=snr_db, echo=echo_db, noise=noise_db,
                             cir=cir_db, k0=k0, lat_ms=k0 * 1000.0 / fs, busy=busy,
                             verdict=verdict))

        # ---- 3. table ----------------------------------------------------------------
        print("\n[SWEEP] loopback frequency response and SNR, 500 Hz steps")
        widths = (14, 11, 10, 8, 8, 9, 6, 7)
        print("  " + _fmt_row(["band (kHz)", "noise dBFS", "echo dBFS", "SNR dB",
                               "CIR dB", "k0 lat ms", "k0 bin", "LBT"], widths))
        print("  " + "-" * (sum(widths) + 2 * (len(widths) - 1)))
        for r in rows:
            label = f"{r['lo'] / 1000.0:.1f}-{r['hi'] / 1000.0:.1f}"
            print("  " + _fmt_row([label, f"{r['noise']:.1f}", f"{r['echo']:.1f}",
                                   f"{r['snr']:.1f}", f"{r['cir']:.1f}",
                                   f"{r['lat_ms']:.2f}", r["k0"], f"{r['busy']} {r['verdict']}"], widths))

        # ---- 4. recommendation -------------------------------------------------------
        rec_fs = 44100 if fs == 44100 else 48000
        cand_lo = 17500.0 if rec_fs == 44100 else 18000.0
        cand_hi = 19500.0 if rec_fs == 44100 else 21000.0
        best = None
        for width in (2000.0, 2250.0, 2500.0):
            f = cand_lo
            while f + width <= SWEEP_STOP + 1e-9:
                inner = [r for r in rows if r["lo"] >= f - 1 and r["hi"] <= f + width + 1]
                if inner:
                    snrs = np.array([r["snr"] for r in inner], dtype=float)
                    score = float(np.mean(snrs) - 0.5 * np.std(snrs))
                    if best is None or score > best["score"]:
                        best = dict(lo=f, hi=f + width, score=score,
                                    snr=float(np.mean(snrs)), flat=float(np.std(snrs)),
                                    cir=float(np.mean([r["cir"] for r in inner])))
                f += SWEEP_STEP

        hi_snrs = [r["snr"] for r in rows if r["lo"] >= 17000.0 - 1]
        hi_best = max(hi_snrs) if hi_snrs else -99.0
        white_noise = best is None or best["snr"] < 10.0 or hi_best < 10.0

        print("\n[RECOMMENDATION]")
        if white_noise:
            print(f"  WHITE_NOISE fallback: best band above 17 kHz reaches only {hi_best:.1f} dB SNR")
            print(f"  (gate is 10 dB). Use Mode B: deterministic PRNG noise {WHITE_LO/1000:.0f}-{WHITE_HI/1000:.0f} kHz.")
            print("  Reason: speaker or microphone rolls off above 17 kHz on this hardware.")
            rec_lo, rec_hi = WHITE_LO, WHITE_HI
            mode = "white_noise"
        else:
            bw = best["hi"] - best["lo"]
            delta_r = SPEED_OF_SOUND / (2.0 * bw) * 100.0
            print(f"  Mode A LuckyChirp window : {best['lo']:.0f}-{best['hi']:.0f} Hz "
                  f"({best['lo']/1000:.2f}-{best['hi']/1000:.2f} kHz)")
            print(f"  mean SNR {best['snr']:.1f} dB, band spread +/-{best['flat']:.1f} dB, "
                  f"mean CIR peak-to-floor {best['cir']:.1f} dB")
            print(f"  expected range resolution dR = c/(2B) = {delta_r:.2f} cm "
                  f"({delta_r * 10.0 / bin_mm:.1f} CIR bins)")
            print(f"  Stage 2 EngineConfig: f_low_hz = {best['lo']:.0f}, f_high_hz = {best['hi']:.0f}")
            rec_lo, rec_hi = best["lo"], best["hi"]
            mode = "lucky_chirp"
        gate_snr = max([r["snr"] for r in rows] or [-99.0])
        print(f"  Stage 1 SNR gate (>= 15 dB on the active band): {'PASS' if gate_snr >= 15 else 'FAIL'} "
              f"(best {gate_snr:.1f} dB)")

        # ---- 5. k0 stability over 10 s ----------------------------------------------
        print("\n[k0 STABILITY] 10 s continuous transmit")
        proc = SonarProcessor(fs, rec_lo, rec_hi)
        io.tx.set_chirp(rec_lo, rec_hi, args.level)   # transmit in the recommended band
        io.drain(6)
        warm = io.collect(int(round(2.0 * fs / FRAME_N)))
        lag, lag_score = estimate_tx_lag(warm, fs, rec_lo, rec_hi)
        if args.lag is not None:
            lag = int(args.lag)
        calib = proc.calibrate(warm, lag)
        usable_m = bins_to_m(FRAME_N - calib["k0"], fs)
        print(f"  TX reference lag {lag} frame(s) (CIR contrast {lag_score:.1f} dB)")
        print(f"  calibrated k0 bin {calib['k0']} = loopback latency {calib['latency_ms']:.2f} ms, "
              f"|h[k0]| {calib['k0_db']:.1f} dBFS, peak-to-floor {calib['peak_to_floor_db']:.1f} dB")
        print(f"  range available after the direct path: {usable_m:.2f} m "
              f"(needs >= 1.80 m for the waterfall)")
        if usable_m < WF_MAX_M:
            print("  WARNING: hardware latency eats too much of the frame. Use a smaller")
            print("           PortAudio latency (--latency low) or a shared-mode stream.")

        n_stab = int(round(10.0 * fs / FRAME_N))
        k0_bins, amps, statuses = [], [], {}
        t0 = time.time()
        for rx, tx in io.collect(n_stab):
            res = proc.process(rx, tx)
            if res is None:
                continue
            k0_bins.append(res.k0)
            amps.append(res.k0_db)
            statuses[res.status] = statuses.get(res.status, 0) + 1
        elapsed = time.time() - t0
        if not k0_bins:
            print("  FAIL: no frames processed")
            return 1
        bins_arr = np.asarray(k0_bins, dtype=float)
        amps_arr = np.asarray(amps, dtype=float)
        jitter_mm = float(np.std(bins_arr)) * bin_mm
        drift_db = float(amps_arr[-1] - amps_arr[0])
        print(f"  frames {len(k0_bins)} in {elapsed:.2f} s ({len(k0_bins) / max(elapsed, 1e-9):.1f} Hz)")
        print(f"  k0 bin mean {bins_arr.mean():.2f}, std {bins_arr.std():.3f} = {jitter_mm:.2f} mm")
        print(f"  |h[k0]| mean {amps_arr.mean():.1f} dBFS, std {amps_arr.std():.2f} dB, "
              f"drift {drift_db:+.2f} dB over 10 s")
        print(f"  status: {statuses}")
        stable = bins_arr.std() <= 0.75 and amps_arr.std() <= 3.0
        print(f"  k0 stability: {'PASS' if stable else 'FAIL'} "
              f"(bin std <= 0.75 and amplitude std <= 3 dB)")
        print(f"  audio stream: {io.stats()} frames {list(io.status_msgs)[-2:]}")
        print(f"\n[DONE] mode={mode} window={rec_lo:.0f}-{rec_hi:.0f} Hz")
        return 0 if (stable and gate_snr >= 10.0) else 2
    finally:
        try:
            io.stream.stop()
            io.stream.close()
        except Exception:
            pass


# --------------------------------------------------------------------------------------
# --waterfall
# --------------------------------------------------------------------------------------
_RAMP_RGB = [(0, 0, 30), (0, 40, 130), (0, 130, 200), (0, 210, 190),
             (150, 230, 60), (250, 200, 0), (250, 110, 20), (240, 30, 20)]


def _xterm_index(rgb) -> int:
    r, g, b = rgb

    def q(v):
        v = max(0, min(255, int(v)))
        if v < 48:
            return 0
        if v < 114:
            return 1
        return (v - 35) // 40

    return 16 + 36 * q(r) + 6 * q(g) + q(b)


def _ramp(n: int = 32) -> list[int]:
    out = []
    stops = len(_RAMP_RGB) - 1
    for i in range(n):
        t = i / (n - 1) * stops
        i0 = int(math.floor(t))
        i1 = min(stops, i0 + 1)
        f = t - i0
        rgb = tuple(_RAMP_RGB[i0][c] + f * (_RAMP_RGB[i1][c] - _RAMP_RGB[i0][c]) for c in range(3))
        out.append(_xterm_index(rgb))
    return out


RAMP = _ramp()
ASCII_RAMP = " .:-=+*#%@"


class WaterfallRenderer:
    def __init__(self, n_rows: int = 24, width: int = 60, color: bool = True, db_span: float = 34.0):
        self.n_rows = int(n_rows)
        self.width = int(width)
        self.color = bool(color)
        self.db_span = float(db_span)
        self.grid = np.full((self.n_rows, self.width), np.nan)
        self.floor_ema = None

    def push(self, values: np.ndarray) -> None:
        """values: n_rows dB values, row 0 = farthest range."""
        self.grid = np.roll(self.grid, -1, axis=1)
        self.grid[:, -1] = values

    def update_floor(self, values: np.ndarray) -> None:
        cur = float(np.percentile(values, 50))
        self.floor_ema = cur if self.floor_ema is None else 0.95 * self.floor_ema + 0.05 * cur

    def render(self, header_lines: list[str], labels: dict[int, str]) -> str:
        lines = list(header_lines)
        span = self.db_span
        for r in range(self.n_rows - 1, -1, -1):
            label = labels.get(r, "")
            cells = []
            for c in range(self.width):
                v = self.grid[r, c]
                t = 0.0 if not np.isfinite(v) else (v - (self.floor_ema or 0.0)) / span
                t = 0.0 if t < 0.0 else (1.0 if t > 1.0 else t)
                if self.color:
                    cells.append("\x1b[48;5;%dm  " % RAMP[int(t * (len(RAMP) - 1))])
                else:
                    cells.append(ASCII_RAMP[min(len(ASCII_RAMP) - 1, int(t * len(ASCII_RAMP)))] * 2)
            lines.append(f"{label:>6} |" + "".join(cells) + ("\x1b[0m" if self.color else ""))
        return "\n".join(lines)


def cmd_waterfall(args) -> int:
    mode = "white_noise" if args.mode == "white_noise" else "chirp"
    f_lo, f_hi = (WHITE_LO, WHITE_HI) if mode == "white_noise" else (args.f_lo, args.f_hi)
    io = open_duplex(args.fs, args.device_in, args.device_out, tx=mode,
                     mode_f_lo=f_lo, mode_f_hi=f_hi, level=args.level, latency=args.latency)
    fs = io.fs
    fr = frame_rate_hz(fs)
    bin_mm = bin_size_m(fs) * 1000.0
    color = (not args.no_color) and sys.stdout.isatty()

    print(f"\n[bench] mode={mode} band={f_lo:.0f}-{f_hi:.0f} Hz fs={fs} Hz "
          f"frame={1000.0 * FRAME_N / fs:.2f} ms ({fr:.3f} Hz) bin={bin_mm:.2f} mm")
    print("[privacy] raw microphone frames stay in RAM; this tool writes no audio to disk")

    proc = SonarProcessor(fs, f_lo, f_hi)
    try:
        print("[cal] 2 s capture for the direct-path anchor k0 and the TX lag ...")
        io.drain(2)
        warm = io.collect(int(round(2.0 * fs / FRAME_N)))
        lag, lag_score = estimate_tx_lag(warm, fs, f_lo, f_hi)
        if args.lag is not None:
            lag = int(args.lag)
        calib = proc.calibrate(warm, lag)
        print(f"[cal] k0 bin {calib['k0']}  latency {calib['latency_ms']:.2f} ms  "
              f"|h[k0]| {calib['k0_db']:.1f} dBFS  peak-to-floor {calib['peak_to_floor_db']:.1f} dB  "
              f"TX lag {lag}")
        if calib["peak_to_floor_db"] < 6.0:
            print("[cal] WARNING: CIR peak-to-floor is below 6 dB. Low loopback coupling or a "
                  "muted/occluded speaker. Use the --sweep recommendation band.")

        n_rows = args.rows
        rows_m = [WF_MIN_M + (WF_MAX_M - WF_MIN_M) * (r + 0.5) / n_rows for r in range(n_rows)]
        band_m = (WF_MAX_M - WF_MIN_M) / n_rows
        renderer = WaterfallRenderer(n_rows=n_rows, width=args.width, color=color)
        labels = {}
        for r, m in enumerate(rows_m):
            if r % 4 == 0 or r == n_rows - 1:
                labels[r] = f"{m * 100:.0f}cm"

        io.drain(8)  # drop the calibration backlog so the frame rate is honest

        sys.stdout.write("\x1b[2J\x1b[?25l")
        sys.stdout.flush()
        display_every = max(1, int(round(fr / args.display_hz)))
        frame_i = 0
        t_start = time.time()
        last_status = "OK"
        last_peak = 0.0
        try:
            while True:
                if args.seconds and (time.time() - t_start) > args.seconds:
                    break
                try:
                    rx, tx = io.read(timeout=2.0)
                except queue.Empty:
                    continue
                res = proc.process(rx, tx)
                if res is None:
                    continue
                frame_i += 1
                if frame_i < 20:
                    continue  # let the MTI background converge
                vals = np.empty(n_rows)
                for r in range(n_rows):
                    d0 = rows_m[r] - band_m / 2.0
                    d1 = rows_m[r] + band_m / 2.0
                    a = int(round(m_to_bins(max(d0, 0.0), fs)))
                    b = max(a, int(round(m_to_bins(d1, fs))))
                    idx = (res.k0 + np.arange(a, b + 1)) % FRAME_N
                    # mean power over the row: stable for static noise, still bright for motion
                    p = float(np.mean(res.d_mag[idx] ** 2))
                    vals[r] = 10.0 * math.log10(p + 1e-20)
                renderer.update_floor(vals)
                if frame_i % display_every == 0:
                    renderer.push(vals)
                    last_status = res.status
                    last_peak = res.peak_motion_m
                    elapsed = max(1e-9, time.time() - t_start)
                    proc_fps = frame_i / elapsed
                    fps_loss = float(np.clip(100.0 * (1.0 - proc_fps / fr), 0.0, 100.0))
                    amp = res.k0_db
                    jit = proc.k0_jitter_mm()
                    bar_len = 20
                    rel = int(np.clip((amp + 90.0) / 60.0, 0.0, 1.0) * bar_len)
                    bar = "#" * rel + "-" * (bar_len - rel)
                    header = [
                        f"MTI Range-Time Waterfall  [{mode}]  {f_lo/1000:.1f}-{f_hi/1000:.1f} kHz  "
                        f"fs={fs} Hz  bin={bin_mm:.2f} mm",
                        f"frames {frame_i}  process {proc_fps:5.1f} Hz  "
                        f"display {args.display_hz:4.1f} Hz  {io.stats()}  "
                        f"FPS loss {fps_loss:4.1f}%",
                        f"k0 |h| [{bar}] {amp:6.1f} dBFS   jitter +/-{jit:4.2f} mm   "
                        f"latency {res.k0_latency_ms:5.2f} ms   status {last_status}",
                        f"peak motion bin {last_peak * 100:.0f} cm   noise floor {renderer.floor_ema:6.1f} dB   "
                        f"dB span 0-{renderer.db_span:.0f}",
                        "",
                    ]
                    out = renderer.render(header, labels)
                    sys.stdout.write("\x1b[H" + out + "\n")
                    sys.stdout.write("range 0.25-1.80 m, 34 dB span, oldest left -> newest right; "
                                     "Ctrl+C to stop")
                    sys.stdout.flush()
        except KeyboardInterrupt:
            pass
        finally:
            sys.stdout.write("\x1b[0m\x1b[?25h\n")
            sys.stdout.flush()

        bins_arr = np.fromiter(proc.k0_hist, dtype=float) if len(proc.k0_hist) else np.zeros(1)
        print(f"\n[summary] frames {proc.frames}, processed {frame_i}, dropped {io.lost}")
        print(f"[summary] k0 bin std {bins_arr.std():.3f} = {bins_arr.std() * bin_mm:.2f} mm, "
              f"mean latency {bins_arr.mean() * 1000.0 / fs:.2f} ms")
        if io.status_msgs:
            print(f"[summary] stream status: {list(io.status_msgs)[-3:]}")
        return 0
    finally:
        try:
            io.stream.stop()
            io.stream.close()
        except Exception:
            pass


# --------------------------------------------------------------------------------------
# --engine : the Rust Stage 2 engine on real hardware
# --------------------------------------------------------------------------------------
def default_engine_bin() -> str | None:
    """Find the live_bench example binary built by cargo."""
    here = os.path.dirname(os.path.abspath(__file__))
    repo = os.path.dirname(here)
    names = ("live_bench.exe", "live_bench")
    for base in (os.path.join(repo, "target", "release", "examples"),
                 os.path.join(repo, "crates", "breathbud-core", "target", "release", "examples"),
                 os.path.join(here, "target", "release", "examples")):
        for name in names:
            path = os.path.join(base, name)
            if os.path.exists(path):
                return path
    return None


class EngineBridge:
    """Duplex bridge to `live_bench`: one rx frame in, one tx frame out.

    The engine owns the waveform and the phase reference, so the host only moves
    samples. Every exchange is a 16 KiB round trip in RAM; no audio reaches disk.
    """

    def __init__(self, exe: str, extra: list[str]):
        self.proc = subprocess.Popen(
            [exe] + list(extra),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            bufsize=0,
        )
        self.lines: deque[str] = deque(maxlen=200)
        self.lock = threading.Lock()
        self.frames = 0
        self.errors = 0
        self.closed = False
        threading.Thread(target=self._pump_stderr, daemon=True).start()

    def _pump_stderr(self) -> None:
        try:
            for raw in self.proc.stderr:
                self.lines.append(raw.decode("utf-8", "replace").rstrip())
        except Exception:
            pass

    def _read_exact(self, n: int) -> bytes:
        buf = bytearray()
        while len(buf) < n:
            chunk = self.proc.stdout.read(n - len(buf))
            if not chunk:
                break
            buf.extend(chunk)
        return bytes(buf)

    def exchange(self, rx: np.ndarray) -> np.ndarray:
        if self.closed or self.proc.poll() is not None:
            self.errors += 1
            return np.zeros(FRAME_N, dtype=np.float32)
        try:
            with self.lock:
                self.proc.stdin.write(np.ascontiguousarray(rx, dtype="<f4").tobytes())
                self.proc.stdin.flush()
                out = self._read_exact(FRAME_N * 4)
            if len(out) != FRAME_N * 4:
                self.errors += 1
                return np.zeros(FRAME_N, dtype=np.float32)
            self.frames += 1
            return np.frombuffer(out, dtype="<f4").copy()
        except Exception:
            self.errors += 1
            return np.zeros(FRAME_N, dtype=np.float32)

    def last_line(self) -> str:
        return self.lines[-1] if self.lines else "(engine starting)"

    def close(self) -> None:
        self.closed = True
        try:
            self.proc.stdin.close()
        except Exception:
            pass
        try:
            self.proc.wait(timeout=3.0)
        except Exception:
            try:
                self.proc.kill()
            except Exception:
                pass


def cmd_engine(args) -> int:
    exe = args.engine_bin or default_engine_bin()
    if not exe or not os.path.exists(exe):
        print("[error] live_bench binary not found. Build it with:", file=sys.stderr)
        print("  cargo build --release --example live_bench -p breathbud-core", file=sys.stderr)
        print("then pass --engine-bin PATH (or build inside the repo so it is found).",
              file=sys.stderr)
        return 1
    extra = shlex.split(args.engine_args or "")

    io = open_duplex(args.fs, args.device_in, args.device_out, tx="chirp",
                     level=args.level, latency=args.latency)
    fs = io.fs
    bridge = EngineBridge(exe, extra)
    print(f"[engine] {os.path.basename(exe)} {' '.join(extra)}".rstrip())
    print("[privacy] raw microphone frames stay in RAM; this tool writes no audio to disk")

    def bridge_callback(indata, outdata, frames, time_info, status):
        if status:
            io.status_msgs.append(str(status))
        outdata[:, 0] = bridge.exchange(indata[:, 0])

    io._callback = bridge_callback   # the stream closure re-reads this attribute

    t0 = time.time()
    last_line = ""
    try:
        while True:
            if args.seconds and (time.time() - t0) > args.seconds:
                break
            time.sleep(0.25)
            line = bridge.last_line()
            elapsed = max(1e-9, time.time() - t0)
            if line != last_line or int(elapsed * 4) % 2 == 0:
                last_line = line
                sys.stdout.write("\r\x1b[2K" + f"[{elapsed:6.1f}s] {line}  "
                                 f"[{io.stats()} engine_err={bridge.errors}]")
                sys.stdout.flush()
    except KeyboardInterrupt:
        pass
    finally:
        print()
        bridge.close()
        try:
            io.stream.stop()
            io.stream.close()
        except Exception:
            pass

    print(f"[summary] frames {bridge.frames}, engine errors {bridge.errors}, {io.stats()}")
    for line in list(bridge.lines)[-6:]:
        print("  " + line)
    return 0


# --------------------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------------------
def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="sonar_bench.py",
        description="BreathBud Stage 1 hardware proof bench (loopback SNR sweep and "
                    "live MTI waterfall).",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="examples:\n"
               "  python bench/sonar_bench.py --list-devices\n"
               "  python bench/sonar_bench.py --sweep\n"
               "  python bench/sonar_bench.py --waterfall\n"
               "  python bench/sonar_bench.py --waterfall --mode white_noise\n"
               "  python bench/sonar_bench.py --engine --engine-args '--noise'\n")
    p.add_argument("--sweep", action="store_true", help="run LBT + 16.5-21.5 kHz SNR sweep + k0 stability")
    p.add_argument("--waterfall", action="store_true", help="run the live MTI Range-Time Waterfall")
    p.add_argument("--list-devices", action="store_true", help="list audio devices and host APIs and exit")
    p.add_argument("--engine", action="store_true",
                   help="run the Rust breathbud-core engine on the live duplex stream "
                        "(binary: live_bench)")
    p.add_argument("--engine-bin", default=None, help="path to the live_bench binary")
    p.add_argument("--engine-args", default="",
                   help="extra arguments for live_bench, e.g. '--noise --seconds 0'")
    p.add_argument("--mode", choices=["lucky_chirp", "white_noise"], default="lucky_chirp",
                   help="emitter mode for --waterfall (default lucky_chirp)")
    p.add_argument("--f-lo", type=float, default=DEFAULT_F0, help="carrier low edge, Hz (default 18200)")
    p.add_argument("--f-hi", type=float, default=DEFAULT_F1, help="carrier high edge, Hz (default 20500)")
    p.add_argument("--level", type=float, default=TX_LEVEL_DEFAULT,
                   help=f"TX RMS level, capped at {TX_LEVEL_CAP} (default {TX_LEVEL_DEFAULT})")
    p.add_argument("--fs", type=int, default=0, help="force a sample rate (0 = auto: 48000, then 44100)")
    p.add_argument("--device-in", type=int, default=None, help="input device index")
    p.add_argument("--device-out", type=int, default=None, help="output device index")
    p.add_argument("--latency", default="low", help="PortAudio latency hint (default low)")
    p.add_argument("--lag", type=int, default=None, help="force the TX reference lag in frames")
    p.add_argument("--frames", type=int, default=40, help="frames averaged per sweep band (default 40)")
    p.add_argument("--rows", type=int, default=24, help="waterfall range rows (default 24)")
    p.add_argument("--width", type=int, default=60, help="waterfall time columns (default 60)")
    p.add_argument("--display-hz", type=float, default=10.0, help="waterfall redraw rate (default 10)")
    p.add_argument("--seconds", type=float, default=0.0, help="auto stop for --waterfall (0 = until Ctrl+C)")
    p.add_argument("--no-color", action="store_true", help="ASCII waterfall instead of 256-color")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    if args.level > TX_LEVEL_CAP:
        print(f"[warn] --level {args.level} above the {TX_LEVEL_CAP} RMS cap; clamping.")
        args.level = TX_LEVEL_CAP
    if args.list_devices:
        list_devices()
        return 0
    if args.sweep:
        return cmd_sweep(args)
    if args.waterfall:
        return cmd_waterfall(args)
    if args.engine:
        return cmd_engine(args)
    build_parser().print_help()
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except RuntimeError as exc:
        print(f"[error] {exc}", file=sys.stderr)
        raise SystemExit(1)
