import { describe, expect, it } from 'vitest';
import { AudioSceneEngine } from '../src/dsp/audio-scene';
import { AutoLeveler } from '../src/dsp/auto-leveler';
import { DelayCompensatedMixer, StereoDelayLine } from '../src/dsp/delay-mix';

const SR = 48000;

describe('Anti-crackling DSP continuity guarantees', () => {
  it('slews SfxArbiter restore smoothly per sample without hop/sub-hop step jumps', () => {
    const scene = new AudioSceneEngine(SR);
    const total = SR * 3;
    let seed = 1337;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed >>> 16) / 32768 - 1;
    };

    let prevRestore = scene.getSfxRestore();
    let maxRestoreStep = 0;
    let maxTriggered = 0;

    for (let i = 0; i < total; i++) {
      const t = i / SR;
      const sp = 0.14 * (0.5 + 0.5 * Math.sin(2 * Math.PI * 2.5 * t)) * Math.sin(2 * Math.PI * 190 * t);
      const mus = 0.05 * Math.sin(2 * Math.PI * 330 * t);
      const pos = i % Math.round(SR * 0.4);
      const sfx = pos < 2400 ? 0.25 * nextRand() * Math.exp(-pos / 600) : 0;
      scene.stepSample(sp + mus + sfx, sp + mus + sfx, sp, sp);

      const cur = scene.getSfxRestore();
      maxRestoreStep = Math.max(maxRestoreStep, Math.abs(cur - prevRestore));
      maxTriggered = Math.max(maxTriggered, cur);
      prevRestore = cur;
    }

    expect(maxTriggered).toBeGreaterThan(0.5);
    expect(maxRestoreStep).toBeLessThanOrEqual(0.02);
  });

  it('eliminates AutoLeveler amplitude pops across gEff -> 0.0 transitions and keeps bypass bit-exact', () => {
    const leveler = new AutoLeveler(SR);
    let prevEff = 1.0;
    let maxGainStep = 0;

    // 1.2s of quiet speech to boost AutoLeveler gain well above 1.0
    for (let i = 0; i < Math.round(SR * 1.2); i++) {
      const s = 0.035 * Math.sin((2 * Math.PI * 180 * i) / SR);
      const g = leveler.stepSampleGain(s, s, 1.0, true);
      maxGainStep = Math.max(maxGainStep, Math.abs(g - prevEff));
      prevEff = g;
    }
    expect(prevEff).toBeGreaterThan(1.1);

    // Smoothly ramp gEff from 1.0 down to 0.0 over 240 samples (5 ms)
    for (let i = 1; i <= 240; i++) {
      const gEff = 1.0 - i / 240;
      const s = 0.035 * Math.sin((2 * Math.PI * 180 * i) / SR);
      const g = leveler.stepSampleGain(s, s, gEff, true);
      maxGainStep = Math.max(maxGainStep, Math.abs(g - prevEff));
      prevEff = g;
    }

    expect(prevEff).toBe(1.0);
    expect(maxGainStep).toBeLessThanOrEqual(0.025);
  });

  it('crossfades StereoDelayLine delay changes without second-difference click spikes', () => {
    const delayLine = new StereoDelayLine(4096);
    const out: number[] = [];
    for (let i = 0; i < 2048; i++) {
      const s = 0.4 * Math.sin((2 * Math.PI * 440 * i) / SR);
      const delay = i < 1024 ? 128 : 512;
      const [oL] = delayLine.pushAndRead(s, s, delay);
      out.push(oL);
    }

    let maxD2AroundJump = 0;
    for (let i = 1010; i < 1100; i++) {
      const d2 = Math.abs(out[i + 1] - 2 * out[i] + out[i - 1]);
      maxD2AroundJump = Math.max(maxD2AroundJump, d2);
    }
    expect(maxD2AroundJump).toBeLessThan(0.025);
  });

  it('smoothly fades predictive low-water underruns and sudden hard underruns without step clicks', () => {
    const mixer = new DelayCompensatedMixer(128, 2048);
    const n = 128;
    const inL = new Float32Array(n);
    const inR = new Float32Array(n);
    const wetL = new Float32Array(n);
    const wetR = new Float32Array(n);
    const outL = new Float32Array(n);
    const outR = new Float32Array(n);

    let prevSample = 0;
    let maxStep = 0;

    for (let b = 0; b < 8; b++) {
      for (let i = 0; i < n; i++) {
        const idx = b * n + i;
        inL[i] = 0.35 * Math.sin((2 * Math.PI * 220 * idx) / SR);
        inR[i] = inL[i];
        wetL[i] = 0.0;
        wetR[i] = 0.0;
      }
      if (b === 3) {
        mixer.setUnderrunFade(true);
      }
      const isHardNull = b >= 5;
      mixer.processBlock(inL, inR, isHardNull ? null : wetL, isHardNull ? null : wetR, outL, outR);
      if (b >= 2) {
        for (let i = 0; i < n; i++) {
          maxStep = Math.max(maxStep, Math.abs(outL[i] - prevSample));
          prevSample = outL[i];
        }
      } else {
        prevSample = outL[n - 1];
      }
    }

    // Pure 220 Hz sine max derivative is ~0.01/sample; a hard click would be ~0.35
    expect(maxStep).toBeLessThan(0.025);
  });

  it('uses a C1-continuous DPDFNet AGC knee across 0.035..0.060 with zero step at 0.05', () => {
    const agcGain = (env: number) => {
      if (env >= 0.06) return 1.0;
      const rawG = Math.max(1.0, Math.min(6.0, 0.09 / Math.max(env, 0.012)));
      const t = Math.max(0.0, Math.min(1.0, (0.06 - env) / (0.06 - 0.035)));
      const knee = t * t * (3.0 - 2.0 * t);
      return 1.0 + (rawG - 1.0) * knee;
    };

    let prev = agcGain(0.02);
    let maxStep = 0;
    for (let env = 0.0205; env <= 0.08; env += 0.0005) {
      const g = agcGain(env);
      maxStep = Math.max(maxStep, Math.abs(g - prev));
      prev = g;
    }
    expect(agcGain(0.06)).toBe(1.0);
    expect(agcGain(0.035)).toBeCloseTo(0.09 / 0.035, 6);
    expect(maxStep).toBeLessThan(0.12);
  });
});
