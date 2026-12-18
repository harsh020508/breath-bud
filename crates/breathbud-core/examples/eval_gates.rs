//! Stage 7 Quantitative 6-Gate Validation Runner for `breathbud-core`.
//!
//! Executes all 6 automated validation gates (including an 8-hour, 1,350,000-frame
//! accelerated overnight soak with a global counting allocator) against the real
//! `BreathBudEngine` and `sim::Scene` forward acoustic model.
//!
//! Usage:
//!   cargo +stable-x86_64-pc-windows-gnu run --release -p breathbud-core --example eval_gates

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use breathbud_core::sim::{Burst, Motion, Reflector, Scene};
use breathbud_core::{
    AgeProfile, BreathBudEngine, EmitterMode, EngineConfig, Event, FaultCode, FrameTelemetry,
    PassiveAudioScores, SentinelState, FRAME_N,
};

struct CountingAlloc;
static ALLOC_COUNT: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for CountingAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
        System.alloc(layout)
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout)
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
        System.realloc(ptr, layout, new_size)
    }
}

#[global_allocator]
static GLOBAL: CountingAlloc = CountingAlloc;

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
        Self {
            scene,
            eng,
            rx: [0.0; FRAME_N],
            tx: [0.0; FRAME_N],
            t: 0.0,
            dt,
        }
    }

    #[inline]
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

fn scene_fs(fs: f32, seed: u64) -> Scene {
    let mut s = Scene::new(FRAME_N, fs, seed);
    s.noise = 0.001;
    s
}

fn gate1_sync_and_fallback() -> (bool, String) {
    // 1a. 48 kHz + k0 jitter tolerance on still reflector
    let mut s_jit = scene_fs(48000.0, 101);
    s_jit.k0_jitter = 0.4;
    s_jit.add(Reflector::still(0.60, 0.5));
    let mut rig_jit = Rig::new(BreathBudEngine::new(EngineConfig::default()), s_jit);
    rig_jit.run(12.0);
    let n = rig_jit.frames(5.0);
    let mut sum = 0.0f64;
    let mut sum_sq = 0.0f64;
    for _ in 0..n {
        let d = rig_jit.step().displacement_mm as f64;
        sum += d;
        sum_sq += d * d;
    }
    let mean = sum / n as f64;
    let sd = (sum_sq / n as f64 - mean * mean).max(0.0).sqrt();
    let jitter_ok = sd < 0.6;

    // 1b. 44.1 kHz LuckyChirp fallback band (17.5-19.5 kHz)
    let mut cfg44 = EngineConfig::default();
    cfg44.sample_rate = 44100;
    let (lo, hi) = cfg44.age_profile.default_band_hz(44100, EmitterMode::LuckyChirp);
    cfg44.f_low_hz = lo;
    cfg44.f_high_hz = hi;
    let mut s44 = scene_fs(44100.0, 102);
    s44.add(Reflector::breathing(0.60, 0.5, 14.0, 0.008));
    let mut rig44 = Rig::new(BreathBudEngine::new(cfg44), s44);
    rig44.run(10.0);
    let tel44 = rig44.run(22.0);
    let err44 = (tel44.bpm - 14.0).abs();
    let fs44_ok = tel44.locked && err44 < 0.5;

    // 1c. Mode B White-Noise fallback (6-16 kHz)
    let cfg_wn = EngineConfig::infant();
    let mut s_wn = scene_fs(48000.0, 103);
    s_wn.add(Reflector::breathing(0.60, 0.5, 26.0, 0.008));
    let mut rig_wn = Rig::new(BreathBudEngine::new(cfg_wn), s_wn);
    rig_wn.run(10.0);
    let tel_wn = rig_wn.run(25.0);
    let err_wn = (tel_wn.bpm - 26.0).abs();
    let wn_ok = tel_wn.locked && err_wn < 1.0 && rig_wn.tx.iter().any(|v| *v != 0.0);

    let pass = jitter_ok && fs44_ok && wn_ok;
    let json = format!(
        "{{\"pass\":{pass},\"k0_jitter_sd_mm\":{sd:.4},\"fs_44100_bpm\":{:.3},\"fs_44100_err\":{err44:.3},\"white_noise_bpm\":{:.3},\"white_noise_err\":{err_wn:.3}}}",
        tel44.bpm, tel_wn.bpm
    );
    (pass, json)
}

