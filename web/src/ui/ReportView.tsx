import { useEffect, useMemo, useState } from 'react';
import { cloudConfigured } from '../cloud/config';
import { loadLocalHistory } from '../cloud/settings';
import { reportByShareToken, type ReportRow } from '../cloud/supabase';

interface Props {
  shareToken: string;
}

/** Local 7-day fallback: same scalar shape, no network. */
export function localReportRows(): ReportRow[] {
  return loadLocalHistory().map((row) => ({
    start_ts: new Date(row.startedAt).toISOString(),
    end_ts: new Date(row.endedAt).toISOString(),
    min_bpm: row.bpmMin,
    avg_bpm: row.bpmAvg,
    max_bpm: row.bpmMax,
    apnea_count: row.apneaCount,
    osa_count: row.osaCount,
    cough_count: row.coughCount,
    wheeze_count: row.wheezeCount,
    bed_exits: row.bedExits,
    avg_sqi: row.avgSqi,
  }));
}

function fmtDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function fmtNight(row: ReportRow): string {
  const end = new Date(row.end_ts);
  const mins = Number.isFinite(end.getTime()) && row.start_ts
    ? Math.max(0, Math.round((end.getTime() - new Date(row.start_ts).getTime()) / 60000))
    : 0;
  return mins > 0 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : '—';
}

const CHART_W = 640;
const CHART_H = 180;

function TrendChart({ rows }: { rows: ReportRow[] }) {
  const ordered = [...rows].sort((a, b) => a.start_ts.localeCompare(b.start_ts));
  if (ordered.length === 0) return null;

  const maxBpm = Math.max(30, ...ordered.map((r) => r.max_bpm ?? r.avg_bpm ?? 0));
  const maxEvents = Math.max(1, ...ordered.map((r) => r.apnea_count + r.osa_count));
  const slot = CHART_W / ordered.length;
  const barW = Math.min(28, slot * 0.35);

  return (
    <svg viewBox={`0 0 ${CHART_W} ${CHART_H + 34}`} className="report-chart" role="img" aria-label="Seven-night respiratory trend">
      {[0, 0.5, 1].map((t) => (
        <line
          key={t}
          x1="0"
          y1={CHART_H * t}
          x2={CHART_W}
          y2={CHART_H * t}
          stroke="rgba(255,255,255,0.12)"
          strokeDasharray={t === 1 ? '0' : '4 6'}
        />
      ))}
      {ordered.map((row, i) => {
        const x = i * slot + slot / 2;
        const avg = row.avg_bpm ?? 0;
        const events = row.apnea_count + row.osa_count;
        return (
          <g key={`${row.start_ts}-${i}`}>
            <rect
              x={x - barW - 2}
              y={CHART_H - (avg / maxBpm) * (CHART_H - 18)}
              width={barW}
              height={Math.max(1, (avg / maxBpm) * (CHART_H - 18))}
              fill="#22d3ee"
              opacity="0.85"
              rx="2"
            />
            <rect
              x={x + 2}
              y={CHART_H - (events / maxEvents) * (CHART_H - 18)}
              width={barW}
              height={Math.max(1, (events / maxEvents) * (CHART_H - 18))}
              fill="#f87171"
              opacity="0.85"
              rx="2"
            />
            <text x={x} y={CHART_H + 16} textAnchor="middle" fill="rgba(255,255,255,0.65)" fontSize="11">
              {fmtDate(row.start_ts)}
            </text>
            <text x={x} y={CHART_H + 30} textAnchor="middle" fill="rgba(255,255,255,0.4)" fontSize="9">
              {avg > 0 ? `${Math.round(avg)} bpm` : '—'}
            </text>
          </g>
        );
      })}
      <text x="0" y="12" fill="#22d3ee" fontSize="11">
        average bpm
      </text>
      <text x={CHART_W} y="12" textAnchor="end" fill="#f87171" fontSize="11">
        apnea / OSA events
      </text>
    </svg>
  );
}

