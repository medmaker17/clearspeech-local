import { describe, expect, it } from 'vitest';
import { smoothBidirectionalBlend } from '../src/dsp/preclean-blend';

describe('smoothBidirectionalBlend', () => {
  it('returns fwd untouched at or below 0.15 and blends smoothly across 0.15..0.35 without step jumps', () => {
    const fwd = 0.2;
    const dry = 0.8;
    expect(smoothBidirectionalBlend(fwd, dry, 0)).toBeCloseTo(fwd, 6);
    expect(smoothBidirectionalBlend(fwd, dry, 0.15)).toBeCloseTo(fwd, 6);
    expect(smoothBidirectionalBlend(fwd, dry, Number.NaN)).toBeCloseTo(fwd, 6);

    // Verify smoothstep continuity around 0.20 (no abrupt discontinuity)
    const a = smoothBidirectionalBlend(fwd, dry, 0.199);
    const b = smoothBidirectionalBlend(fwd, dry, 0.201);
    expect(Math.abs(b - a)).toBeLessThan(0.01);

    // Above 0.35, weight equals revRestore * (dry - fwd)
    const high = smoothBidirectionalBlend(fwd, dry, 0.9);
    expect(high).toBeCloseTo(fwd * 0.1 + dry * 0.9, 5);
  });
});
