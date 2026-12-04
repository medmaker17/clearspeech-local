/**
 * Streaming stereo resampler bridging AudioContext sample rate (e.g. 48 kHz)
 * and model sample rate (e.g. 16 kHz GTCRN or 44.1 kHz StemgenRT).
 *
 * - Exact 3:1 integer path (48 kHz <-> 16 kHz): 25-tap symmetric Hann-windowed
 *   sinc low-pass FIR for anti-aliased decimation and zero-stuffed interpolation.
 * - General rational path (e.g. 48 kHz <-> 44.1 kHz): Catmull-Rom cubic
 *   streaming resampler with stereo FIFOs.
 */

export interface ResamplerHopOut {
  left: Float32Array;
  right: Float32Array;
  inferenceMs: number;
  dualMonoDeduped: boolean;
}

class FloatFifo {
  private buf: Float32Array;
  private rd = 0;
  private wr = 0;
  private count = 0;

  constructor(capacity = 32768) {
    this.buf = new Float32Array(capacity);
  }

  get length(): number {
    return this.count;
  }

  clear(): void {
    this.rd = 0;
    this.wr = 0;
    this.count = 0;
  }

  pushSample(v: number): void {
    if (this.count >= this.buf.length) {
      const next = new Float32Array(this.buf.length * 2);
      for (let i = 0; i < this.count; i++) {
        next[i] = this.buf[(this.rd + i) % this.buf.length];
      }
      this.buf = next;
      this.rd = 0;
      this.wr = this.count;
    }
    this.buf[this.wr] = v;
    this.wr = (this.wr + 1) % this.buf.length;
    this.count += 1;
  }

  popInto(out: Float32Array): boolean {
    const n = out.length;
    if (this.count < n) return false;
    for (let i = 0; i < n; i++) {
      out[i] = this.buf[this.rd];
      this.rd = (this.rd + 1) % this.buf.length;
    }
    this.count -= n;
    return true;
  }
}

function buildLowpassFir(taps: number, cutoffNorm: number): Float32Array {
  const half = (taps - 1) / 2;
  const h = new Float32Array(taps);
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const n = i - half;
    const sinc = n === 0 ? 2 * cutoffNorm : Math.sin(2 * Math.PI * cutoffNorm * n) / (Math.PI * n);
    const w = (2 * Math.PI * i) / (taps - 1);
    const blackman = 0.42 - 0.5 * Math.cos(w) + 0.08 * Math.cos(2 * w);
    h[i] = sinc * blackman;
    sum += h[i];
  }
  for (let i = 0; i < taps; i++) {
    h[i] /= sum;
  }
  return h;
}

