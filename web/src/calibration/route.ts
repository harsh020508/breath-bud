// Audio-route guard (PRD 5.2 step 1). Bluetooth earbuds and wired headphones
// break the acoustic loopback, so the wizard stops before it measures.

export interface DeviceInfoLike {
  kind: string;
  label: string;
}

export interface RouteReport {
  ok: boolean;
  /** Which device looks like the active output, for the UI. */
  label: string;
  reason: string;
}

const HEADSET_PATTERN =
  /(airpods|bluetooth|\bbuds\b|\bbeats\b|headphone|headset|\bjabra\b|\bbose\b|soundcore|galaxy buds|freebuds|wh-\d|wf-\d)/i;

/**
 * Best effort: force this AudioContext output to the default speaker where the
 * browser supports setSinkId (Chromium). Returns true when the call succeeded.
 * Browsers that do not expose the method return false; the label guard still
 * warns the user about connected headsets.
 */
export async function forceSpeakerSink(ctx: AudioContext): Promise<boolean> {
  const target = ctx as unknown as {
    setSinkId?: (id: string | { type: 'none' }) => Promise<void>;
  };
  if (typeof target.setSinkId !== 'function') return false;
  try {
    await target.setSinkId('default');
    return true;
  } catch {
    return false;
  }
}

export function checkRoute(devices: DeviceInfoLike[]): RouteReport {
  const outputs = devices.filter((d) => d.kind === 'audiooutput');
  const inputs = devices.filter((d) => d.kind === 'audioinput');
  const all = [...outputs, ...inputs];

  const badOutput = outputs.find((d) => HEADSET_PATTERN.test(d.label));
  if (badOutput) {
    return {
      ok: false,
      label: badOutput.label,
      reason: `A headset or Bluetooth device is connected ("${badOutput.label}"). Browsers do not tell us which output is active, so disconnect it before you calibrate.`,
    };
  }
  if (all.length > 0 && all.every((d) => d.label === '')) {
    return { ok: true, label: 'Phone speaker (label hidden)', reason: 'Device names are hidden by the browser. Continue.' };
  }
  const badInput = inputs.find((d) => HEADSET_PATTERN.test(d.label));
  if (badInput) {
    return {
      ok: false,
      label: badInput.label,
      reason: `A headset microphone is connected ("${badInput.label}"). Use the phone's own microphone.`,
    };
  }
  return { ok: true, label: outputs[0]?.label || 'Default speaker', reason: 'Phone speaker and microphone.' };
}
