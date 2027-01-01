/** Mid/side evidence for DPDFNet, mirrored in clearspeech-dsp/src/spatial.rs. */
const END = 180; // 9 kHz at 50 Hz per bin
const clamp01 = (x: number): number => Math.max(0, Math.min(1, x));

export class SpatialGuide {
  private readonly center = new Float64Array(END);
  private weight = 0;

  get confidence(): number {
    return this.weight;
  }

  reset(): void {
    this.weight = 0;
  }

  // Use ring offsets directly to avoid allocating a view for each channel.
  analyze(left: Float32Array, right: Float32Array, leftOffset = 0, rightOffset = 0): void {
    this.reset();
    if (left.length < leftOffset + END * 2 || right.length < rightOffset + END * 2) return;
    let midSum = 0;
    let sideSum = 0;
    let balance = 0;
    for (let k = 3; k < END; k++) {
      const lr = left[leftOffset + 2 * k];
      const li = left[leftOffset + 2 * k + 1];
      const rr = right[rightOffset + 2 * k];
      const ri = right[rightOffset + 2 * k + 1];
      // The common 1/4 power factor cancels in every ratio.
      const mid = (lr + rr) * (lr + rr) + (li + ri) * (li + ri);
      const side = (lr - rr) * (lr - rr) + (li - ri) * (li - ri);
      midSum += mid;
      sideSum += side;
      balance += lr * lr + li * li - rr * rr - ri * ri;
      this.center[k] = mid / (mid + 200 * side + 1e-12);
    }
    const total = midSum + sideSum + 1e-12;
    if (!Number.isFinite(total)) return;
    const width = sideSum / total;
    const imbalance = 2 * balance / total;
    // Reject panned mono voices and scenes without a reliable center.
    const corr = (1 - 2 * width) / Math.sqrt(Math.max(1e-12, 1 - imbalance * imbalance));
    this.weight = clamp01((1 - corr - 0.002) / 0.012)
      * clamp01((0.24 - width) / 0.14)
      * clamp01((0.65 - Math.abs(imbalance)) / 0.40);
  }

  refine(
    delayed: Float32Array,
    filtered: Float32Array,
    power: Float64Array,
    gain: Float64Array,
    speech: number,
    frameGate: number
  ): void {
    if (this.weight <= 0 || frameGate <= 0) return;
    let low = 0;
    let high = 0;
    let peak = 0;
    for (let k = 3; k < 16; k++) low += power[k];
    for (let k = 16; k < 80; k++) {
      high += power[k];
      peak = Math.max(peak, power[k]);
    }
    high += 1e-12;
    const body = clamp01((low / high - 0.20) / 0.80);
    // Reduce isolated high notes without suppressing broadband consonants.
    const tonal = clamp01((peak / high - 0.23) / 0.22) * clamp01((0.42 - low / high) / 0.25);
    const cut = 0.80 * tonal * frameGate * this.weight;
    const support = this.weight * speech * frameGate * body;
    for (let k = 3; k < END; k++) {
      const evidence = this.center[k] * support;
      let scale = 1 + 0.25 * evidence * (1 - gain[k]);
      if (k >= 16 && k < 80) {
        scale *= 1 - cut * Math.min(1, power[k] / (peak * 0.15 + 1e-12));
      }
      const repair = k >= 5 ? 0.55 * evidence * Math.min(1, gain[k] / 0.25) : 0;
      for (let i = 2 * k; i < 2 * k + 2; i++) {
        const wet = filtered[i] * scale;
        filtered[i] = wet + repair * (delayed[i] - wet);
      }
    }
  }
}
