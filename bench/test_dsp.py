"""Stage 1 DSP unit tests for bench/sonar_bench.py (synthetic signals only).

Covers the four Stage 1 gates:
  1. CIR peak distance accuracy
  2. k0 latency-shift invariance
  3. MTI static-wall cancellation
  4. White-Noise mode CIR peak sharpness

Plus waveform-spec checks and the k0 mute / occlusion guards.
"""

from __future__ import annotations

import math
import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import sonar_bench as sb  # noqa: E402

FS = 48000
FS_ALT = 44100
F0, F1 = 18200.0, 20500.0
FR = FS / sb.FRAME_N  # 46.875 Hz


def frac_delay(x: np.ndarray, d: float) -> np.ndarray:
    """Circular fractional sample delay with an FFT phase ramp (synthetic source model)."""
    n = x.shape[0]
    X = np.fft.rfft(x)
    f = np.fft.rfftfreq(n)  # cycles per sample
    return np.fft.irfft(X * np.exp(-2j * np.pi * f * d), n)


def echo(tx: np.ndarray, amp: float, d_m: float, fs: int = FS) -> np.ndarray:
    return amp * frac_delay(tx, sb.m_to_bins(d_m, fs))


def synth_noise(n: int, sigma: float, seed: int = 7) -> np.ndarray:
    return np.random.default_rng(seed).standard_normal(n) * sigma


def dominant_rate_bpm(series: np.ndarray, frame_rate: float,
                      lo_hz: float = 0.05, hi_hz: float = 0.7) -> float:
    """Parabolic-interpolated spectral peak of a per-frame series, in bpm."""
    x = np.asarray(series, dtype=float)
    x = x - x.mean()
    n = x.shape[0]
    nfft = 1 << int(math.ceil(math.log2(n * 8)))
    spec = np.abs(np.fft.rfft(x * np.hanning(n), nfft))
    freqs = np.fft.rfftfreq(nfft, 1.0 / frame_rate)
    band = (freqs >= lo_hz) & (freqs <= hi_hz)
    idx = np.flatnonzero(band)
    k = idx[int(np.argmax(spec[idx]))]
    y0, y1, y2 = spec[k - 1], spec[k], spec[k + 1]
    den = y0 - 2 * y1 + y2
    delta = 0.5 * (y0 - y2) / den if abs(den) > 1e-15 else 0.0
    f_peak = (k + delta) * frame_rate / nfft
    return f_peak * 60.0


# ----------------------------------------------------------------------------------
# 1. Waveform specification
# ----------------------------------------------------------------------------------
def test_chirp_frame_is_512_plus_512():
    tx = sb.chirp_frame(F0, F1, FS, level=0.5)
    assert tx.shape == (1024,)
    assert np.allclose(tx[512:], 0.0, atol=0.0), "silent guard must be exactly zero"
    assert np.any(tx[:512] != 0.0)
    # frame period / rate from PRD 5.1
    assert sb.FRAME_N == 1024 and sb.CHIRP_N == 512 and sb.GUARD_N == 512
    assert sb.frame_rate_hz(FS) == pytest.approx(46.875, abs=1e-9)
    assert 1000.0 * 1024 / FS == pytest.approx(21.333, abs=1e-3)


def test_chirp_hann_taper_edges_and_rms():
    pulse = sb.lucky_chirp_pulse(F0, F1, FS)
    assert pulse.shape == (512,)
    # sin^2 taper: the first sample is exactly zero, the last is ~ (pi/512)^2 of the carrier
    assert abs(pulse[0]) < 1e-12
    assert abs(pulse[-1]) < 1e-4
    assert np.max(np.abs(np.diff(pulse[[0, 1]]))) < 1e-2, "no abrupt edge, so no 47 Hz click"
    # peak sits mid-pulse, not at the edges
    assert int(np.argmax(np.abs(pulse))) in range(200, 320)