fn gate2_bpm_accuracy_and_drift() -> (bool, String) {
    // Sweep 6, 7, 10, 14, 20, 26, 35 BPM across Adult, Child, Infant profiles + 12 mm deep breaths
    let cases: &[(AgeProfile, f32, f32, f32)] = &[
        (AgeProfile::Adult, 6.0, 0.010, 55.0),
        (AgeProfile::Adult, 7.0, 0.012, 50.0),
        (AgeProfile::Adult, 10.0, 0.008, 40.0),
        (AgeProfile::Adult, 14.0, 0.012, 30.0),
        (AgeProfile::Adult, 20.0, 0.008, 25.0),
        (AgeProfile::Child, 26.0, 0.012, 22.0),
        (AgeProfile::Infant, 35.0, 0.006, 22.0),
    ];

    let mut abs_errs = Vec::new();
    let mut all_locked = true;
    for (idx, &(age, bpm, amp_m, secs)) in cases.iter().enumerate() {
        let mut cfg = match age {
            AgeProfile::Infant => EngineConfig::infant(),
            AgeProfile::Child => {
                let mut c = EngineConfig::default();
                c.age_profile = AgeProfile::Child;
                c.mode = EmitterMode::WhiteNoise;
                let (lo, hi) = age.default_band_hz(48000, c.mode);
                c.f_low_hz = lo;
                c.f_high_hz = hi;
                c
            }
            AgeProfile::Adult => EngineConfig::default(),
        };
        cfg.apnea_threshold_sec = 15.0;
        let mut s = scene_fs(48000.0, 200 + idx as u64);
        s.add(Reflector::breathing(0.60, 0.5, bpm, amp_m));
        let mut rig = Rig::new(BreathBudEngine::new(cfg), s);
        let tel = rig.run(secs);
        all_locked &= tel.locked;
        abs_errs.push((tel.bpm - bpm).abs());
    }
    let mae = abs_errs.iter().sum::<f32>() / abs_errs.len() as f32;
    let max_err = abs_errs.iter().copied().fold(0.0f32, f32::max);

    // Hypopnea (>50% tidal drop)
    let mut s_hyp = scene_fs(48000.0, 250);
    let chest = s_hyp.add(Reflector::breathing(0.60, 0.5, 14.0, 0.012));
    let mut rig_hyp = Rig::new(BreathBudEngine::new(EngineConfig::default()), s_hyp);
    rig_hyp.run(22.0);
    rig_hyp.scene.reflectors[chest].motion = Motion::Breath {
        bpm: 14.0,
        amp_m: 0.003,
        phase_rad: 0.0,
    };
    let mut hypopnea_detected = false;
    for _ in 0..rig_hyp.frames(25.0) {
        let tel = rig_hyp.step();
        if tel.hypopnea || tel.tidal_pct_baseline < 50.0 {
            hypopnea_detected = true;
        }
    }

    // Cheyne-Stokes waxing/waning (modulate amplitude 2mm..10mm over 40s without crashing or false BED_EMPTY)
    let mut s_cs = scene_fs(48000.0, 260);
    let cs_chest = s_cs.add(Reflector::breathing(0.60, 0.5, 16.0, 0.008));
    let mut rig_cs = Rig::new(BreathBudEngine::new(EngineConfig::default()), s_cs);
    rig_cs.run(12.0);
    let mut cs_ok = true;
    for step_i in 0..rig_cs.frames(40.0) {
        let t_cs = step_i as f32 * rig_cs.dt;
        let mod_amp = 0.006 + 0.004 * (2.0 * PI * t_cs / 30.0).sin();
        rig_cs.scene.reflectors[cs_chest].motion = Motion::Breath {
            bpm: 16.0,
            amp_m: mod_amp,
            phase_rad: 0.0,
        };
        let tel = rig_cs.step();
        if !tel.bpm.is_finite() || tel.state == SentinelState::BedEmpty {
            cs_ok = false;
        }
    }

    // Injected 15s pause
    let mut s_pause = scene_fs(48000.0, 270);
    let p_chest = s_pause.add(Reflector::breathing(0.60, 0.5, 14.0, 0.008));
    let mut rig_pause = Rig::new(BreathBudEngine::new(EngineConfig::production()), s_pause);
    rig_pause.run(12.0);
    rig_pause.scene.reflectors[p_chest].motion = Motion::Static;
    let mut pause_detected = false;
    for _ in 0..rig_pause.frames(25.0) {
        let tel = rig_pause.step();
        if tel.state == SentinelState::TieredEscalation && tel.apnea_s >= 14.5 {
            pause_detected = true;
            break;
        }
    }

    let pass = all_locked && mae < 0.5 && hypopnea_detected && cs_ok && pause_detected;
    let json = format!(
        "{{\"pass\":{pass},\"mae_bpm\":{mae:.4},\"max_err_bpm\":{max_err:.4},\"all_locked\":{all_locked},\"hypopnea_detected\":{hypopnea_detected},\"cheyne_stokes_stable\":{cs_ok},\"pause_15s_detected\":{pause_detected}}}"
    );
    (pass, json)
}

