export const preferenceSignals = ['support', 'conflict', 'explicit', 'clear'] as const;
export type PreferenceSignal = typeof preferenceSignals[number];
export type Preference = {
  status: 'candidate' | 'stable' | 'disputed' | 'explicit' | 'stale';
  last_evidence_at: string;
  support: number;
  conflicts: number;
};

export function confirmedPreference(value?: Preference) {
  return value?.status === 'explicit' || value?.status === 'stable';
}
