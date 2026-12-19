//! Stage 2 scenario gates: every DSP requirement of PRD 5.1-5.4 and every state of
//! the sentinel, driven through the real engine with the real forward model.
//!
//! No DSP is mocked. `sim::Scene` builds the receive frame from delayed copies of the
//! transmitted frame plus noise, and the engine sees nothing else.

use std::sync::Mutex;
use std::time::Instant;

/// Serialises the tests that use many threads or measure frame time, so the
/// compute-budget test never shares the CPU with them.
static CPU_LOCK: Mutex<()> = Mutex::new(());

use breathbud_core::sim::{Motion, Reflector, Scene};
use breathbud_core::{
    BreathBudEngine, EmitterMode, EngineConfig, Event, FaultCode, FrameTelemetry,
    PassiveAudioScores, SentinelState, FRAME_N,
};

const FS: f32 = 48000.0;
const PI: f32 = std::f32::consts::PI;

struct Rig {
    scene: Scene,
    eng: BreathBudEngine,
    rx: [f32; FRAME_N],
    tx: [f32; FRAME_N],
    t: f32,
    dt: f32,
}

impl Rig {
    fn new(eng: BreathBudEngine, scene: Scene) -> Self {
        let dt = scene.dt();
        Rig {
            scene,
            eng,
            rx: [0.0; FRAME_N],
            tx: [0.0; FRAME_N],
            t: 0.0,
            dt,
        }
    }

    /// Render the echo of the frame emitted one frame ago, then process it.
    fn step(&mut self) -> FrameTelemetry {
        self.scene.render(&self.tx, self.t, &mut self.rx);
        let tel = self.eng.process_frame(&self.rx, &mut self.tx);
        self.t += self.dt;
        tel
    }

    fn run(&mut self, secs: f32) -> FrameTelemetry {
        let n = (secs / self.dt).round() as usize;
        let mut last = FrameTelemetry::default();
        for _ in 0..n {
            last = self.step();
        }
        last
    }

    fn frames(&self, secs: f32) -> usize {
        (secs / self.dt).round() as usize
    }
}

fn scene_with(seed: u64) -> Scene {
    let mut s = Scene::new(FRAME_N, FS, seed);
    s.noise = 0.001;
    s
}

fn breathing_rig(seed: u64, cfg: EngineConfig, bpm: f32, amp_m: f32) -> (Rig, usize) {
    let mut s = scene_with(seed);
    let chest = s.add(Reflector::breathing(0.60, 0.5, bpm, amp_m));
    (Rig::new(BreathBudEngine::new(cfg), s), chest)
}

// ---------------------------------------------------------------------------
// 1. BPM accuracy, including deep breaths that wrap the phase many times
// ---------------------------------------------------------------------------

#[test]
fn bpm_accuracy_at_7_14_and_26_bpm_with_12mm_breaths() {
    for (bpm, secs) in [(7.0f32, 50.0f32), (14.0, 30.0), (26.0, 20.0)] {
        let (mut rig, _) = breathing_rig(11 + bpm as u64, EngineConfig::default(), bpm, 0.012);
        let tel = rig.run(secs);
        assert!(tel.locked, "{bpm} bpm: no range lock");
        assert!(
            (tel.locked_range_cm - 60.0).abs() < 8.0,
            "{bpm} bpm: locked at {:.1} cm",
            tel.locked_range_cm
        );
        assert!(
            (tel.bpm - bpm).abs() < 0.3,
            "{bpm} bpm: measured {:.3}",
            tel.bpm
        );
    }
}

// ---------------------------------------------------------------------------
// 2. Stationary reflector with a jittering anchor must not look like breathing
// ---------------------------------------------------------------------------

