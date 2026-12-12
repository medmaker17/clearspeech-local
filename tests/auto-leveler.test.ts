import { describe, expect, it } from 'vitest';
import { AutoLeveler } from '../src/dsp/auto-leveler';
import { DelayCompensatedMixer } from '../src/dsp/delay-mix';

describe('AutoLeveler', () => {
  it('bypasses completely when gEff === 0.0 (bit-exact passthrough)', () => {
    const mixer = new DelayCompensatedMixer(0, 1024);
    const leveler = new AutoLeveler(48000);
    mixer.setAutoLeveler(leveler);
    mixer.setBypass(true);
    mixer.reset();

    const n = 256;
    const inL = new Float32Array(n);
    const inR = new Float32Array(n);
    const wetL = new Float32Array(n);
    const wetR = new Float32Array(n);
    const outL = new Float32Array(n);
    const outR = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      inL[i] = 0.03 * Math.sin(i * 0.1);
      inR[i] = 0.03 * Math.cos(i * 0.1);
    }
    mixer.processBlock(inL, inR, wetL, wetR, outL, outR);
    for (let i = 0; i < n; i++) {
      expect(outL[i]).toBe(inL[i]);
      expect(outR[i]).toBe(inR[i]);
    }
    expect(leveler.getGain()).toBe(1.0);
  });

  it('clamps gain within [0.75, 1.50] and respects <= 3 dB/s slew rate', () => {
    const sr = 48000;
    const leveler = new AutoLeveler(sr);
    // Quiet active speech (~0.025 RMS) -> gain should rise toward 1.50 slowly
    let prevGain = leveler.getGain();
    const maxStepRatio = Math.pow(10, 3.0 / (20.0 * sr)) + 1e-9;
    for (let i = 0; i < sr; i++) {
      const s = 0.035 * Math.sin((2 * Math.PI * 180 * i) / sr);
      const g = leveler.stepSampleGain(s, s, 1.0);
      expect(g / prevGain).toBeLessThanOrEqual(maxStepRatio);
      expect(g).toBeGreaterThanOrEqual(0.75);
      expect(g).toBeLessThanOrEqual(1.50);
      prevGain = g;
    }
    expect(leveler.getGain()).toBeGreaterThan(1.1);
    expect(leveler.getGain()).toBeLessThanOrEqual(1.50);
  });
});
