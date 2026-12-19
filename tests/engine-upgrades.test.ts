import { describe, expect, it } from 'vitest';
import { DelayCompensatedMixer } from '../src/dsp/delay-mix';
import { AudioSceneEngine } from '../src/dsp/audio-scene';
import {
  PRESET_CONFIGS,
  cycleNextPreset,
  resolveActivePreset,
  type ExtensionState,
} from '../src/background/lifecycle';

const SR = 48000;

describe('Engine upgrades: DelayCompensatedMixer & Smart Presets', () => {
  it('maintains bit-exact bypass even with ultra musicStrength and voiceClarity enabled', () => {
    const mixer = new DelayCompensatedMixer(480, 4096);
    mixer.setSampleRate(SR);
    mixer.setMusicStrength('ultra');
    mixer.setVoiceClarity(true);
    mixer.setBypass(true);
    mixer.setWetMix(1.0);

    const n = 480;
    const dryL = new Float32Array(n);
    const dryR = new Float32Array(n);
    const wetL = new Float32Array(n);
    const wetR = new Float32Array(n);
    const outL = new Float32Array(n);
    const outR = new Float32Array(n);

    for (let i = 0; i < n; i++) {
      dryL[i] = 0.25 * Math.sin((2 * Math.PI * 440 * i) / SR);
      dryR[i] = -0.25 * Math.sin((2 * Math.PI * 440 * i) / SR);
      wetL[i] = 0.01;
      wetR[i] = 0.01;
    }

    // Prime delay line
    mixer.processBlock(dryL, dryR, wetL, wetR, outL, outR);
    mixer.processBlock(dryL, dryR, wetL, wetR, outL, outR);

    for (let i = 0; i < n; i++) {
      expect(outL[i]).toBe(dryL[i]);
      expect(outR[i]).toBe(dryR[i]);
    }
  });

  it('applies speech-safe music ducking, 75 Hz rumble HPF, Voice Clarity EQ, and reports musicReductionDb', () => {
    const scene = new AudioSceneEngine(SR);
    scene.setEnabled(true);
    const mixer = new DelayCompensatedMixer(0, 2048);
    mixer.setSampleRate(SR);
    mixer.setAudioScene(scene);
    mixer.setMusicStrength('ultra');
    mixer.setVoiceClarity(true);
    mixer.setBypass(false);
    mixer.setWetMix(1.0);

    const hop = 480;
    const dryL = new Float32Array(hop);
    const dryR = new Float32Array(hop);
    const wetL = new Float32Array(hop);
    const wetR = new Float32Array(hop);
    const outL = new Float32Array(hop);
    const outR = new Float32Array(hop);

    // Feed 1.5s of harmonic music in dry and 20x quieter residual in wet
    let outEnergy = 0;
    let wetEnergy = 0;
    for (let b = 0; b < 150; b++) {
      for (let i = 0; i < hop; i++) {
        const t = (b * hop + i) / SR;
        const m =
          0.3 * Math.sin(2 * Math.PI * 50 * t) + // sub-75 Hz rumble
          0.25 * Math.sin(2 * Math.PI * 220 * t) +
          0.2 * Math.sin(2 * Math.PI * 440 * t);
        dryL[i] = m;
        dryR[i] = m;
        wetL[i] = m * 0.08;
        wetR[i] = m * 0.08;
      }
      mixer.processBlock(dryL, dryR, wetL, wetR, outL, outR);
      if (b > 100) {
        for (let i = 0; i < hop; i++) {
          wetEnergy += wetL[i] * wetL[i];
          outEnergy += outL[i] * outL[i];
        }
      }
    }

    // Ultra ducking + 75 Hz HPF further attenuates residual music below wet
    expect(outEnergy).toBeLessThan(wetEnergy);
    expect(mixer.getMusicReductionDb()).toBeGreaterThan(10);
  });

  it('resolves and cycles all 4 Smart Presets cleanly', () => {
    const baseState = {
      wetMix: 1.0,
      smartScenes: true,
      musicStrength: 'balanced',
      sfxMode: 'standard',
      voiceClarity: false,
    } as ExtensionState;

    expect(resolveActivePreset(baseState)).toBe('auto');
    expect(cycleNextPreset('auto')).toBe('cinema_sfx');
    expect(cycleNextPreset('cinema_sfx')).toBe('strong');
    expect(cycleNextPreset('strong')).toBe('gentle');
    expect(cycleNextPreset('gentle')).toBe('auto');

    const cinema = { ...baseState, ...PRESET_CONFIGS.cinema_sfx };
    expect(resolveActivePreset(cinema)).toBe('cinema_sfx');
    expect(cinema.voiceClarity).toBe(true);
    expect(cinema.wetMix).toBe(1.0);
    expect(cinema.sfxMode).toBe('extended');

    const strong = { ...baseState, ...PRESET_CONFIGS.strong };
    expect(resolveActivePreset(strong)).toBe('strong');
    expect(strong.smartScenes).toBe(false);
    expect(strong.musicStrength).toBe('ultra');

    const gentle = { ...baseState, ...PRESET_CONFIGS.gentle };
    expect(resolveActivePreset(gentle)).toBe('gentle');
    expect(gentle.wetMix).toBeCloseTo(0.85, 2);
    expect(gentle.sfxMode).toBe('standard');
  });
});
