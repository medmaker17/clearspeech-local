import { describe, expect, it } from 'vitest';
import { SfxArbiter } from '../src/dsp/sfx-arbiter';

const SR = 48000;

describe('SfxArbiter (Dual-Engine Cross-Check)', () => {
  it('suppresses steady harmonic music beds (music_wins)', () => {
    const arbiter = new SfxArbiter(SR);
    // 1.2 s of steady 220Hz + 440Hz harmonic music removed by neural model (wet = 0)
    const total = Math.round(SR * 1.2);
    for (let i = 0; i < total; i++) {
      const t = i / SR;
      const music =
        0.15 * Math.sin(2 * Math.PI * 220 * t) +
        0.10 * Math.sin(2 * Math.PI * 440 * t) +
        0.06 * Math.sin(2 * Math.PI * 660 * t);
      arbiter.stepSample(music, music, 0, 0);
    }
    expect(arbiter.getMusicActivity()).toBeGreaterThan(0.5);
    expect(arbiter.getVerdict()).toBe('music_wins');
    expect(arbiter.getRestore()).toBeLessThan(0.1);
  });

  it('issues sfx_veto_restore on broadband/impulsive SFX when musicBed is low', () => {
    const arbiter = new SfxArbiter(SR);
    // Deterministic PRNG white-noise burst (broadband clap / impact) removed by model
    let seed = 0x12345678;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return (seed / 0xffffffff) * 2 - 1;
    };
    const total = Math.round(SR * 0.25); // 250 ms
    for (let i = 0; i < total; i++) {
      const s = 0.25 * nextRand();
      arbiter.stepSample(s, s, 0, 0);
    }
    expect(arbiter.getVerdict()).toBe('sfx_veto_restore');
    expect(arbiter.getRestore()).toBeGreaterThan(0.8);
    expect(arbiter.getSfxProtectedCount()).toBeGreaterThanOrEqual(1);
  });

  it('resets state cleanly', () => {
    const arbiter = new SfxArbiter(SR);
    for (let i = 0; i < 4800; i++) {
      const s = 0.2 * Math.sin((2 * Math.PI * 330 * i) / SR);
      arbiter.stepSample(s, s, 0, 0);
    }
    arbiter.reset();
    expect(arbiter.getVerdict()).toBe('music_wins');
    expect(arbiter.getRestore()).toBe(0);
    expect(arbiter.getMusicActivity()).toBe(0);
    expect(arbiter.getSfxProtectedCount()).toBe(0);
  });
});
