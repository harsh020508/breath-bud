// One-page Morning Respiratory Summary, written as a PDF by hand. No server, no
// paid API, no jsPDF: Helvetica plus vector lines is all a printable page needs.

import type { OvernightSummary } from './session';

export interface ReportInput {
  summary: OvernightSummary;
  /** Displacement in mm, oldest to newest, about 30 s. */
  waveform: Float32Array;
  /** Respiration rate samples for the trend line. */
  bpmTrend: Float32Array;
  generatedAt?: Date;
  profile?: string;
  /** True when 2 s anomaly clips may be sent to the configured HeAR endpoint. */
  hearUploads?: boolean;
}

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN = 48;

class Pdf {
  private ops: string[] = [];

  text(x: number, y: number, size: number, text: string, opts: { gray?: number; bold?: boolean } = {}): void {
    const gray = (opts.gray ?? 0).toFixed(2);
    const font = opts.bold ? 'F2' : 'F1';
    this.ops.push(
      `BT /${font} ${size} Tf ${gray} g 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm (${escapeText(text)}) Tj ET`,
    );
  }

  line(x1: number, y1: number, x2: number, y2: number, width = 1, gray = 0): void {
    this.ops.push(
      `q ${gray.toFixed(2)} G ${width.toFixed(2)} w ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S Q`,
    );
  }

  polyline(points: Array<[number, number]>, width = 1, gray = 0): void {
    if (points.length < 2) return;
    const [x0, y0] = points[0];
    let path = `${x0.toFixed(2)} ${y0.toFixed(2)} m`;
    for (let i = 1; i < points.length; i++) {
      path += ` ${points[i][0].toFixed(2)} ${points[i][1].toFixed(2)} l`;
    }
    this.ops.push(`q ${gray.toFixed(2)} G ${width.toFixed(2)} w 1 J ${path} S Q`);
  }

  box(x: number, y: number, w: number, h: number, gray = 0.92): void {
    this.ops.push(`q ${gray.toFixed(2)} g ${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f Q`);
  }

  content(): string {
    return this.ops.join('\n');
  }
}

