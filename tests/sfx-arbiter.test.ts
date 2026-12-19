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

  it('preserves sustained long SFX (6s rain, 6s wind, 4.5s thunder) in extended mode', () => {
    let seed = 123456789;
    const rand = () => {
      seed = (1664525 * seed + 1013904223) >>> 0;
      return seed / 4294967296 - 0.5;
    };

    // 6s pink-ish rain
    const rainArb = new SfxArbiter(SR);
    rainArb.setMode('extended');
    let b0 = 0;
    let sumRestore = 0;
    let samples = 0;
    for (let i = 0; i < SR * 6; i++) {
      b0 = 0.85 * b0 + 0.15 * rand() * 0.4;
      const wet = 0.08 * b0;
      rainArb.stepSample(b0, b0, wet, wet);
      if (i > SR) {
        sumRestore += rainArb.getRestore();
        samples++;
      }
    }
    expect(rainArb.isSustainedSfx()).toBe(true);
    expect(sumRestore / samples).toBeGreaterThan(0.5);

    // 6s wind (low-pass swept broadband)
    const windArb = new SfxArbiter(SR);
    windArb.setMode('extended');
    let w0 = 0;
    let wSum = 0;
    let wCount = 0;
    for (let i = 0; i < SR * 6; i++) {
      w0 = 0.94 * w0 + 0.06 * rand() * 0.6;
      windArb.stepSample(w0, w0, w0 * 0.1, w0 * 0.1);
      if (i > SR) {
        wSum += windArb.getRestore();
        wCount++;
      }
    }
    expect(wSum / wCount).toBeGreaterThan(0.45);

    // 4.5s thunder decay
    const thunderArb = new SfxArbiter(SR);
    thunderArb.setMode('extended');
    let t0 = 0;
    let tailRestore = 0;
    let tailCount = 0;
    for (let i = 0; i < Math.floor(SR * 4.5); i++) {
      const env = Math.exp(-i / (SR * 1.4));
      t0 = 0.92 * t0 + 0.08 * rand() * 0.8 * env;
      thunderArb.stepSample(t0, t0, t0 * 0.08, t0 * 0.08);
      if (i > SR * 2) {
        tailRestore += thunderArb.getRestore();
        tailCount++;
      }
    }
    expect(tailRestore / tailCount).toBeGreaterThan(0.4);
  });

  it('recovers long wind after music -> silence -> wind and respects off mode & harmonic music', () => {
    let seed = 987654321;
    const rand = () => {
      seed = (1664525 * seed + 1013904223) >>> 0;
      return seed / 4294967296 - 0.5;
    };

    // Music (2s) -> Silence (0.5s) -> Wind (2s)
    const arb = new SfxArbiter(SR);
    arb.setMode('extended');
    for (let i = 0; i < SR * 2; i++) {
      const m =
        0.18 * Math.sin((2 * Math.PI * 220 * i) / SR) +
        0.12 * Math.sin((2 * Math.PI * 440 * i) / SR);
      arb.stepSample(m, m, m * 0.05, m * 0.05);
    }
    for (let i = 0; i < SR * 0.5; i++) {
      arb.stepSample(0, 0, 0, 0);
    }
    let w0 = 0;
    let windRestore = 0;
    for (let i = 0; i < SR * 2; i++) {
      w0 = 0.9 * w0 + 0.1 * rand() * 0.5;
      arb.stepSample(w0, w0, w0 * 0.08, w0 * 0.08);
      if (i > SR * 0.5) windRestore += arb.getRestore();
    }
    expect(windRestore / (SR * 1.5)).toBeGreaterThan(0.4);

    // Off mode disables SFX rescue completely
    const offArb = new SfxArbiter(SR);
    offArb.setMode('off');
    for (let i = 0; i < SR; i++) {
      const s = 0.25 * rand();
      offArb.stepSample(s, s, 0, 0);
      expect(offArb.getRestore()).toBe(0);
    }
    expect(offArb.getSfxProtectedCount()).toBe(0);

    // 0 false triggers on steady harmonic music (with 30ms fade-in)
    const musArb = new SfxArbiter(SR);
    musArb.setMode('extended');
    const fadeLen = Math.floor(SR * 0.03);
    let after1s = 0;
    for (let i = 0; i < SR * 2; i++) {
      const env = i < fadeLen ? i / fadeLen : 1.0;
      const m =
        env *
        (0.16 * Math.sin((2 * Math.PI * 261.63 * i) / SR) +
          0.12 * Math.sin((2 * Math.PI * 329.63 * i) / SR) +
          0.1 * Math.sin((2 * Math.PI * 392.0 * i) / SR));
      musArb.stepSample(m, m, m * 0.05, m * 0.05);
      if (i === SR) after1s = musArb.getSfxProtectedCount();
    }
    expect(musArb.getSfxProtectedCount()).toBeLessThanOrEqual(1);
    expect(musArb.getSfxProtectedCount()).toBe(after1s);
    expect(musArb.getVerdict()).toBe('music_wins');
    expect(musArb.getRestore()).toBe(0);
  });

  it('does not false-trigger on rhythmic pop/lo-fi beats or 808 trap music in standard or extended mode', () => {
    const makeRand = (seed0: number) => {
      let s = seed0 >>> 0;
      return () => {
        s = (1664525 * s + 1013904223) >>> 0;
        return (s / 4294967296) * 2 - 1;
      };
    };

    const total = SR * 4;
    const beat = Math.round(SR * 0.6); // 100 BPM
    const buildTrack = (kind: 'pop' | 'trap'): Float32Array => {
      const rand = makeRand(kind === 'pop' ? 77 : 99);
      const out = new Float32Array(total);
      let lp = 0;
      const prog: ReadonlyArray<readonly [number, number, number]> = [
        [220, 261.63, 329.63],
        [174.61, 220, 261.63],
        [130.81, 196, 261.63],
        [196, 246.94, 293.66],
      ];
      for (let i = 0; i < total; i++) {
        const bi = Math.floor(i / beat);
        const pos = i % beat;
        const tt = pos / SR;
        const t = i / SR;
        let x = 0;
        if (kind === 'pop') {
          const fs = prog[Math.floor(bi / 2) % 4];
          const env = Math.min(1, tt / 0.02) * Math.exp(-tt * 1.2);
          for (const f of fs) {
            x +=
              0.06 *
              (Math.sin(2 * Math.PI * f * t) +
                0.4 * Math.sin(4 * Math.PI * f * t) +
                0.2 * Math.sin(6 * Math.PI * f * t)) *
              env;
          }
        } else {
          // 808 sub-bass pad
          x += 0.16 * Math.sin(2 * Math.PI * 65 * tt) * Math.exp(-tt * 2.5);
          lp = 0.85 * lp + 0.15 * rand();
          x += 0.04 * lp;
        }
        // Kick + snare + 8th hi-hat
        if (pos < 4800) {
          const fk = 55 + 95 * Math.exp(-tt * 35);
          x += 0.22 * Math.sin(2 * Math.PI * fk * tt) * Math.exp(-tt * 12);
          if (bi % 2 === 1) {
            x += 0.18 * rand() * Math.exp(-tt * 18);
          }
        }
        const half = pos % Math.floor(beat / 2);
        if (half < 1600) {
          x += 0.07 * rand() * Math.exp((-half / SR) * 45);
        }
        out[i] = Math.max(-0.95, Math.min(0.95, x));
      }
      return out;
    };

    for (const kind of ['pop', 'trap'] as const) {
      const sig = buildTrack(kind);
      for (const mode of ['standard', 'extended'] as const) {
        const arb = new SfxArbiter(SR);
        arb.setMode(mode);
        let sumRestore = 0;
        let count = 0;
        for (let i = 0; i < sig.length; i++) {
          const s = sig[i];
          arb.stepSample(s, s, s * 0.05, s * 0.05);
          if (i >= SR * 2) {
            sumRestore += arb.getRestore();
            count += 1;
          }
        }
        expect(sumRestore / count).toBeLessThan(0.05);
      }
    }
  });
});
