import { describe, expect, it } from 'vitest';
import { CleanSpeechGuard } from '../src/dsp/clean-speech-guard';
import { DelayCompensatedMixer } from '../src/dsp/delay-mix';

function runGuardOverBlocks(
  guard: CleanSpeechGuard,
  dryL: Float32Array,
  wetL: Float32Array,
  sampleRate = 48000
): { out: Float32Array; gates: number[] } {
  const blockLen = 128;
  const out = new Float32Array(dryL.length);
  const gates: number[] = [];
  const hopSamples = Math.max(128, Math.round(sampleRate * 0.01));
  let hopAccum = 0;

  for (let i = 0; i < dryL.length; i++) {
    const g = guard.stepSample(dryL[i], dryL[i], wetL[i], wetL[i]);
    out[i] = dryL[i] * (1 - g) + wetL[i] * g;
    hopAccum += 1;
    if (hopAccum >= hopSamples) {
      hopAccum = 0;
      gates.push(guard.getGate());
    }
  }
  void blockLen;
  return { out, gates };
}

function makeCleanSpeechPattern(totalSamples: number, sr = 48000, amp = 0.25): Float32Array {
  // 220 ms voiced syllable + 140 ms inter-word pause repeating
  const x = new Float32Array(totalSamples);
  const period = Math.round(0.36 * sr);
  const active = Math.round(0.22 * sr);
  for (let i = 0; i < totalSamples; i++) {
    const pos = i % period;
    if (pos < active) {
      const env = Math.sin((Math.PI * pos) / active);
      x[i] = amp * env * (0.7 * Math.sin((2 * Math.PI * 180 * i) / sr) + 0.3 * Math.sin((2 * Math.PI * 420 * i) / sr));
    }
  }
  return x;
}

function makeMusicBed(totalSamples: number, sr = 48000, amp = 0.15): Float32Array {
  const x = new Float32Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    x[i] =
      amp *
      (0.5 * Math.sin((2 * Math.PI * 95 * i) / sr) +
        0.3 * Math.sin((2 * Math.PI * 261.6 * i) / sr) +
        0.2 * Math.sin((2 * Math.PI * 392 * i) / sr));
  }
  return x;
}

