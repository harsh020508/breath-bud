import { useEffect, useRef } from 'react';
import { ABI_VERSION, STATE_LABEL, binSizeM, sqiTone } from '../wasm/abi';
import type { WorkletFrame } from '../audio/WorkletBridge';
import type { BandChoice } from '../calibration/sweep';
import type { BioacousticScores } from '../bioacoustics/types';

const LO_CM = 35;
const HI_CM = 150;
const ROWS = 160;
const VIEW_W = 760;
const VIEW_H = 300;
const TRACE = 700;

function heat(t: number): [number, number, number] {
  const c = Math.max(0, Math.min(1, t));
  const r = Math.max(0, Math.min(1, c * 2.0 - 0.75));
  const g = Math.max(0, Math.min(1, c * 1.7 - 0.35));
  const b = Math.max(0, Math.min(1, c * 2.4));
  return [Math.round(255 * r), Math.round(255 * g), Math.round(255 * b)];
}

export function WaterfallCanvas({
  row,
  sampleRate,
  lockedBin,
}: {
  row: Float32Array | null;
  sampleRate: number;
  lockedBin: number;
}) {
  const visibleRef = useRef<HTMLCanvasElement | null>(null);
  const histRef = useRef<HTMLCanvasElement | null>(null);
  const imgRef = useRef<ImageData | null>(null);
  const lockRef = useRef(lockedBin);

  useEffect(() => {
    lockRef.current = lockedBin;
  }, [lockedBin]);

  useEffect(() => {
    const canvas = visibleRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const cmPerBin = binSizeM(sampleRate) * 100;
    const loBin = Math.max(0, Math.floor(LO_CM / cmPerBin));
    const hiBin = Math.min((row?.length ?? 512) - 1, Math.ceil(HI_CM / cmPerBin));
    const width = Math.max(1, hiBin - loBin + 1);

    if (row && row.length > hiBin) {
      if (!histRef.current) {
        const h = document.createElement('canvas');
        h.width = 512;
        h.height = ROWS;
        histRef.current = h;
      }
      const hist = histRef.current;
      const hctx = hist.getContext('2d');
      if (hctx) {
        hctx.drawImage(hist, 0, 0, hist.width, ROWS - 1, 0, 1, hist.width, ROWS - 1);
        if (!imgRef.current) imgRef.current = hctx.createImageData(hist.width, 1);
        const img = imgRef.current;

        // Auto-scale each row to its own visible spread, with a 24 dB floor so a
        // quiet row is not amplified into colour.
        let peak = -180;
        let low = 180;
        for (let k = loBin; k <= hiBin; k++) {
          const v = row[k] ?? -180;
          peak = Math.max(peak, v);
          low = Math.min(low, v);
        }
        const span = Math.max(peak - low, 24);
        const floor = peak - span;

        for (let x = 0; x < hist.width; x++) {
          const db = row[x] ?? -180;
          const inView = x >= loBin && x <= hiBin;
          const [r, g, b] = heat(inView ? (db - floor) / span : 0);
          const o = x * 4;
          img.data[o] = r;
          img.data[o + 1] = g;
          img.data[o + 2] = b;
          img.data[o + 3] = 255;
        }
        hctx.putImageData(img, 0, 0);
      }
    }

    ctx.fillStyle = '#050506';
    ctx.fillRect(0, 0, VIEW_W, VIEW_H);
    if (histRef.current) ctx.drawImage(histRef.current, loBin, 0, width, ROWS, 0, 0, VIEW_W, VIEW_H);

    ctx.font = 'bold 12px system-ui, sans-serif';
    for (let cm = 40; cm <= 150; cm += 10) {
      const x = ((cm / cmPerBin - loBin) / width) * VIEW_W;
      ctx.strokeStyle = cm % 50 === 0 ? 'rgba(255,255,255,0.18)' : 'rgba(255,255,255,0.06)';
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, VIEW_H);
      ctx.stroke();
      if (cm % 50 === 0) {
        ctx.fillStyle = 'rgba(0,0,0,0.6)';
        ctx.fillRect(x + 2, VIEW_H - 20, 34, 16);
        ctx.fillStyle = 'rgba(255,255,255,0.85)';
        ctx.fillText(`${cm}`, x + 5, VIEW_H - 7);
      }
    }

    if (lockRef.current > 0) {
      const x = ((lockRef.current - loBin) / width) * VIEW_W;
      ctx.strokeStyle = 'rgba(34,211,238,0.9)';
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, VIEW_H);
      ctx.stroke();
      ctx.fillStyle = 'rgba(0,0,0,0.65)';
      ctx.fillRect(x + 2, 4, 24, 16);
      ctx.fillStyle = 'rgba(34,211,238,1)';
      ctx.fillText('k*', x + 6, 17);
    }

    ctx.fillStyle = 'rgba(255,255,255,0.4)';
    ctx.fillText('range (cm), newest row at the top', 8, 14);
  }, [row, sampleRate, lockedBin]);

  return (
    <canvas
      ref={visibleRef}
      className="plain"
      width={VIEW_W}
      height={VIEW_H}
      aria-label="Range-time waterfall"
    />
  );
}