fn gate3_environmental_rejection() -> (bool, String) {
    // Subject at 60 cm + 10 Hz ceiling fan at 2.2 m + partner at 1.35 m + wideband noise
    let mut s = scene_fs(48000.0, 301);
    s.noise = 0.002;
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
    let mut false_esc = 0u32;
    let mut last = FrameTelemetry::default();
    for _ in 0..rig.frames(20.0) {
        last = rig.step();
        if last.state == SentinelState::TieredEscalation {
            false_esc += 1;
        }
    }
    let fan_err = (last.bpm - 14.0).abs();
    let fan_lock_ok = (last.locked_range_cm - 60.0).abs() < 8.0;
    let sqi_ok = last.sqi >= 65;

    // 6 Hz Parkinson's tremor at 60 cm
    let mut s_tr = scene_fs(48000.0, 302);
    s_tr.add(Reflector::breathing(0.60, 0.5, 14.0, 0.006));
    s_tr.add(Reflector {
        range_m: 0.60,
        amp: 0.4,
        motion: Motion::Sine {
            hz: 6.0,
            amp_m: 0.001,
        },
        burst: None,
    });
    let mut rig_tr = Rig::new(BreathBudEngine::new(EngineConfig::default()), s_tr);
    rig_tr.run(12.0);
    let tel_tr = rig_tr.run(20.0);
    let tremor_err = (tel_tr.bpm - 14.0).abs();
    if tel_tr.state == SentinelState::TieredEscalation {
        false_esc += 1;
    }

    let pass = fan_lock_ok && fan_err < 1.0 && tremor_err < 1.0 && sqi_ok && false_esc == 0;
    let json = format!(
        "{{\"pass\":{pass},\"fan_partner_err_bpm\":{fan_err:.3},\"locked_cm\":{:.1},\"sqi\":{},\"tremor_6hz_err_bpm\":{tremor_err:.3},\"false_escalations\":{false_esc}}}",
        last.locked_range_cm, last.sqi
    );
    (pass, json)
}

