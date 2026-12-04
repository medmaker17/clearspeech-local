import { describe, expect, it } from 'vitest';
import { DualMonoTracker } from '../src/dsp/dual-mono';

describe('DualMonoTracker', () => {
  it('deduplicates identical L/R hops and triggers state sync when stereo diverges', () => {
    const tracker = new DualMonoTracker(48000, 1.0);
    const monoL = new Float32Array(480).fill(0.25);
    const monoR = new Float32Array(480).fill(0.25);

    const s1 = tracker.step(monoL, monoR);
    expect(s1.runRight).toBe(false);
    expect(s1.syncRightFromLeft).toBe(false);

    // Stereo diverges
    const stereoR = new Float32Array(480).fill(-0.25);
    const s2 = tracker.step(monoL, stereoR);
    expect(s2.runRight).toBe(true);
    expect(s2.syncRightFromLeft).toBe(true);

    // Subsequent stereo hop does not re-sync
    const s3 = tracker.step(monoL, stereoR);
    expect(s3.runRight).toBe(true);
    expect(s3.syncRightFromLeft).toBe(false);

    // After 1 second (100 hops of 480 samples) of mono, rejoins dedup
    let rejoined = false;
    for (let i = 0; i < 105; i++) {
      const r = tracker.step(monoL, monoR);
      if (!r.runRight) rejoined = true;
    }
    expect(rejoined).toBe(true);
  });
});
