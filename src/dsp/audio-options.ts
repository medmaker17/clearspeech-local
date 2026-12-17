export type MusicStrength = 'off' | 'gentle' | 'balanced' | 'ultra';

export interface MusicPostFilterParams {
  pfStrength: number;
  pfThresh: number;
  pfFloor: number;
  pfHiBoost: number;
}

export function getMusicPostFilterParams(strength: MusicStrength): MusicPostFilterParams {
  switch (strength) {
    case 'off':
      return { pfStrength: 0.0, pfThresh: 0.68, pfFloor: 1.0, pfHiBoost: 1.0 };
    case 'gentle':
      return { pfStrength: 0.45, pfThresh: 0.60, pfFloor: 0.10, pfHiBoost: 1.10 };
    case 'balanced':
      return { pfStrength: 1.10, pfThresh: 0.68, pfFloor: 0.035, pfHiBoost: 1.30 };
    case 'ultra':
      return { pfStrength: 1.70, pfThresh: 0.72, pfFloor: 0.015, pfHiBoost: 1.45 };
  }
}
