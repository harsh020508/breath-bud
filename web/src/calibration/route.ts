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

export function checkRoute(devices: DeviceInfoLike[]): RouteReport {
  const outputs = devices.filter((d) => d.kind === 'audiooutput');
  const inputs = devices.filter((d) => d.kind === 'audioinput');
  const all = [...outputs, ...inputs];

  const badOutput = outputs.find((d) => HEADSET_PATTERN.test(d.label));
  if (badOutput) {
    return {
      ok: false,
      label: badOutput.label,
      reason: `"${badOutput.label}" is routing audio away from the phone speaker. Disconnect it, then calibrate again.`,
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
      reason: `"${badInput.label}" is the active microphone. Use the phone's own microphone.`,
    };
  }
  return { ok: true, label: outputs[0]?.label || 'Default speaker', reason: 'Phone speaker and microphone.' };
}
