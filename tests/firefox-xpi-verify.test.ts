import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyFirefoxXpi } from '../scripts/verify-firefox-xpi.mjs';

describe('Firefox XPI signature verifier', () => {
  it('fails loudly on unsigned archives and on forged/incomplete META-INF signatures', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-xpi-verify-'));
    try {
      const srcDir = path.join(tmp, 'src');
      fs.mkdirSync(srcDir, { recursive: true });
      fs.writeFileSync(path.join(srcDir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Test', version: '0.2.2' }));

      const unsignedXpi = path.join(tmp, 'unsigned.xpi');
      execFileSync('zip', ['-qr', unsignedXpi, '.'], { cwd: srcDir });
      expect(() => verifyFirefoxXpi(unsignedXpi)).toThrow(/UNSIGNED_XPI/);

      // Add fake META-INF files without valid Mozilla DER PKCS#7 signature -> must still fail!
      const metaInf = path.join(srcDir, 'META-INF');
      fs.mkdirSync(metaInf, { recursive: true });
      fs.writeFileSync(path.join(metaInf, 'manifest.mf'), 'Manifest-Version: 1.0\n');
      fs.writeFileSync(path.join(metaInf, 'mozilla.sf'), 'Signature-Version: 1.0\n');
      fs.writeFileSync(path.join(metaInf, 'mozilla.rsa'), Buffer.alloc(256, 0xaa));

      const forgedXpi = path.join(tmp, 'forged.xpi');
      execFileSync('zip', ['-qr', forgedXpi, '.'], { cwd: srcDir });
      expect(() => verifyFirefoxXpi(forgedXpi)).toThrow(/UNSIGNED_XPI/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