export function WaveformCanvas({
  value,
  frameId,
  p2pMm,
}: {
  value: number;
  frameId: number;
  p2pMm: number;
}) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const ring = useRef(new Float32Array(TRACE));
  const head = useRef(0);
  const filled = useRef(0);

  useEffect(() => {
    ring.current[head.current] = value;
    head.current = (head.current + 1) % TRACE;
    filled.current = Math.min(TRACE, filled.current + 1);

    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const W = canvas.width;
    const H = canvas.height;

    ctx.fillStyle = '#050506';
    ctx.fillRect(0, 0, W, H);

    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    for (let i = 1; i < 6; i++) {
      const y = (H / 6) * i;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(W, y);
      ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.25)';
    ctx.beginPath();
    ctx.moveTo(0, H / 2);
    ctx.lineTo(W, H / 2);
    ctx.stroke();

    let peak = 0.4;
    for (let i = 0; i < filled.current; i++) peak = Math.max(peak, Math.abs(ring.current[i]));
    const scale = (H * 0.42) / peak;
    const n = filled.current;
    const start = (head.current + TRACE - n) % TRACE;

    ctx.strokeStyle = '#4ade80';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const v = ring.current[(start + i) % TRACE];
      const x = n <= 1 ? 0 : (i / (n - 1)) * W;
      const y = H / 2 - v * scale;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillText(`±${peak.toFixed(1)} mm · p2p ${p2pMm.toFixed(1)} mm`, 10, 16);
    ctx.fillText('unwrapped displacement, 30 s', 10, H - 8);
  }, [value, frameId, p2pMm]);

  return <canvas ref={ref} className="plain" width={VIEW_W} height={190} aria-label="Displacement waveform" />;
}

interface Props {
  frame: WorkletFrame | null;
  sampleRate: number;
  log: string[];
  choice: BandChoice | null;
  passive: BioacousticScores | null;
  bioStatus: string;
  onBack: () => void;
  onReport: () => void;
  onAlerts: () => void;
  onEnd: () => void;
}

function BioMeter({ label, value, hot }: { label: string; value: number; hot: boolean }) {
  const pct = Math.max(0, Math.min(1, value)) * 100;
  return (
    <div className="bio-meter">
      <div className="k">{label}</div>
      <div className="bar">
        <i className={hot ? 'hot' : ''} style={{ width: `${pct.toFixed(0)}%` }} />
      </div>
      <div className="v">{value.toFixed(2)}</div>
    </div>
  );
}

