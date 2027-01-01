// Legacy site and global overrides are deliberately never applied to a new graph.
export const AUTO_AUDIO = {
  wetMix: 1,
  smartScenes: true,
  musicStrength: 'balanced',
  sfxMode: 'standard',
  voiceClarity: false,
} as const;

export type MusicStrength = 'off' | 'gentle' | 'balanced' | 'ultra';

export function isEnhancedAutoModel(modelId: string | undefined): boolean {
  return modelId === 'dpdfnet_hr' || modelId === 'dpdfnet8_hr';
}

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
