/**
 * Reads a profile's claude.ai cookies, on this machine only.
 *
 * Claude Desktop stores its cookies the way Chromium does: the values are
 * encrypted with an AES-256-GCM key that itself sits in the profile's
 * "Local State", wrapped by Windows DPAPI for the current user. This module
 * unwraps that key (via PowerShell, the one OS call), decrypts the cookie
 * values in memory and returns a Cookie header string for a direct usage
 * request. Nothing is written to disk and nothing leaves the machine except
 * the request to claude.ai itself.
 *
 * A profile that Claude has open keeps an exclusive lock on the cookie file,
 * so this throws CookieError('locked') and the caller falls back to the
 * profile's own saved reading.
 */

import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

const run = promisify(execFile);

/** Why reading cookies failed. */
export type CookieErrorKind = 'locked' | 'nokey' | 'nocookies' | 'decrypt';

/** A cookie read that could not complete. */
export class CookieError extends Error {
  kind: CookieErrorKind;

  constructor(kind: CookieErrorKind, message: string) {
    super(message);
    this.name = 'CookieError';
    this.kind = kind;
  }
}

/** Decrypted AES keys, per profile folder; the key never changes for a folder. */
const keyCache = new Map<string, Buffer>();

/**
 * Returns the profile's cookie-encryption key, unwrapping it with DPAPI once.
 *
 * @param folder - Absolute profile folder.
 * @returns 32-byte AES key.
 */
async function cookieKey(folder: string): Promise<Buffer> {
  const cached = keyCache.get(folder);
  if (cached) {
    return cached;
  }

  let encoded: string;
  try {
    const localState: unknown = JSON.parse(fs.readFileSync(path.join(folder, 'Local State'), 'utf8'));
    encoded = (localState as { os_crypt?: { encrypted_key?: string } }).os_crypt?.encrypted_key ?? '';
  }
  catch {
    throw new CookieError('nokey', 'Local State missing or unreadable');
  }
  if (!encoded) {
    throw new CookieError('nokey', 'no os_crypt.encrypted_key');
  }

  // Strip the 5-byte "DPAPI" prefix, then unprotect for the current user.
  const wrapped = Buffer.from(encoded, 'base64').subarray(5).toString('base64');
  const ps = `$b=[Convert]::FromBase64String('${wrapped}');`
    + 'Add-Type -AssemblyName System.Security;'
    + "[Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'))";

  let key: Buffer;
  try {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 10000 });
    key = Buffer.from(stdout.trim(), 'base64');
  }
  catch {
    throw new CookieError('nokey', 'DPAPI unwrap failed');
  }
  if (key.length !== 32) {
    throw new CookieError('nokey', `unexpected key length ${key.length}`);
  }

  keyCache.set(folder, key);
  return key;
}

/**
 * Decrypts one Chromium cookie value.
 *
 * @param value - Raw encrypted_value bytes.
 * @param key - The profile's AES key.
 * @returns Plaintext, or null when the format is not recognised.
 */
function decryptValue(value: Uint8Array, key: Buffer): string | null {
  const blob = Buffer.from(value);
  const prefix = blob.subarray(0, 3).toString('latin1');
  if (prefix !== 'v10' && prefix !== 'v11') {
    return null;
  }

  const nonce = blob.subarray(3, 15);
  const tag = blob.subarray(blob.length - 16);
  const data = blob.subarray(15, blob.length - 16);

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(tag);
    let out = Buffer.concat([decipher.update(data), decipher.final()]);
    // App-bound builds prepend a 32-byte SHA of the domain; drop it.
    if (out.length > 32) {
      out = out.subarray(32);
    }
    return out.toString('utf8');
  }
  catch {
    return null;
  }
}

/**
 * Builds the Cookie header for claude.ai from a profile's cookie store.
 *
 * @param folder - Absolute profile folder.
 * @returns Cookie header value, e.g. "sessionKey=...; cf_clearance=...".
 */
export async function readClaudeCookieHeader(folder: string): Promise<string> {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path.join(folder, 'Network', 'Cookies'), { readOnly: true });
  }
  catch {
    // Chromium holds the store open exclusively while the profile runs.
    throw new CookieError('locked', 'cookie store is locked (profile open)');
  }

  let rows: Array<{ name: string, encrypted_value: Uint8Array }>;
  try {
    rows = db.prepare(
      "SELECT name, encrypted_value FROM cookies WHERE host_key LIKE '%claude.ai'",
    ).all() as Array<{ name: string, encrypted_value: Uint8Array }>;
  }
  finally {
    db.close();
  }

  if (rows.length === 0) {
    throw new CookieError('nocookies', 'no claude.ai cookies');
  }

  const key = await cookieKey(folder);
  const jar: string[] = [];
  for (const row of rows) {
    const value = decryptValue(row.encrypted_value, key);
    if (value !== null) {
      jar.push(`${row.name}=${value}`);
    }
  }

  if (jar.length === 0) {
    throw new CookieError('decrypt', 'no cookies could be decrypted');
  }

  return jar.join('; ');
}
