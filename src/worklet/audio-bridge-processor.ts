import type { MusicStrength } from '../dsp/audio-options';
import { AudioSceneEngine } from '../dsp/audio-scene';
import { AutoLeveler } from '../dsp/auto-leveler';
import { DelayCompensatedMixer, type BlockAudioMetrics } from '../dsp/delay-mix';
import type { SfxProtectionMode } from '../dsp/sfx-arbiter';

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: AudioWorkletNodeOptions);
  process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean;
}
declare function registerProcessor(name: string, processorCtor: typeof AudioWorkletProcessor): void;
declare const sampleRate: number;

class RingFifo {
  private readonly cap: number;
  private readonly bufL: Float32Array;
  private readonly bufR: Float32Array;
  private rd = 0;
  private wr = 0;
  private count = 0;

  constructor(capacity = 32768) {
    this.cap = capacity;
    this.bufL = new Float32Array(capacity);
    this.bufR = new Float32Array(capacity);
  }

  get length(): number {
    return this.count;
  }

  clear(): void {
    this.rd = 0;
    this.wr = 0;
    this.count = 0;
  }

  push(left: Float32Array, right: Float32Array): void {
    const n = left.length;
    if (this.count + n > this.cap) {
      // Drop oldest samples if overflowing to keep latency bounded
      const drop = this.count + n - this.cap;
      this.rd = (this.rd + drop) % this.cap;
      this.count -= drop;
    }
    for (let i = 0; i < n; i++) {
      this.bufL[this.wr] = left[i];
      this.bufR[this.wr] = right[i];
      this.wr = (this.wr + 1) % this.cap;
    }
    this.count += n;
  }

  pop(outL: Float32Array, outR: Float32Array): boolean {
    const n = outL.length;
    if (this.count < n) return false;
    for (let i = 0; i < n; i++) {
      outL[i] = this.bufL[this.rd];
      outR[i] = this.bufR[this.rd];
      this.rd = (this.rd + 1) % this.cap;
    }
    this.count -= n;
    return true;
  }

  drop(n: number): void {
    const d = Math.min(this.count, Math.max(0, Math.floor(n)));
    if (d <= 0) return;
    this.rd = (this.rd + d) % this.cap;
    this.count -= d;
  }
}

class AudioBridgeProcessor extends AudioWorkletProcessor {
  private hopSize = 128;
  private algorithmicDelaySamples = 128;
  private targetQueueHops = 2;

  private inAccumL = new Float32Array(512);
  private inAccumR = new Float32Array(512);
  private inAccumPos = 0;

  private readonly wetQueue = new RingFifo(32768);
  private readonly wetBlockL = new Float32Array(128);
  private readonly wetBlockR = new Float32Array(128);
  private readonly zeroBlock = new Float32Array(128);
  private readonly mixer = new DelayCompensatedMixer(384, 32768);
  private readonly audioScene = new AudioSceneEngine(sampleRate);
  private readonly autoLeveler = new AutoLeveler(sampleRate);

  private workerPort: MessagePort | null = null;
  private seq = 0;
  private generation = 0;
  private inputSampleCursor = 0;
  private wetHeadSample: number | null = null;
  private underruns = 0;
  private underrunInWindow = false;
  private warmedUp = false;
  private delayCalibrated = false;
  private statsCounter = 0;
  private statsSeq = 0;
  private totalWetDelaySamples = 384;
  private readonly audioMetrics: BlockAudioMetrics = {
    sumInSq: 0,
    sumOutSq: 0,
    sumDiffSq: 0,
    sampleCount: 0,
    peakLimiterHits: 0,
  };