fn gate4_confusion_matrix() -> (bool, String) {
    // 10x breath-holds -> TIERED_ESCALATION
    let mut hold_hits = 0u32;
    for seed in 0..10u64 {
        let mut s = scene_fs(48000.0, 400 + seed);
        let chest = s.add(Reflector::breathing(0.60, 0.5, 14.0, 0.008));
        let mut rig = Rig::new(BreathBudEngine::new(EngineConfig::demo()), s);
        rig.run(10.0);
        rig.scene.reflectors[chest].motion = Motion::Static;
        for _ in 0..rig.frames(20.0) {
            if rig.step().state == SentinelState::TieredEscalation {
                hold_hits += 1;
                break;
            }
        }
    }

    // 10x walk-aways -> BED_EMPTY
    let mut exit_hits = 0u32;
    for seed in 0..10u64 {
        let mut s = scene_fs(48000.0, 420 + seed);
        let chest = s.add(Reflector::breathing(0.60, 0.5, 14.0, 0.008));
        let mut rig = Rig::new(BreathBudEngine::new(EngineConfig::demo()), s);
        rig.run(10.0);
        rig.scene.set_body_gain(chest, 0.0);
        for _ in 0..rig.frames(12.0) {
            if rig.step().state == SentinelState::BedEmpty {
                exit_hits += 1;
                break;
            }
        }
    }

    // 5x mutes -> SENSOR_FAULT / MUTED
    let mut mute_hits = 0u32;
    for seed in 0..5u64 {
        let mut s = scene_fs(48000.0, 440 + seed);
        s.add(Reflector::breathing(0.60, 0.5, 14.0, 0.008));
        let mut rig = Rig::new(BreathBudEngine::new(EngineConfig::default()), s);
        rig.run(10.0);
        rig.scene.direct_gain = 0.0;
        for _ in 0..rig.frames(6.0) {
            let tel = rig.step();
            if tel.state == SentinelState::SensorFault && tel.fault == FaultCode::Muted {
                mute_hits += 1;
                break;
            }
        }
    }

    // 5x occlusions -> SENSOR_FAULT / OCCLUDED
    let mut occ_hits = 0u32;
    for seed in 0..5u64 {
        let mut s = scene_fs(48000.0, 460 + seed);
        let chest = s.add(Reflector::breathing(0.60, 0.5, 14.0, 0.008));
        let pillow = s.add(Reflector::still(0.04, 3.0));
        s.set_body_gain(pillow, 0.0);
        let mut rig = Rig::new(BreathBudEngine::new(EngineConfig::default()), s);
        rig.run(10.0);
        rig.scene.set_body_gain(pillow, 1.0);
        rig.scene.set_body_gain(chest, 0.0);
        for _ in 0..rig.frames(6.0) {
            let tel = rig.step();
            if tel.state == SentinelState::SensorFault && tel.fault == FaultCode::Occluded {
                occ_hits += 1;
                break;
            }
        }
    }

    let pass = hold_hits == 10 && exit_hits == 10 && mute_hits == 5 && occ_hits == 5;
    let json = format!(
        "{{\"pass\":{pass},\"breath_holds\":\"{hold_hits}/10\",\"walk_aways\":\"{exit_hits}/10\",\"mutes\":\"{mute_hits}/5\",\"occlusions\":\"{occ_hits}/5\"}}"
    );
    (pass, json)
}

