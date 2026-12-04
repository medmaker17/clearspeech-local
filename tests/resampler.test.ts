import { describe, expect, it } from 'vitest';
import { StreamingStereoResampler } from '../src/dsp/resampler';

describe('StreamingStereoResampler', () => {
  it('preserves a 1 kHz sine wave across 48 kHz <-> 16 kHz 3:1 FIR path', async () => {
    const resampler = new StreamingStereoResampler(48000, 16000, 768, 256);
    expect(resampler.getAdditionalDelaySamplesAtContextRate()).toBe(48);

    const outSamples: number[] = [];
    let phase = 0;
    for (let block = 0; block < 20; block++) {
      const inL = new Float32Array(768);
      const inR = new Float32Array(768);
      for (let i = 0; i < 768; i++) {
        const s = 0.5 * Math.sin((2 * Math.PI * 1000 * phase) / 48000);
        inL[i] = s;
        inR[i] = s;
        phase++;
      }
      const res = await resampler.processWorkletHop(inL, inR, async (engL, engR) => ({
        left: new Float32Array(engL),
        right: new Float32Array(engR),
        inferenceMs: 0.1,
        dualMonoDeduped: false,
      }));
      expect(res.left.length).toBe(768);
      for (let i = 0; i < res.left.length; i++) {
        expect(Number.isFinite(res.left[i])).toBe(true);
        outSamples.push(res.left[i]);
      }
    }

    const tail = outSamples.slice(-768);
    const rms = Math.sqrt(tail.reduce((a, x) => a + x * x, 0) / tail.length);
    // 0.5 amplitude sine RMS is 0.3535; FIR passband at 1 kHz preserves > 0.30 RMS
    expect(rms).toBeGreaterThan(0.30);
  });

  it('produces exact workletHopSize chunks on 48 kHz <-> 44.1 kHz rational path with accurate delay estimate', async () => {
    const resampler = new StreamingStereoResampler(48000, 44100, 512, 128);
    const estDelay = resampler.getAdditionalDelaySamplesAtContextRate();
    expect(estDelay).toBeGreaterThan(512);

    const inAll: number[] = [];
    const outAll: number[] = [];
    for (let block = 0; block < 20; block++) {
      const inL = new Float32Array(512);
      const inR = new Float32Array(512);
      for (let i = 0; i < 512; i++) {
        const s = 0.4 * Math.sin((2 * Math.PI * 440 * (block * 512 + i)) / 48000);
        inL[i] = s;
        inR[i] = s;
        inAll.push(s);
      }
      const res = await resampler.processWorkletHop(inL, inR, async (engL, engR) => ({
        left: new Float32Array(engL),
        right: new Float32Array(engR),
        inferenceMs: 0.1,
        dualMonoDeduped: false,
      }));
      expect(res.left.length).toBe(512);
      expect(res.right.length).toBe(512);
      expect(res.left.every((v) => Number.isFinite(v))).toBe(true);
      for (let i = 0; i < res.left.length; i++) outAll.push(res.left[i]);
    }

    // Check cross-correlation lag in steady state (after startup block) matches estDelay within +-8 samples
    let bestLag = 0;
    let bestCorr = -Infinity;
    for (let lag = Math.max(0, estDelay - 32); lag <= estDelay + 32; lag++) {
      let c = 0;
      for (let i = 1024; i < inAll.length - lag; i++) {
        c += inAll[i] * outAll[i + lag];
      }
      if (c > bestCorr) {
        bestCorr = c;
        bestLag = lag;
      }
    }
    expect(Math.abs(bestLag - estDelay)).toBeLessThanOrEqual(8);
  });
});
