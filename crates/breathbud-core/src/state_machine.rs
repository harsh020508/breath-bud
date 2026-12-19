//! Fault-tolerant bedside sentinel state machine (PRD 9.1) with the three tier
//! escalation ladder and the passive-audio fusion rules (PRD 6).

/// All timing constants live here so the demo preset and production differ in one place.
#[derive(Clone, Copy, Debug)]
pub struct Timings {
    pub apnea_s: f32,
    pub tier1_s: f32,
    pub tier2_s: f32,
    pub tier3_s: f32,
    pub motion_max_s: f32,
    pub fall_timer_s: f32,
    pub low_sqi_s: f32,
    pub brady_s: f32,
    pub tachy_s: f32,
    pub calib_s: f32,
    pub demo: bool,
}

impl Default for Timings {
    fn default() -> Self {
        Self::production()
    }
}

impl Timings {
    pub fn production() -> Self {
        Timings {
            apnea_s: 15.0,
            tier1_s: 0.0,
            tier2_s: 10.0,
            tier3_s: 20.0,
            motion_max_s: 10.0,
            fall_timer_s: 900.0,
            low_sqi_s: 120.0,
            brady_s: 45.0,
            tachy_s: 120.0,
            calib_s: 1.0,
            demo: false,
        }
    }

    /// Demo preset: flatline at T+12 s, then Tier 1 at T+12 s, Tier 2 at
    /// T+18 s and Tier 3 at T+24 s (PRD 9.2 demo timing badge).
    pub fn demo_preset() -> Self {
        Timings {
            apnea_s: 12.0,
            // The escalation entry itself is Tier 1, exactly on the flatline gate.
            tier1_s: 0.0,
            tier2_s: 6.0,
            tier3_s: 12.0,
            motion_max_s: 10.0,
            fall_timer_s: 20.0,
            low_sqi_s: 30.0,
            brady_s: 20.0,
            tachy_s: 60.0,
            calib_s: 0.5,
            demo: true,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SentinelState {
    Calibrating,
    Monitoring,
    MotionPause,
    BedEmpty,
    SensorFault,
    TieredEscalation,
}

impl SentinelState {
    pub fn as_str(self) -> &'static str {
        match self {
            SentinelState::Calibrating => "CALIBRATING",
            SentinelState::Monitoring => "MONITORING",
            SentinelState::MotionPause => "MOTION_PAUSE",
            SentinelState::BedEmpty => "BED_EMPTY",
            SentinelState::SensorFault => "SENSOR_FAULT",
            SentinelState::TieredEscalation => "TIERED_ESCALATION",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum FaultCode {
    #[default]
    None,
    Muted,
    Occluded,
    RouteHijack,
    ImuVibration,
    LowQuality,
}

impl FaultCode {
    pub fn as_str(self) -> &'static str {
        match self {
            FaultCode::None => "NONE",
            FaultCode::Muted => "MUTED",
            FaultCode::Occluded => "OCCLUDED",
            FaultCode::RouteHijack => "ROUTE",
            FaultCode::ImuVibration => "IMU",
            FaultCode::LowQuality => "LOW_SQI",
        }
    }
}

/// One-shot events, for the UI and the demo log.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Event {
    #[default]
    None,
    Calibrated,
    Monitoring,
    MotionPause,
    BedEmpty,
    ReturnedToBed,
    FallCheckDue,
    Tier1,
    Tier2,
    Tier3,
    Canceled,
    FaultEntered,
    FaultCleared,
    OsaEvent,
    AsthmaAlert,
    AgonalBypass,
    CpapLeak,
}

impl Event {
    pub fn as_str(self) -> &'static str {
        match self {
            Event::None => "-",
            Event::Calibrated => "CALIBRATED",
            Event::Monitoring => "MONITORING",
            Event::MotionPause => "MOTION_PAUSE",
            Event::BedEmpty => "BED_EMPTY",
            Event::ReturnedToBed => "RETURNED",
            Event::FallCheckDue => "FALL_CHECK",
            Event::Tier1 => "TIER1",
            Event::Tier2 => "TIER2",
            Event::Tier3 => "TIER3",
            Event::Canceled => "CANCELED",
            Event::FaultEntered => "FAULT",
            Event::FaultCleared => "FAULT_CLEARED",
            Event::OsaEvent => "OSA_EVENT",
            Event::AsthmaAlert => "ASTHMA",
            Event::AgonalBypass => "AGONAL_BYPASS",
            Event::CpapLeak => "CPAP_LEAK",
        }
    }
}

/// Everything the DSP pipeline hands to the sentinel on one frame.
#[derive(Clone, Copy, Debug, Default)]
pub struct SentinelInput {
    pub dt: f32,
    pub motion: f32,
    /// || B_now - B_pre || over the tracking window, from the retained MTI background.
    pub bg_delta: f32,
    /// true when the background moved enough for the 2-factor exit signature.
    pub exit_signature: bool,
    pub sqi: u8,
    /// The engine confirmed a body in bed (echo plus breath or motion).
    pub body_present: bool,
    pub muted: bool,
    pub occluded: bool,
    pub route_hijack: bool,
    pub imu_vibration: bool,
    /// Seconds since the last valid breath.
    pub apnea_s: f32,
    pub bpm: f32,
    /// Optional profile-specific bradypnea threshold (defaults to 8.0 BPM when <= 0).
    pub brady_bpm: f32,
    pub breath_detected: bool,
    pub paradoxical: bool,
    pub tachypnea: bool,
    pub agonal: bool,
    pub wheeze_verified: bool,
    /// Seconds of snore/airflow dropout from the passive tracker.
    pub snore_dropout_s: f32,
    /// A snort/gasp followed the snore dropout: the OSA recovery signature.
    pub recovery_gasp: bool,
    /// Speech/music gate is active: passive fusion is suppressed.
    pub speech_music_gate: bool,
    /// CPAP companion hiss detector reports a mask leak / disconnection.
    pub cpap_leak: bool,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct SentinelOutput {
    pub state: SentinelState,
    pub fault: FaultCode,
    pub tier: u8,
    pub event: Event,
}

impl Default for SentinelState {
    fn default() -> Self {
        SentinelState::Calibrating
    }
}

pub struct Sentinel {
    pub timings: Timings,
    pub state: SentinelState,
    pub fault: FaultCode,
    pub tier: u8,
    t_state: f32,
    t_state_total: f32,
    t_low_sqi: f32,
    t_brady: f32,
    t_tachy: f32,
    t_clear: f32,
    t_breaths: u8,
    t_last_breath: f32,
    /// Seconds the current calibration/recalibration state needs.
    t_calib_need: f32,
    /// Consecutive valid breaths seen while waiting to return to bed.
    t_return_breaths: u8,
    /// Seconds of sustained motion during an escalation.
    t_motion: f32,
    pub fall_timer_left: f32,
    escalate_elapsed: f32,
    last_bpm: f32,
    cpap_leak_latched: bool,
}

impl Sentinel {
    pub fn new(timings: Timings) -> Self {
        Sentinel {
            timings,
            state: SentinelState::Calibrating,
            fault: FaultCode::None,
            tier: 0,
            t_state: 0.0,
            t_state_total: 0.0,
            t_low_sqi: 0.0,
            t_brady: 0.0,
            t_tachy: 0.0,
            t_clear: 0.0,
            t_breaths: 0,
            t_last_breath: 0.0,
            t_calib_need: timings.calib_s,
            t_return_breaths: 0,
            t_motion: 0.0,
            fall_timer_left: 0.0,
            escalate_elapsed: 0.0,
            last_bpm: 0.0,
            cpap_leak_latched: false,
        }
    }

    pub fn reset(&mut self) {
        let t = self.timings;
        *self = Sentinel::new(t);
    }

    fn enter(&mut self, s: SentinelState, ev: Event) -> Event {
        self.state = s;
        self.t_state = 0.0;
        self.t_motion = 0.0;
        self.t_return_breaths = 0;
        ev
    }

    /// Advance one frame. This is pure arithmetic: no allocation, no IO.
    pub fn step(&mut self, input: &SentinelInput) -> SentinelOutput {
        let dt = input.dt.max(1e-4);
        self.t_state += dt;
        self.t_state_total += dt;
        let mut event = Event::None;

        // ---- fault sources, checked in every state -------------------------------
        let mut new_fault = FaultCode::None;
        if input.muted {
            new_fault = FaultCode::Muted;
        } else if input.occluded {
            new_fault = FaultCode::Occluded;
        } else if input.route_hijack {
            new_fault = FaultCode::RouteHijack;
        } else if input.imu_vibration {
            new_fault = FaultCode::ImuVibration;
        } else if input.sqi < 25 {
            self.t_low_sqi += dt;
            if self.t_low_sqi > self.timings.low_sqi_s {
                new_fault = FaultCode::LowQuality;
            }
        } else {
            self.t_low_sqi = 0.0;
        }

        if new_fault != FaultCode::None && self.state != SentinelState::SensorFault {
            self.fault = new_fault;
            event = self.enter(SentinelState::SensorFault, Event::FaultEntered);
            return self.out(event);
        }
        if self.state == SentinelState::SensorFault {
            if new_fault == FaultCode::None {
                self.t_clear += dt;
                if self.t_clear >= 3.0 {
                    self.t_clear = 0.0;
                    self.fault = FaultCode::None;
                    // PRD 9.1: fault cleared + 3 s recalibration, then monitoring.
                    self.t_calib_need = if self.timings.demo { 1.0 } else { 3.0 };
                    self.t_state = 0.0;
                    event = self.enter(SentinelState::Calibrating, Event::FaultCleared);
                }
            } else {
                self.t_clear = 0.0;
                self.fault = new_fault;
            }
            return self.out(event);
        }

        // ---- passive audio fusion (PRD 6) ----------------------------------------
        if input.agonal && self.state != SentinelState::TieredEscalation {
            self.escalate_elapsed = self.timings.tier2_s;
            self.tier = 2;
            event = self.enter(SentinelState::TieredEscalation, Event::AgonalBypass);
            return self.out(event);
        }

        match self.state {
            SentinelState::Calibrating => {
                let need = self.timings.calib_s.max(self.t_calib_need);
                if self.t_state >= need && input.sqi >= 50 {
                    self.t_calib_need = self.timings.calib_s;
                    event = self.enter(SentinelState::Monitoring, Event::Calibrated);
                }
            }
            SentinelState::Monitoring => {
                if input.motion > 0.0 || input.exit_signature {
                    event = self.enter(SentinelState::MotionPause, Event::MotionPause);
                } else if input.body_present && input.apnea_s >= self.timings.apnea_s {
                    self.escalate_elapsed = self.timings.tier1_s;
                    self.tier = 1;
                    event = self.enter(SentinelState::TieredEscalation, Event::Tier1);
                } else if input.body_present {
                    // bradypnea / tachypnea fusion windows
                    let brady_thresh = if input.brady_bpm > 0.0 { input.brady_bpm } else { 8.0 };
                    if input.bpm > 0.5 && input.bpm < brady_thresh {
                        self.t_brady += dt;
                    } else {
                        self.t_brady = (self.t_brady - 2.0 * dt).max(0.0);
                    }
                    if self.t_brady >= self.timings.brady_s {
                        self.t_brady = 0.0;
                        self.tier = 1;
                        self.escalate_elapsed = self.timings.tier1_s;
                        event = self.enter(SentinelState::TieredEscalation, Event::Tier1);
                        return self.out(event);
                    }
                    if input.tachypnea {
                        self.t_tachy += dt;
                    } else {
                        self.t_tachy = 0.0;
                    }
                    // Nocturnal asthma: sustained tachypnea + a verified wheeze
                    // is a caregiver alert, not just a log line (PRD 6.3).
                    if self.t_tachy >= self.timings.tachy_s && input.wheeze_verified {
                        self.t_tachy = 0.0;
                        self.tier = 1;
                        self.escalate_elapsed = self.timings.tier1_s;
                        event = self.enter(SentinelState::TieredEscalation, Event::AsthmaAlert);
                        return self.out(event);
                    }
                    // OSA signature: paradoxical effort + >=10 s snore/airflow
                    // dropout + a recovery snort/gasp. The passive tracker zeroes
                    // the dropout in CPAP mode, so the rule self-suppresses there.
                    if input.paradoxical && input.snore_dropout_s >= 10.0 && input.recovery_gasp {
                        event = Event::OsaEvent;
                    }
                    if input.cpap_leak {
                        if !self.cpap_leak_latched {
                            self.cpap_leak_latched = true;
                            event = Event::CpapLeak;
                        }
                    } else {
                        self.cpap_leak_latched = false;
                    }
                } else {
                    // No confirmed body: never escalate on a quiet room.
                    self.t_brady = 0.0;
                    self.t_tachy = 0.0;
                }
            }
            SentinelState::MotionPause => {
                if input.exit_signature {
                    self.fall_timer_left = self.timings.fall_timer_s;
                    event = self.enter(SentinelState::BedEmpty, Event::BedEmpty);
                } else if input.body_present && input.apnea_s >= self.timings.apnea_s {
                    self.escalate_elapsed = self.timings.tier1_s;
                    self.tier = 1;
                    event = self.enter(SentinelState::TieredEscalation, Event::Tier1);
                } else if self.t_state >= self.timings.motion_max_s {
                    event = self.enter(SentinelState::Monitoring, Event::Monitoring);
                }
            }
            SentinelState::BedEmpty => {
                self.fall_timer_left = (self.fall_timer_left - dt).max(0.0);
                // Returning to bed needs two valid breaths, not just a body echo.
                if !input.exit_signature && input.bg_delta < 0.5 * self.exit_threshold() {
                    if input.breath_detected {
                        self.t_return_breaths = self.t_return_breaths.saturating_add(1);
                        if self.t_return_breaths >= 2 {
                            self.t_return_breaths = 0;
                            event = self.enter(SentinelState::Monitoring, Event::ReturnedToBed);
                            return self.out(event);
                        }
                    }
                } else {
                    self.t_return_breaths = 0;
                }
                if self.fall_timer_left <= 0.0 {
                    self.fall_timer_left = f32::INFINITY;
                    event = Event::FallCheckDue;
                }
            }
            SentinelState::TieredEscalation => {
                self.escalate_elapsed += dt;
                // PRD 9.2: deliberate movement auto-cancels cleanly. Debounce so
                // one sonar hiccup cannot cancel; one second of motion is enough.
                if input.motion > 0.0 {
                    self.t_motion += dt;
                    if self.t_motion >= 1.0 {
                        self.t_breaths = 0;
                        self.tier = 0;
                        self.escalate_elapsed = 0.0;
                        event = self.enter(SentinelState::Monitoring, Event::Canceled);
                        return self.out(event);
                    }
                } else {
                    self.t_motion = 0.0;
                }
                if input.breath_detected {
                    self.t_breaths = self.t_breaths.saturating_add(1);
                    if self.t_breaths >= 3 {
                        self.t_breaths = 0;
                        self.tier = 0;
                        event = self.enter(SentinelState::Monitoring, Event::Canceled);
                        return self.out(event);
                    }
                }
                let new_tier = if self.escalate_elapsed >= self.timings.tier3_s {
                    3
                } else if self.escalate_elapsed >= self.timings.tier2_s {
                    2
                } else if self.escalate_elapsed >= self.timings.tier1_s {
                    1
                } else {
                    0
                };
                if new_tier > self.tier {
                    self.tier = new_tier;
                    event = match new_tier {
                        1 => Event::Tier1,
                        2 => Event::Tier2,
                        _ => Event::Tier3,
                    };
                }
            }
            SentinelState::SensorFault => {}
        }
        self.last_bpm = input.bpm;
        let _ = self.t_last_breath;
        self.out(event)
    }

    fn exit_threshold(&self) -> f32 {
        0.03
    }

    /// Cancel the ladder after a human reply or a screen tap.
    pub fn acknowledge(&mut self) -> Event {
        if self.state == SentinelState::TieredEscalation {
            self.tier = 0;
            self.escalate_elapsed = 0.0;
            self.t_brady = 0.0;
            self.t_tachy = 0.0;
            self.t_breaths = 0;
            self.enter(SentinelState::Monitoring, Event::Canceled)
        } else {
            Event::None
        }
    }

    fn out(&self, event: Event) -> SentinelOutput {
        SentinelOutput {
            state: self.state,
            fault: self.fault,
            tier: self.tier,
            event,
        }
    }

    pub fn state_elapsed(&self) -> f32 {
        self.t_state
    }

    pub fn bpm(&self) -> f32 {
        self.last_bpm
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn calm_input() -> SentinelInput {
        SentinelInput {
            dt: 1.0 / 46.875,
            sqi: 80,
            bpm: 14.0,
            body_present: true,
            ..Default::default()
        }
    }

    #[test]
    fn calibrates_then_monitors() {
        let mut s = Sentinel::new(Timings::demo_preset());
        let mut inp = calm_input();
        let mut saw_calibrated = false;
        for _ in 0..200 {
            let out = s.step(&inp);
            if out.event == Event::Calibrated {
                saw_calibrated = true;
            }
        }
        assert!(saw_calibrated);
        assert_eq!(s.state, SentinelState::Monitoring);
        inp.sqi = 90;
        assert_eq!(s.step(&inp).state, SentinelState::Monitoring);
    }

    #[test]
    fn mutes_and_occlusions_raise_sensor_fault() {
        let mut s = Sentinel::new(Timings::demo_preset());
        let mut inp = calm_input();
        for _ in 0..60 {
            s.step(&inp);
        }
        inp.muted = true;
        assert_eq!(s.step(&inp).state, SentinelState::SensorFault);
        assert_eq!(s.fault, FaultCode::Muted);

        let mut s2 = Sentinel::new(Timings::demo_preset());
        let mut inp2 = calm_input();
        for _ in 0..60 {
            s2.step(&inp2);
        }
        inp2.occluded = true;
        assert_eq!(s2.step(&inp2).state, SentinelState::SensorFault);
        assert_eq!(s2.fault, FaultCode::Occluded);
    }

    #[test]
    fn escalation_ladder_fires_three_tiers() {
        let mut s = Sentinel::new(Timings::demo_preset());
        let mut inp = calm_input();
        for _ in 0..120 {
            s.step(&inp);
        }
        inp.apnea_s = 12.0;
        let mut tiers = [false; 4];
        for _ in 0..1200 {
            let out = s.step(&inp);
            tiers[out.tier as usize] = true;
        }
        assert!(tiers[1] && tiers[2] && tiers[3]);
        assert_eq!(s.state, SentinelState::TieredEscalation);
    }

    #[test]
    fn acknowledge_cancels_escalation() {
        let mut s = Sentinel::new(Timings::demo_preset());
        let mut inp = calm_input();
        for _ in 0..120 {
            s.step(&inp);
        }
        inp.apnea_s = 12.0;
        for _ in 0..600 {
            s.step(&inp);
        }
        assert_eq!(s.state, SentinelState::TieredEscalation);
        assert_eq!(s.acknowledge(), Event::Canceled);
        assert_eq!(s.state, SentinelState::Monitoring);
    }

    #[test]
    fn agonal_gasp_bypasses_the_flatline_timer() {
        let mut s = Sentinel::new(Timings::production());
        let mut inp = calm_input();
        for _ in 0..120 {
            s.step(&inp);
        }
        inp.agonal = true;
        inp.apnea_s = 0.0;
        let out = s.step(&inp);
        assert_eq!(out.state, SentinelState::TieredEscalation);
        assert_eq!(out.event, Event::AgonalBypass);
    }

    #[test]
    fn demo_ladder_fires_at_t_plus_12_18_24() {
        let timings = Timings::demo_preset();
        assert_eq!(timings.apnea_s, 12.0);
        assert_eq!(timings.tier1_s, 0.0);
        assert_eq!(timings.tier2_s, 6.0);
        assert_eq!(timings.tier3_s, 12.0);

        let mut s = Sentinel::new(timings);
        let mut inp = calm_input();
        for _ in 0..60 {
            s.step(&inp);
        }
        assert_eq!(s.state, SentinelState::Monitoring);

        // Flatline from T+0: apnea_s is the time since the last breath, so the
        // absolute ladder times are measured from the breath hold itself.
        let dt = inp.dt;
        let mut elapsed = 0.0f32;
        let (mut t1, mut t2, mut t3) = (None, None, None);
        for _ in 0..timings.apnea_s as usize * 100 + 100 {
            elapsed += dt;
            inp.apnea_s = elapsed;
            let out = s.step(&inp);
            if out.tier == 1 && t1.is_none() {
                t1 = Some(elapsed);
            }
            if out.tier == 2 && t2.is_none() {
                t2 = Some(elapsed);
            }
            if out.tier == 3 && t3.is_none() {
                t3 = Some(elapsed);
                break;
            }
        }
        let t1 = t1.expect("tier 1 never fired");
        let t2 = t2.expect("tier 2 never fired");
        let t3 = t3.expect("tier 3 never fired");
        assert!((t1 - 12.0).abs() < 0.1, "tier 1 at {t1:.2}s");
        assert!((t2 - 18.0).abs() < 0.1, "tier 2 at {t2:.2}s");
        assert!((t3 - 24.0).abs() < 0.1, "tier 3 at {t3:.2}s");
    }

    #[test]
    fn verified_wheeze_plus_tachypnea_escalates_as_asthma() {
        let mut s = Sentinel::new(Timings::demo_preset());
        let mut inp = calm_input();
        for _ in 0..60 {
            s.step(&inp);
        }
        inp.bpm = 40.0;
        inp.tachypnea = true;
        inp.wheeze_verified = true;
        let mut saw = false;
        for _ in 0..60 * 100 {
            let out = s.step(&inp);
            if out.state == SentinelState::TieredEscalation && out.event == Event::AsthmaAlert {
                saw = true;
                break;
            }
        }
        assert!(saw, "asthma distress never escalated");
    }

    #[test]
    fn osa_event_requires_the_recovery_gasp() {
        let mut s = Sentinel::new(Timings::demo_preset());
        let mut inp = calm_input();
        for _ in 0..60 {
            s.step(&inp);
        }
        inp.paradoxical = true;
        inp.snore_dropout_s = 12.0;
        let mut osa = false;
        for _ in 0..100 {
            osa |= s.step(&inp).event == Event::OsaEvent;
        }
        assert!(!osa, "dropout without a recovery gasp must not log OSA");
        inp.recovery_gasp = true;
        assert_eq!(s.step(&inp).event, Event::OsaEvent);
    }

    #[test]
    fn cpap_leak_emits_once_per_episode() {
        let mut s = Sentinel::new(Timings::demo_preset());
        let mut inp = calm_input();
        for _ in 0..60 {
            s.step(&inp);
        }
        inp.cpap_leak = true;
        assert_eq!(s.step(&inp).event, Event::CpapLeak);
        assert_eq!(s.step(&inp).event, Event::None);
        inp.cpap_leak = false;
        s.step(&inp);
        inp.cpap_leak = true;
        assert_eq!(s.step(&inp).event, Event::CpapLeak);
    }

    #[test]
    fn production_ladder_fires_at_15_25_35_seconds() {
        let timings = Timings::production();
        let mut s = Sentinel::new(timings);
        let mut inp = calm_input();
        let dt = inp.dt;
        for _ in 0..200 {
            s.step(&inp);
        }
        inp.bpm = 0.0;
        let mut t1 = None;
        let mut t2 = None;
        let mut t3 = None;
        let mut elapsed = 0.0f32;
        for _ in 0..45 * 100 {
            elapsed += dt;
            inp.apnea_s = elapsed;
            let out = s.step(&inp);
            if out.tier == 1 && t1.is_none() {
                t1 = Some(elapsed);
            }
            if out.tier == 2 && t2.is_none() {
                t2 = Some(elapsed);
            }
            if out.tier == 3 && t3.is_none() {
                t3 = Some(elapsed);
                break;
            }
        }
        let t1 = t1.expect("tier 1 never fired");
        let t2 = t2.expect("tier 2 never fired");
        let t3 = t3.expect("tier 3 never fired");
        assert!((t1 - 15.0).abs() < 0.1, "tier 1 at {t1:.2}s");
        assert!((t2 - 25.0).abs() < 0.1, "tier 2 at {t2:.2}s");
        assert!((t3 - 35.0).abs() < 0.1, "tier 3 at {t3:.2}s");
    }

    #[test]
    fn infant_brady_threshold_triggers_below_25_bpm_and_ack_resets() {
        let mut s = Sentinel::new(Timings::production());
        let mut inp = calm_input();
        inp.brady_bpm = 25.0;
        for _ in 0..200 {
            s.step(&inp);
        }
        inp.bpm = 20.0;
        let mut entered = false;
        for _ in 0..50 * 50 {
            let out = s.step(&inp);
            if out.state == SentinelState::TieredEscalation {
                entered = true;
                assert_eq!(out.tier, 1);
                break;
            }
        }
        assert!(entered, "infant bradycardia threshold < 25 BPM should escalate");
        assert_eq!(s.acknowledge(), Event::Canceled);
        assert_eq!(s.t_brady, 0.0);
        assert_eq!(s.t_tachy, 0.0);
    }

    #[test]
    fn fault_clear_enters_three_second_recalibration() {
        let mut s = Sentinel::new(Timings::production());
        let mut inp = calm_input();
        for _ in 0..200 {
            s.step(&inp);
        }
        inp.muted = true;
        assert_eq!(s.step(&inp).state, SentinelState::SensorFault);
        inp.muted = false;
        let mut cleared = false;
        for _ in 0..200 {
            let out = s.step(&inp);
            if out.event == Event::FaultCleared {
                cleared = true;
                assert_eq!(out.state, SentinelState::Calibrating);
                break;
            }
        }
        assert!(cleared, "fault never cleared");
        // Must stay in Calibrating for 3 s before Monitoring.
        let mut cal_s = 0.0f32;
        let mut went_monitoring = false;
        for _ in 0..300 {
            cal_s += inp.dt;
            let out = s.step(&inp);
            if out.state == SentinelState::Monitoring {
                went_monitoring = true;
                break;
            }
        }
        assert!(went_monitoring);
        assert!(cal_s >= 2.9, "recalibration took {cal_s:.2} s, expected 3 s");
    }

    #[test]
    fn bed_empty_return_needs_two_breaths() {
        let mut s = Sentinel::new(Timings::production());
        let mut inp = calm_input();
        for _ in 0..200 {
            s.step(&inp);
        }
        // Force BedEmpty through the motion + exit signature path.
        inp.motion = 1.0;
        inp.exit_signature = true;
        let out = s.step(&inp);
        assert_eq!(out.state, SentinelState::MotionPause);
        let _ = out;
        s.step(&inp);
        assert_eq!(s.state, SentinelState::BedEmpty);
        inp.motion = 0.0;
        inp.exit_signature = false;
        inp.bg_delta = 0.0;
        inp.breath_detected = true;
        let out1 = s.step(&inp);
        assert_eq!(out1.state, SentinelState::BedEmpty, "one breath must not return to bed");
        let out2 = s.step(&inp);
        assert_eq!(out2.state, SentinelState::Monitoring);
        assert_eq!(out2.event, Event::ReturnedToBed);
    }

    #[test]
    fn sustained_motion_cancels_escalation() {
        let mut s = Sentinel::new(Timings::production());
        let mut inp = calm_input();
        for _ in 0..200 {
            s.step(&inp);
        }
        inp.apnea_s = 20.0;
        let out = s.step(&inp);
        assert_eq!(out.state, SentinelState::TieredEscalation);
        inp.motion = 1.0;
        let mut cancelled = false;
        let mut elapsed = 0.0f32;
        for _ in 0..80 {
            elapsed += inp.dt;
            let out = s.step(&inp);
            if out.state == SentinelState::Monitoring && out.event == Event::Canceled {
                cancelled = true;
                break;
            }
        }
        assert!(cancelled, "motion never cancelled escalation");
        assert!(elapsed >= 0.9 && elapsed < 1.2, "cancel at {elapsed:.2} s");
    }

    #[test]
    fn agonal_bypass_enters_directly_at_tier_2() {
        let mut s = Sentinel::new(Timings::production());
        let mut inp = calm_input();
        for _ in 0..200 {
            s.step(&inp);
        }
        inp.agonal = true;
        let out = s.step(&inp);
        assert_eq!(out.state, SentinelState::TieredEscalation);
        assert_eq!(out.event, Event::AgonalBypass);
        assert_eq!(out.tier, 2);
    }
}