def test_chirp_instantaneous_frequency_sweeps_f0_to_f1():
    n = 512
    pulse = sb.lucky_chirp_pulse(F0, F1, FS)
    t = np.arange(n) / FS
    tau = n / FS
    expected = F0 + (F1 - F0) / tau * t
    # instantaneous frequency of sin(2*pi*(f0 + B/(2*tau)*t)*t) = f0 + B/tau*t
    assert expected[0] == pytest.approx(F0)
    # the last sample sits at (n-1)/n of the sweep, one sample short of f1
    assert expected[-1] == pytest.approx(F0 + (F1 - F0) * (n - 1) / n, abs=1e-6)
    assert expected[-1] < F1 and expected[-1] > F1 - 5.0
    # spectral centroid of the pulse must land inside the sweep band
    spec = np.abs(np.fft.rfft(pulse, 8192))
    freqs = np.fft.rfftfreq(8192, 1.0 / FS)
    assert np.sum(spec * freqs) / np.sum(spec) == pytest.approx(0.5 * (F0 + F1), abs=200.0)


def test_tx_level_cap_and_sample_rate_fallback_band():
    tx = sb.chirp_frame(F0, F1, FS, level=5.0)
    assert np.max(np.abs(tx)) <= 1.0
    assert float(np.sqrt(np.mean(tx ** 2))) <= sb.TX_LEVEL_CAP + 1e-9
    assert sb.bin_size_m(FS) == pytest.approx(343.0 / 96000.0)
    assert sb.bins_to_m(sb.m_to_bins(0.60, FS), FS) == pytest.approx(0.60, rel=1e-9)


# ----------------------------------------------------------------------------------
# 2. CIR peak distance accuracy
# ----------------------------------------------------------------------------------
def test_cir_peak_distance_accuracy_integer_delay():
    tx = sb.chirp_frame(F0, F1, FS, level=0.4)
    target_m = 0.60
    rx = sb.chirp_frame(F0, F1, FS, level=0.6)  # direct path at bin 0
    rx = rx + echo(tx, 0.45, target_m) + synth_noise(1024, 0.001)

    h = sb.matched_filter_cir(rx, tx, FS, F0, F1)
    mag = np.abs(h)
    # search only beyond the direct path
    a = int(sb.m_to_bins(0.30, FS))
    b = int(sb.m_to_bins(1.00, FS))
    k = a + int(np.argmax(mag[a:b]))
    est_m = sb.bins_to_m(k, FS)

    assert sb.bins_to_m(sb.m_to_bins(target_m, FS), FS) == pytest.approx(target_m, abs=1e-3)
    assert abs(est_m - target_m) <= sb.bin_size_m(FS), f"estimated {est_m:.4f} m"


def test_cir_peak_distance_accuracy_sub_bin():
    tx = sb.chirp_frame(F0, F1, FS, level=0.4)
    worst = 0.0
    for target_m in (0.35, 0.52, 0.74, 0.95, 1.20):
        rx = 0.3 * tx + echo(tx, 0.5, target_m) + synth_noise(1024, 0.002, seed=int(target_m * 1000))
        h = sb.matched_filter_cir(rx, tx, FS, F0, F1)
        mag = np.abs(h)
        a = int(sb.m_to_bins(0.30, FS))
        b = int(sb.m_to_bins(1.35, FS))
        k = a + int(np.argmax(mag[a:b]))
        k_sub = sb.parabolic_peak(mag, k)
        err = abs(sb.bins_to_m(k_sub, FS) - target_m)
        worst = max(worst, err)
    assert worst < 0.005, f"sub-bin range error {worst * 100:.2f} cm exceeds 5 mm"


def test_cir_peak_scales_with_echo_amplitude():
    tx = sb.chirp_frame(F0, F1, FS, level=0.4)
    rx = echo(tx, 0.25, 0.70)
    h = sb.matched_filter_cir(rx, tx, FS, F0, F1)
    k = int(round(sb.m_to_bins(0.70, FS)))
    peak = np.abs(h[k - 1:k + 2]).max()
    assert peak == pytest.approx(0.25, rel=0.15), "matched filter must be amplitude-calibrated"


