// The 30-second waveform PNG inside the Tier 3 packet (PRD 9.2). Drawn on an
// offscreen canvas at the moment of escalation, then freed with the packet.

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export function drawWaveformPng(
  ctx: Ctx2D,
  samples: Float32Array,
  width: number,
  height: number,
  seconds: number,
): void {
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, width, height);

  ctx.strokeStyle = 'rgba(255,255,255,0.12)';
  ctx.lineWidth = 1;
  for (let i = 1; i < 6; i++) {
    const y = (height / 6) * i;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }
  for (let i = 1; i < 6; i++) {
    const x = (width / 6) * i;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.stroke();
  }

  const mid = height / 2;
  ctx.strokeStyle = 'rgba(255,255,255,0.28)';
  ctx.beginPath();
  ctx.moveTo(0, mid);
  ctx.lineTo(width, mid);
  ctx.stroke();

  if (samples.length < 2) {
    ctx.fillStyle = '#f87171';
    ctx.font = 'bold 26px system-ui, sans-serif';
    ctx.fillText('no displacement data', 24, mid - 12);
    return;
  }

  let peak = 0.5;
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
  const scale = (height * 0.42) / peak;

  ctx.strokeStyle = '#4ade80';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  for (let i = 0; i < samples.length; i++) {
    const x = (i / (samples.length - 1)) * width;
    const y = mid - samples[i] * scale;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();

  ctx.fillStyle = '#f87171';
  ctx.font = 'bold 22px system-ui, sans-serif';
  ctx.fillText(`last ${Math.round(seconds)} s · chest displacement (mm)`, 20, 34);
}

/** Render `samples` to a PNG blob. Returns null when the canvas is unavailable. */
export async function renderWaveformPng(
  samples: Float32Array,
  seconds = 30,
  width = 900,
  height = 300,
): Promise<Blob | null> {
  try {
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      drawWaveformPng(ctx, samples, width, height, seconds);
      return await canvas.convertToBlob({ type: 'image/png' });
    }
    if (typeof document === 'undefined') return null;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    drawWaveformPng(ctx, samples, width, height, seconds);
    return await new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), 'image/png'));
  } catch {
    return null;
  }
}
