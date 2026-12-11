export interface ProfileSettings {
  age: 0 | 1 | 2;
  whiteNoise: boolean;
  cpap: boolean;
  hearingAid: boolean;
  demo: boolean;
}

export const DEFAULT_SETTINGS: ProfileSettings = {
  age: 0,
  whiteNoise: false,
  cpap: false,
  hearingAid: false,
  demo: false,
};

export function profileLabel(s: ProfileSettings): string {
  const age = s.age === 0 ? 'Adult' : s.age === 1 ? 'Child' : 'Infant';
  const extras = [s.cpap ? 'CPAP' : '', s.hearingAid ? 'hearing aid' : '', s.whiteNoise ? 'white noise' : '']
    .filter(Boolean)
    .join(', ');
  return extras ? `${age} (${extras})` : age;
}