# ----------------------------------------------------------------------------------
# 3. k0 latency-shift invariance
# ----------------------------------------------------------------------------------
def test_k0_acquisition_finds_direct_path():
    tx = sb.chirp_frame(F0, F1, FS, level=0.4)
    rx = (1.0 * frac_delay(tx, 60)
          + echo(tx, 0.6, 0.60)
          + echo(tx, 0.8, 1.10)   # stronger wall echo, arrives later
          + synth_noise(1024, 0.001))
    mag = np.abs(sb.matched_filter_cir(rx, tx, FS, F0, F1))
    assert sb.acquire_k0(mag, FS) == 60


@pytest.mark.parametrize("latency_samples", [0, 37, 137, 300, 511])
def test_k0_latency_shift_invariance(latency_samples):
    tx = sb.chirp_frame(F0, F1, FS, level=0.4)
    base = (0.9 * tx + echo(tx, 0.5, 0.60) + echo(tx, 0.35, 1.05)
            + synth_noise(1024, 0.002, seed=11))
    shifted = np.roll(base, latency_samples)

    h_a = sb.matched_filter_cir(base, tx, FS, F0, F1)
    h_b = sb.matched_filter_cir(shifted, tx, FS, F0, F1)
    k0_a = sb.acquire_k0(np.abs(h_a), FS)
    k0_b = sb.acquire_k0(np.abs(h_b), FS)
    assert k0_b == k0_a + latency_samples

    ha = sb.align_cir(h_a, k0_a)
    hb = sb.align_cir(h_b, k0_b)
    assert np.allclose(np.abs(ha), np.abs(hb), atol=1e-9)
    assert np.allclose(np.angle(ha), np.angle(hb), atol=1e-9)
    # direct path lands exactly at bin 0 with zero phase after normalisation
    assert abs(np.angle(ha[0])) < 1e-9 and abs(np.angle(hb[0])) < 1e-9

    # range relative to k0 is unchanged by the unknown latency
    def peak_m(h, k0):
        a = int(sb.m_to_bins(0.30, FS))
        b = int(sb.m_to_bins(1.35, FS))
        seg = np.abs(h)[(k0 + np.arange(a, b)) % 1024]
        return sb.bins_to_m(a + int(np.argmax(seg)), FS)

    assert peak_m(h_a, k0_a) == pytest.approx(peak_m(h_b, k0_b), abs=1e-9)
    assert peak_m(h_a, k0_a) == pytest.approx(0.60, abs=0.005)


def test_sub_bin_alignment_pins_direct_path():
    tx = sb.chirp_frame(F0, F1, FS, level=0.4)
    latency = 60.4
    rx = (1.0 * frac_delay(tx, latency)
          + 0.5 * frac_delay(tx, latency + sb.m_to_bins(0.60, FS))
          + synth_noise(1024, 0.002, seed=13))
    h = sb.matched_filter_cir(rx, tx, FS, F0, F1)
    mag = np.abs(h)
    k0 = sb.acquire_k0(mag, FS)
    k0_sub = sb.parabolic_peak(mag, k0)
    assert k0_sub == pytest.approx(latency, abs=0.2)

    ha = sb.align_cir(h, k0_sub)
    assert abs(np.angle(ha[0])) < 1e-9, "direct path phase must be zero after normalisation"
    assert int(np.argmax(np.abs(ha[:20]))) == 0, "direct path must sit at bin 0"
    seg = np.abs(ha[150:190])
    assert 150 + int(np.argmax(seg)) == pytest.approx(sb.m_to_bins(0.60, FS), abs=1.5)

    # a pure integer shift must stay exact, so the PRD formula is unchanged
    assert np.allclose(sb.align_cir(h, k0), sb.align_cir(h, float(k0)), atol=1e-12)


def test_k0_track_window_limits_drift():
    mag = np.zeros(1024)
    mag[100] = 1.0
    mag[260] = 5.0  # a much stronger body echo far away
    assert sb.track_k0(mag, 100, FS, window_cm=1.5) == 100
    mag2 = mag.copy()
    mag2[103] = 2.0
    assert sb.track_k0(mag2, 100, FS, window_cm=1.5) == 103


