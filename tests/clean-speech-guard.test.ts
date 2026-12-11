import { describe, expect, it } from 'vitest';
import { CleanSpeechGuard } from '../src/dsp/clean-speech-guard';
import { DelayCompensatedMixer } from '../src/dsp/delay-mix';

function runGuardOverSamples(
  guard: CleanSpeechGuard,
  dryL: Float32Array,
  wetL: Float32Array,
  sampleRate = 48000
): { out: Float32Array; gates: number[] } {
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

describe('CleanSpeechGuard (repair-only)', () => {
  it('repairs collapsed loud speech syllables in clean speech with silent pauses', () => {
    const sr = 48000;
    const n = sr * 3; // 3 s
    const dry = makeCleanSpeechPattern(n, sr, 0.25);
    const wet = new Float32Array(dry);
    const period = Math.round(0.36 * sr);
    const muteSamples = Math.round(0.08 * sr);
    for (let i = 0; i < n; i++) {
      // Collapse 80 ms in the middle of each syllable (loud active region)
      const pos = i % period;
      if (pos >= Math.round(0.06 * sr) && pos < Math.round(0.06 * sr) + muteSamples) {
        wet[i] = 0;
      }
    }

    const guard = new CleanSpeechGuard(sr);
    const { out } = runGuardOverSamples(guard, dry, wet, sr);

    // After initial 500 ms context warmup, collapsed syllable cores are repaired (~dry within 0.02)
    let maxErr = 0;
    for (let i = Math.round(sr * 0.6); i < n; i++) {
      const pos = i % period;
      // Check middle of the collapsed region (after 10 ms hop boundary)
      if (pos >= Math.round(0.08 * sr) && pos < Math.round(0.13 * sr)) {
        maxErr = Math.max(maxErr, Math.abs(out[i] - dry[i]));
      }
    }
    expect(maxErr).toBeLessThan(0.02);
  });

  it('keeps guard gain at 1.0 on continuous music so music stays 100% removed', () => {
    const sr = 48000;
    const n = sr * 2;
    const dry = makeMusicBed(n, sr, 0.18);
    const wet = new Float32Array(n); // music fully suppressed

    const guard = new CleanSpeechGuard(sr);
    const { gates } = runGuardOverSamples(guard, dry, wet, sr);

    expect(Math.min(...gates)).toBe(1.0);
  });

  it('keeps guard gain >= 0.95 in pauses on speech + quiet music bed (~20 dB below speech)', () => {
    const sr = 48000;
    const n = sr * 3;
    const speech = makeCleanSpeechPattern(n, sr, 0.25);
    const quietMusic = makeMusicBed(n, sr, 0.025); // ~20 dB below speech
    const dry = new Float32Array(n);
    for (let i = 0; i < n; i++) dry[i] = speech[i] + quietMusic[i];

    // Wet = clean speech only (quiet music removed)
    const guard = new CleanSpeechGuard(sr);
    const { out, gates } = runGuardOverSamples(guard, dry, speech, sr);

    const minGate = Math.min(...gates);
    expect(minGate).toBeGreaterThanOrEqual(0.95);

    // Verify quiet music in pauses remains removed (out == 0 in pauses)
    const period = Math.round(0.36 * sr);
    const active = Math.round(0.22 * sr);
    let maxPauseLeak = 0;
    for (let i = Math.round(sr * 0.5); i < n; i++) {
      if (i % period >= active + Math.round(0.02 * sr)) {
        maxPauseLeak = Math.max(maxPauseLeak, Math.abs(out[i]));
      }
    }
    expect(maxPauseLeak).toBeLessThan(1e-4);
  });

  it('keeps music removed on mixed speech + 0 dB music bed', () => {
    const sr = 48000;
    const n = sr * 3;
    const speech = makeCleanSpeechPattern(n, sr, 0.20);
    const music = makeMusicBed(n, sr, 0.15);
    const dry = new Float32Array(n);
    for (let i = 0; i < n; i++) dry[i] = speech[i] + music[i];

    const guard = new CleanSpeechGuard(sr);
    const { gates } = runGuardOverSamples(guard, dry, speech, sr);

    expect(Math.min(...gates)).toBeGreaterThanOrEqual(0.95);
  });

  it('is scale-invariant across 0.1x and 1.0x volume levels', () => {
    const sr = 48000;
    const n = sr * 2;
    const period = Math.round(0.36 * sr);

    const quietSpeech = makeCleanSpeechPattern(n, sr, 0.025);
    const quietWet = new Float32Array(quietSpeech);
    for (let i = 0; i < n; i++) {
      const pos = i % period;
      if (pos >= Math.round(0.06 * sr) && pos < Math.round(0.14 * sr)) quietWet[i] = 0;
    }
    const guardQuietSpeech = new CleanSpeechGuard(sr);
    const resSpeech = runGuardOverSamples(guardQuietSpeech, quietSpeech, quietWet, sr);
    let maxErr = 0;
    for (let i = Math.round(sr * 0.6); i < n; i++) {
      const pos = i % period;
      if (pos >= Math.round(0.08 * sr) && pos < Math.round(0.13 * sr)) {
        maxErr = Math.max(maxErr, Math.abs(resSpeech.out[i] - quietSpeech[i]));
      }
    }
    expect(maxErr).toBeLessThan(0.005);

    const quietMusic = makeMusicBed(n, sr, 0.03);
    const guardQuietMusic = new CleanSpeechGuard(sr);
    const resMusic = runGuardOverSamples(guardQuietMusic, quietMusic, new Float32Array(n), sr);
    expect(Math.min(...resMusic.gates)).toBe(1.0);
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