#[test]
fn anchor_jitter_on_a_still_reflector_gives_no_phase_noise() {
    let mut s = scene_with(3);
    s.k0_jitter = 0.4;
    s.add(Reflector::still(0.60, 0.5));
    let mut rig = Rig::new(BreathBudEngine::new(EngineConfig::default()), s);
    rig.run(12.0);

    let n = rig.frames(5.0);
    let mut vals = Vec::with_capacity(n);
    for _ in 0..n {
        vals.push(rig.step().displacement_mm as f64);
    }
    let mean = vals.iter().sum::<f64>() / vals.len() as f64;
    let var = vals.iter().map(|v| (v - mean) * (v - mean)).sum::<f64>() / vals.len() as f64;
    let sd = var.sqrt();
    assert!(sd < 0.6, "phase noise from k0 jitter: sd {sd:.3} mm");
}

// ---------------------------------------------------------------------------
// 3. Ceiling fan and bed partner rejected, 0.60 m lock kept
// ---------------------------------------------------------------------------

#[test]
fn fan_and_partner_are_rejected_with_a_060_m_lock() {
    let mut s = scene_with(21);
    s.add(Reflector::breathing(0.60, 0.5, 14.0, 0.008));
    s.add(Reflector::breathing(1.35, 0.45, 18.0, 0.010));
    s.add(Reflector {
        range_m: 2.20,
        amp: 0.8,
        motion: Motion::Sine {
            hz: 10.0,
            amp_m: 0.015,
        },
        burst: None,
    });
    let mut rig = Rig::new(BreathBudEngine::new(EngineConfig::default()), s);
    rig.run(20.0);
    let tel = rig.run(20.0);
    assert!(
        (tel.locked_range_cm - 60.0).abs() < 8.0,
        "locked at {:.1} cm, fan or partner won",
        tel.locked_range_cm
    );
    assert!((tel.bpm - 14.0).abs() < 1.5, "bpm {:.2}", tel.bpm);
}

// ---------------------------------------------------------------------------
// 4. 6 Hz tremor is filtered out by the 4th order band-pass
// ---------------------------------------------------------------------------

#[test]
fn six_hz_tremor_does_not_move_the_bpm() {
    let mut s = scene_with(31);
    s.add(Reflector::breathing(0.60, 0.5, 14.0, 0.006));
    s.add(Reflector {
        range_m: 0.60,
        amp: 0.4,
        motion: Motion::Sine {
            hz: 6.0,
            amp_m: 0.001,
        },
        burst: None,
    });
    let mut rig = Rig::new(BreathBudEngine::new(EngineConfig::default()), s);
    rig.run(12.0);
    let tel = rig.run(20.0);
    assert!((tel.bpm - 14.0).abs() < 1.5, "tremor leaked: bpm {:.2}", tel.bpm);
    assert!(tel.hilbert_instability < 2.0, "dphi {:.2}", tel.hilbert_instability);
}

// ---------------------------------------------------------------------------
// 5. Paradoxical breathing: anti-phase chest and abdomen
// ---------------------------------------------------------------------------

#[test]
fn paradoxical_breathing_flags_a_negative_correlation() {
    let mut s = scene_with(41);
    s.add(Reflector::breathing(0.60, 0.5, 14.0, 0.006));
    s.add(Reflector {
        range_m: 0.74,
        amp: 0.45,
        motion: Motion::Breath {
            bpm: 14.0,
            amp_m: 0.006,
            phase_rad: PI,
        },
        burst: None,
    });
    let mut rig = Rig::new(BreathBudEngine::new(EngineConfig::default()), s);
    rig.run(12.0);
    let tel = rig.run(18.0);
    assert!(
        tel.paradoxical_corr < -0.5,
        "correlation {:.2}",
        tel.paradoxical_corr
    );
    assert!(tel.paradoxical, "paradox flag missing");
    assert!(tel.hilbert_instability.is_finite());
}

// ---------------------------------------------------------------------------
// 6. Ten walk-aways in a row must each reach BED_EMPTY
// ---------------------------------------------------------------------------

