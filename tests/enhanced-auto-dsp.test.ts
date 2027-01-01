import { describe, expect, it, vi } from 'vitest';
import { AudioSceneEngine } from '../src/dsp/audio-scene';
import { AutoLeveler } from '../src/dsp/auto-leveler';
import { CleanSpeechGuard } from '../src/dsp/clean-speech-guard';
import { DelayCompensatedMixer } from '../src/dsp/delay-mix';
import { DualMonoTracker } from '../src/dsp/dual-mono';

function makeEnhancedMixer(sr = 48000, withLeveler = true): {
  mixer: DelayCompensatedMixer;
  scene: AudioSceneEngine;
  leveler: AutoLeveler | null;
} {
  const mixer = new DelayCompensatedMixer(0, 8192, sr);
  const scene = new AudioSceneEngine(sr);
  scene.setEnabled(true);
  mixer.setAudioScene(scene);
  const leveler = withLeveler ? new AutoLeveler(sr) : null;
  mixer.setAutoLeveler(leveler);
  mixer.setMusicStrength('balanced');
  mixer.setWetMix(1.0);
  mixer.setEnhancedAutoDsp(true);
  return { mixer, scene, leveler };
}

function rms(buf: Float32Array, start = 0, end = buf.length): number {
  let s = 0;
  for (let i = start; i < end; i++) s += buf[i] * buf[i];
  return Math.sqrt(s / Math.max(1, end - start));
}

function sideOverMidDb(l: Float32Array, r: Float32Array, start = 0, end = l.length): number {
  let b2 = 0;
  let s2 = 0;
  for (let i = start; i < end; i++) {
    const b = 0.5 * (l[i] + r[i]);
    const s = 0.5 * (l[i] - r[i]);
    b2 += b * b;
    s2 += s * s;
  }
  return 10 * Math.log10((s2 + 1e-12) / (b2 + 1e-12));
}

