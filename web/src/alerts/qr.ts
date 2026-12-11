// Client-side QR rendering. `qrcode` draws into a canvas locally; no image ever
// leaves the device and no QR service is called.

import QRCode from 'qrcode';

export async function qrDataUrl(text: string, size = 220): Promise<string | null> {
  try {
    return await QRCode.toDataURL(text, {
      width: size,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#0b0b0d', light: '#ffffff' },
    });
  } catch {
    return null;
  }
}

export async function qrSvg(text: string): Promise<string | null> {
  try {
    return await QRCode.toString(text, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  } catch {
    return null;
  }
}