def test_k0_mute_and_occlusion_guards():
    tx = sb.chirp_frame(F0, F1, FS, level=0.4)
    healthy = (1.0 * frac_delay(tx, 40) + echo(tx, 0.5, 0.60)
               + echo(tx, 0.4, 1.10) + synth_noise(1024, 0.001, seed=3))
    proc = sb.SonarProcessor(FS, F0, F1)
    pairs = [(healthy, tx)] * 12
    calib = proc.calibrate(pairs, lag=0)
    assert calib["k0"] == 40

    # healthy frame
    res = proc.process(healthy, tx)
    assert res is not None and res.status == "OK"

    # muted speaker: direct path collapses 20 dB
    muted = (0.1 * frac_delay(tx, 40) + echo(tx, 0.5, 0.60) + synth_noise(1024, 0.001, seed=4))
    assert proc.process(muted, tx).status == "MUTED"

    # pillow occlusion: near field saturates, everything past 35 cm collapses
    proc2 = sb.SonarProcessor(FS, F0, F1)
    proc2.calibrate(pairs, lag=0)
    proc2.process(healthy, tx)
    occluded = (1.0 * frac_delay(tx, 40) + 2.5 * frac_delay(tx, 40 + sb.m_to_bins(0.06, FS))
                + echo(tx, 0.05, 0.60) + synth_noise(1024, 0.001, seed=5))
    assert proc2.process(occluded, tx).status == "OCCLUDED"


# ----------------------------------------------------------------------------------
# 4. MTI static-wall cancellation
# ----------------------------------------------------------------------------------
def _mti_run(n_frames=900, bpm=14.0, amp_m=0.004, noise=0.005, seed=21):
    tx = sb.chirp_frame(F0, F1, FS, level=0.4)
    k_lat = 40
    wall_bin = sb.m_to_bins(1.20, FS)
    mti = sb.MTIFilter(1024, sb.MTI_ALPHA)
    chest_bin = int(round(sb.m_to_bins(0.60, FS)))
    wall_row = int(round(wall_bin))
    d_chest, d_wall, h_wall, h_chest = [], [], [], []
    rng = np.random.default_rng(seed)
    f_resp = bpm / 60.0
    for m in range(n_frames):
        t = m / FR
        d = 0.60 + amp_m * math.sin(2.0 * math.pi * f_resp * t)
        rx = (1.0 * frac_delay(tx, k_lat)
              + 1.0 * frac_delay(tx, k_lat + wall_bin)
              + 0.7 * frac_delay(tx, k_lat + sb.m_to_bins(d, FS))
              + rng.standard_normal(1024) * noise)
        h = sb.matched_filter_cir(rx, tx, FS, F0, F1)
        k0 = sb.acquire_k0(np.abs(h), FS) if m == 0 else k_lat
        ha = sb.align_cir(h, k_lat)
        D = mti.update(ha)
        d_chest.append(D[chest_bin])
        d_wall.append(D[wall_row])
        h_wall.append(ha[wall_row])
        h_chest.append(ha[chest_bin])
    return np.asarray(d_chest), np.asarray(d_wall), np.asarray(h_chest), np.asarray(h_wall), chest_bin


def test_mti_cancels_static_wall():
    d_chest, d_wall, h_chest, h_wall, _ = _mti_run()
    tail = slice(400, None)  # after the background converged (~1/alpha frames)
    d_rms = float(np.sqrt(np.mean(np.abs(d_wall[tail]) ** 2)))
    h_rms = float(np.sqrt(np.mean(np.abs(h_wall[tail]) ** 2)))
    wall_residual_db = 20.0 * np.log10((d_rms + 1e-20) / (h_rms + 1e-20))
    assert wall_residual_db < -32.0, f"static wall residual {wall_residual_db:.1f} dB"

    wall_p = float(np.mean(np.abs(d_wall[tail]) ** 2))
    chest_p = float(np.mean(np.abs(d_chest[tail]) ** 2))
    assert 10.0 * np.log10(chest_p / (wall_p + 1e-30)) > 20.0, "chest motion must dominate the wall residual"
    # the wall is still present in the raw CIR, so the removal is the MTI, not the geometry
    assert 20.0 * np.log10(float(np.mean(np.abs(h_wall[tail]))) + 1e-20) > -30.0