#[test]
fn ten_of_ten_walk_aways_reach_bed_empty() {
    let mut ok = 0;
    for seed in 0..10u64 {
        let (mut rig, chest) = breathing_rig(seed, EngineConfig::demo(), 14.0, 0.008);
        rig.run(10.0);
        rig.scene.set_body_gain(chest, 0.0);
        let mut seen = false;
        for _ in 0..rig.frames(12.0) {
            if rig.step().state == SentinelState::BedEmpty {
                seen = true;
                break;
            }
        }
        if seen {
            ok += 1;
        } else {
            eprintln!("seed {seed}: no BED_EMPTY");
        }
    }
    assert_eq!(ok, 10, "walk-away hits {ok}/10");
}

// ---------------------------------------------------------------------------
// 7. Ten breath holds in a row must each reach TIERED_ESCALATION
// ---------------------------------------------------------------------------

#[test]
fn ten_of_ten_breath_holds_reach_tiered_escalation() {
    let mut ok = 0;
    for seed in 0..10u64 {
        let (mut rig, chest) = breathing_rig(100 + seed, EngineConfig::demo(), 14.0, 0.008);
        rig.run(10.0);
        rig.scene.reflectors[chest].motion = Motion::Static;
        let mut seen = false;
        for _ in 0..rig.frames(20.0) {
            if rig.step().state == SentinelState::TieredEscalation {
                seen = true;
                break;
            }
        }
        if seen {
            ok += 1;
        } else {
            eprintln!("seed {seed}: no escalation");
        }
    }
    assert_eq!(ok, 10, "breath-hold hits {ok}/10");
}

// ---------------------------------------------------------------------------
// 8. Muted speaker and pillow occlusion raise SENSOR_FAULT
// ---------------------------------------------------------------------------

#[test]
fn muted_speaker_raises_sensor_fault() {
    let (mut rig, _) = breathing_rig(7, EngineConfig::default(), 14.0, 0.008);
    rig.run(10.0);
    assert_eq!(rig.eng.state(), SentinelState::Monitoring);
    rig.scene.direct_gain = 0.0;

    let mut fault = FaultCode::None;
    for _ in 0..rig.frames(6.0) {
        let tel = rig.step();
        if tel.state == SentinelState::SensorFault {
            fault = tel.fault;
        }
    }
    assert_eq!(fault, FaultCode::Muted, "wrong fault code");
}

#[test]
fn pillow_occlusion_raises_sensor_fault() {
    let mut s = scene_with(8);
    let chest = s.add(Reflector::breathing(0.60, 0.5, 14.0, 0.008));
    let pillow = s.add(Reflector::still(0.04, 3.0));
    s.set_body_gain(pillow, 0.0);
    let mut rig = Rig::new(BreathBudEngine::new(EngineConfig::default()), s);
    rig.run(10.0);
    assert_eq!(rig.eng.state(), SentinelState::Monitoring);

    // the pillow covers the phone and the chest echo collapses far away
    rig.scene.set_body_gain(pillow, 1.0);
    rig.scene.set_body_gain(chest, 0.0);

    let mut fault = FaultCode::None;
    for _ in 0..rig.frames(6.0) {
        let tel = rig.step();
        if tel.state == SentinelState::SensorFault {
            fault = tel.fault;
        }
    }
    assert_eq!(fault, FaultCode::Occluded, "wrong fault code");
}

// ---------------------------------------------------------------------------
// 9. Agonal gasp bypasses the flatline timer
// ---------------------------------------------------------------------------

