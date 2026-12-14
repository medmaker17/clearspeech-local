import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

function readVarint(buf: Buffer, offset: number): [number, number] {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [result >>> 0, pos];
    shift += 7;
  }
  throw new Error('Truncated varint');
}

describe('Mobile builds & release packages', () => {
  it('builds dist-mobile-chromium & dist-mobile-firefox cleanly without forbidden permissions or optional weights', () => {
    execFileSync('node', [path.join(ROOT, 'scripts/package-mobile.mjs')], { stdio: 'pipe' });

    const chromManifest = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'dist-mobile-chromium/manifest.json'), 'utf8')
    );
    expect(chromManifest.manifest_version).toBe(3);
    expect(chromManifest.permissions).toEqual(['activeTab', 'scripting', 'tabs', 'storage']);
    expect(chromManifest.host_permissions).toEqual(['http://*/*', 'https://*/*']);
    expect(chromManifest.background.service_worker).toBe('background.js');

    const ffManifest = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'dist-mobile-firefox/manifest.json'), 'utf8')
    );
    expect(ffManifest.manifest_version).toBe(3);
    expect(ffManifest.permissions).toEqual(['activeTab', 'scripting', 'tabs', 'storage']);
    expect(ffManifest.host_permissions).toEqual(['http://*/*', 'https://*/*']);
    expect(ffManifest.background.scripts).toEqual(['background.js']);
    expect(ffManifest.browser_specific_settings?.gecko_android?.strict_min_version).toBe('121.0');

    for (const dir of ['dist-mobile-chromium', 'dist-mobile-firefox']) {
      expect(fs.existsSync(path.join(ROOT, dir, 'models/non-commercial'))).toBe(false);
      expect(fs.existsSync(path.join(ROOT, dir, 'prepare.html'))).toBe(true);
      expect(fs.existsSync(path.join(ROOT, dir, 'prepare.css'))).toBe(true);
      expect(fs.existsSync(path.join(ROOT, dir, 'prepare.js'))).toBe(true);
      expect(fs.existsSync(path.join(ROOT, dir, 'models/permissive/fastenhancer_s.onnx'))).toBe(true);
      expect(fs.existsSync(path.join(ROOT, dir, 'models/permissive/fastenhancer_t.onnx'))).toBe(true);
      expect(fs.existsSync(path.join(ROOT, dir, 'models/permissive/fastenhancer_m.onnx'))).toBe(true);
      expect(fs.existsSync(path.join(ROOT, dir, 'models/permissive/gtcrn_simple.onnx'))).toBe(true);
      expect(fs.existsSync(path.join(ROOT, dir, 'models/permissive/dpdfnet2_48khz_hr.onnx'))).toBe(true);
      expect(fs.existsSync(path.join(ROOT, dir, 'models/permissive/dpdfnet8_48khz_hr.onnx'))).toBe(true);
    }

    // Verify CRX3 magic, header, and RSA-SHA256 signature + unsigned Firefox dev ZIP (no fake unsigned .xpi)
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const crxPath = path.join(ROOT, `release/clearspeech-local-mobile-chromium-v${pkg.version}.crx`);
    const ffDevZip = path.join(ROOT, `release/clearspeech-local-mobile-firefox-v${pkg.version}-unsigned-dev.zip`);
    const ffUnsignedXpi = path.join(ROOT, `release/clearspeech-local-mobile-firefox-v${pkg.version}.xpi`);
    expect(fs.existsSync(ffDevZip)).toBe(true);
    expect(fs.existsSync(ffUnsignedXpi)).toBe(false);
    const crx = fs.readFileSync(crxPath);
    expect(crx.subarray(0, 4).toString('ascii')).toBe('Cr24');
    expect(crx.readUInt32LE(4)).toBe(3);
    const headerLen = crx.readUInt32LE(8);
    const header = crx.subarray(12, 12 + headerLen);
    const zipBytes = crx.subarray(12 + headerLen);

    let pos = 0;
    let pubDer: Buffer | null = null;
    let sig: Buffer | null = null;
    let signedData: Buffer | null = null;
    while (pos < header.length) {
      const [tag, afterTag] = readVarint(header, pos);
      const field = tag >>> 3;
      const [len, start] = readVarint(header, afterTag);
      const val = header.subarray(start, start + len);
      pos = start + len;
      if (field === 2) {
        let p2 = 0;
        while (p2 < val.length) {
          const [t2, a2] = readVarint(val, p2);
          const f2 = t2 >>> 3;
          const [l2, s2] = readVarint(val, a2);
          const v2 = val.subarray(s2, s2 + l2);
          p2 = s2 + l2;
          if (f2 === 1) pubDer = v2;
          if (f2 === 2) sig = v2;
        }
      } else if (field === 10000) {
        signedData = val;
      }
    }
    expect(pubDer).not.toBeNull();
    expect(sig).not.toBeNull();
    expect(signedData).not.toBeNull();

    const verifier = crypto.createVerify('RSA-SHA256');
    const signedLen = Buffer.alloc(4);
    signedLen.writeUInt32LE(signedData!.length, 0);
    verifier.update(Buffer.from('CRX3 SignedData\x00', 'ascii'));
    verifier.update(signedLen);
    verifier.update(signedData!);
    verifier.update(zipBytes);
    const pubKey = crypto.createPublicKey({ key: pubDer!, format: 'der', type: 'spki' });
    expect(verifier.verify(pubKey, sig!)).toBe(true);
  });
});