describe('CleanSpeechGuard', () => {
  it('protects clean speech with pauses even when neural wet output falsely mutes syllable bursts', () => {
    const sr = 48000;
    const n = sr * 3; // 3 s
    const dry = makeCleanSpeechPattern(n, sr, 0.25);
    // Simulate realistic false muting by DPDFNet (wet is zeroed for 80 ms on every syllable onset)
    const wet = new Float32Array(dry);
    const period = Math.round(0.36 * sr);
    const muteSamples = Math.round(0.08 * sr);
    for (let i = 0; i < n; i++) {
      if (i % period < muteSamples) {
        wet[i] = 0;
      }
    }

    const guard = new CleanSpeechGuard(sr);
    const { out, gates } = runGuardOverBlocks(guard, dry, wet, sr);

    const steadyGates = gates.slice(40);
    const maxGate = Math.max(...steadyGates);
    expect(maxGate).toBeLessThan(0.05);

    let maxErr = 0;
    for (let i = Math.round(sr * 0.5); i < n; i++) {
      maxErr = Math.max(maxErr, Math.abs(out[i] - dry[i]));
    }
    expect(maxErr).toBeLessThan(0.01);
  });

  it('opens musicGate to 1.0 within <= 200 ms on continuous music', () => {
    const sr = 48000;
    const n = sr * 2;
    const dry = makeMusicBed(n, sr, 0.18);
    const wet = new Float32Array(n); // music fully suppressed

    const guard = new CleanSpeechGuard(sr);
    const { gates } = runGuardOverBlocks(guard, dry, wet, sr);

    // At 20 hops (~200 ms), musicGate must already be 1.0
    expect(gates[19]).toBe(1.0);
    expect(gates[gates.length - 1]).toBe(1.0);
  });

  it('opens and stays open on mixed speech + continuous music bed', () => {
    const sr = 48000;
    const n = sr * 3;
    const speech = makeCleanSpeechPattern(n, sr, 0.2);
    const music = makeMusicBed(n, sr, 0.14);
    const dry = new Float32Array(n);
    for (let i = 0; i < n; i++) dry[i] = speech[i] + music[i];

    const guard = new CleanSpeechGuard(sr);
    const { gates } = runGuardOverBlocks(guard, dry, speech, sr);

    const steadyGates = gates.slice(40);
    const minSteady = Math.min(...steadyGates);
    expect(minSteady).toBeGreaterThan(0.95);
  });

  it('recovers back to clean-speech protection after a music segment ends', () => {
    const sr = 48000;
    const seg = sr * 2;
    const clean1 = makeCleanSpeechPattern(seg, sr, 0.25);
    const music = makeMusicBed(seg, sr, 0.20);
    const clean2 = makeCleanSpeechPattern(seg, sr, 0.25);

    const dry = new Float32Array(seg * 3);
    dry.set(clean1, 0);
    dry.set(music, seg);
    dry.set(clean2, seg * 2);

    // Simulate post-music poisoning where wet mutes first ~1s of clean2 as well as music
    const wet = new Float32Array(seg * 3);
    wet.set(clean1, 0);
    wet.set(clean2.subarray(sr), seg * 2 + sr);

    const guard = new CleanSpeechGuard(sr);
    const { gates } = runGuardOverBlocks(guard, dry, wet, sr);

    // During clean1 (hops 0..199): stays closed
    expect(Math.max(...gates.slice(0, 195))).toBeLessThan(0.05);
    // During music (hops 200..399): opens to 1.0
    expect(gates[240]).toBe(1.0);
    // During clean2 after recovery + 200ms release (hops >= 530): closes back down < 0.05
    expect(Math.max(...gates.slice(530))).toBeLessThan(0.05);
  });

  it('is scale-invariant across 0.1x and 1.0x volume levels', () => {
    const sr = 48000;
    const n = sr * 2;

    const quietSpeech = makeCleanSpeechPattern(n, sr, 0.025);
    const quietWet = new Float32Array(quietSpeech);
    const period = Math.round(0.36 * sr);
    const muteSamples = Math.round(0.08 * sr);
    for (let i = 0; i < n; i++) {
      if (i % period < muteSamples) quietWet[i] = 0;
    }
    const guardQuietSpeech = new CleanSpeechGuard(sr);
    const resSpeech = runGuardOverBlocks(guardQuietSpeech, quietSpeech, quietWet, sr);
    expect(Math.max(...resSpeech.gates.slice(40))).toBeLessThan(0.05);

    const quietMusic = makeMusicBed(n, sr, 0.03);
    const guardQuietMusic = new CleanSpeechGuard(sr);
    const resMusic = runGuardOverBlocks(guardQuietMusic, quietMusic, new Float32Array(n), sr);
    expect(resMusic.gates[25]).toBe(1.0);
  });

  it('integrates with DelayCompensatedMixer at 44.1 kHz and 48 kHz while preserving Instant Bypass', () => {
    for (const sr of [44100, 48000]) {
      const delay = 256;
      const guard = new CleanSpeechGuard(sr);
      const mixer = new DelayCompensatedMixer(delay, 4096);
      mixer.setCleanSpeechGuard(guard);

      const n = 512;
      const inL = makeCleanSpeechPattern(n, sr, 0.25);
      const inR = new Float32Array(inL);
      const wetL = new Float32Array(n);
      const wetR = new Float32Array(n);
      const outL = new Float32Array(n);
      const outR = new Float32Array(n);

      mixer.setBypass(false);
      mixer.processBlock(inL, inR, wetL, wetR, outL, outR);

      mixer.setBypass(true);
      mixer.processBlock(inL, inR, wetL, wetR, outL, outR);

      let maxDiff = 0;
      for (let i = 64; i < n; i++) {
        const expected = inL[i - delay < 0 ? 0 : i - delay];
        if (i >= delay) {
          maxDiff = Math.max(maxDiff, Math.abs(outL[i] - expected), Math.abs(outR[i] - expected));
        }
      }
      expect(maxDiff).toBe(0);
      expect(mixer.getDelaySamples()).toBe(delay);
    }
  });
});