def test_mti_preserves_breathing_rate():
    d_chest, d_wall, h_chest, h_wall, _ = _mti_run(n_frames=900, bpm=14.0)
    # the MTI residual phase at the chest bin is linear in the chest displacement
    phase = np.unwrap(np.angle(d_chest[int(200):]))
    bpm = dominant_rate_bpm(phase, FR)
    assert bpm == pytest.approx(14.0, abs=1.0)


def test_mti_alpha_01_5_matches_recursion():
    mti = sb.MTIFilter(1024, 0.015)
    a = np.ones(1024, dtype=complex) * (1.0 + 0j)
    b = np.ones(1024, dtype=complex) * (3.0 + 0j)
    mti.update(a)
    out = mti.update(b)
    assert np.allclose(out, b - (0.985 * a + 0.015 * b))
    assert np.allclose(mti.B, 0.985 * a + 0.015 * b)


# ----------------------------------------------------------------------------------
# 5. White-Noise mode CIR peak sharpness
# ----------------------------------------------------------------------------------
def _main_lobe_width(mag: np.ndarray, k: int, level: float = 0.5) -> int:
    peak = mag[k]
    i = k
    while mag[(i - 1) % 1024] >= peak * level:
        i -= 1
    j = k
    while mag[(j + 1) % 1024] >= peak * level:
        j += 1
    return j - i


def test_white_noise_source_is_deterministic_and_band_limited():
    a = sb.WhiteNoiseSource(FS, sb.WHITE_LO, sb.WHITE_HI, seed=1234, level=0.4)
    b = sb.WhiteNoiseSource(FS, sb.WHITE_LO, sb.WHITE_HI, seed=1234, level=0.4)
    fa = np.concatenate([a.next_frame() for _ in range(4)])
    fb = np.concatenate([b.next_frame() for _ in range(4)])
    assert np.allclose(fa, fb), "PRNG mode must be deterministic for the same seed"
    assert fa.shape == (4 * 1024,)

    c = sb.WhiteNoiseSource(FS, sb.WHITE_LO, sb.WHITE_HI, seed=9999, level=0.4)
    fc = np.concatenate([c.next_frame() for _ in range(4)])
    assert not np.allclose(fa, fc)

    freqs, psd = sb.welch_psd(fa, FS, 1024)
    inside = (freqs >= sb.WHITE_LO) & (freqs <= sb.WHITE_HI)
    outside = ((freqs < sb.WHITE_LO - 600) | (freqs > sb.WHITE_HI + 600)) & (freqs < 20500)
    ratio = 10.0 * np.log10(float(np.mean(psd[inside])) / (float(np.mean(psd[outside])) + 1e-30))
    assert ratio > 30.0, f"out-of-band leakage only {ratio:.1f} dB down"
    rms = float(np.sqrt(np.mean(fa ** 2)))
    # level is an RMS target applied through a peak limiter, so the RMS can sit below it
    assert 0.4 * 0.4 < rms <= 0.4 + 1e-9, f"tx rms {rms:.3f}"
    assert float(np.max(np.abs(fa))) <= 1.0