#[test]
fn agonal_gasp_bypasses_the_apnea_timer() {
    let mut s = scene_with(9);
    s.add(Reflector::still(0.60, 0.5));
    let mut rig = Rig::new(BreathBudEngine::new(EngineConfig::production()), s);
    rig.run(8.0);

    let gasp = PassiveAudioScores {
        gasp_prob: 0.9,
        ..Default::default()
    };
    let quiet = PassiveAudioScores::default();
    rig.eng.update_passive_audio(gasp);
    let _ = rig.step();
    rig.eng.update_passive_audio(quiet);
    let _ = rig.step();
    rig.eng.update_passive_audio(gasp);
    let tel = rig.step();

    assert_eq!(tel.state, SentinelState::TieredEscalation);
    assert_eq!(tel.event, Event::AgonalBypass);
    assert!(tel.agonal);
}

// ---------------------------------------------------------------------------
// 9b. The speech/music gate must suppress the agonal bypass
// ---------------------------------------------------------------------------

#[test]
fn speech_music_gate_suppresses_agonal_bypass() {
    let mut s = scene_with(19);
    s.add(Reflector::still(0.60, 0.5));
    let mut rig = Rig::new(BreathBudEngine::new(EngineConfig::production()), s);
    rig.run(8.0);
    assert_eq!(rig.eng.state(), SentinelState::Monitoring);

    let gated_gasp = PassiveAudioScores {
        gasp_prob: 0.9,
        gasp_event: true,
        speech_music_gate: true,
        ..Default::default()
    };
    rig.eng.update_passive_audio(gated_gasp);
    let _ = rig.step();
    rig.eng.update_passive_audio(PassiveAudioScores::default());
    let _ = rig.step();
    rig.eng.update_passive_audio(gated_gasp);
    for _ in 0..40 {
        let tel = rig.step();
        assert_ne!(
            tel.state,
            SentinelState::TieredEscalation,
            "a gated TV/podcast gasp bypassed the flatline timer"
        );
    }

    let clear_gasp = PassiveAudioScores {
        gasp_prob: 0.9,
        gasp_event: true,
        ..Default::default()
    };
    rig.eng.update_passive_audio(clear_gasp);
    let _ = rig.step();
    rig.eng.update_passive_audio(PassiveAudioScores::default());
    let _ = rig.step();
    rig.eng.update_passive_audio(clear_gasp);
    let tel = rig.step();
    assert_eq!(tel.state, SentinelState::TieredEscalation);
    assert_eq!(tel.event, Event::AgonalBypass);
}

// ---------------------------------------------------------------------------
// 10. Mode B white noise still resolves the rate
// ---------------------------------------------------------------------------

#[test]
fn white_noise_mode_measures_26_bpm() {
    let cfg = EngineConfig::infant();
    assert_eq!(cfg.mode, EmitterMode::WhiteNoise);
    let (mut rig, _) = breathing_rig(55, cfg, 26.0, 0.008);
    rig.run(10.0);
    let tel = rig.run(25.0);
    assert!(tel.locked, "white-noise mode did not lock");
    assert!((tel.bpm - 26.0).abs() < 1.0, "bpm {:.2}", tel.bpm);
    assert!(rig.tx.iter().any(|v| *v != 0.0), "no transmit signal");
}

// ---------------------------------------------------------------------------
// 10b. Empty room: a still reflector and no breathing must never escalate
// ---------------------------------------------------------------------------

#[test]
fn empty_room_never_reaches_tiered_escalation() {
    let mut s = scene_with(501);
    s.add(Reflector::still(1.20, 0.5));
    let mut rig = Rig::new(BreathBudEngine::new(EngineConfig::production()), s);
    let mut escalated = false;
    let mut max_tier = 0u8;
    let mut saw_body = false;
    let mut max_sqi = 0u8;
    let mut last_state = SentinelState::Calibrating;
    for _ in 0..rig.frames(300.0) {
        let tel = rig.step();
        max_tier = max_tier.max(tel.tier);
        saw_body |= tel.body_present;
        max_sqi = max_sqi.max(tel.sqi);
        last_state = tel.state;
        if tel.state == SentinelState::TieredEscalation {
            escalated = true;
        }
    }
    assert!(
        !escalated,
        "empty room reached TieredEscalation (tier {max_tier}, body_present ever {saw_body}, max sqi {max_sqi}, last state {last_state:?})"
    );
    assert!(!saw_body, "a still reflector in an empty room must not read as a body");
}