export function Dashboard({ frame, sampleRate, log, choice, passive, bioStatus, onBack, onReport, onAlerts, onEnd }: Props) {
  const t = frame?.telemetry ?? null;
  const tone = t ? sqiTone(t.sqi) : 'bad';
  const state = t?.state ?? 'CALIBRATING';

  return (
    <div className="dashboard">
      <div className="dash-head">
        <div>
          <h1>Engineering dashboard</h1>
          <div className="clock-sub">
            {choice ? choice.reason : 'No calibration yet'} · {sampleRate} Hz · ABI {ABI_VERSION}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <span className="badge state">{STATE_LABEL[state]}</span>
          <span className={`sqi-dot ${tone}`} />
          <button style={{ padding: '6px 10px', fontSize: 12 }} onClick={onAlerts}>
            Caregiver alerts
          </button>
        </div>
      </div>

      <div className="metrics">
        <div className="metric">
          <div className="k">BPM</div>
          <div className="v">
            {t && t.bpm > 0 ? t.bpm.toFixed(1) : '--'}
            <small>bpm</small>
          </div>
        </div>
        <div className="metric">
          <div className="k">SQI</div>
          <div className="v">
            {t?.sqi ?? 0}
            <small>/100</small>
          </div>
        </div>
        <div className="metric">
          <div className="k">Locked range</div>
          <div className="v">
            {t && t.locked ? t.lockedRangeCm.toFixed(1) : '--'}
            <small>cm</small>
          </div>
        </div>
        <div className="metric">
          <div className="k">Apnea timer</div>
          <div className="v">
            {(t?.apneaS ?? 0).toFixed(0)}
            <small>s</small>
          </div>
        </div>
        <div className="metric">
          <div className="k">Frame time</div>
          <div className="v">
            {(frame?.frameMs ?? 0) > 0 ? (frame as WorkletFrame).frameMs.toFixed(2) : 'n/a'}
            {(frame?.frameMs ?? 0) > 0 && <small>ms</small>}
          </div>
        </div>
      </div>

      <div className="card">
        <div className="panel-title">
          <span>Range-time waterfall</span>
          <span>locked chest bin vs ignored bins</span>
        </div>
        <WaterfallCanvas row={frame?.waterfall ?? null} sampleRate={sampleRate} lockedBin={t?.lockedBin ?? 0} />
      </div>

      <div className="card">
        <div className="panel-title">
          <span>Unwrapped displacement</span>
          <span>{t ? `tier ${t.tier}` : ''}</span>
        </div>
        <WaveformCanvas value={t?.displacementMm ?? 0} frameId={t?.frame ?? 0} p2pMm={t?.p2pMm ?? 0} />
      </div>

      <div className="card">
        <div className="panel-title">
          <span>Diagnostics</span>
          <span>live from breathbud-wasm</span>
        </div>
        <div className="diag">
          <div>
            <span>Hilbert ΔΦ</span>
            <span>{(t?.hilbert ?? 0).toFixed(3)}</span>
          </div>
          <div>
            <span>Paradoxical r</span>
            <span>{(t?.paradoxCorr ?? 0).toFixed(2)}</span>
          </div>
          <div>
            <span>k0 bin</span>
            <span>{t?.k0Bin ?? 0}</span>
          </div>
          <div>
            <span>k0 level / cal</span>
            <span>
              {(t?.k0LevelDb ?? 0).toFixed(1)} / {(t?.k0CalDb ?? 0).toFixed(1)} dB
            </span>
          </div>
          <div>
            <span>k0 jitter</span>
            <span>{(t?.k0Jitter ?? 0).toFixed(2)} bins</span>
          </div>
          <div>
            <span>SNR</span>
            <span>{(t?.snrDb ?? 0).toFixed(1)} dB</span>
          </div>
          <div>
            <span>Near / far</span>
            <span>
              {(t?.nearDb ?? 0).toFixed(1)} / {(t?.farDb ?? 0).toFixed(1)} dB
            </span>
          </div>
          <div>
            <span>Arc radius / RMS</span>
            <span>
              {(t?.arcRadius ?? 0).toFixed(2)} / {(t?.arcRms ?? 0).toFixed(3)}
            </span>
          </div>
          <div>
            <span>Arc centre</span>
            <span>
              {(t?.arcX ?? 0).toFixed(2)}, {(t?.arcY ?? 0).toFixed(2)}
            </span>
          </div>
          <div>
            <span>Tidal vs baseline</span>
            <span>{(t?.tidalPct ?? 0).toFixed(0)} %</span>
          </div>
          <div>
            <span>Motion</span>
            <span>{(t?.motionMmS ?? 0).toFixed(0)} mm/s</span>
          </div>
          <div>
            <span>Fault / event</span>
            <span>
              {t?.fault ?? 'NONE'} / {t?.event ?? 'NONE'}
            </span>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="panel-title">
          <span>Passive Bioacoustics (0–4 kHz)</span>
          <span>{passive ? `YAMNet ${passive.yamnetState} · HeAR ${passive.hearState}` : bioStatus}</span>
        </div>
        <div className="bio-grid">
          <BioMeter label="Gasp" value={passive?.gaspProb ?? 0} hot={(passive?.gaspProb ?? 0) >= 0.5} />
          <BioMeter label="Wheeze" value={passive?.wheezeProb ?? 0} hot={(passive?.wheezeProb ?? 0) >= 0.5} />
          <BioMeter label="Snore" value={passive?.snoreProb ?? 0} hot={(passive?.snoreProb ?? 0) >= 0.5} />
          <BioMeter label="Cough" value={passive?.coughProb ?? 0} hot={(passive?.coughProb ?? 0) >= 0.5} />
        </div>
        <div className="badges">
          <span className={`badge ${passive?.speechMusicGate ? 'on' : ''}`}>
            Speech/Music Gate {passive?.speechMusicGate ? 'ON' : 'off'}
          </span>
          <span className={`badge ${passive?.o2Masked ? 'on' : ''}`}>O2 Mask {passive?.o2Masked ? 'ON' : 'off'}</span>
          <span className={`badge ${passive?.cpapLeak ? 'on' : ''}`}>CPAP Leak {passive?.cpapLeak ? 'ON' : 'off'}</span>
          <span className={`badge ${passive?.hearVerifiedWheeze !== null && passive?.hearVerifiedWheeze !== undefined ? 'on' : ''}`}>
            HeAR{' '}
            {passive?.hearVerifiedWheeze !== null && passive?.hearVerifiedWheeze !== undefined
              ? `${(passive.hearVerifiedWheeze * 100).toFixed(0)} %`
              : 'off'}
          </span>
          <span className="badge">0 bytes audio saved</span>
        </div>
        <div className="hint">
          {bioStatus} · snore dropout {(passive?.snoreDropoutS ?? 0).toFixed(0)} s · top class{' '}
          {passive?.topClass ?? 'none'} · worker-owned 32,000-sample ring, scores only
        </div>
      </div>

      <div className="card">
        <div className="panel-title">
          <span>Event log</span>
          <span>{log.length} entries</span>
        </div>
        <div className="log">
          {log.length === 0 ? <div>Waiting for events</div> : log.map((line, i) => <div key={i}>{line}</div>)}
        </div>
      </div>

      <div className="row" style={{ display: 'flex', gap: 10 }}>
        <button onClick={onBack} style={{ flex: 1 }}>
          Night clock
        </button>
        <button onClick={onReport} style={{ flex: 1 }}>
          Morning report
        </button>
        <button onClick={onEnd} className="ghost" style={{ flex: 1 }}>
          End session
        </button>
      </div>
    </div>
  );
}
