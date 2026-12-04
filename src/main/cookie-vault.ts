/**
 * Keeps an encrypted copy of each profile's claude.ai Cookie header.
 *
 * A running profile holds its cookie store locked, so the copy is taken while
 * the profile is closed (on every successful closed-profile fetch, and right
 * before the launcher opens it) and used for usage requests while it runs.
 *
 * The copy is encrypted with Electron safeStorage, which on Windows is DPAPI
 * for the current user: the same protection Chromium gives the original
 * cookie store. Plaintext only ever exists in memory.
 */

import { app, safeStorage } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** One stored copy. */
interface Entry {
  /** safeStorage ciphertext of the Cookie header, base64. */
  data: string;
  /** When the copy was taken, epoch ms. */
  savedAt: number;
}

let entries: Record<string, Entry> | null = null;

/**
 * Absolute path of the vault file.
 *
 * @returns e.g. %APPDATA%\Multi Claude Desktop\cookie-vault.json
 */
function vaultFile(): string {
  return path.join(app.getPath('userData'), 'cookie-vault.json');
}

/**
 * Loads the vault from disk once.
 *
 * @returns Entries by profile folder.
 */
function load(): Record<string, Entry> {
  if (entries) {
    return entries;
  }
  entries = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(vaultFile(), 'utf8'));
    if (parsed && typeof parsed === 'object') {
      entries = parsed as Record<string, Entry>;
    }
  }
  catch {
    // No vault yet, or unreadable; start empty.
  }
  return entries;
}

/**
 * Writes the vault to disk.
 *
 * @returns
 */
function persist(): void {
  try {
    fs.mkdirSync(path.dirname(vaultFile()), { recursive: true });
    fs.writeFileSync(vaultFile(), `${JSON.stringify(load())}\n`, { encoding: 'utf8', mode: 0o600 });
  }
  catch {
    // Losing the copy only means falling back to the history file.
  }
}

/**
 * Stores a profile's Cookie header.
 *
 * @param folder - Absolute profile folder.
 * @param header - Cookie header value.
 * @returns
 */
export async function save(folder: string, header: string): Promise<void> {
  if (!await safeStorage.isAsyncEncryptionAvailable()) {
    return;
  }
  // DPAPI output differs on every call, so compare plaintext to skip rewrites.
  if (await read(folder) === header) {
    return;
  }
  const data = (await safeStorage.encryptStringAsync(header)).toString('base64');
  load()[folder] = { data, savedAt: Date.now() };
  persist();
}

/**
 * Returns a profile's stored Cookie header.
 *
 * @param folder - Absolute profile folder.
 * @returns Cookie header, or null when there is no usable copy.
 */
export async function read(folder: string): Promise<string | null> {
  const entry = load()[folder];
  if (!entry || !await safeStorage.isAsyncEncryptionAvailable()) {
    return null;
  }
  try {
    const { result } = await safeStorage.decryptStringAsync(Buffer.from(entry.data, 'base64'));
    return result;
  }
  catch {
    return null;
  }
}

/**
 * Whether a profile has a stored copy.
 *
 * @param folder - Absolute profile folder.
 * @returns True when a copy exists.
 */
export function has(folder: string): boolean {
  return Boolean(load()[folder]);
}

/**
 * Forgets a profile's copy (stale login, or profile deleted).
 *
 * @param folder - Absolute profile folder.
 * @returns
 */
export function drop(folder: string): void {
  const all = load();
  if (all[folder]) {
    delete all[folder];
    persist();
  }
}
