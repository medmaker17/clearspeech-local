#!/usr/bin/env node
/**
 * Early compatibility & smoke test: load all fetched ONNX models in onnxruntime-web
 * (WASM in Node, and WASM + WebGPU in Brave if launched) to verify operator support
 * before building the full extension.
 */
import * as ort from 'onnxruntime-web';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
ort.env.wasm.wasmPaths = path.join(ROOT, 'node_modules/onnxruntime-web/dist/');
ort.env.wasm.numThreads = 1;
ort.env.wasm.simd = true;

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/models-manifest.json'), 'utf8'));

async function testSession(label, onnxPath, feedBuilder) {
  try {
    const bytes = fs.readFileSync(onnxPath);
    const t0 = performance.now();
    const session = await ort.InferenceSession.create(bytes, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });
    const loadMs = performance.now() - t0;
    const feeds = feedBuilder(session);
    const t1 = performance.now();
    const out = await session.run(feeds);
    const runMs = performance.now() - t1;
    const outShapes = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.dims]));
    console.log(`[PASS] ${label} | load=${loadMs.toFixed(1)}ms | 1-hop=${runMs.toFixed(2)}ms | outputs=${JSON.stringify(outShapes)}`);
    await session.release();
    return true;
  } catch (err) {
    console.error(`[FAIL] ${label}:`, err?.message || err);
    return false;
  }
}

async function main() {
  const dpPath = path.join(ROOT, 'models/permissive', manifest.permissive.dpdfnet_hr.file);
  const dpMeta = JSON.parse(fs.readFileSync(path.join(ROOT, 'models/permissive', manifest.permissive.dpdfnet_hr.metaFile), 'utf8'));
  await testSession('DPDFNet-HR (48kHz)', dpPath, (s) => ({
    [s.inputNames[0]]: new ort.Tensor('float32', new Float32Array(1 * 1 * 481 * 2), [1, 1, 481, 2]),
    [s.inputNames[1]]: new ort.Tensor('float32', new Float32Array(dpMeta.state_size), [dpMeta.state_size]),
  }));

  const feV1 = path.join(ROOT, 'models/permissive', manifest.permissive.fastenhancer.file);
  await testSession('FastEnhancer-S v1 (DFT op)', feV1, (s) => {
    const feeds = {};
    for (const inp of manifest.permissive.fastenhancer.v1Inputs) {
      const size = inp.shape.reduce((a, b) => a * b, 1);
      feeds[inp.name] = new ort.Tensor('float32', new Float32Array(size), inp.shape);
    }
    return feeds;
  });

  const feConv = path.join(ROOT, 'models/permissive', manifest.permissive.fastenhancer.convstftFile);
  await testSession('FastEnhancer-S convstft', feConv, (s) => {
    const feeds = {};
    for (const inp of manifest.permissive.fastenhancer.convstftInputs) {
      const size = inp.shape.reduce((a, b) => a * b, 1);
      feeds[inp.name] = new ort.Tensor('float32', new Float32Array(size), inp.shape);
    }
    return feeds;
  });

  if (manifest.nonCommercial?.stemgen_rt) {
    const sgPath = path.join(ROOT, 'models/non-commercial', manifest.nonCommercial.stemgen_rt.file);
    await testSession('StemgenRT Vocals (44.1kHz stereo)', sgPath, () => {
      const feeds = {};
      for (const inp of manifest.nonCommercial.stemgen_rt.inputs) {
        const size = inp.shape.reduce((a, b) => a * b, 1);
        feeds[inp.name] = new ort.Tensor('float32', new Float32Array(size), inp.shape);
      }
      return feeds;
    });
  }
}

main();