  constructor(options?: AudioWorkletNodeOptions) {
    super();
    this.mixer.setSampleRate(sampleRate);
    this.mixer.setAudioScene(this.audioScene);
    this.mixer.setAutoLeveler(this.autoLeveler);
    const po = (options?.processorOptions ?? {}) as {
      hopSize?: number;
      algorithmicDelaySamples?: number;
      bypass?: boolean;
      wetMix?: number;
      smartScenes?: boolean;
      musicStrength?: MusicStrength;
      sfxMode?: SfxProtectionMode;
      voiceClarity?: boolean;
    };
    this.audioScene.setEnabled(po.smartScenes ?? true);
    this.audioScene.setSfxMode(po.sfxMode ?? 'standard');
    this.mixer.setMusicStrength(po.musicStrength ?? 'balanced');
    this.mixer.setVoiceClarity(po.voiceClarity ?? false);
    this.configure(
      po.hopSize ?? 128,
      po.algorithmicDelaySamples ?? 128,
      po.bypass ?? false,
      po.wetMix ?? 1.0
    );

    this.port.onmessage = (ev: MessageEvent) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'ATTACH_WORKER_PORT' && msg.port) {
        this.attachWorkerPort(msg.port as MessagePort);
      } else if (msg.type === 'SET_BYPASS') {
        this.mixer.setBypass(Boolean(msg.bypass));
      } else if (msg.type === 'SET_WET_MIX') {
        this.mixer.setWetMix(Number(msg.wetMix));
      } else if (msg.type === 'SET_SMART_SCENES') {
        this.audioScene.setEnabled(Boolean(msg.enabled));
      } else if (msg.type === 'SET_AUDIO_OPTIONS') {
        if (
          msg.musicStrength === 'off' ||
          msg.musicStrength === 'gentle' ||
          msg.musicStrength === 'balanced' ||
          msg.musicStrength === 'ultra'
        ) {
          this.mixer.setMusicStrength(msg.musicStrength);
        }
        if (
          msg.sfxMode === 'off' ||
          msg.sfxMode === 'standard' ||
          msg.sfxMode === 'extended'
        ) {
          this.audioScene.setSfxMode(msg.sfxMode);
        }
        if (typeof msg.voiceClarity === 'boolean') {
          this.mixer.setVoiceClarity(msg.voiceClarity);
        }
      } else if (msg.type === 'CONFIGURE') {
        if (typeof msg.smartScenes === 'boolean') {
          this.audioScene.setEnabled(msg.smartScenes);
        }
        if (msg.musicStrength) {
          this.mixer.setMusicStrength(msg.musicStrength as MusicStrength);
        }
        if (msg.sfxMode) {
          this.audioScene.setSfxMode(msg.sfxMode as SfxProtectionMode);
        }
        if (typeof msg.voiceClarity === 'boolean') {
          this.mixer.setVoiceClarity(msg.voiceClarity);
        }
        this.configure(msg.hopSize, msg.algorithmicDelaySamples, msg.bypass, msg.wetMix);
      } else if (msg.type === 'RESET') {
        this.resetQueues();
      }
    };
  }

  private configure(hopSize: number, algorithmicDelaySamples: number, bypass: boolean, wetMix: number): void {
    this.hopSize = hopSize;
    this.algorithmicDelaySamples = algorithmicDelaySamples;
    // Time-based jitter buffer: >=30 ms for small hops (<=256), 4 hops (40 ms) for 480, 3 hops for 512, 2 hops for >512
    this.targetQueueHops =
      hopSize <= 256
        ? Math.max(6, Math.ceil((sampleRate * 0.03) / hopSize))
        : hopSize <= 480
          ? 4
          : hopSize <= 512
            ? 3
            : 2;
    this.inAccumL = new Float32Array(hopSize);
    this.inAccumR = new Float32Array(hopSize);
    this.mixer.setBypass(bypass);
    this.mixer.setWetMix(wetMix);
    this.resetQueues();
  }

  private resetQueues(): void {
    this.generation += 1;
    this.inAccumPos = 0;
    this.inputSampleCursor = 0;
    this.wetHeadSample = null;
    this.wetQueue.clear();
    this.mixer.setUnderrunFade(true);
    this.mixer.reset();
    this.warmedUp = false;
    this.delayCalibrated = false;
    // Initial estimate before first wet hop returns: hopSize + targetQueue + algorithmicDelaySamples
    const queueReserve = Math.max(128, this.targetQueueHops * this.hopSize);
    this.totalWetDelaySamples = this.hopSize + queueReserve + this.algorithmicDelaySamples;
    this.mixer.setDelaySamples(this.totalWetDelaySamples);
  }

  private attachWorkerPort(port: MessagePort): void {
    if (this.workerPort) {
      this.workerPort.onmessage = null;
      this.workerPort.close();
    }
    this.workerPort = port;
    this.workerPort.onmessage = (ev: MessageEvent) => {
      const msg = ev.data;
      if (!msg) return;
      if (typeof msg.generation === 'number' && msg.generation !== this.generation) {
        return;
      }
      if (msg.type === 'HOP_DROPPED') {
        this.underruns += 1;
        this.underrunInWindow = true;
        this.warmedUp = false;
        this.delayCalibrated = false;
        this.wetQueue.clear();
        this.wetHeadSample = null;
        this.mixer.setUnderrunFade(true);
        return;
      }
      if (msg.type !== 'HOP_OUT') return;
      this.wetQueue.push(msg.left as Float32Array, msg.right as Float32Array);
      if (this.wetHeadSample === null && typeof msg.startSample === 'number') {
        this.wetHeadSample = msg.startSample;
      }
      const maxQueueSamples = Math.max(this.hopSize * 12, 5760);
      if (this.wetQueue.length > maxQueueSamples) {
        const targetSamples = this.targetQueueHops * this.hopSize;
        const excess = Math.max(0, this.wetQueue.length - targetSamples);
        this.wetQueue.drop(excess);
        if (this.wetHeadSample !== null) {
          this.wetHeadSample += excess;
          const queueAndHopDelay = Math.max(this.hopSize, this.inputSampleCursor - this.wetHeadSample);
          this.totalWetDelaySamples = queueAndHopDelay + this.algorithmicDelaySamples;
          this.mixer.setDelaySamples(this.totalWetDelaySamples);
        }
      }
      if (!this.warmedUp && this.wetQueue.length >= this.targetQueueHops * this.hopSize) {
        this.warmedUp = true;
        this.mixer.setUnderrunFade(false);
        if (!this.delayCalibrated && this.wetHeadSample !== null) {
          this.delayCalibrated = true;
          // Exact measured round-trip queue + hop delay + model algorithmic delay (calibrated once)
          const queueAndHopDelay = Math.max(this.hopSize, this.inputSampleCursor - this.wetHeadSample);
          this.totalWetDelaySamples = queueAndHopDelay + this.algorithmicDelaySamples;
          this.mixer.setDelaySamples(this.totalWetDelaySamples);
        }
      }
    };
    this.workerPort.start();
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;

    const outL = output[0];
    const outR = output[1] ?? output[0];
    const n = outL.length;

    const inL = input && input[0] ? input[0] : this.zeroBlock;
    const inR = input && input[1] ? input[1] : inL;

    // 1. Accumulate and send hops to inference worker
    if (this.workerPort) {
      let offset = 0;
      while (offset < n) {
        const take = Math.min(n - offset, this.hopSize - this.inAccumPos);
        this.inAccumL.set(inL.subarray(offset, offset + take), this.inAccumPos);
        this.inAccumR.set(inR.subarray(offset, offset + take), this.inAccumPos);
        this.inAccumPos += take;
        offset += take;

        if (this.inAccumPos === this.hopSize) {
          const hopL = new Float32Array(this.inAccumL);
          const hopR = new Float32Array(this.inAccumR);
          const startSample = this.inputSampleCursor + offset - this.hopSize;
          this.workerPort.postMessage(
            {
              type: 'HOP',
              left: hopL,
              right: hopR,
              seq: this.seq++,
              startSample,
              generation: this.generation,
            },
            [hopL.buffer, hopR.buffer]
          );
          this.inAccumPos = 0;
        }
      }
    }
    this.inputSampleCursor += n;

    // 2. Pop processed wet block (with predictive low-water pre-fade before underrun)
    let wetL: Float32Array | null = null;
    let wetR: Float32Array | null = null;
    if (this.warmedUp) {
      if (this.wetQueue.pop(this.wetBlockL, this.wetBlockR)) {
        if (this.wetHeadSample !== null) {
          this.wetHeadSample += this.wetBlockL.length;
        }
        wetL = this.wetBlockL;
        wetR = this.wetBlockR;
        this.mixer.setUnderrunFade(this.wetQueue.length < 256);
      } else {
        this.underruns += 1;
        this.underrunInWindow = true;
        this.warmedUp = false;
        this.delayCalibrated = false;
        this.mixer.setUnderrunFade(true);
        if (this.wetQueue.length === 0) {
          this.wetHeadSample = null;
        }
      }
    } else {
      this.mixer.setUnderrunFade(true);
    }

    // 3. Delay-compensated Dry/Wet mix & Instant Bypass (preserves delaySamples!)
    this.mixer.processBlock(inL, inR, wetL, wetR, outL, outR, this.audioMetrics);

    this.statsCounter += 1;
    if (this.statsCounter >= 187) {
      // ~0.5s at 48kHz / 128 samples
      this.statsCounter = 0;
      const cnt = Math.max(1, this.audioMetrics.sampleCount);
      const inputRms = Math.sqrt(this.audioMetrics.sumInSq / cnt);
      const outputRms = Math.sqrt(this.audioMetrics.sumOutSq / cnt);
      const diffRms = Math.sqrt(this.audioMetrics.sumDiffSq / cnt);
      const peakLimiterActive = (this.audioMetrics.peakLimiterHits ?? 0) > 0;
      const underrunActive = this.underrunInWindow;
      this.audioMetrics.sumInSq = 0;
      this.audioMetrics.sumOutSq = 0;
      this.audioMetrics.sumDiffSq = 0;
      this.audioMetrics.sampleCount = 0;
      this.audioMetrics.peakLimiterHits = 0;
      this.underrunInWindow = false;

      const sceneTelem = this.audioScene.getTelemetry();
      sceneTelem.peakLimiterActive = peakLimiterActive;
      sceneTelem.underrunActive = underrunActive;
      sceneTelem.musicReductionDb = +this.mixer.getMusicReductionDb().toFixed(1);

      this.port.postMessage({
        type: 'WORKLET_STATS',
        statsSeq: ++this.statsSeq,
        underruns: this.underruns,
        measuredDelaySamples: this.mixer.getDelaySamples(),
        measuredLatencyMs: this.mixer.getMeasuredLatencyMs(sampleRate),
        queuedSamples: this.wetQueue.length,
        musicGate: +sceneTelem.wetGain.toFixed(3),
        musicReductionDb: sceneTelem.musicReductionDb,
        sceneTelemetry: sceneTelem,
        audioMetrics: { inputRms, outputRms, diffRms },
      });
    }

    return true;
  }
}

registerProcessor('audio-bridge-processor', AudioBridgeProcessor);
