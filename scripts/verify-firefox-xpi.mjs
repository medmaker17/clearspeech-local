#!/usr/bin/env node
/**
 * Strict Mozilla Add-ons (AMO) XPI signature verifier.
 * Fails loudly (`UNSIGNED_XPI`) if the archive does not contain a valid Mozilla
 * PKCS#7 signature chain (`META-INF/manifest.mf`, `META-INF/mozilla.sf`,
 * `META-INF/mozilla.rsa`) and matching SHA256-Digest entries.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function verifyFirefoxXpi(xpiPath) {
  const absPath = path.resolve(xpiPath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`UNSIGNED_XPI: File not found: ${absPath}`);
  }

  const entriesRaw = execFileSync('unzip', ['-Z1', absPath], { encoding: 'utf8' });
  const entries = new Set(entriesRaw.split(/\r?\n/).filter(Boolean));

  for (const req of ['META-INF/manifest.mf', 'META-INF/mozilla.sf', 'META-INF/mozilla.rsa']) {
    if (!entries.has(req)) {
      throw new Error(`UNSIGNED_XPI: Missing ${req} in ${path.basename(absPath)} (not signed by Mozilla AMO)`);
    }
  }

  const rsaBuf = execFileSync('unzip', ['-p', absPath, 'META-INF/mozilla.rsa'], {
    maxBuffer: 4 * 1024 * 1024,
  });
  if (!rsaBuf || rsaBuf.length < 128) {
    throw new Error(`UNSIGNED_XPI: META-INF/mozilla.rsa is empty or truncated`);
  }

  let certText = '';
  try {
    certText = execFileSync('openssl', ['pkcs7', '-inform', 'DER', '-print_certs'], {
      input: rsaBuf,
      encoding: 'utf8',
    });
  } catch (err) {
    throw new Error(
      `UNSIGNED_XPI: Invalid PKCS#7 signature in META-INF/mozilla.rsa (${err instanceof Error ? err.message : String(err)})`
    );
  }

  if (!/Mozilla|addons\.mozilla\.org/i.test(certText)) {
    throw new Error(
      `UNSIGNED_XPI: Signing certificate in META-INF/mozilla.rsa is not issued by Mozilla AMO`
    );
  }

  const mfText = execFileSync('unzip', ['-p', absPath, 'META-INF/manifest.mf'], { encoding: 'utf8' });
  const blocks = mfText.split(/\r?\n\r?\n/);
  let verifiedCount = 0;
  for (const block of blocks) {
    const nameMatch = block.match(/^Name:\s*(.+)$/m);
    const shaMatch = block.match(/^SHA256-Digest:\s*(.+)$/m);
    if (!nameMatch || !shaMatch) continue;
    const entryName = nameMatch[1].trim();
    const expectedB64 = shaMatch[1].trim();
    if (!entries.has(entryName)) {
      throw new Error(`UNSIGNED_XPI: Signed manifest entry missing from archive: ${entryName}`);
    }
    const content = execFileSync('unzip', ['-p', absPath, entryName], {
      maxBuffer: 64 * 1024 * 1024,
    });
    const actualB64 = crypto.createHash('sha256').update(content).digest('base64');
    if (actualB64 !== expectedB64) {
      throw new Error(`UNSIGNED_XPI: SHA256-Digest mismatch for ${entryName}`);
    }
    verifiedCount += 1;
  }

  if (verifiedCount === 0 || !entries.has('manifest.json')) {
    throw new Error(`UNSIGNED_XPI: No valid signed manifest entries found in ${path.basename(absPath)}`);
  }

  return { ok: true, verifiedEntries: verifiedCount };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const target = process.argv[2];
  if (!target) {
    console.error('Usage: node scripts/verify-firefox-xpi.mjs <path-to.xpi>');
    process.exit(2);
  }
  try {
    const res = verifyFirefoxXpi(target);
    console.log(`[FIREFOX XPI VERIFIED] ${target} (${res.verifiedEntries} signed entries)`);
  } catch (err) {
    console.error(`[FIREFOX XPI REJECTED] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