export function ReportView({ shareToken }: Props) {
  const [rows, setRows] = useState<ReportRow[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [source, setSource] = useState<'cloud' | 'local'>('cloud');

  useEffect(() => {
    if (!cloudConfigured()) {
      setRows(localReportRows());
      setSource('local');
      setStatus('ready');
      return;
    }
    let cancelled = false;
    reportByShareToken(shareToken)
      .then((data) => {
        if (cancelled) return;
        if (data.length === 0) {
          const local = localReportRows();
          if (local.length > 0) {
            setRows(local);
            setSource('local');
          }
        } else {
          setRows(data);
          setSource('cloud');
        }
        setStatus('ready');
      })
      .catch(() => {
        if (cancelled) return;
        setRows(localReportRows());
        setSource('local');
        setStatus('ready');
      });
    return () => {
      cancelled = true;
    };
  }, [shareToken]);

  const totals = useMemo(() => {
    const sum = (key: keyof ReportRow) =>
      rows.reduce((acc, row) => acc + (typeof row[key] === 'number' ? (row[key] as number) : 0), 0);
    const avg = rows.length > 0 ? sum('avg_bpm') / rows.length : 0;
    return {
      nights: rows.length,
      apnea: sum('apnea_count'),
      osa: sum('osa_count'),
      cough: sum('cough_count'),
      wheeze: sum('wheeze_count'),
      avgBpm: Math.round(avg * 10) / 10,
    };
  }, [rows]);

  return (
    <div className="report">
      <header className="report-head">
        <div>
          <h1>Seven-night respiratory summary</h1>
          <p className="hint">
            Shared by an unguessable link. Scalar counts only: no audio, no waveform and no patient identifier on this
            page.
            {source === 'local' && ' Showing the seven-day copy stored on this device because the cloud relay is not configured.'}
          </p>
        </div>
        <button className="primary no-print" onClick={() => window.print()} disabled={rows.length === 0}>
          Print / save as PDF
        </button>
      </header>

      {status === 'loading' && <div className="card">Loading the last seven nights…</div>}
      {status === 'error' && (
        <div className="card">
          <p>
            This report link is unknown, expired, or the cloud relay is not configured on this deployment. Ask the
            bedside app for a fresh link.
          </p>
        </div>
      )}

      {status === 'ready' && rows.length === 0 && (
        <div className="card">
          <p>No nights have been saved for this link yet.</p>
        </div>
      )}

      {status === 'ready' && rows.length > 0 && (
        <>
          <section className="card">
            <div className="stat-grid">
              <div className="metric">
                <div className="k">Nights</div>
                <div className="v">{totals.nights}</div>
              </div>
              <div className="metric">
                <div className="k">Average breathing</div>
                <div className="v">{totals.avgBpm || '—'}<small>bpm</small></div>
              </div>
              <div className="metric">
                <div className="k">Apnea / OSA</div>
                <div className="v">{totals.apnea} / {totals.osa}</div>
              </div>
              <div className="metric">
                <div className="k">Cough / wheeze</div>
                <div className="v">{totals.cough} / {totals.wheeze}</div>
              </div>
            </div>
          </section>

          <section className="card">
            <div className="panel-title">
              <span>Night-by-night trend</span>
              <span>7-night window</span>
            </div>
            <TrendChart rows={rows} />
          </section>

          <section className="card">
            <div className="panel-title">
              <span>Nightly scalars</span>
              <span>{rows.length} rows</span>
            </div>
            <table className="report-table">
              <thead>
                <tr>
                  <th>Night</th>
                  <th>Duration</th>
                  <th>Min / avg / max bpm</th>
                  <th>Apnea</th>
                  <th>OSA</th>
                  <th>Cough</th>
                  <th>Wheeze</th>
                  <th>Bed exits</th>
                  <th>SQI</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.start_ts}>
                    <td>{fmtDate(row.start_ts)}</td>
                    <td>{fmtNight(row)}</td>
                    <td>
                      {row.min_bpm ?? '—'} / {row.avg_bpm ?? '—'} / {row.max_bpm ?? '—'}
                    </td>
                    <td>{row.apnea_count}</td>
                    <td>{row.osa_count}</td>
                    <td>{row.cough_count}</td>
                    <td>{row.wheeze_count}</td>
                    <td>{row.bed_exits}</td>
                    <td>{row.avg_sqi ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <p className="hint">
            BreathBud is a safety aid, not a diagnostic device. This summary is for a conversation with a clinician, not
            a diagnosis of sleep apnea.
          </p>
        </>
      )}
    </div>
  );
}