function catmullRom(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

export class StreamingStereoResampler {
  readonly contextSampleRate: number;
  readonly engineSampleRate: number;
  readonly workletHopSize: number;
  readonly engineHopSize: number;

  private readonly isThreeToOne: boolean;
  private readonly firTaps = 49;
  private readonly fir = buildLowpassFir(49, 0.145);

  // 3:1 FIR delay lines
  private readonly decHistL = new Float32Array(49);
  private readonly decHistR = new Float32Array(49);
  private readonly intHistL = new Float32Array(49);
  private readonly intHistR = new Float32Array(49);
  private decPhase = 0;

  // General cubic resampler state (input -> engine)
  private inHistL = [0, 0, 0, 0];
  private inHistR = [0, 0, 0, 0];
  private inPhase = 0;

  // General cubic resampler state (engine -> output)
  private outHistL = [0, 0, 0, 0];
  private outHistR = [0, 0, 0, 0];
  private outPhase = 0;

  private readonly engInFifoL = new FloatFifo(16384);
  private readonly engInFifoR = new FloatFifo(16384);
  private readonly ctxOutFifoL = new FloatFifo(16384);
  private readonly ctxOutFifoR = new FloatFifo(16384);

  private readonly engChunkL: Float32Array;
  private readonly engChunkR: Float32Array;
  private readonly outHopL: Float32Array;
  private readonly outHopR: Float32Array;

  constructor(
    contextSampleRate: number,
    engineSampleRate: number,
    workletHopSize: number,
    engineHopSize: number
  ) {
    this.contextSampleRate = contextSampleRate;
    this.engineSampleRate = engineSampleRate;
    this.workletHopSize = workletHopSize;
    this.engineHopSize = engineHopSize;
    this.isThreeToOne = contextSampleRate === engineSampleRate * 3;
    this.engChunkL = new Float32Array(engineHopSize);
    this.engChunkR = new Float32Array(engineHopSize);
    this.outHopL = new Float32Array(workletHopSize);
    this.outHopR = new Float32Array(workletHopSize);
  }

  getAdditionalDelaySamplesAtContextRate(): number {
    if (this.contextSampleRate === this.engineSampleRate) return 0;
    if (this.isThreeToOne) {
      // 24-sample decimation FIR group delay + 24-sample interpolation FIR group delay
      return 48;
    }
    // 1-block startup priming latency + cubic interpolation buffer delay
    return this.workletHopSize + Math.ceil((2 * this.contextSampleRate) / this.engineSampleRate) + 4;
  }

  reset(): void {
    this.decHistL.fill(0);
    this.decHistR.fill(0);
    this.intHistL.fill(0);
    this.intHistR.fill(0);
    this.decPhase = 0;
    this.inHistL = [0, 0, 0, 0];
    this.inHistR = [0, 0, 0, 0];
    this.inPhase = 0;
    this.outHistL = [0, 0, 0, 0];
    this.outHistR = [0, 0, 0, 0];
    this.outPhase = 0;
    this.engInFifoL.clear();
    this.engInFifoR.clear();
    this.ctxOutFifoL.clear();
    this.ctxOutFifoR.clear();
  }

  private pushContextInputSample(l: number, r: number): void {
    if (this.isThreeToOne) {
      this.decHistL.copyWithin(0, 1);
      this.decHistR.copyWithin(0, 1);
      this.decHistL[this.firTaps - 1] = l;
      this.decHistR[this.firTaps - 1] = r;
      if (this.decPhase === 0) {
        let accL = 0;
        let accR = 0;
        for (let k = 0; k < this.firTaps; k++) {
          accL += this.decHistL[k] * this.fir[k];
          accR += this.decHistR[k] * this.fir[k];
        }
        this.engInFifoL.pushSample(accL);
        this.engInFifoR.pushSample(accR);
      }
      this.decPhase = (this.decPhase + 1) % 3;
      return;
    }

    this.inHistL.shift();
    this.inHistL.push(l);
    this.inHistR.shift();
    this.inHistR.push(r);
    const step = this.contextSampleRate / this.engineSampleRate;
    while (this.inPhase < 1.0) {
      this.engInFifoL.pushSample(
        catmullRom(this.inHistL[0], this.inHistL[1], this.inHistL[2], this.inHistL[3], this.inPhase)
      );
      this.engInFifoR.pushSample(
        catmullRom(this.inHistR[0], this.inHistR[1], this.inHistR[2], this.inHistR[3], this.inPhase)
      );
      this.inPhase += step;
    }
    this.inPhase -= 1.0;
  }

  private pushEngineOutputSample(l: number, r: number): void {
    if (this.isThreeToOne) {
      for (let p = 0; p < 3; p++) {
        this.intHistL.copyWithin(0, 1);
        this.intHistR.copyWithin(0, 1);
        this.intHistL[this.firTaps - 1] = p === 0 ? l * 3 : 0;
        this.intHistR[this.firTaps - 1] = p === 0 ? r * 3 : 0;
        let accL = 0;
        let accR = 0;
        for (let k = 0; k < this.firTaps; k++) {
          accL += this.intHistL[k] * this.fir[k];
          accR += this.intHistR[k] * this.fir[k];
        }
        this.ctxOutFifoL.pushSample(accL);
        this.ctxOutFifoR.pushSample(accR);
      }
      return;
    }

    this.outHistL.shift();
    this.outHistL.push(l);
    this.outHistR.shift();
    this.outHistR.push(r);
    const step = this.engineSampleRate / this.contextSampleRate;
    while (this.outPhase < 1.0) {
      this.ctxOutFifoL.pushSample(
        catmullRom(this.outHistL[0], this.outHistL[1], this.outHistL[2], this.outHistL[3], this.outPhase)
      );
      this.ctxOutFifoR.pushSample(
        catmullRom(this.outHistR[0], this.outHistR[1], this.outHistR[2], this.outHistR[3], this.outPhase)
      );
      this.outPhase += step;
    }
    this.outPhase -= 1.0;
  }

  async processWorkletHop(
    inL: Float32Array,
    inR: Float32Array,
    runEngineHop: (engL: Float32Array, engR: Float32Array) => Promise<ResamplerHopOut>
  ): Promise<ResamplerHopOut> {
    for (let i = 0; i < inL.length; i++) {
      this.pushContextInputSample(inL[i], inR[i]);
    }

    let totalInferMs = 0;
    let anyDeduped = false;
    while (this.engInFifoL.length >= this.engineHopSize) {
      this.engInFifoL.popInto(this.engChunkL);
      this.engInFifoR.popInto(this.engChunkR);
      const res = await runEngineHop(this.engChunkL, this.engChunkR);
      totalInferMs += res.inferenceMs;
      anyDeduped = anyDeduped || res.dualMonoDeduped;
      for (let i = 0; i < res.left.length; i++) {
        this.pushEngineOutputSample(res.left[i], res.right[i]);
      }
    }

    if (!this.ctxOutFifoL.popInto(this.outHopL) || !this.ctxOutFifoR.popInto(this.outHopR)) {
      this.outHopL.fill(0);
      this.outHopR.fill(0);
    }

    return {
      left: this.outHopL,
      right: this.outHopR,
      inferenceMs: totalInferMs,
      dualMonoDeduped: anyDeduped,
    };
  }
}