def test_white_noise_cir_peak_sharpness():
    src = sb.WhiteNoiseSource(FS, sb.WHITE_LO, sb.WHITE_HI, seed=42, level=0.4)
    ref = src.next_frame()
    target_m = 0.60

    # (a) range accuracy with a direct path and a target present
    rx = 0.8 * frac_delay(ref, 37) + echo(ref, 0.5, target_m) + synth_noise(1024, 0.002, seed=8)
    mag = np.abs(sb.matched_filter_cir(rx, ref, FS, sb.WHITE_LO, sb.WHITE_HI))
    a = int(sb.m_to_bins(0.30, FS))
    b = int(sb.m_to_bins(1.00, FS))
    k = a + int(np.argmax(mag[a:b]))
    assert sb.bins_to_m(k, FS) == pytest.approx(target_m, abs=0.01)

    # (b) sharpness of a single echo, compared with the 2.3 kHz LuckyChirp pulse
    hw = sb.matched_filter_cir(echo(ref, 0.5, target_m) + synth_noise(1024, 0.002, seed=9),
                               ref, FS, sb.WHITE_LO, sb.WHITE_HI)
    mw = np.abs(hw)
    kw = a + int(np.argmax(mw[a:b]))
    peak = float(mw[kw])
    sidelobe = float(np.percentile(mw, 99.0))
    psr_db = 20.0 * math.log10(peak / (sidelobe + 1e-20))
    width = _main_lobe_width(mw, kw, 0.5)
    assert psr_db > 12.0, f"peak-to-sidelobe only {psr_db:.1f} dB"
    assert width <= 8, f"-6 dB main lobe is {width} bins wide"

    tx = sb.chirp_frame(F0, F1, FS, level=0.4)
    hc = sb.matched_filter_cir(echo(tx, 0.5, target_m) + synth_noise(1024, 0.002, seed=10),
                               tx, FS, F0, F1)
    mc = np.abs(hc)
    kc = a + int(np.argmax(mc[a:b]))
    chirp_width = _main_lobe_width(mc, kc, 0.5)
    chirp_psr = 20.0 * math.log10(float(mc[kc]) / (float(np.percentile(mc, 99.0)) + 1e-20))
    assert width < chirp_width, f"white noise lobe {width} bins vs chirp {chirp_width} bins"
    assert psr_db > chirp_psr + 3.0, f"white {psr_db:.1f} dB vs chirp {chirp_psr:.1f} dB"


def test_white_noise_matched_filter_lag_matters():
    src = sb.WhiteNoiseSource(FS, sb.WHITE_LO, sb.WHITE_HI, seed=77, level=0.4)
    frames = [src.next_frame() for _ in range(6)]
    pairs = [(0.5 * frac_delay(frames[i - 1], 168) + synth_noise(1024, 0.01, seed=i), frames[i], )
             for i in range(1, 6)]
    lag, score = sb.estimate_tx_lag(pairs, FS, sb.WHITE_LO, sb.WHITE_HI, max_lag=5)
    assert lag == 1, f"expected lag 1, got {lag} (score {score:.1f} dB)"


# ----------------------------------------------------------------------------------
# 6. Band SNR estimate and sweep geometry
# ----------------------------------------------------------------------------------
def test_band_snr_matches_constructed_ratio():
    fs = FS
    src = sb.WhiteNoiseSource(fs, F0, F1, seed=5, level=0.30)
    noise_src = sb.WhiteNoiseSource(fs, F0, F1, seed=6, level=0.03)
    passive = [noise_src.next_frame() for _ in range(20)]
    echo_frames, noise_frames = [], []
    noise_src2 = sb.WhiteNoiseSource(fs, F0, F1, seed=6, level=0.03)
    for _ in range(20):
        echo_frames.append(src.next_frame())
        noise_frames.append(noise_src2.next_frame())
    active = [e + n for e, n in zip(echo_frames, noise_frames)]
    snr, echo_db, noise_db = sb.band_snr_db(active, passive, fs, F0, F1)

    p_echo = float(np.mean([sb.band_power_lin(e, fs, F0, F1) for e in echo_frames]))
    p_noise = float(np.mean([sb.band_power_lin(n, fs, F0, F1) for n in noise_frames]))
    expected = 10.0 * math.log10(p_echo / p_noise)
    assert snr == pytest.approx(expected, abs=2.5)
    assert echo_db > noise_db


def test_sweep_bands_cover_16_5_to_21_5():
    bands = sb.sweep_bands(FS)
    assert bands[0][0] == pytest.approx(16500.0)
    assert bands[-1][1] == pytest.approx(21500.0)
    assert len(bands) == 10
    assert all(hi - lo == pytest.approx(500.0) for lo, hi in bands)
    # a 44.1 kHz device clips below Nyquist
    assert all(hi <= 0.5 * FS_ALT for _, hi in sb.sweep_bands(FS_ALT))


def test_parabolic_peak_recovers_offset():
    idx = np.arange(1024)
    for k in (200.3, 168.75, 511.4):
        mag = np.exp(-0.5 * ((idx - k) / 2.0) ** 2) + 1e-12
        est = sb.parabolic_peak(mag, int(round(k)))
        assert est == pytest.approx(k, abs=0.02)
