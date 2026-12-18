//! Whole-frame echo-lag regression (PRD 5.3 step 4).
//!
//! On a real phone the received frame is the echo of a transmit frame emitted
//! several frames earlier. These tests echo the frame from `lag` frames ago
//! (via `Scene::echo_lag_frames`) and assert the engine finds the lag, keeps
//! the state machine calm, locks the true range and measures the true BPM.

use breathbud_core::sim::{Motion, Reflector, Scene};
use breathbud_core::{
    BreathBudEngine, EmitterMode, EngineConfig, FrameTelemetry, SentinelState, FRAME_N,
};

const FS: f32 = 48000.0;

fn run_case(
    mode: EmitterMode,
    lag: usize,
    latency_bins: f32,
    seed: u64,
    true_bpm: f32,
    amp_m: f32,
    secs: f32,
) -> FrameTelemetry {
    let cfg = match mode {
        EmitterMode::LuckyChirp => EngineConfig::default(),
        EmitterMode::WhiteNoise => EngineConfig::infant(),
    };
    let mut eng = BreathBudEngine::new(cfg);
    let mut scene = Scene::new(FRAME_N, FS, seed);
    scene.noise = 0.001;
    scene.latency_bins = latency_bins;
    scene.echo_lag_frames = lag;
    scene.add(Reflector {
        range_m: 0.60,
        amp: 0.5,
        motion: Motion::Breath {
            bpm: true_bpm,
            amp_m,
            phase_rad: 0.0,
        },
        burst: None,
    });

    // Mirror the engine: the scene receives the frame played one frame earlier.
    let mut tx = [0.0f32; FRAME_N];
    eng.copy_tx_frame(&mut tx);
    let mut rx = [0.0f32; FRAME_N];
    let dt = FRAME_N as f32 / FS;
    let frames = (secs / dt).round() as usize;
    let mut last = FrameTelemetry::default();
    let mut seen_escalation = false;
    for i in 0..frames {
        scene.render(&tx, i as f32 * dt, &mut rx);
        last = eng.process_frame(&rx, &mut tx);
        if last.state == SentinelState::TieredEscalation {
            seen_escalation = true;
        }
    }
    assert!(
        !seen_escalation,
        "lag {lag} lat {latency_bins} bpm {true_bpm}: false escalation"
    );
    last
}

#[test]
fn chirp_lag_1_to_7_locks_range_and_rate() {
    for lag in 1..=7usize {
        let tel = run_case(EmitterMode::LuckyChirp, lag, 40.0, 11, 14.0, 0.012, 30.0);
        assert_eq!(
            tel.state,
            SentinelState::Monitoring,
            "lag {lag}: state {:?}",
            tel.state
        );
        assert!(tel.locked, "lag {lag}: no range lock");
        assert!(
            (tel.locked_range_cm - 60.0).abs() < 8.0,
            "lag {lag}: locked at {:.1} cm",
            tel.locked_range_cm
        );
        assert!(
            (tel.bpm - 14.0).abs() < 0.5,
            "lag {lag}: bpm {:.2}",
            tel.bpm
        );
    }
}

#[test]
fn white_noise_lag_2_and_3_measure_the_true_bpm() {
    for lag in [2usize, 3] {
        let tel = run_case(EmitterMode::WhiteNoise, lag, 40.0, 55, 26.0, 0.008, 35.0);
        assert_eq!(
            tel.state,
            SentinelState::Monitoring,
            "noise lag {lag}: state {:?}",
            tel.state
        );
        assert!(tel.locked, "noise lag {lag}: no lock");
        assert!(
            (tel.locked_range_cm - 60.0).abs() < 8.0,
            "noise lag {lag}: locked at {:.1} cm",
            tel.locked_range_cm
        );
        assert!(
            (tel.bpm - 26.0).abs() < 1.0,
            "noise lag {lag}: bpm {:.2}",
            tel.bpm
        );
        assert!(
            tel.displacement_mm.abs() < 60.0,
            "noise lag {lag}: displacement spike {:.1} mm",
            tel.displacement_mm
        );
    }
}

#[test]
fn large_loopback_latency_still_calibrates_and_locks() {
    for lat in [200.0f32, 400.0, 512.0, 700.0, 900.0] {
        let tel = run_case(EmitterMode::LuckyChirp, 1, lat, 11, 14.0, 0.012, 25.0);
        assert!(
            tel.state == SentinelState::Monitoring,
            "lat {lat}: state {:?} k0={} sqi={} snr={:.1} lock={} rng={:.1} bpm={:.2}",
            tel.state, tel.k0_bin, tel.sqi, tel.snr_db, tel.locked, tel.locked_range_cm, tel.bpm
        );
        assert!(tel.locked, "lat {lat}: no range lock");
        assert!(
            (tel.locked_range_cm - 60.0).abs() < 10.0,
            "lat {lat}: locked at {:.1} cm",
            tel.locked_range_cm
        );
        assert!((tel.bpm - 14.0).abs() < 0.8, "lat {lat}: bpm {:.2}", tel.bpm);
    }
}

#[test]
fn echo_lag_average_matches_a_known_scene() {
    // Sanity on the forward model: the scene delays the frame by exactly `lag`.
    let mut s = Scene::new(FRAME_N, FS, 1);
    s.noise = 0.0;
    s.direct_gain = 1.0;
    s.latency_bins = 0.0;
    s.echo_lag_frames = 2;
    let mut frame = [0.0f32; FRAME_N];
    let mut first = [0.0f32; FRAME_N];
    first[10] = 1.0;
    let mut rx = [0.0f32; FRAME_N];
    s.render(&first, 0.0, &mut rx);
    assert!(rx.iter().all(|v| *v == 0.0), "lag 2 must not echo the first frame");
    frame[20] = 1.0;
    s.render(&frame, 0.0, &mut rx);
    assert!(rx[10].abs() > 0.1, "second frame must echo the first one");
}