// ---------------------------------------------------------------------------
// 10c. Shallow breather sweep: a real body must still escalate on a hold
// ---------------------------------------------------------------------------

struct HoldCase {
    hold_s: f32,
    max_score: f32,
    score_at_hold: f32,
    body_ever: bool,
    body_at_hold: bool,
    max_p2p: f32,
}

fn run_hold_case(amp_mm: f32, range_m: f32, noise: f32, seed: u64) -> HoldCase {
    let mut s = Scene::new(FRAME_N, FS, seed);
    s.noise = noise;
    let chest = s.add(Reflector::breathing(range_m, 0.5, 14.0, amp_mm * 0.001));
    let mut rig = Rig::new(BreathBudEngine::new(EngineConfig::default()), s);
    let mut max_score = 0.0f32;
    let mut body_ever = false;
    let mut body_at_hold = false;
    let mut max_p2p = 0.0f32;
    for _ in 0..rig.frames(120.0) {
        let tel = rig.step();
        body_ever |= tel.body_present;
        body_at_hold = tel.body_present;
        max_p2p = max_p2p.max(tel.p2p_mm);
        max_score = max_score.max(rig.eng.debug_lock().1);
    }
    let score_at_hold = rig.eng.debug_lock().1;
    rig.scene.reflectors[chest].motion = Motion::Static;
    let mut hold_s = f32::INFINITY;
    for i in 0..rig.frames(30.0) {
        let tel = rig.step();
        max_score = max_score.max(rig.eng.debug_lock().1);
        if tel.state == SentinelState::TieredEscalation {
            hold_s = (i + 1) as f32 * rig.dt;
            break;
        }
    }
    HoldCase {
        hold_s,
        max_score,
        score_at_hold,
        body_ever,
        body_at_hold,
        max_p2p,
    }
}

