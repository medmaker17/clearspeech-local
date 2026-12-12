import { describe, expect, it } from 'vitest';
import {
  AudioSceneEngine,
  SCENE_LABELS_AR,
  SCENE_LABELS_EN,
  type AudioSceneStateId,
} from '../src/dsp/audio-scene';
import { DelayCompensatedMixer } from '../src/dsp/delay-mix';

function feedConstantHops(
  engine: AudioSceneEngine,
  hops: number,
  hopSamples: number,
  dryFn: (i: number) => number,
  wetFn: (i: number) => number
): { states: AudioSceneStateId[]; gates: number[] } {
  const states: AudioSceneStateId[] = [];
  const gates: number[] = [];
  for (let h = 0; h < hops; h++) {
    for (let i = 0; i < hopSamples; i++) {
      const idx = h * hopSamples + i;
      const d = dryFn(idx);
      const w = wetFn(idx);
      engine.stepSample(d, d, w, w);
    }
    states.push(engine.getState());
    gates.push(engine.getGate());
  }
  return { states, gates };
}

describe('AudioSceneEngine (16-state machine)', () => {
  it('stays in WarmupSync during delay-line digital silence and suppresses immediate music onset', () => {
    const engine = new AudioSceneEngine(48000);
    // 50ms digital silence warmup (5 hops)
    const warm = feedConstantHops(engine, 5, 480, () => 0, () => 0);
    expect(warm.states[0]).toBe('warmup_sync');
    expect(warm.gates.every((g) => g > 0.99)).toBe(true);

    // Immediate music onset (high residual, sinusoidal)
    const mus = feedConstantHops(
      engine,
      30,
      480,
      (i) => 0.25 * Math.sin((2 * Math.PI * 260 * i) / 48000),
      () => 0.001
    );
    expect(mus.states[mus.states.length - 1]).toBe('music_only_suppress');
    expect(mus.gates.every((g) => g > 0.99)).toBe(true);
  });

  it('transitions to CleanSpeechPassthrough on clean speech and snaps to MusicOnsetFastAttack on sudden music', () => {
    const engine = new AudioSceneEngine(48000);
    // Clean speech: modulated voice where model preserves most of signal
    const clean = feedConstantHops(
      engine,
      110,
      480,
      (i) => {
        const syll = 0.2 + 0.8 * Math.max(0, Math.sin((2 * Math.PI * 3.0 * i) / 48000));
        return 0.18 * syll * Math.sin((2 * Math.PI * 190 * i) / 48000);
      },
      (i) => {
        const syll = 0.2 + 0.8 * Math.max(0, Math.sin((2 * Math.PI * 3.0 * i) / 48000));
        return 0.178 * syll * Math.sin((2 * Math.PI * 190 * i) / 48000);
      }
    );
    expect(clean.states).toContain('clean_speech_passthrough');
    expect(engine.getGate()).toBeLessThan(0.15);

    // Sudden music onset while in passthrough -> fast sub-hop wakeup!
    const onset = feedConstantHops(
      engine,
      5,
      480,
      (i) => 0.30 * Math.sin((2 * Math.PI * 330 * i) / 48000),
      () => 0.0
    );
    expect(onset.states).toContain('music_onset_fast_attack');
    expect(engine.getGate()).toBeGreaterThan(0.95);
  });

  it('protects sustained human singing/chanting without instruments (SingingOrChant)', () => {
    const engine = new AudioSceneEngine(48000);
    // Steady periodic harmonic vocal tone at ~240 Hz (lag 50 @ 12kHz) with low residual
    const sing = feedConstantHops(
      engine,
      90,
      480,
      (i) =>
        0.25 *
        (0.7 * Math.sin((2 * Math.PI * 240 * i) / 48000) +
          0.3 * Math.sin((2 * Math.PI * 480 * i) / 48000)),
      (i) =>
        0.245 *
        (0.7 * Math.sin((2 * Math.PI * 240 * i) / 48000) +
          0.3 * Math.sin((2 * Math.PI * 480 * i) / 48000))
    );
    expect(sing.states).toContain('singing_or_chant');
    expect(engine.getGate()).toBeLessThan(0.2);
  });

  it('locks QuietBedGuard against faint background music so passthrough stays disabled', () => {
    const engine = new AudioSceneEngine(48000);
    // Steady quiet music bed (~25% residual ratio, speech envelope ~0.12, p25Er ~0.06 < 0.10)
    const bed = feedConstantHops(
      engine,
      80,
      480,
      (i) => {
        const pulse = 0.18 + 0.82 * Math.max(0, Math.sin((2 * Math.PI * 2.5 * i) / 48000));
        return 0.18 * pulse * Math.sin((2 * Math.PI * 200 * i) / 48000);
      },
      (i) => {
        const pulse = 0.18 + 0.82 * Math.max(0, Math.sin((2 * Math.PI * 2.5 * i) / 48000));
        return 0.135 * pulse * Math.sin((2 * Math.PI * 200 * i) / 48000);
      }
    );
    expect(bed.states).toContain('quiet_bed_guard');
    expect(bed.states).not.toContain('clean_speech_passthrough');
    expect(engine.getGate()).toBeGreaterThan(0.95);
  });

  it('enters PostMusicTail and SilenceStandby after music stops', () => {
    const engine = new AudioSceneEngine(48000);
    feedConstantHops(
      engine,
      30,
      480,
      (i) => 0.25 * Math.sin((2 * Math.PI * 260 * i) / 48000),
      () => 0.0
    );
    expect(engine.getState()).toBe('music_only_suppress');

    const sil = feedConstantHops(engine, 45, 480, () => 0, () => 0);
    expect(sil.states).toContain('post_music_tail');
    expect(sil.states[sil.states.length - 1]).toBe('silence_standby');
  });

  it('tracks PeakLimiterActive in DelayCompensatedMixer metrics and respects setEnabled(false)', () => {
    const mixer = new DelayCompensatedMixer(0, 1024);
    const scene = new AudioSceneEngine(48000);
    scene.setEnabled(false);
    mixer.setAudioScene(scene);

    const n = 480;
    const inL = new Float32Array(n).fill(1.05);
    const inR = new Float32Array(n).fill(1.05);
    const wetL = new Float32Array(n).fill(1.05);
    const wetR = new Float32Array(n).fill(1.05);
    const outL = new Float32Array(n);
    const outR = new Float32Array(n);
    const metrics = { sumInSq: 0, sumOutSq: 0, sumDiffSq: 0, sampleCount: 0, peakLimiterHits: 0 };

    mixer.processBlock(inL, inR, wetL, wetR, outL, outR, metrics);
    expect(scene.getGate()).toBe(1.0);
    expect(metrics.peakLimiterHits).toBeGreaterThan(0);
    expect(mixer.getLastPeakLimiterHits()).toBeGreaterThan(0);
    expect(Math.max(...outL)).toBeLessThan(1.0);
  });

  it('exposes complete SCENE_LABELS_AR/EN and Dual-Engine SceneTelemetry fields', () => {
    const expectedStates: AudioSceneStateId[] = [
      'warmup_sync',
      'silence_standby',
      'clean_speech_passthrough',
      'singing_or_chant',
      'speech_collapse_repair',
      'music_onset_fast_attack',
      'quiet_bed_guard',
      'speech_plus_music',
      'music_only_suppress',
      'post_music_tail',
      'sfx_veto_restore',
      'sfx_music_negotiating',
      'manual_bypass',
      'model_warm_switching',
      'underrun_recovery',
      'peak_limiter_active',
      'auto_fallback_wasm',
      'dual_mono_dedup',
      'stereo_scene_active',
    ];
    for (const s of expectedStates) {
      expect(SCENE_LABELS_AR[s].length).toBeGreaterThan(0);
      expect(SCENE_LABELS_EN[s].length).toBeGreaterThan(0);
    }

    const engine = new AudioSceneEngine(48000);
    const t = engine.getTelemetry();
    expect(typeof t.musicActivity).toBe('number');
    expect(typeof t.sfxRestore).toBe('number');
    expect(typeof t.speechActivity).toBe('number');
    expect(typeof t.sfxProtectedCount).toBe('number');
    expect(['speech', 'sfx_rich', 'music_heavy', 'balanced']).toContain(t.contentProfile);
  });
});
