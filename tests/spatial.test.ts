import { describe, expect, it } from 'vitest';
import cases from '../rust/crates/clearspeech-dsp/tests/fixtures/spatial_golden.json';
import { SpatialGuide } from '../src/dsp/spatial';

function spectra(side = 0.25, pan = 1) {
  const left = new Float32Array(962);
  const right = new Float32Array(962);
  left.set([1, -0.5], 10);
  right.set([pan, -0.5 * pan], 10);
  left.set([0.25, side], 40);
  right.set([0.25 * pan, -side], 40);
  return { left, right };
}

describe('Automatic stereo evidence', () => {
  it('matches the shared Rust vectors, including partial confidence and complex phase', () => {
    const guide = new SpatialGuide();
    for (const test of cases) {
      const { left, right } = spectra(test.side, test.pan);
      guide.analyze(left, right);
      expect(guide.confidence).toBeCloseTo(test.confidence, 12);
      const power = new Float64Array(481);
      power[5] = test.low;
      power[20] = 0.5;
      const wet = new Float32Array(962);
      wet.set([0.2, -0.1], 10);
      wet.set([0.15, 0.05], 40);
      guide.refine(left, wet, power, new Float64Array(481).fill(0.2), 0.85, 0.75);
      expect([wet[10], wet[11], wet[40], wet[41]]).toEqual(test.wet);
    }
  });

  it('drops stale stereo evidence for mono, panned copies, anti-phase, silence and invalid input', () => {
    const guide = new SpatialGuide();
    const { left, right } = spectra();
    const silent = new Float32Array(962);
    for (const channel of [left, left.map(x => x * 0.75), left.map(x => -x), silent,
      new Float32Array(0), left.map(() => NaN)]) {
      guide.analyze(left, right);
      expect(guide.confidence).toBe(1);
      guide.analyze(left, channel);
      expect(guide.confidence).toBe(0);
      const wet = left.slice();
      guide.refine(right, wet, new Float64Array(481), new Float64Array(481), 1, 1);
      expect(wet).toEqual(left);
    }
    guide.analyze(silent, silent);
    expect(guide.confidence).toBe(0);
  });

  it('uses the delayed ring offsets and treats swapped channels symmetrically', () => {
    const guide = new SpatialGuide();
    const { left, right } = spectra(0.07);
    const ring = new Float32Array(4 * 962);
    ring.set(left, 962);
    ring.set(right, 3 * 962);
    guide.analyze(ring, ring, 962, 3 * 962);
    const confidence = guide.confidence;
    expect(confidence).toBeGreaterThan(0);
    expect(confidence).toBeLessThan(1);
    guide.analyze(right, left);
    expect(guide.confidence).toBe(confidence);
    guide.reset();
    expect(guide.confidence).toBe(0);
  });

  it('leaves broadband consonants, rejected bins, closed gates and out-of-band bins untouched', () => {
    const guide = new SpatialGuide();
    const { left, right } = spectra();
    guide.analyze(left, right);
    const power = new Float64Array(481).fill(1, 16, 80);
    const gain = new Float64Array(481).fill(0.4);
    const wet = new Float32Array(962).fill(0.12);
    const original = wet.slice();
    guide.refine(left, wet, power, gain, 1, 1);
    expect(wet).toEqual(original);
    power[5] = 80;
    guide.refine(left, wet, power, gain, 1, 0);
    expect(wet).toEqual(original);
    wet[10] = 0;
    gain[5] = 0;
    guide.refine(left, wet, power, gain, 1, 1);
    expect(wet[10]).toBe(0);
    expect(wet[11]).toBeGreaterThan(original[11]);
    expect(wet[4]).toBe(original[4]);
    expect(wet[360]).toBe(original[360]);
  });
});
