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
});
