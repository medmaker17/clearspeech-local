#!/usr/bin/env node
/**
 * Generates deterministic golden DSP test vectors directly from the TypeScript
 * DSP modules in src/dsp into Rust test fixtures.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT_PATH = path.join(ROOT, 'rust/crates/clearspeech-dsp/tests/fixtures/dsp_golden.json');

function resolveEsbuild() {
  const candidates = [
    path.join(ROOT, 'node_modules/.bin/esbuild'),
    path.resolve(ROOT, '../../..', 'Downloads/evreything/node_modules/.bin/esbuild'),
    '/home/medbr/Downloads/evreything/node_modules/.bin/esbuild',
    'esbuild',
  ];
  for (const c of candidates) {
    if (c === 'esbuild' || fs.existsSync(c)) return c;
  }
  throw new Error('esbuild binary not found');
}

function makeCleanSpeech(totalSamples, sr = 48000, amp = 0.25) {
  const x = new Float32Array(totalSamples);
  const period = Math.round(0.36 * sr);
  const active = Math.round(0.22 * sr);
  for (let i = 0; i < totalSamples; i++) {
    const pos = i % period;
    if (pos < active) {
      const env = Math.sin((Math.PI * pos) / active);
      x[i] =
        amp *
        env *
        (0.7 * Math.sin((2 * Math.PI * 180 * i) / sr) +
          0.3 * Math.sin((2 * Math.PI * 420 * i) / sr));
    }
  }
  return x;
}

function makeMusicBed(totalSamples, sr = 48000, amp = 0.15) {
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

function runGuardHops(CleanSpeechGuard, dry, wet, sr = 48000) {
  const guard = new CleanSpeechGuard(sr);
  const hopSamples = Math.max(128, Math.round(sr * 0.01));
  const gates = [];
  const out = new Float32Array(dry.length);
  let accum = 0;
  for (let i = 0; i < dry.length; i++) {
    const g = guard.stepSample(dry[i], dry[i], wet[i], wet[i]);
    out[i] = dry[i] * (1 - g) + wet[i] * g;
    accum++;
    if (accum >= hopSamples) {
      accum = 0;
      gates.push(guard.getGate());
    }
  }
  return { gates, out };
}

// Exercise the same delayed bins with a strong center, partial confidence,
// fully correlated panned mono, anti-phase stereo and an isolated high note.
function spatialCases(SpatialGuide) {
  const guide = new SpatialGuide();
  return [
    [0.25, 1, 0.8], [0.07, 1, 0.8], [0, 0.75, 0.8], [0, -1, 0.8], [0.25, 1, 0],
  ].map(([side, pan, low]) => {
    const left = new Float32Array(962);
    const right = new Float32Array(962);
    left.set([1, -0.5], 10);
    right.set([pan, -0.5 * pan], 10);
    left.set([0.25, side], 40);
    right.set([0.25 * pan, -side], 40);
    guide.analyze(left, right);
    const power = new Float64Array(481);
    power[5] = low;
    power[20] = 0.5;
    const wet = new Float32Array(962);
    wet.set([0.2, -0.1], 10);
    wet.set([0.15, 0.05], 40);
    guide.refine(left, wet, power, new Float64Array(481).fill(0.2), 0.85, 0.75);
    return { side, pan, low, confidence: guide.confidence, wet: [wet[10], wet[11], wet[40], wet[41]] };
  });
}

async function main() {
  const esbuild = resolveEsbuild();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-dsp-golden-'));
  const entryTs = path.join(tmpDir, 'entry.ts');
  const bundleMjs = path.join(tmpDir, 'bundle.mjs');

  fs.writeFileSync(
    entryTs,
    `
export { createSqrtHannWindow, Fft512, FFT_LEN_512, FREQ_BINS_512 } from ${JSON.stringify(path.join(ROOT, 'src/dsp/fft512.ts'))};
export { createVorbisWindow, Fft960, FFT_LEN_960, FREQ_BINS_960 } from ${JSON.stringify(path.join(ROOT, 'src/dsp/fft960.ts'))};
export { CleanSpeechGuard } from ${JSON.stringify(path.join(ROOT, 'src/dsp/clean-speech-guard.ts'))};
export { AudioSceneEngine } from ${JSON.stringify(path.join(ROOT, 'src/dsp/audio-scene.ts'))};
export { DelayCompensatedMixer, safetyPeakLimit } from ${JSON.stringify(path.join(ROOT, 'src/dsp/delay-mix.ts'))};
export { AutoLeveler } from ${JSON.stringify(path.join(ROOT, 'src/dsp/auto-leveler.ts'))};
export { SpatialGuide } from ${JSON.stringify(path.join(ROOT, 'src/dsp/spatial.ts'))};
export { DualMonoTracker } from ${JSON.stringify(path.join(ROOT, 'src/dsp/dual-mono.ts'))};
export { StreamingStereoResampler } from ${JSON.stringify(path.join(ROOT, 'src/dsp/resampler.ts'))};
`
  );

  try {
    execFileSync(esbuild, [entryTs, '--bundle', '--format=esm', '--platform=node', `--outfile=${bundleMjs}`], {
      stdio: 'pipe',
    });
    const dsp = await import(pathToFileURL(bundleMjs).href);

    // 1. Windows
    const vorbis960 = Array.from(dsp.createVorbisWindow(960));
    const sqrtHann512 = Array.from(dsp.createSqrtHannWindow(512));

    // 2. FFT512
    const fft512 = new dsp.Fft512();
    const in512 = new Float32Array(512);
    for (let i = 0; i < 512; i++) {
      in512[i] = 0.4 * Math.sin((2 * Math.PI * 17 * i) / 512) + 0.25 * Math.cos((2 * Math.PI * 53 * i) / 512);
    }
    const spec512 = new Float32Array(257 * 2);
    const recon512 = new Float32Array(512);
    fft512.rfft(in512, spec512);
    fft512.irfft(spec512, recon512);

    // 3. FFT960
    const fft960 = new dsp.Fft960();
    const in960 = new Float32Array(960);
    for (let i = 0; i < 960; i++) {
      in960[i] = 0.6 * Math.sin((2 * Math.PI * 17 * i) / 960) + 0.35 * Math.cos((2 * Math.PI * 123 * i) / 960);
    }
    const spec960 = new Float32Array(481 * 2);
    const recon960 = new Float32Array(960);
    fft960.rfft(in960, spec960);
    fft960.irfft(spec960, recon960);

    // 4. CleanSpeechGuard (5 scenarios)
    const sr = 48000;
    // 4a. Warmup digital silence (100ms) then music (1.5s)
    const nWarm = Math.round(sr * 1.6);
    const dryWarm = new Float32Array(nWarm);
    const musicWarm = makeMusicBed(nWarm - 4800, sr, 0.18);
    dryWarm.set(musicWarm, 4800);
    const wetWarm = new Float32Array(nWarm);
    const scWarm = runGuardHops(dsp.CleanSpeechGuard, dryWarm, wetWarm, sr);

    // 4b. Clean speech with collapsed syllables
    const nSp = sr * 2;
    const drySp = makeCleanSpeech(nSp, sr, 0.25);
    const wetSp = new Float32Array(drySp);
    const period = Math.round(0.36 * sr);
    for (let i = 0; i < nSp; i++) {
      const pos = i % period;
      if (pos >= Math.round(0.06 * sr) && pos < Math.round(0.14 * sr)) wetSp[i] = 0;
    }
    const scSp = runGuardHops(dsp.CleanSpeechGuard, drySp, wetSp, sr);

    // 4c. Continuous music
    const dryMus = makeMusicBed(sr * 2, sr, 0.18);
    const scMus = runGuardHops(dsp.CleanSpeechGuard, dryMus, new Float32Array(sr * 2), sr);

    // 4d. Mixed 0 dB, +10 dB, +20 dB
    const sp2 = makeCleanSpeech(sr * 2, sr, 0.25);
    const dryMix0 = new Float32Array(sr * 2);
    const dryMix10 = new Float32Array(sr * 2);
    const dryMix20 = new Float32Array(sr * 2);
    const m0 = makeMusicBed(sr * 2, sr, 0.25);
    const m10 = makeMusicBed(sr * 2, sr, 0.25 / Math.SQRT10);
    const m20 = makeMusicBed(sr * 2, sr, 0.025);
    for (let i = 0; i < sr * 2; i++) {
      dryMix0[i] = sp2[i] + m0[i];
      dryMix10[i] = sp2[i] + m10[i];
      dryMix20[i] = sp2[i] + m20[i];
    }
    const scMix0 = runGuardHops(dsp.CleanSpeechGuard, dryMix0, sp2, sr);
    const scMix10 = runGuardHops(dsp.CleanSpeechGuard, dryMix10, sp2, sr);
    const scMix20 = runGuardHops(dsp.CleanSpeechGuard, dryMix20, sp2, sr);

    // 4e. Post-music -> silence -> clean speech transition
    const segM = makeMusicBed(sr, sr, 0.18);
    const segZ = new Float32Array(Math.round(sr * 0.5));
    const segS = makeCleanSpeech(sr * 2, sr, 0.25);
    const dryTrans = new Float32Array(segM.length + segZ.length + segS.length);
    const wetTrans = new Float32Array(dryTrans.length);
    dryTrans.set(segM, 0);
    dryTrans.set(segS, segM.length + segZ.length);
    wetTrans.set(segS, segM.length + segZ.length);
    for (let i = 0; i < segS.length; i++) {
      const pos = i % period;
      if (pos >= Math.round(0.06 * sr) && pos < Math.round(0.14 * sr)) {
        wetTrans[segM.length + segZ.length + i] = 0;
      }
    }
    const scTrans = runGuardHops(dsp.CleanSpeechGuard, dryTrans, wetTrans, sr);

    // 5. DelayCompensatedMixer + safetyPeakLimit
    const mixer = new dsp.DelayCompensatedMixer(128, 2048);
    const mInL = new Float32Array(256);
    const mInR = new Float32Array(256);
    const mWetL = new Float32Array(256);
    const mWetR = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      mInL[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5;
      mInR[i] = Math.cos((2 * Math.PI * 660 * i) / 48000) * 0.4;
      mWetL[i] = Math.sin((2 * Math.PI * 1000 * i) / 48000) * 0.3;
      mWetR[i] = mWetL[i];
    }
    const mOutL1 = new Float32Array(256);
    const mOutR1 = new Float32Array(256);
    const metrics = { sumInSq: 0, sumOutSq: 0, sumDiffSq: 0, sampleCount: 0 };
    mixer.setWetMix(0.75);
    mixer.processBlock(mInL, mInR, mWetL, mWetR, mOutL1, mOutR1, metrics);
    mixer.setBypass(true);
    const mOutL2 = new Float32Array(256);
    const mOutR2 = new Float32Array(256);
    mixer.processBlock(mInL, mInR, mWetL, mWetR, mOutL2, mOutR2, metrics);

    const limitInputs = [-1.5, -0.99, -0.98, -0.97, 0.0, 0.5, 0.98, 0.99, 1.5];
    const limitOutputs = limitInputs.map((x) => dsp.safetyPeakLimit(x));

    // 6. DualMonoTracker
    const dm = new dsp.DualMonoTracker(48000, 2.5);
    const dmMonoL = new Float32Array(480).fill(0.25);
    const dmMonoR = new Float32Array(480).fill(0.25);
    const dmStereoR = new Float32Array(480).fill(-0.25);
    const dmDecisions = [];
    for (let i = 0; i < 2; i++) {
      const d = dm.step(dmMonoL, dmMonoR);
      dmDecisions.push([d.runRight, d.syncRightFromLeft]);
    }
    for (let i = 0; i < 3; i++) {
      const d = dm.step(dmMonoL, dmStereoR);
      dmDecisions.push([d.runRight, d.syncRightFromLeft]);
    }
    for (let i = 0; i < 252; i++) {
      const d = dm.step(dmMonoL, dmMonoR);
      dmDecisions.push([d.runRight, d.syncRightFromLeft]);
    }

    // 7. StreamingStereoResampler 3:1 (impulse + sine) and 48k<->44.1k
    const res3 = new dsp.StreamingStereoResampler(48000, 16000, 768, 256);
    const impOut = [];
    for (let b = 0; b < 3; b++) {
      const iL = new Float32Array(768);
      const iR = new Float32Array(768);
      if (b === 0) iL[100] = 1.0;
      const r = await res3.processWorkletHop(iL, iR, async (eL, eR) => ({
        left: new Float32Array(eL),
        right: new Float32Array(eR),
        inferenceMs: 0,
        dualMonoDeduped: false,
      }));
      impOut.push(...r.left);
    }

    const res44 = new dsp.StreamingStereoResampler(48000, 44100, 512, 128);
    const out44 = [];
    for (let b = 0; b < 8; b++) {
      const iL = new Float32Array(512);
      const iR = new Float32Array(512);
      for (let i = 0; i < 512; i++) {
        const s = 0.4 * Math.sin((2 * Math.PI * 440 * (b * 512 + i)) / 48000);
        iL[i] = s;
        iR[i] = s;
      }
      const r = await res44.processWorkletHop(iL, iR, async (eL, eR) => ({
        left: new Float32Array(eL),
        right: new Float32Array(eR),
        inferenceMs: 0,
        dualMonoDeduped: false,
      }));
      out44.push(...r.left);
    }

    const golden = {
      windows: { vorbis960, sqrtHann512 },
      fft512: { input: Array.from(in512), specRi: Array.from(spec512), recon: Array.from(recon512) },
      fft960: { input: Array.from(in960), specRi: Array.from(spec960), recon: Array.from(recon960) },
      cleanSpeechGuard: {
        warmupSilenceThenMusicGates: scWarm.gates,
        cleanSpeechCollapsedGates: scSp.gates,
        continuousMusicGates: scMus.gates,
        mixed0DbGates: scMix0.gates,
        mixedPlus10DbGates: scMix10.gates,
        mixedPlus20DbGates: scMix20.gates,
        postMusicSilenceTransitionGates: scTrans.gates,
      },
      delayMix: {
        outL1: Array.from(mOutL1),
        outR1: Array.from(mOutR1),
        outL2: Array.from(mOutL2),
        outR2: Array.from(mOutR2),
        metrics,
        limitInputs,
        limitOutputs,
      },
      dualMono: { decisions: dmDecisions },
      resampler: {
        threeToOneImpulseOut: impOut,
        rational44kDelayEstimate: res44.getAdditionalDelaySamplesAtContextRate(),
        rational44kOut: out44,
      },
      audioScene: (() => {
        const eng = new dsp.AudioSceneEngine(sr);
        const gates = [];
        const states = [];
        // 50ms warmup silence (5 hops) + 1.2s clean speech (120 hops) + 0.3s sudden music (30 hops) + 0.5s silence (50 hops)
        const totalHops = 5 + 120 + 30 + 50;
        for (let h = 0; h < totalHops; h++) {
          for (let i = 0; i < 480; i++) {
            const idx = h * 480 + i;
            let d = 0;
            let w = 0;
            if (h >= 5 && h < 125) {
              const syll = 0.2 + 0.8 * Math.max(0, Math.sin((2 * Math.PI * 3.0 * idx) / sr));
              d = 0.18 * syll * Math.sin((2 * Math.PI * 190 * idx) / sr);
              w = d * 0.99;
            } else if (h >= 125 && h < 155) {
              d = 0.30 * Math.sin((2 * Math.PI * 330 * idx) / sr);
              w = 0.0;
            }
            eng.stepSample(d, d, w, w);
          }
          gates.push(eng.getGate());
          states.push(eng.getState());
        }
        return { gates, states };
      })(),
      enhancedAuto: (() => {
        // 1.5 s deterministic stereo stream exercising:
        //   0.00-0.10s warmup silence
        //   0.10-0.45s centered speech + wide stereo music (triggers wet stereo projection)
        //   0.45-0.85s music-only controlled pause (triggers enhanced pause gate to 0.14 + leveler hold)
        //   0.85-1.05s quiet centered speech return + wide music (triggers fast onset open)
        //   1.05-1.25s polarity-reversed wet + music (triggers stereo unity restore)
        //   1.25-1.50s hard-panned L speech + music (keeps stereo unity)
        const total = Math.round(sr * 1.5);
        const dryL = new Float32Array(total);
        const dryR = new Float32Array(total);
        const wetL = new Float32Array(total);
        const wetR = new Float32Array(total);
        for (let i = 0; i < total; i++) {
          const t = i / sr;
          if (t < 0.10) continue;
          const mMid = 0.16 * Math.sin(2 * Math.PI * 190 * t) + 0.10 * Math.sin(2 * Math.PI * 330 * t);
          const mSide = 0.12 * Math.sin(2 * Math.PI * 277 * t + 0.7) + 0.08 * Math.cos(2 * Math.PI * 415 * t);
          const mL = mMid + mSide;
          const mR = mMid - mSide;
          const sp = 0.12 * Math.sin(2 * Math.PI * 220 * t) + 0.06 * Math.sin(2 * Math.PI * 520 * t);
          if (t < 0.45) {
            dryL[i] = sp + mL;
            dryR[i] = sp + mR;
            wetL[i] = sp + 0.12 * mL;
            wetR[i] = sp + 0.12 * mR;
          } else if (t < 0.85) {
            dryL[i] = mL;
            dryR[i] = mR;
            wetL[i] = 0.015 * mL;
            wetR[i] = 0.015 * mR;
          } else if (t < 1.05) {
            dryL[i] = 0.35 * sp + mL;
            dryR[i] = 0.35 * sp + mR;
            wetL[i] = 0.35 * sp + 0.05 * mL;
            wetR[i] = 0.35 * sp + 0.05 * mR;
          } else if (t < 1.25) {
            dryL[i] = sp + mL;
            dryR[i] = -sp + mR;
            wetL[i] = sp + 0.05 * mL;
            wetR[i] = -sp + 0.05 * mR;
          } else {
            dryL[i] = sp + mL;
            dryR[i] = mR;
            wetL[i] = sp + 0.02 * mL;
            wetR[i] = 0.02 * mR;
          }
        }
        const runPart = (blockSize) => {
          const mx = new dsp.DelayCompensatedMixer(0, 4096, sr);
          const sc = new dsp.AudioSceneEngine(sr);
          sc.setEnabled(true);
          mx.setAudioScene(sc);
          mx.setAutoLeveler(new dsp.AutoLeveler(sr));
          mx.setMusicStrength('balanced');
          mx.setWetMix(1.0);
          mx.setEnhancedAutoDsp(true);
          const outL = new Float32Array(total);
          const outR = new Float32Array(total);
          for (let pos = 0; pos < total; pos += blockSize) {
            const end = Math.min(total, pos + blockSize);
            mx.processBlock(
              dryL.subarray(pos, end),
              dryR.subarray(pos, end),
              wetL.subarray(pos, end),
              wetR.subarray(pos, end),
              outL.subarray(pos, end),
              outR.subarray(pos, end)
            );
          }
          return { outL, outR };
        };
        const r480 = runPart(480);
        const r128 = runPart(128);
        let maxPartDiff = 0;
        for (let i = 0; i < total; i++) {
          maxPartDiff = Math.max(
            maxPartDiff,
            Math.abs(r480.outL[i] - r128.outL[i]),
            Math.abs(r480.outR[i] - r128.outR[i])
          );
        }
        if (maxPartDiff > 1e-6) {
          throw new Error(`480 vs 128 partition mismatch: ${maxPartDiff}`);
        }
        // Sample every 120th sample (2.5 ms) to keep golden JSON compact yet dense
        const stride = 120;
        const sampledL = [];
        const sampledR = [];
        for (let i = 0; i < total; i += stride) {
          sampledL.push(r480.outL[i]);
          sampledR.push(r480.outR[i]);
        }
        return { total, stride, sampledL, sampledR };
      })(),
    };

    fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
    fs.writeFileSync(OUT_PATH, JSON.stringify(golden));
    const spatialPath = path.join(path.dirname(OUT_PATH), 'spatial_golden.json');
    fs.writeFileSync(spatialPath, JSON.stringify(spatialCases(dsp.SpatialGuide), null, 2) + '\n');
    console.log(`Wrote golden fixtures to ${OUT_PATH} (${(fs.statSync(OUT_PATH).size / 1024).toFixed(1)} KB)`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
