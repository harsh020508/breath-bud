import { STATE_LABEL, isWeakSignal, sqiTone, type Telemetry } from '../wasm/abi';

interface Props {
  telemetry: Telemetry | null;
  clock: string;
  status: string;
  demo: boolean;
  placementWarning: boolean;
  acknowledged: boolean;
  onOkay: () => void;
  onDashboard: () => void;
  onReport: () => void;
}

export function NightClock({
  telemetry,
  clock,
  status,
  demo,
  placementWarning,
  acknowledged,
  onOkay,
  onDashboard,
  onReport,
}: Props) {
  const tone = telemetry ? sqiTone(telemetry.sqi) : 'bad';
  const state = telemetry?.state ?? 'CALIBRATING';
  const weak = telemetry !== null && isWeakSignal(telemetry);
  const bpm = telemetry && telemetry.bpm > 0 ? telemetry.bpm.toFixed(0) : '--';

  return (
    <div className="clock-screen">
      <div className="clock-top">
        <div className="left">
          <span className={`sqi-dot ${tone}`} />
          <span>{STATE_LABEL[state]}</span>
        </div>
        {demo ? <span className="badge demo">Demo timing</span> : <span>SQI {telemetry?.sqi ?? 0}</span>}
      </div>

      <div className="clock-middle">
        <div className="clock-time">{clock}</div>
        <div className="clock-bpm">
          {weak ? (
            <span className="num">Weak signal</span>
          ) : (
            <>
              <span className="num">{bpm}</span>
              <span className="unit">bpm</span>
            </>
          )}
        </div>
        <div className="clock-sub">
          {telemetry?.locked ? `${telemetry.lockedRangeCm.toFixed(0)} cm · chest locked` : 'acquiring chest'}
          {telemetry && telemetry.apneaS > 3 ? ` · ${telemetry.apneaS.toFixed(0)} s quiet` : ''}
        </div>
        {placementWarning && (
          <div className="warning">Target locked under 25 cm. Move the phone to 40-100 cm for pacemaker/ICD safety.</div>
        )}
        <div className="clock-status">{status}</div>
      </div>

      <button className={acknowledged ? 'okay-button done' : 'okay-button'} onClick={onOkay}>
        {acknowledged ? "Okay, I'm here" : "I'm Okay / Pause"}
      </button>

      <div className="clock-footer">
        <button onClick={onDashboard}>Dashboard</button>
        <button onClick={onReport}>Report</button>
      </div>
    </div>
  );
}
