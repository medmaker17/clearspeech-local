import { describe, expect, it } from 'vitest';
import { DelayCompensatedMixer } from '../src/dsp/delay-mix';

describe('Worklet wetHeadSample delay calibration', () => {
  it('aligns dry and wet at 50% mix with < 1e-6 error across 128-sample blocks and 480-sample hops', () => {
    const hopSize = 480;
    const targetQueueHops = 2;
    const algoDelay = 2400;
    const mixer = new DelayCompensatedMixer(hopSize + targetQueueHops * hopSize + algoDelay, 32768);
    mixer.setWetMix(0.5);

    const algoLine = new Float32Array(32768);
    let algoWrite = 0;
    const wetQueue: number[] = [];
    const pendingStarts: number[] = [];
    let wetHeadSample: number | null = null;
    let inCursor = 0;
    let inAccumPos = 0;
    let warmedUp = false;
    let delayCalibrated = false;
    const totalOut: number[] = [];
    const refDelayed: number[] = [];

    for (let block = 0; block < 60; block++) {
      const inL = new Float32Array(128);
      const inR = new Float32Array(128);
      for (let i = 0; i < 128; i++) {
        const s = 0.5 * Math.sin((2 * Math.PI * 440 * (inCursor + i)) / 48000);
        inL[i] = s;
        inR[i] = s;
      }

      let completedHop = false;
      let offset = 0;
      while (offset < 128) {
        const take = Math.min(128 - offset, hopSize - inAccumPos);
        for (let k = 0; k < take; k++) {
          algoLine[(algoWrite + k) % algoLine.length] = inL[offset + k];
        }
        algoWrite = (algoWrite + take) % algoLine.length;
        inAccumPos += take;
        offset += take;

        if (inAccumPos === hopSize) {
          pendingStarts.push(inCursor + offset - hopSize);
          completedHop = true;
          inAccumPos = 0;
        }
      }
      inCursor += 128;

      let wetL: Float32Array | null = null;
      let wetR: Float32Array | null = null;
      if (warmedUp && wetQueue.length >= 128) {
        wetL = new Float32Array(wetQueue.splice(0, 128));
        wetR = wetL;
        if (wetHeadSample !== null) wetHeadSample += 128;
      }

      const outL = new Float32Array(128);
      const outR = new Float32Array(128);
      mixer.processBlock(inL, inR, wetL, wetR, outL, outR);
      if (delayCalibrated && block >= 35) {
        for (let i = 0; i < 128; i++) {
          totalOut.push(outL[i]);
          refDelayed.push(wetL![i]);
        }
      }

      // Simulate workerPort.onmessage delivering HOP_OUT between process() blocks
      if (completedHop) {
        const originSample = pendingStarts.shift()!;
        for (let h = 0; h < hopSize; h++) {
          const rdIdx = (originSample - algoDelay + h + algoLine.length) % algoLine.length;
          wetQueue.push(algoLine[rdIdx]);
        }
        if (wetHeadSample === null) {
          wetHeadSample = originSample;
        }
        if (!warmedUp && wetQueue.length >= targetQueueHops * hopSize) {
          warmedUp = true;
          if (!delayCalibrated && wetHeadSample !== null) {
            delayCalibrated = true;
            const queueAndHopDelay = Math.max(hopSize, inCursor - wetHeadSample);
            mixer.setDelaySamples(queueAndHopDelay + algoDelay);
          }
        }
      }
    }

    let maxErr = 0;
    for (let i = 0; i < totalOut.length; i++) {
      maxErr = Math.max(maxErr, Math.abs(totalOut[i] - refDelayed[i]));
    }
    expect(maxErr).toBeLessThan(1e-6);
  });
});