fn gate5_dual_band_fusion() -> (bool, String) {
    // 5a. Agonal gasp bypass (<10 s)
    let mut s_ag = scene_fs(48000.0, 501);
    s_ag.add(Reflector::still(0.60, 0.5));
    let mut rig_ag = Rig::new(BreathBudEngine::new(EngineConfig::production()), s_ag);
    rig_ag.run(8.0);
    let gasp = PassiveAudioScores {
        gasp_prob: 0.9,
        gasp_event: true,
        ..Default::default()
    };
    rig_ag.eng.update_passive_audio(gasp);
    let _ = rig_ag.step();
    rig_ag.eng.update_passive_audio(PassiveAudioScores::default());
    let _ = rig_ag.step();
    rig_ag.eng.update_passive_audio(gasp);
    let tel_ag = rig_ag.step();
    let agonal_ok = tel_ag.state == SentinelState::TieredEscalation && tel_ag.event == Event::AgonalBypass;

    // 5b. Speech/music gate suppression
    let mut s_sp = scene_fs(48000.0, 502);
    s_sp.add(Reflector::still(0.60, 0.5));
    let mut rig_sp = Rig::new(BreathBudEngine::new(EngineConfig::production()), s_sp);
    rig_sp.run(8.0);
    let gated = PassiveAudioScores {
        gasp_prob: 0.9,
        gasp_event: true,
        speech_music_gate: true,
        ..Default::default()
    };
    rig_sp.eng.update_passive_audio(gated);
    let _ = rig_sp.step();
    rig_sp.eng.update_passive_audio(PassiveAudioScores::default());
    let _ = rig_sp.step();
    rig_sp.eng.update_passive_audio(gated);
    let mut speech_suppressed = true;
    for _ in 0..40 {
        if rig_sp.step().state == SentinelState::TieredEscalation {
            speech_suppressed = false;
        }
    }

    // 5c. OSA snore-dropout + paradoxical r < -0.5
    let mut s_osa = scene_fs(48000.0, 503);
    s_osa.add(Reflector::breathing(0.60, 0.5, 14.0, 0.006));
    s_osa.add(Reflector {
        range_m: 0.74,
        amp: 0.45,
        motion: Motion::Breath {
            bpm: 14.0,
            amp_m: 0.006,
            phase_rad: PI,
        },
        burst: None,
    });
    let mut rig_osa = Rig::new(BreathBudEngine::new(EngineConfig::default()), s_osa);
    rig_osa.run(22.0);
    rig_osa.eng.update_passive_audio(PassiveAudioScores {
        snore_dropout_s: 12.0,
        recovery_gasp: true,
        ..Default::default()
    });
    let mut osa_ok = false;
    for _ in 0..10 {
        let t = rig_osa.step();
        if t.event == Event::OsaEvent && t.paradoxical && t.paradoxical_corr < -0.5 {
            osa_ok = true;
        }
    }

    // 5d. Asthma tachypnea + verified wheeze
    let mut s_ast = scene_fs(48000.0, 504);
    s_ast.add(Reflector::breathing(0.60, 0.5, 32.0, 0.008));
    let mut rig_ast = Rig::new(BreathBudEngine::new(EngineConfig::demo()), s_ast);
    rig_ast.run(18.0);
    rig_ast.eng.update_passive_audio(PassiveAudioScores {
        wheeze_prob: 0.88,
        hear_verified_wheeze: Some(0.91),
        ..Default::default()
    });
    let mut asthma_ok = false;
    for _ in 0..rig_ast.frames(65.0) {
        let t = rig_ast.step();
        if t.event == Event::AsthmaAlert || t.state == SentinelState::TieredEscalation {
            asthma_ok = true;
            break;
        }
    }

    let pass = agonal_ok && speech_suppressed && osa_ok && asthma_ok;
    let json = format!(
        "{{\"pass\":{pass},\"agonal_bypass\":{agonal_ok},\"speech_gate_suppressed\":{speech_suppressed},\"osa_fusion\":{osa_ok},\"asthma_fusion\":{asthma_ok}}}"
    );
    (pass, json)
}

fn gate6_overnight_soak() -> (bool, String) {
    // 8 hours @ 46.875 Hz = 1,350,000 frames
    const SOAK_FRAMES: usize = 1_350_000;
    let mut s = scene_fs(48000.0, 601);
    s.k0_jitter = 0.15;
    let chest = s.add(Reflector {
        range_m: 0.60,
        amp: 0.5,
        motion: Motion::Breath {
            bpm: 14.0,
            amp_m: 0.008,
            phase_rad: 0.0,
        },
        // Occasional posture shift early in the night
        burst: Some(Burst {
            start_s: 300.0,
            len_s: 3.0,
            amp_m: 0.025,
        }),
    });
    let mut rig = Rig::new(BreathBudEngine::new(EngineConfig::production()), s);

    // Warm up 500 frames (~10.7 s) so calibration completes and page faults settle
    for _ in 0..500 {
        let _ = rig.step();
    }

    let mut non_finite = 0u64;
    let mut false_alarms = 0u64;
    let mut max_ms = 0.0f64;
    let mut sum_ms = 0.0f64;

    // Sample latencies in 1000-frame blocks to avoid overhead/allocations while getting accurate stats
    // and check allocations strictly across the entire 1,350,000 frames!
    let exit1_start = 300_000usize;
    let exit1_end = 305_625usize; // ~120s bathroom exit
    let exit2_start = 900_000usize;
    let exit2_end = 905_625usize; // ~120s bathroom exit

    let alloc_before = ALLOC_COUNT.load(Ordering::SeqCst);
    let soak_t0 = Instant::now();

    for f in 0..SOAK_FRAMES {
        if f == exit1_start || f == exit2_start {
            rig.scene.set_body_gain(chest, 0.0);
        } else if f == exit1_end || f == exit2_end {
            rig.scene.set_body_gain(chest, 1.0);
        }

        // Measure every 64th frame individually so Instant::now overhead stays tiny
        let tel = if (f & 63) == 0 {
            let t0 = Instant::now();
            rig.scene.render(&rig.tx, rig.t, &mut rig.rx);
            let out = rig.eng.process_frame(&rig.rx, &mut rig.tx);
            let ms = t0.elapsed().as_secs_f64() * 1e3;
            sum_ms += ms;
            if ms > max_ms {
                max_ms = ms;
            }
            rig.t += rig.dt;
            out
        } else {
            rig.scene.render(&rig.tx, rig.t, &mut rig.rx);
            let out = rig.eng.process_frame(&rig.rx, &mut rig.tx);
            rig.t += rig.dt;
            out
        };

        if !tel.bpm.is_finite()
            || !tel.displacement_mm.is_finite()
            || !tel.snr_db.is_finite()
            || !tel.hilbert_instability.is_finite()
        {
            non_finite += 1;
        }
        if tel.state == SentinelState::TieredEscalation {
            false_alarms += 1;
        }
    }

    let alloc_after = ALLOC_COUNT.load(Ordering::SeqCst);
    let total_wall_s = soak_t0.elapsed().as_secs_f64();
    let sampled = (SOAK_FRAMES / 64) as f64;
    let mean_ms = sum_ms / sampled;
    let heap_allocs = alloc_after.saturating_sub(alloc_before);

    let pass = non_finite == 0 && heap_allocs == 0 && false_alarms == 0 && mean_ms < 2.0;
    let json = format!(
        "{{\"pass\":{pass},\"frames\":{SOAK_FRAMES},\"simulated_hours\":8.0,\"wall_seconds\":{total_wall_s:.2},\"heap_allocs\":{heap_allocs},\"non_finite\":{non_finite},\"false_alarms_per_night\":{false_alarms},\"mean_frame_ms\":{mean_ms:.4},\"max_sampled_ms\":{max_ms:.4}}}"
    );
    (pass, json)
}