describe('Enhanced Auto DSP (pause control + wet stereo projection + leveler hold)', () => {
  it('attenuates music pauses to ~0.14, ignores isolated 2 ms percussion, and fast-opens on quiet return', () => {
    const sr = 48000;
    const hop = 480;
    const { mixer } = makeEnhancedMixer(sr, false);
    const dL = new Float32Array(hop);
    const dR = new Float32Array(hop);
    const wL = new Float32Array(hop);
    const wR = new Float32Array(hop);
    const oL = new Float32Array(hop);
    const oR = new Float32Array(hop);

    // 1. Warmup + loud music-only pause (30 hops = 300 ms)
    let pauseRatio = 1;
    for (let h = 0; h < 35; h++) {
      for (let i = 0; i < hop; i++) {
        const t = (h * hop + i) / sr;
        const mL = 0.22 * Math.sin(2 * Math.PI * 220 * t) + 0.14 * Math.sin(2 * Math.PI * 330 * t);
        const mR = 0.22 * Math.sin(2 * Math.PI * 220 * t) - 0.14 * Math.sin(2 * Math.PI * 330 * t);
        dL[i] = mL;
        dR[i] = mR;
        // Tiny residual leak in wet
        wL[i] = 0.004 * Math.sin(2 * Math.PI * 220 * t);
        wR[i] = 0.004 * Math.sin(2 * Math.PI * 220 * t);
      }
      mixer.processBlock(dL, dR, wL, wR, oL, oR);
      if (h === 34) {
        pauseRatio = rms(oL) / rms(wL);
      }
    }
    expect(pauseRatio).toBeLessThan(0.18);
    expect(pauseRatio).toBeGreaterThan(0.11);

    // 2. Isolated 1 ms percussion spike in wet (below fast-open threshold) must NOT reopen gate
    for (let i = 0; i < hop; i++) {
      const t = (35 * hop + i) / sr;
      dL[i] = 0.25 * Math.sin(2 * Math.PI * 220 * t);
      dR[i] = 0.25 * Math.sin(2 * Math.PI * 220 * t);
      wL[i] = i < 48 ? 0.006 * Math.sin(2 * Math.PI * 1200 * t) : 0.003 * Math.sin(2 * Math.PI * 220 * t);
      wR[i] = wL[i];
    }
    mixer.processBlock(dL, dR, wL, wR, oL, oR);
    expect(rms(oL, 240, 480) / rms(wL, 240, 480)).toBeLessThan(0.2);

    // 3. Quiet speech return (wet RMS ~0.025 over loud music) must fast-open within <= 10 ms
    for (let h = 0; h < 2; h++) {
      for (let i = 0; i < hop; i++) {
        const t = ((36 + h) * hop + i) / sr;
        const m = 0.22 * Math.sin(2 * Math.PI * 220 * t);
        const sp = 0.035 * Math.sin(2 * Math.PI * 440 * t);
        dL[i] = m + sp;
        dR[i] = m + sp;
        wL[i] = sp;
        wR[i] = sp;
      }
      mixer.processBlock(dL, dR, wL, wR, oL, oR);
    }
    expect(rms(oL) / rms(wL)).toBeGreaterThan(0.95);
  });

  it('reduces centered-voice side leakage while preserving polarity reversal, hard pans, overlapping voices, and pan switches', () => {
    const sr = 48000;
    const hop = 480;
    const { mixer } = makeEnhancedMixer(sr, false);
    const dL = new Float32Array(hop);
    const dR = new Float32Array(hop);
    const wL = new Float32Array(hop);
    const wR = new Float32Array(hop);
    const oL = new Float32Array(hop);
    const oR = new Float32Array(hop);

    // 1. Centered voice over loud wide stereo music -> side/mid ratio drops by >= 8 dB
    let inSm = 0;
    let outSm = 0;
    for (let h = 0; h < 40; h++) {
      for (let i = 0; i < hop; i++) {
        const t = (h * hop + i) / sr;
        const sp = 0.10 * Math.sin(2 * Math.PI * 230 * t) + 0.05 * Math.sin(2 * Math.PI * 520 * t);
        const mS = 0.24 * Math.sin(2 * Math.PI * 310 * t);
        const mM = 0.18 * Math.sin(2 * Math.PI * 170 * t);
        dL[i] = sp + mM + mS;
        dR[i] = sp + mM - mS;
        // Neural wet retains centered voice + 15% stereo music leak
        wL[i] = sp + 0.15 * mS;
        wR[i] = sp - 0.15 * mS;
      }
      mixer.processBlock(dL, dR, wL, wR, oL, oR);
      if (h === 39) {
        inSm = sideOverMidDb(wL, wR);
        outSm = sideOverMidDb(oL, oR);
      }
    }
    expect(inSm - outSm).toBeGreaterThan(8.0);

    // 2. Polarity reversal -> restores unity within 15 ms (2 hops)
    for (let h = 0; h < 3; h++) {
      for (let i = 0; i < hop; i++) {
        const t = ((40 + h) * hop + i) / sr;
        const sp = 0.12 * Math.sin(2 * Math.PI * 230 * t);
        dL[i] = sp + 0.2 * Math.sin(2 * Math.PI * 170 * t);
        dR[i] = -sp + 0.2 * Math.sin(2 * Math.PI * 170 * t);
        wL[i] = sp;
        wR[i] = -sp;
      }
      mixer.processBlock(dL, dR, wL, wR, oL, oR);
    }
    expect(rms(oL) / rms(wL)).toBeGreaterThan(0.95);
    expect(rms(oR) / rms(wR)).toBeGreaterThan(0.95);

    // 3. Hard pan (1, 0) -> opposite ear stays near zero (no cross-bleed)
    mixer.reset();
    for (let h = 0; h < 25; h++) {
      for (let i = 0; i < hop; i++) {
        const t = (h * hop + i) / sr;
        const sp = 0.12 * Math.sin(2 * Math.PI * 260 * t);
        dL[i] = sp + 0.2 * Math.sin(2 * Math.PI * 170 * t);
        dR[i] = 0.2 * Math.sin(2 * Math.PI * 170 * t);
        wL[i] = sp;
        wR[i] = 0.0;
      }
      mixer.processBlock(dL, dR, wL, wR, oL, oR);
    }
    expect(rms(oL) / rms(wL)).toBeGreaterThan(0.98);
    expect(rms(oR)).toBeLessThan(1e-5);

    // 4. Overlapping uncorrelated voices (two orthogonal frequencies) -> stays unity
    mixer.reset();
    for (let h = 0; h < 25; h++) {
      for (let i = 0; i < hop; i++) {
        const t = (h * hop + i) / sr;
        const v1 = 0.12 * Math.sin(2 * Math.PI * 210 * t);
        const v2 = 0.12 * Math.sin(2 * Math.PI * 370 * t);
        dL[i] = v1 + 0.2 * Math.sin(2 * Math.PI * 150 * t);
        dR[i] = v2 + 0.2 * Math.sin(2 * Math.PI * 150 * t);
        wL[i] = v1;
        wR[i] = v2;
      }
      mixer.processBlock(dL, dR, wL, wR, oL, oR);
    }
    expect(Math.abs(sideOverMidDb(oL, oR) - sideOverMidDb(wL, wR))).toBeLessThan(0.2);

    // 5. Mono -> stereo -> mono preserves exact dual-mono equality and 2.5 s tracker rejoin
    const tracker = new DualMonoTracker(sr, 2.5);
    mixer.reset();
    for (let h = 0; h < 310; h++) {
      const isStereo = h >= 10 && h < 40;
      for (let i = 0; i < hop; i++) {
        const t = (h * hop + i) / sr;
        const s = 0.12 * Math.sin(2 * Math.PI * 260 * t);
        dL[i] = s + 0.15 * Math.sin(2 * Math.PI * 170 * t);
        dR[i] = isStereo ? s - 0.15 * Math.sin(2 * Math.PI * 170 * t) : dL[i];
        wL[i] = s;
        wR[i] = isStereo ? s + 0.02 * Math.sin(2 * Math.PI * 330 * t) : s;
      }
      const dm = tracker.step(dL, dR);
      if (h < 10) expect(dm.runRight).toBe(false);
      if (h >= 10 && h < 40) expect(dm.runRight).toBe(true);
      if (h >= 290) expect(dm.runRight).toBe(false); // 250 hops = 2.5 s rejoin
      mixer.processBlock(dL, dR, wL, wR, oL, oR);
      if (h >= 50) {
        let maxDiff = 0;
        for (let i = 0; i < hop; i++) maxDiff = Math.max(maxDiff, Math.abs(oL[i] - oR[i]));
        expect(maxDiff).toBeLessThan(1e-6);
      }
    }
  });

  it('honors vetoes, clears stale state on bypass/delay-jump/wet-loss, and keeps legacy & exact dry untouched', () => {
    const sr = 48000;
    const hop = 480;

    // 1. Legacy unchanged when enhancedAutoDsp is false (default), standalone CleanSpeechGuard, or non-Balanced strength
    const makePair = (opts: { enhanced: boolean; strength: 'balanced' | 'ultra' | 'gentle'; guardOnly?: boolean }) => {
      const m = new DelayCompensatedMixer(0, 4096, sr);
      if (opts.guardOnly) {
        m.setCleanSpeechGuard(new CleanSpeechGuard(sr));
      } else {
        const sc = new AudioSceneEngine(sr);
        sc.setEnabled(true);
        m.setAudioScene(sc);
      }
      m.setAutoLeveler(new AutoLeveler(sr));
      m.setMusicStrength(opts.strength);
      m.setEnhancedAutoDsp(opts.enhanced);
      return m;
    };

    const runShort = (m: DelayCompensatedMixer): Float32Array => {
      const out = new Float32Array(hop * 20);
      const dL = new Float32Array(hop);
      const dR = new Float32Array(hop);
      const wL = new Float32Array(hop);
      const wR = new Float32Array(hop);
      const oL = new Float32Array(hop);
      const oR = new Float32Array(hop);
      for (let h = 0; h < 20; h++) {
        for (let i = 0; i < hop; i++) {
          const t = (h * hop + i) / sr;
          dL[i] = 0.25 * Math.sin(2 * Math.PI * 220 * t);
          dR[i] = 0.25 * Math.sin(2 * Math.PI * 220 * t + 0.5);
          wL[i] = 0.004 * Math.sin(2 * Math.PI * 220 * t);
          wR[i] = 0.004 * Math.sin(2 * Math.PI * 220 * t);
        }
        m.processBlock(dL, dR, wL, wR, oL, oR);
        out.set(oL, h * hop);
      }
      return out;
    };

    // Ultra with enhanced=true must be bit-exact with enhanced=false
    const uEnh = runShort(makePair({ enhanced: true, strength: 'ultra' }));
    const uLeg = runShort(makePair({ enhanced: false, strength: 'ultra' }));
    expect(Array.from(uEnh)).toEqual(Array.from(uLeg));

    // Standalone CleanSpeechGuard with enhanced=true must be bit-exact with enhanced=false
    const gEnh = runShort(makePair({ enhanced: true, strength: 'balanced', guardOnly: true }));
    const gLeg = runShort(makePair({ enhanced: false, strength: 'balanced', guardOnly: true }));
    expect(Array.from(gEnh)).toEqual(Array.from(gLeg));

    // 2. Partial wet (wetMix=0.5) vetoes enhanced pause attenuation
    const { mixer: partialMx } = makeEnhancedMixer(sr, false);
    partialMx.setWetMix(0.5);
    const dL = new Float32Array(hop);
    const dR = new Float32Array(hop);
    const wL = new Float32Array(hop);
    const wR = new Float32Array(hop);
    const oL = new Float32Array(hop);
    const oR = new Float32Array(hop);
    for (let h = 0; h < 20; h++) {
      for (let i = 0; i < hop; i++) {
        const t = (h * hop + i) / sr;
        dL[i] = 0.2 * Math.sin(2 * Math.PI * 220 * t);
        dR[i] = dL[i];
        wL[i] = 0.002 * Math.sin(2 * Math.PI * 220 * t);
        wR[i] = wL[i];
      }
      partialMx.processBlock(dL, dR, wL, wR, oL, oR);
    }
    // At wetMix=0.5 with veto, output is 0.5*dry + 0.5*wet (un-attenuated), well above 0.5*dry only
    expect(rms(oL)).toBeGreaterThan(0.06);

    // 3. Re-entry after bypass / wet loss / delay jump has no stale attenuation
    const { mixer: reMx } = makeEnhancedMixer(sr, false);
    for (let h = 0; h < 20; h++) {
      for (let i = 0; i < hop; i++) {
        const t = (h * hop + i) / sr;
        dL[i] = 0.22 * Math.sin(2 * Math.PI * 220 * t);
        dR[i] = dL[i];
        wL[i] = 0.003 * Math.sin(2 * Math.PI * 220 * t);
        wR[i] = wL[i];
      }
      reMx.processBlock(dL, dR, wL, wR, oL, oR);
    }
    // Trigger bypass -> delay jump -> un-bypass -> wet loss -> re-entry with speech
    reMx.setBypass(true);
    reMx.processBlock(dL, dR, wL, wR, oL, oR);
    reMx.setDelaySamples(64);
    reMx.setBypass(false);
    reMx.processBlock(dL, dR, null, null, oL, oR);
    for (let h = 0; h < 4; h++) {
      for (let i = 0; i < hop; i++) {
        const t = ((22 + h) * hop + i) / sr;
        const sp = 0.12 * Math.sin(2 * Math.PI * 300 * t);
        dL[i] = sp + 0.2 * Math.sin(2 * Math.PI * 170 * t);
        dR[i] = dL[i];
        wL[i] = sp;
        wR[i] = sp;
      }
      reMx.processBlock(dL, dR, wL, wR, oL, oR);
    }
    expect(rms(oL) / rms(wL)).toBeGreaterThan(0.95);

    // 4. Explicit AutoLeveler hold freezes gain without slewing and g_eff==0 preserves exact dry
    const lv = new AutoLeveler(sr);
    for (let i = 0; i < sr; i++) {
      lv.stepSampleGain(0.04, 0.04, 1.0, true, false);
    }
    const gBeforeHold = lv.getGain();
    expect(gBeforeHold).toBeGreaterThan(1.05);
    for (let i = 0; i < sr / 2; i++) {
      const g = lv.stepSampleGain(0.001, 0.001, 1.0, true, true);
      expect(g).toBeCloseTo(gBeforeHold, 10);
    }
    expect(lv.getGain()).toBeCloseTo(gBeforeHold, 10);
    // Exact dry when gEff === 0
    expect(lv.stepSampleGain(0.12345, -0.54321, 0.0, false, true)).toBe(1.0);
  });

  it('produces identical output across 480-sample and 128-sample partitions including partial windows', () => {
    const sr = 48000;
    const total = 48000; // 1.0 s = 100 * 480 = 375 * 128
    const dryL = new Float32Array(total);
    const dryR = new Float32Array(total);
    const wetL = new Float32Array(total);
    const wetR = new Float32Array(total);
    for (let i = 0; i < total; i++) {
      const t = i / sr;
      const mL = 0.20 * Math.sin(2 * Math.PI * 190 * t) + 0.12 * Math.sin(2 * Math.PI * 310 * t);
      const mR = 0.20 * Math.sin(2 * Math.PI * 190 * t) - 0.12 * Math.sin(2 * Math.PI * 310 * t);
      const sp = t < 0.35 || t >= 0.70 ? 0.11 * Math.sin(2 * Math.PI * 240 * t) : 0;
      dryL[i] = sp + mL;
      dryR[i] = sp + mR;
      wetL[i] = sp + 0.01 * mL;
      wetR[i] = sp + 0.01 * mR;
    }

    const run = (bs: number) => {
      const { mixer } = makeEnhancedMixer(sr, true);
      const outL = new Float32Array(total);
      const outR = new Float32Array(total);
      for (let pos = 0; pos < total; pos += bs) {
        const end = Math.min(total, pos + bs);
        mixer.processBlock(
          dryL.subarray(pos, end),
          dryR.subarray(pos, end),
          wetL.subarray(pos, end),
          wetR.subarray(pos, end),
          outL.subarray(pos, end),
          outR.subarray(pos, end)
        );
      }
      return { outL, outR };
    };

    const a = run(480);
    const b = run(128);
    let maxDiff = 0;
    for (let i = 0; i < total; i++) {
      maxDiff = Math.max(maxDiff, Math.abs(a.outL[i] - b.outL[i]), Math.abs(a.outR[i] - b.outR[i]));
    }
    expect(maxDiff).toBeLessThan(1e-6);
  });

  it('handles 44.1 kHz and 48 kHz worklet warmup, overflow/drop, stale generation, underrun, bypass and graph switch', async () => {
    for (const ctxSr of [44100, 48000]) {
      type PortHandler = ((ev: MessageEvent) => void) | null;
      class MockPort {
        onmessage: PortHandler = null;
        sent: unknown[] = [];
        start(): void {}
        close(): void {}
        postMessage(msg: unknown): void {
          this.sent.push(msg);
        }
        deliver(data: unknown): void {
          this.onmessage?.({ data } as MessageEvent);
        }
      }

      let RegisteredCtor: (new (opts?: { processorOptions?: Record<string, unknown> }) => {
        port: MockPort;
        process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
      }) | null = null;

      (globalThis as Record<string, unknown>).sampleRate = ctxSr;
      (globalThis as Record<string, unknown>).AudioWorkletProcessor = class {
        port = new MockPort();
      };
      (globalThis as Record<string, unknown>).registerProcessor = (_name: string, ctor: typeof RegisteredCtor) => {
        RegisteredCtor = ctor;
      };

      vi.resetModules();
      await import('../src/worklet/audio-bridge-processor');
      expect(RegisteredCtor).not.toBeNull();

      const proc = new RegisteredCtor!({
        processorOptions: {
          hopSize: 480,
          algorithmicDelaySamples: 2400,
          bypass: false,
          enhancedAutoDsp: true,
        },
      });
      const workerPort = new MockPort();
      proc.port.deliver({ type: 'ATTACH_WORKER_PORT', port: workerPort });

      const inL = new Float32Array(128);
      const inR = new Float32Array(128);
      const outL = new Float32Array(128);
      const outR = new Float32Array(128);
      for (let i = 0; i < 128; i++) {
        inL[i] = 0.1 * Math.sin((2 * Math.PI * 300 * i) / ctxSr);
        inR[i] = inL[i];
      }

      // 1. Warmup: feed 4 hops of 480 samples (generation = 1)
      let hopCursor = 0;
      for (let blk = 0; blk < 16; blk++) {
        proc.process([[inL, inR]], [[outL, outR]]);
        while (workerPort.sent.length > 0) {
          const m = workerPort.sent.shift() as {
            type: string;
            left: Float32Array;
            right: Float32Array;
            startSample: number;
            generation: number;
          };
          if (m.type === 'HOP') {
            workerPort.deliver({
              type: 'HOP_OUT',
              left: new Float32Array(m.left),
              right: new Float32Array(m.right),
              startSample: m.startSample,
              generation: m.generation,
            });
            hopCursor = m.generation;
          }
        }
      }
      expect(hopCursor).toBeGreaterThan(0);

      // 2. Stale generation message must be ignored
      workerPort.deliver({
        type: 'HOP_OUT',
        left: new Float32Array(480).fill(999),
        right: new Float32Array(480).fill(999),
        startSample: 0,
        generation: hopCursor - 1,
      });
      proc.process([[inL, inR]], [[outL, outR]]);
      expect(outL.every((v) => Number.isFinite(v) && Math.abs(v) < 1.0)).toBe(true);

      // 3. Overflow drop (> 5760 samples) triggers recalibration + finite output
      for (let k = 0; k < 15; k++) {
        workerPort.deliver({
          type: 'HOP_OUT',
          left: new Float32Array(480).fill(0.05),
          right: new Float32Array(480).fill(0.05),
          startSample: k * 480,
          generation: hopCursor,
        });
      }
      proc.process([[inL, inR]], [[outL, outR]]);
      expect(outL.every((v) => Number.isFinite(v) && Math.abs(v) < 1.0)).toBe(true);

      // 4. HOP_DROPPED triggers underrun & resets enhanced state cleanly
      workerPort.deliver({ type: 'HOP_DROPPED', generation: hopCursor });
      proc.process([[inL, inR]], [[outL, outR]]);
      expect(outL.every((v) => Number.isFinite(v))).toBe(true);

      // 5. Bypass toggle + CONFIGURE graph switch (enhancedAutoDsp false for FastEnhancer)
      proc.port.deliver({ type: 'SET_BYPASS', bypass: true });
      proc.process([[inL, inR]], [[outL, outR]]);
      proc.port.deliver({
        type: 'CONFIGURE',
        hopSize: 512,
        algorithmicDelaySamples: 512,
        bypass: false,
        enhancedAutoDsp: false,
      });
      proc.process([[inL, inR]], [[outL, outR]]);
      expect(outL.every((v) => Number.isFinite(v))).toBe(true);
    }
  });
});
