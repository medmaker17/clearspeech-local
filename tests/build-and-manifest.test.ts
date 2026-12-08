import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

describe('Build verification & manifest preservation', () => {
  it('fails loudly with an actionable message when required models are missing', () => {
    const emptyModels = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-models-'));
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'tmp-dist-'));
    try {
      expect(() =>
        execFileSync(
          'node',
          [
            path.join(ROOT, 'scripts/build-extension.mjs'),
            '--mode=permissive',
            `--models-dir=${emptyModels}`,
            `--out-dir=${tmpOut}`,
          ],
          { encoding: 'utf8', stdio: 'pipe' }
        )
      ).toThrow();
    } finally {
      fs.rmSync(emptyModels, { recursive: true, force: true });
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it('keeps both permissive and nonCommercial.stemgen_rt entries in models-manifest.json', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/models-manifest.json'), 'utf8'));
    expect(manifest.permissive?.dpdfnet_hr?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.permissive?.fastenhancer?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.nonCommercial?.stemgen_rt?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.nonCommercial?.stemgen_rt?.weightsLicense).toBe('CC-BY-NC-SA-4.0');
  });

  it('pins native build tools with SHA-256 digests and forbids continuous release URLs', () => {
    const tools = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/native-tools-manifest.json'), 'utf8'));
    for (const [key, entry] of Object.entries(tools) as [string, { version: string; url: string; sha256: string }][]) {
      expect(entry.version.length, `${key} version`).toBeGreaterThan(0);
      expect(entry.url.startsWith('https://'), `${key} https`).toBe(true);
      expect(entry.url.includes('/continuous/'), `${key} no continuous`).toBe(false);
      expect(entry.sha256, `${key} sha256`).toMatch(/^[a-f0-9]{64}$/);
    }
    const fetchPy = fs.readFileSync(path.join(ROOT, 'scripts/fetch_native_deps.py'), 'utf8');
    const buildNativeJs = fs.readFileSync(path.join(ROOT, 'scripts/build-native-apps.mjs'), 'utf8');
    expect(fetchPy).not.toMatch(/https:\/\/[^\s"']*\/continuous\//);
    expect(buildNativeJs).toContain('--runtime-file');
  });
});