fn gate7_echo_lag() -> (bool, String) {
    // Runtime echo-lag search: whole-frame delays 1..=7 must all lock range/BPM.
    let mut ok = true;
    let mut worst_err = 0.0f32;
    let mut min_range = 999.0f32;
    for lag in 1..=7usize {
        let mut s = scene_fs(48000.0, 700 + lag as u64);
        s.echo_lag_frames = lag;
        s.add(Reflector::breathing(0.60, 0.5, 14.0, 0.012));
        let mut rig = Rig::new(BreathBudEngine::new(EngineConfig::default()), s);
        let tel = rig.run(28.0);
        let err = (tel.bpm - 14.0).abs();
        worst_err = worst_err.max(err);
        min_range = min_range.min(tel.locked_range_cm);
        let passed = tel.state == SentinelState::Monitoring
            && tel.locked
            && (tel.locked_range_cm - 60.0).abs() < 8.0
            && err < 0.5;
        if !passed {
            eprintln!("gate7 lag {lag}: state {:?} lock {} rng {:.1} bpm {:.2}", tel.state, tel.locked, tel.locked_range_cm, tel.bpm);
        }
        ok &= passed;
    }
    // Mode B white noise with lag 2 must also stay calm and accurate.
    let mut s = scene_fs(48000.0, 801);
    s.echo_lag_frames = 2;
    s.add(Reflector::breathing(0.60, 0.5, 26.0, 0.008));
    let mut rig = Rig::new(BreathBudEngine::new(EngineConfig::infant()), s);
    let tel = rig.run(32.0);
    let noise_ok = tel.state == SentinelState::Monitoring
        && tel.locked
        && (tel.bpm - 26.0).abs() < 1.0;
    ok &= noise_ok;
    let json = format!(
        "{{\"pass\":{ok},\"lags_checked\":\"1-7\",\"worst_bpm_err\":{worst_err:.3},\"min_locked_cm\":{min_range:.1},\"white_noise_lag2_bpm\":{:.2},\"white_noise_ok\":{noise_ok}}}",
        tel.bpm
    );
    (ok, json)
}