function escapeText(s: string): string {
  return s
    .replace(/[\u0080-\uffff]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function assemble(objects: string[]): Uint8Array {
  const parts: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [];
  let size = parts[0].length;

  objects.forEach((body, i) => {
    offsets.push(size);
    const chunk = `${i + 1} 0 obj\n${body}\nendobj\n`;
    parts.push(chunk);
    size += chunk.length;
  });

  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) xref += `${String(off).padStart(10, '0')} 00000 n \n`;
  const xrefStart = size;
  parts.push(xref);
  parts.push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);

  const text = parts.join('');
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

/** Map a series into a chart rectangle. */
export function chartPoints(
  values: ArrayLike<number>,
  x: number,
  y: number,
  w: number,
  h: number,
  opts: { min?: number; max?: number } = {},
): Array<[number, number]> {
  const n = values.length;
  if (n === 0) return [];
  let lo = opts.min ?? Number.POSITIVE_INFINITY;
  let hi = opts.max ?? Number.NEGATIVE_INFINITY;
  if (opts.min === undefined || opts.max === undefined) {
    for (let i = 0; i < n; i++) {
      const v = values[i];
      if (!Number.isFinite(v)) continue;
      if (opts.min === undefined) lo = Math.min(lo, v);
      if (opts.max === undefined) hi = Math.max(hi, v);
    }
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [];
  if (hi - lo < 1e-6) {
    hi = lo + 1;
  }
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    const px = x + (n === 1 ? w / 2 : (i / (n - 1)) * w);
    const py = y + ((v - lo) / (hi - lo)) * h;
    pts.push([px, Number.isFinite(py) ? py : y]);
  }
  return pts;
}

export function buildReportPdf(input: ReportInput): Uint8Array {
  const { summary, waveform, bpmTrend } = input;
  const now = input.generatedAt ?? new Date();
  const pdf = new Pdf();

  pdf.box(0, PAGE_H - 96, PAGE_W, 96, 0.96);
  pdf.text(MARGIN, PAGE_H - 46, 20, 'BreathBud', { bold: true });
  pdf.text(MARGIN, PAGE_H - 66, 11, 'Morning Respiratory Summary', { gray: 0.25 });
  pdf.text(MARGIN, PAGE_H - 82, 9, `Generated ${now.toLocaleString()}`, { gray: 0.45 });
  pdf.text(PAGE_W - MARGIN - 120, PAGE_H - 46, 9, input.profile ?? 'Adult profile', { gray: 0.35 });

  let y = PAGE_H - 130;
  pdf.text(MARGIN, y, 12, 'Session', { bold: true });
  y -= 18;
  const mins = summary.minutes;
  const hours = Math.floor(mins / 60);
  pdf.text(MARGIN, y, 10, `Duration ${hours} h ${Math.round(mins % 60)} min  ·  ${summary.samples} telemetry frames`);
  y -= 26;

  const stats: Array<[string, string]> = [
    ['Respiration min', `${summary.bpmMin.toFixed(1)} bpm`],
    ['Respiration average', `${summary.bpmAvg.toFixed(1)} bpm`],
    ['Respiration max', `${summary.bpmMax.toFixed(1)} bpm`],
    ['Apnea / escalation events', String(summary.apneaCount)],
    ['Suspected obstructive events', String(summary.osaCount)],
    ['Bed exits', String(summary.bedExits)],
    ['Cough events (acoustic)', String(summary.coughCount)],
    ['Wheeze episodes (verified)', String(summary.wheezeCount)],
    ['Average SQI', `${summary.avgSqi} / 100`],
  ];
  const colW = (PAGE_W - MARGIN * 2) / 2;
  stats.forEach(([label, value], i) => {
    const col = i % 2;
    const row = Math.floor(i / 2);
    const sx = MARGIN + col * colW;
    const sy = y - row * 30;
    pdf.text(sx, sy, 9, label, { gray: 0.45 });
    pdf.text(sx, sy - 14, 13, value, { bold: true });
  });
  y -= Math.ceil(stats.length / 2) * 30 + 18;

  // Respiration trend
  pdf.text(MARGIN, y, 11, 'Respiration rate trend', { bold: true });
  y -= 8;
  const chartH = 96;
  pdf.box(MARGIN, y - chartH, PAGE_W - MARGIN * 2, chartH, 0.97);
  const trend = chartPoints(bpmTrend, MARGIN + 4, y - chartH + 4, PAGE_W - MARGIN * 2 - 8, chartH - 8, {
    min: 0,
    max: Math.max(30, summary.bpmMax + 4),
  });
  pdf.polyline(trend, 1.2, 0.1);
  pdf.text(MARGIN + 4, y - chartH - 12, 8, `${summary.minutes} min  ·  0-${Math.max(30, Math.round(summary.bpmMax + 4))} bpm`, {
    gray: 0.5,
  });
  y -= chartH + 34;

  // 30 s waveform
  pdf.text(MARGIN, y, 11, 'Last 30 seconds of chest displacement', { bold: true });
  y -= 8;
  const waveH = 110;
  pdf.box(MARGIN, y - waveH, PAGE_W - MARGIN * 2, waveH, 0.97);
  pdf.line(MARGIN, y - waveH / 2, PAGE_W - MARGIN, y - waveH / 2, 0.4, 0.8);
  const wave = chartPoints(waveform, MARGIN + 4, y - waveH + 6, PAGE_W - MARGIN * 2 - 8, waveH - 12);
  pdf.polyline(wave, 0.9, 0.1);
  pdf.text(MARGIN + 4, y - waveH - 12, 8, 'millimetres, zero-centred', { gray: 0.5 });
  y -= waveH + 34;

  pdf.line(MARGIN, y, PAGE_W - MARGIN, y, 0.5, 0.8);
  y -= 16;
  pdf.text(MARGIN, y, 8, 'BreathBud is a safety aid, not a diagnostic device. It does not replace clinical monitoring.', {
    gray: 0.45,
  });
  pdf.text(
    MARGIN,
    y - 11,
    8,
    input.hearUploads
      ? 'Processing ran on this device. With consent, 2 s clips went to the HeAR endpoint.'
      : 'All signal processing ran on this device. No audio was recorded or uploaded.',
    { gray: 0.45 },
  );
  pdf.text(MARGIN, y - 22, 8, 'Passive bioacoustics (0-4 kHz): YAMNet in a worker, 0 bytes of audio saved.', { gray: 0.45 });

  const content = pdf.content();
  return assemble([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W.toFixed(2)} ${PAGE_H.toFixed(2)}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ]);
}

/** Trigger a download of the PDF. Browser only. */
export function downloadReport(bytes: Uint8Array, filename = 'breathbud-morning-summary.pdf'): void {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  const blob = new Blob([buffer], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
