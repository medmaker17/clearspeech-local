// Run the browser's DSP and real WASM inference on the exact stereo samples
// supplied by verify_rust_parity.py. The binary files are interleaved f32.
import { readFileSync, writeFileSync } from 'node:fs';
import { AUTO_AUDIO } from '../../src/dsp/audio-options';
import { AudioSceneEngine } from '../../src/dsp/audio-scene';
import { AutoLeveler } from '../../src/dsp/auto-leveler';
import { DelayCompensatedMixer } from '../../src/dsp/delay-mix';
import { DpdfNetEngine } from '../../src/worker/engines/dpdfnet-engine';

const argv = process.argv.slice(2);
let modelId = 'dpdfnet_hr';
let benchHops = 0;
let legacyAuto = false;
const paths: string[] = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--model' && i + 1 < argv.length) {
    modelId = argv[++i];
  } else if (argv[i] === '--bench-hops' && i + 1 < argv.length) {
    benchHops = Number(argv[++i]);
  } else if (argv[i] === '--legacy-auto') {
    legacyAuto = true;
  } else {
    paths.push(argv[i]);
  }
}

const model =
  modelId === 'dpdfnet8_hr'
    ? 'models/permissive/dpdfnet8_48khz_hr'
    : 'models/permissive/dpdfnet2_48khz_hr';
const engine = new DpdfNetEngine();
await engine.init({
  modelBytes: Uint8Array.from(readFileSync(model + '.onnx')).buffer,
  meta: JSON.parse(readFileSync(model + '.meta.json', 'utf8')),
  backend: 'wasm',
  ortBaseUrl: new URL('.', import.meta.resolve('onnxruntime-web')).href,
  musicStrength: AUTO_AUDIO.musicStrength,
});

try {
  for (const path of paths) {
    const bytes = readFileSync(path);
    const samples = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    const { hopSize, sampleRate, algorithmicDelaySamples } = engine;
    if (samples.length % (2 * hopSize)) throw new Error('Expected complete stereo hops');
    engine.reset();
    const mixer = new DelayCompensatedMixer(algorithmicDelaySamples, 16384, sampleRate);
    const scene = new AudioSceneEngine(sampleRate);
    scene.setEnabled(AUTO_AUDIO.smartScenes);
    scene.setSfxMode(AUTO_AUDIO.sfxMode);
    mixer.setAudioScene(scene);
    mixer.setMusicStrength(AUTO_AUDIO.musicStrength);
    mixer.setVoiceClarity(AUTO_AUDIO.voiceClarity);
    mixer.setWetMix(AUTO_AUDIO.wetMix);
    mixer.setAutoLeveler(new AutoLeveler(sampleRate));
    mixer.setEnhancedAutoDsp(!legacyAuto);
    const left = new Float32Array(hopSize);
    const right = new Float32Array(hopSize);
    const outL = new Float32Array(hopSize);
    const outR = new Float32Array(hopSize);
    const hopTimesMs: number[] = [];
    for (let pos = 0; pos < samples.length; pos += 2 * hopSize) {
      for (let j = 0; j < hopSize; j++) {
        left[j] = samples[pos + 2 * j];
        right[j] = samples[pos + 2 * j + 1];
      }
      const t0 = performance.now();
      const wet = await engine.processHop(left, right);
      mixer.processBlock(left, right, wet.left, wet.right, outL, outR);
      if (benchHops > 0) hopTimesMs.push(performance.now() - t0);
      for (let j = 0; j < hopSize; j++) {
        samples[pos + 2 * j] = outL[j];
        samples[pos + 2 * j + 1] = outR[j];
      }
    }
    writeFileSync(path + '.out', samples);
    if (benchHops > 0 && hopTimesMs.length > 50) {
      const warmed = hopTimesMs.slice(50);
      warmed.sort((a, b) => a - b);
      const mean = warmed.reduce((a, b) => a + b, 0) / warmed.length;
      const p95 = warmed[Math.min(warmed.length - 1, Math.floor(warmed.length * 0.95))];
      console.log(
        JSON.stringify({ modelId, hops: warmed.length, meanMs: +mean.toFixed(3), p95Ms: +p95.toFixed(3) })
      );
    }
  }
} finally {
  await engine.dispose();
}