#[test]
fn shallow_breath_holds_escalate_in_production_config() {
    let _guard = CPU_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut cases = Vec::new();
    for amp in [1.0f32, 2.0, 3.0, 5.0, 8.0] {
        for range in [0.6f32, 1.0] {
            for noise in [0.001f32, 0.01] {
                for seed in [11u64, 29] {
                    cases.push((amp, range, noise, seed));
                }
            }
        }
    }
    let nthreads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .min(8);
    let chunk = (cases.len() + nthreads - 1) / nthreads;
    let results: Vec<_> = std::thread::scope(|scope| {
        let handles: Vec<_> = cases
            .chunks(chunk)
            .map(|chunk| {
                scope.spawn(move || {
                    chunk
                        .iter()
                        .map(|&(amp, range, noise, seed)| {
                            let r = run_hold_case(amp, range, noise, seed);
                            (amp, range, noise, seed, r)
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        handles
            .into_iter()
            .flat_map(|h| h.join().unwrap())
            .collect()
    });
    let mut failed = 0usize;
    println!("amp_mm range_m noise seed  hold_s  max_score  score_at_hold  body_ever  body_at_hold  max_p2p  result");
    for (amp, range, noise, seed, c) in results {
        let pass = c.hold_s <= 25.0;
        if !pass {
            failed += 1;
        }
        println!(
            "{amp:>6.1} {range:>7.1} {noise:>5.3} {seed:>4}  {:>6.2}  {:>9.3}  {:>13.3}  {:>9}  {:>12}  {:>7.2}  {}",
            if c.hold_s.is_finite() { c.hold_s } else { 99.0 },
            c.max_score,
            c.score_at_hold,
            c.body_ever,
            c.body_at_hold,
            c.max_p2p,
            if pass { "PASS" } else { "FAIL" }
        );
    }
    assert_eq!(failed, 0, "{failed} shallow breath-hold cases did not escalate within 25 s");
}

// ---------------------------------------------------------------------------
// 10d. Empty-room variants: higher noise and nearer still reflectors
// ---------------------------------------------------------------------------

#[test]
fn empty_room_variants_never_escalate() {
    let _guard = CPU_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut cases = Vec::new();
    for range in [0.6f32, 1.0, 1.2] {
        for noise in [0.001f32, 0.01, 0.03] {
            for seed in [501u64, 777] {
                cases.push((range, noise, seed));
            }
        }
    }
    let nthreads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .min(8);
    let chunk = (cases.len() + nthreads - 1) / nthreads;
    let results: Vec<_> = std::thread::scope(|scope| {
        let handles: Vec<_> = cases
            .chunks(chunk)
            .map(|chunk| {
                scope.spawn(move || {
                    chunk
                        .iter()
                        .map(|&(range, noise, seed)| {
                            let mut s = Scene::new(FRAME_N, FS, seed);
                            s.noise = noise;
                            s.add(Reflector::still(range, 0.5));
                            let mut rig = Rig::new(
                                BreathBudEngine::new(EngineConfig::default()),
                                s,
                            );
                            let mut escalated = false;
                            let mut saw_body = false;
                            let mut max_score = 0.0f32;
                            for _ in 0..rig.frames(300.0) {
                                let tel = rig.step();
                                saw_body |= tel.body_present;
                                max_score = max_score.max(rig.eng.debug_lock().1);
                                if tel.state == SentinelState::TieredEscalation {
                                    escalated = true;
                                }
                            }
                            (range, noise, seed, escalated, saw_body, max_score)
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        handles
            .into_iter()
            .flat_map(|h| h.join().unwrap())
            .collect()
    });
    let mut failed = 0usize;
    println!("range_m noise seed  escalated  body_ever  max_score  result");
    for (range, noise, seed, escalated, saw_body, max_score) in results {
        let pass = !escalated && !saw_body;
        if !pass {
            failed += 1;
        }
        println!(
            "{range:>7.1} {noise:>5.3} {seed:>4}  {:>9}  {:>9}  {:>9.3}  {}",
            escalated,
            saw_body,
            max_score,
            if pass { "PASS" } else { "FAIL" }
        );
    }
    assert_eq!(failed, 0, "{failed} empty-room cases escalated or saw a body");
}

#[test]
fn weak_chest_motion_reports_a_weak_signal() {
    let (mut rig, _) = breathing_rig(701, EngineConfig::default(), 6.0, 0.0005);
    rig.run(10.0);
    let mut saw_weak = false;
    for _ in 0..rig.frames(40.0) {
        let tel = rig.step();
        if tel.state == SentinelState::Monitoring && tel.bpm == 0.0 && tel.sqi <= 34 {
            saw_weak = true;
        }
    }
    assert!(saw_weak, "weak motion never reported a weak signal");
}

// ---------------------------------------------------------------------------
// 11. Frame compute budget (< 2.0 ms of the 21.33 ms frame)
// ---------------------------------------------------------------------------

#[test]
fn frame_compute_budget() {
    let _guard = CPU_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let (mut rig, _) = breathing_rig(77, EngineConfig::default(), 14.0, 0.008);
    for _ in 0..200 {
        let _ = rig.step();
    }
    let mut times = Vec::with_capacity(1200);
    for _ in 0..1200 {
        let t0 = Instant::now();
        let _ = rig.step();
        times.push(t0.elapsed().as_secs_f64() * 1e3);
    }
    times.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let median = times[times.len() / 2];
    let p95 = times[times.len() * 95 / 100];
    println!("frame compute: median {median:.3} ms, p95 {p95:.3} ms");
    if !cfg!(debug_assertions) {
        assert!(p95 < 2.0, "p95 {p95:.3} ms over the 2.0 ms budget");
    }
}
