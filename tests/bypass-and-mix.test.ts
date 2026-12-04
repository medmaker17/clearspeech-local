import { describe, expect, it } from 'vitest';
import { DelayCompensatedMixer, safetyPeakLimit } from '../src/dsp/delay-mix';

describe('DelayCompensatedMixer & Instant Bypass', () => {
  it('restores exact unmodified delayed original audio immediately upon bypass without timeline jump', () => {
    const delay = 256;
    const mixer = new DelayCompensatedMixer(delay, 4096);
    const n = 512;
    const inL = new Float32Array(n);
    const inR = new Float32Array(n);
    const wetL = new Float32Array(n); // Zeroed wet (simulates suppressed music)
    const wetR = new Float32Array(n);
    const outL = new Float32Array(n);
    const outR = new Float32Array(n);

    for (let i = 0; i < n; i++) {
      inL[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5;
      inR[i] = Math.cos((2 * Math.PI * 660 * i) / 48000) * 0.4;
    }

    // Run 1st block active (wet=0)
    mixer.setBypass(false);
    mixer.processBlock(inL, inR, wetL, wetR, outL, outR);
    expect(mixer.getDelaySamples()).toBe(delay);
    expect(mixer.getMeasuredLatencyMs(48000)).toBeCloseTo((256 / 48000) * 1000, 5);

    // Engage Instant Bypass on 2nd block
    const in2L = new Float32Array(n);
    const in2R = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      in2L[i] = Math.sin((2 * Math.PI * 440 * (i + n)) / 48000) * 0.5;
      in2R[i] = Math.cos((2 * Math.PI * 660 * (i + n)) / 48000) * 0.4;
    }

    const metrics = { sumInSq: 0, sumOutSq: 0, sumDiffSq: 0, sampleCount: 0 };
    mixer.setBypass(true);
    mixer.processBlock(in2L, in2R, wetL, wetR, outL, outR, metrics);

    // After 64-sample anti-click crossfade, output must be bit-exact to delayed original
    // At index i >= 64 of block 2 (sample n + i), delayed by `delay=256`, the sample is `n + i - 256`
    let maxDiff = 0;
    for (let i = 64; i < n; i++) {
      const srcIdx = n + i - delay;
      const expectedL = srcIdx < n ? inL[srcIdx] : in2L[srcIdx - n];
      const expectedR = srcIdx < n ? inR[srcIdx] : in2R[srcIdx - n];
      maxDiff = Math.max(maxDiff, Math.abs(outL[i] - expectedL), Math.abs(outR[i] - expectedR));
    }
    expect(maxDiff).toBe(0);
    expect(metrics.sampleCount).toBe(n);
    expect(Math.sqrt(metrics.sumOutSq / metrics.sampleCount)).toBeGreaterThan(0.2);

    // Steady-state bypass block has zero diffRms
    const steadyMetrics = { sumInSq: 0, sumOutSq: 0, sumDiffSq: 0, sampleCount: 0 };
    mixer.processBlock(in2L, in2R, wetL, wetR, outL, outR, steadyMetrics);
    expect(Math.sqrt(steadyMetrics.sumDiffSq / steadyMetrics.sampleCount)).toBe(0);
    // Delay compensation line MUST remain preserved!
    expect(mixer.getDelaySamples()).toBe(delay);
  });

  it('blends Dry/Wet at 50% with zero comb-filtering when wet matches delayed dry', () => {
    const delay = 128;
    const mixer = new DelayCompensatedMixer(delay, 2048);
    mixer.setWetMix(0.5);

    const n = 256;
    const inL = new Float32Array(n);
    const inR = new Float32Array(n);
    const wetL = new Float32Array(n);
    const wetR = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      inL[i] = Math.sin((2 * Math.PI * 1000 * i) / 48000) * 0.5;
      inR[i] = inL[i];
      if (i >= delay) {
        wetL[i] = inL[i - delay];
        wetR[i] = inR[i - delay];
      }
    }
    const outL = new Float32Array(n);
    const outR = new Float32Array(n);
    mixer.processBlock(inL, inR, wetL, wetR, outL, outR);

    let maxErr = 0;
    for (let i = delay; i < n; i++) {
      maxErr = Math.max(maxErr, Math.abs(outL[i] - inL[i - delay]));
    }
    expect(maxErr).toBeLessThan(1e-6);
  });

  it('keeps limiter strictly transparent below 0.98 and caps peaks above 1.0', () => {
    expect(safetyPeakLimit(0.5)).toBe(0.5);
    expect(safetyPeakLimit(-0.97)).toBe(-0.97);
    expect(safetyPeakLimit(1.5)).toBeLessThan(1.0);
    expect(safetyPeakLimit(-1.5)).toBeGreaterThan(-1.0);
  });
});