fn gate8_infant_rate() -> (bool, String) {
    // Infant tachypnea (70-81 bpm) must not clip every interval into BPM 0 / cough.
    let mut s = scene_fs(48000.0, 901);
    s.add(Reflector::breathing(0.60, 0.5, 70.0, 0.006));
    let mut rig = Rig::new(BreathBudEngine::new(EngineConfig::infant()), s);
    let mut last = rig.run(35.0);
    let mut escalations = 0u32;
    for _ in 0..rig.frames(10.0) {
        last = rig.step();
        if last.state == SentinelState::TieredEscalation {
            escalations += 1;
        }
    }
    let err = (last.bpm - 70.0).abs();
    let pass = last.state == SentinelState::Monitoring
        && last.locked
        && err < 1.5
        && last.cough_count == 0
        && escalations == 0;
    let json = format!(
        "{{\"pass\":{pass},\"true_bpm\":70.0,\"measured_bpm\":{:.2},\"err\":{err:.2},\"cough_count\":{},\"false_escalations\":{escalations}}}",
        last.bpm, last.cough_count
    );
    (pass, json)
}

fn gate9_cough_edges() -> (bool, String) {
    // Acoustic cough count increments once per rising edge with a 1 s refractory,
    // never once per analysis window.
    let mut s = scene_fs(48000.0, 1001);
    s.add(Reflector::breathing(0.60, 0.5, 14.0, 0.008));
    let mut eng = BreathBudEngine::new(EngineConfig::default());
    let mut tx = [0.0f32; FRAME_N];
    eng.copy_tx_frame(&mut tx);
    let mut rx = [0.0f32; FRAME_N];
    let dt = s.dt();
    let mut t = 0.0f32;
    let mut step = |eng: &mut BreathBudEngine, s: &mut Scene, tx: &mut [f32; FRAME_N], t: &mut f32| {
        s.render(tx, *t, &mut rx);
        let tel = eng.process_frame(&rx, tx);
        *t += dt;
        tel
    };
    let mut tel = FrameTelemetry::default();
    for _ in 0..(12.0 / dt) as usize {
        tel = step(&mut eng, &mut s, &mut tx, &mut t);
    }
    let baseline = tel.cough_count;
    // First cough edge.
    let mut score = PassiveAudioScores::default();
    score.cough_event = true;
    eng.update_passive_audio(score);
    // A second rising edge within 0.2 s must be blocked by the refractory window.
    score.cough_event = false;
    eng.update_passive_audio(score);
    score.cough_event = true;
    eng.update_passive_audio(score);
    // Advance >1 s in frames, then a new edge counts.
    for _ in 0..(1.2 / dt) as usize {
        tel = step(&mut eng, &mut s, &mut tx, &mut t);
    }
    score.cough_event = false;
    eng.update_passive_audio(score);
    score.cough_event = true;
    eng.update_passive_audio(score);
    // Run one more analysis window to prove analyze() does not inflate the count.
    for _ in 0..(2.0 / dt) as usize {
        tel = step(&mut eng, &mut s, &mut tx, &mut t);
    }
    let counted = tel.cough_count.saturating_sub(baseline);
    let pass = baseline == 0 && counted == 2;
    let json = format!(
        "{{\"pass\":{pass},\"baseline\":{baseline},\"edge_coughs_counted\":{counted},\"expected\":2}}"
    );
    (pass, json)
}

fn main() {
    let (g1, j1) = gate1_sync_and_fallback();
    let (g2, j2) = gate2_bpm_accuracy_and_drift();
    let (g3, j3) = gate3_environmental_rejection();
    let (g4, j4) = gate4_confusion_matrix();
    let (g5, j5) = gate5_dual_band_fusion();
    let (g6, j6) = gate6_overnight_soak();
    let (g7, j7) = gate7_echo_lag();
    let (g8, j8) = gate8_infant_rate();
    let (g9, j9) = gate9_cough_edges();

    let all_pass = g1 && g2 && g3 && g4 && g5 && g6 && g7 && g8 && g9;
    println!(
        "{{\n  \"all_pass\": {all_pass},\n  \"gate_1_sync_fallback\": {j1},\n  \"gate_2_bpm_accuracy_drift\": {j2},\n  \"gate_3_env_rejection\": {j3},\n  \"gate_4_confusion_matrix\": {j4},\n  \"gate_5_dual_band_fusion\": {j5},\n  \"gate_6_overnight_soak\": {j6},\n  \"gate_7_echo_lag\": {j7},\n  \"gate_8_infant_rate\": {j8},\n  \"gate_9_cough_edges\": {j9}\n}}"
    );

    if !all_pass {
        std::process::exit(1);
    }
}
