//! Live hardware harness for `breathbud-core`.
//!
//! The Python driver (`bench/sonar_bench.py --engine`) owns the full-duplex WASAPI
//! stream. It writes one received frame (1024 `f32` little endian) to this process on
//! stdin and reads one transmit frame (4096 bytes) from stdout. Telemetry goes to
//! stderr once per second, so the driver can show it while it runs.
//!
//! Usage: `live_bench [--rate 48000] [--noise] [--infant] [--demo] [--seconds 30]`

use std::io::{Read, Write};

use breathbud_core::{describe, BreathBudEngine, EmitterMode, EngineConfig, FRAME_N};

fn main() {
    let mut cfg = EngineConfig::default();
    let mut max_seconds = 0.0f32;

    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--rate" => {
                if let Some(v) = args.get(i + 1) {
                    cfg.sample_rate = v.parse().unwrap_or(48000);
                }
                i += 2;
            }
            "--noise" => {
                cfg.mode = EmitterMode::WhiteNoise;
                cfg.f_low_hz = 6000.0;
                cfg.f_high_hz = 16000.0;
                i += 1;
            }
            "--infant" => {
                cfg = EngineConfig::infant();
                i += 1;
            }
            "--demo" => {
                cfg.apnea_threshold_sec = 10.0;
                i += 1;
            }
            "--seconds" => {
                if let Some(v) = args.get(i + 1) {
                    max_seconds = v.parse().unwrap_or(0.0);
                }
                i += 2;
            }
            other => {
                eprintln!("unknown argument: {other}");
                i += 1;
            }
        }
    }

    eprintln!(
        "live_bench: {} Hz, {:?}, {:?}, {:.0}-{:.0} Hz, apnea {:.0} s",
        cfg.sample_rate,
        cfg.mode,
        cfg.age_profile,
        cfg.f_low_hz,
        cfg.f_high_hz,
        cfg.apnea_threshold_sec
    );

    let mut eng = BreathBudEngine::new(cfg);
    let fps = eng.frame_rate_hz();
    let mut rng: u64 = 0x9E37_79B9_7F4A_7C15;

    let stdin = std::io::stdin();
    let mut input = stdin.lock();
    let stdout = std::io::stdout();
    let mut output = stdout.lock();

    let mut rx_bytes = [0u8; FRAME_N * 4];
    let mut tx_bytes = [0u8; FRAME_N * 4];
    let mut rx = [0.0f32; FRAME_N];
    let mut tx = [0.0f32; FRAME_N];

    let mut frames: u64 = 0;
    let mut sum_sq = 0.0f64;
    let mut peak = 0.0f32;

    loop {
        // If the driver has not started yet, emit a silence-padded chirp frame.
        if input.read_exact(&mut rx_bytes).is_err() {
            break;
        }
        for k in 0..FRAME_N {
            let b = [rx_bytes[4 * k], rx_bytes[4 * k + 1], rx_bytes[4 * k + 2], rx_bytes[4 * k + 3]];
            rx[k] = f32::from_le_bytes(b);
            // a floor of dither (-30 dBFS below a whisper) so a digitally silent
            // OS stream still exercises every float path instead of dividing by 0
            rx[k] += 1e-6 * (((rng >> 43) & 0x1F_FFFF) as f32 / 1_048_576.0 - 1.0);
            rng = rng.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        }

        let tel = eng.process_frame(&rx, &mut tx);
        frames += 1;

        for k in 0..FRAME_N {
            sum_sq += (rx[k] as f64) * (rx[k] as f64);
            peak = peak.max(rx[k].abs());
            tx_bytes[4 * k..4 * k + 4].copy_from_slice(&tx[k].to_le_bytes());
        }
        if output.write_all(&tx_bytes).is_err() {
            break;
        }
        let _ = output.flush();

        if frames % 47 == 0 {
            let rms = (sum_sq / (47.0 * FRAME_N as f64)).sqrt();
            eprintln!(
                "#{:05} rx_rms={:.2e} peak={:.3} | {}",
                frames,
                rms,
                peak,
                describe(&tel)
            );
            sum_sq = 0.0;
            peak = 0.0;
        }

        if max_seconds > 0.0 && frames as f32 / fps >= max_seconds {
            break;
        }
    }

    eprintln!("live_bench: {frames} frames processed ({} s)", frames as f32 / fps);
}
