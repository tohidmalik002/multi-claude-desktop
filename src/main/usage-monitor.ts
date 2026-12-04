/**
 * Keeps each profile's plan usage current while the launcher is open.
 *
 * Every ten minutes, and on demand from the Refresh button, it walks the
 * profiles one at a time with a short gap between them, so the requests never
 * go out as a burst. It reads live numbers from claude.ai (see usage.ts); an
 * open profile, whose cookie store is locked, is fetched with the cookie copy
 * taken while it was closed, and without a working copy falls back to the
 * reading that profile's own Claude last saved. Readings are cached to
 * disk so the sidebar shows numbers the instant the launcher opens, before any
 * request goes out.
 *
 * A profile is skipped when its cached reading is still fresh, when a recent
 * request was blocked (a short back-off), or when its saved login has expired —
 * expired profiles are left alone until the user opens or manually refreshes
 * them, so a dead session is never hammered.
 */

import { app } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';

import * as vault from './cookie-vault';
import { fetchUsage, readUsageFromFile, UsageError } from './usage';
import type { ProfileUsage } from '../shared/types';

/** How often the timer runs a pass. */
const INTERVAL_MS = 10 * 60 * 1000;
/** A live reading younger than this is left alone on a non-forced pass. */
const FRESH_MS = 9 * 60 * 1000;
/** Base gap between two live requests in one pass. */
const GAP_MS = 4000;
/** Extra random spacing on top of the gap. */
const JITTER_MS = 1500;
/** How long to wait before retrying a profile whose request was blocked. */
const BLOCK_BACKOFF_MS = 15 * 60 * 1000;

/** One profile the monitor should keep current. */
export interface UsageTarget {
  folder: string;
  /** True when that profile's Claude Desktop is running (cookie store locked). */
  open: boolean;
}

const cache = new Map<string, ProfileUsage>();
const earliestRetry = new Map<string, number>();
const inFlight = new Set<string>();
/** Profiles whose plan was fetched during this run. */
const planChecked = new Set<string>();

let timer: ReturnType<typeof setInterval> | null = null;
let passRunning = false;
/** A manual refresh asked for during a pass; runs when that pass ends. */
let refreshQueued = false;
let listTargets: () => UsageTarget[] = () => [];
let onChange: () => void = () => {};

/**
 * Absolute path of the on-disk usage cache.
 *
 * @returns e.g. %APPDATA%\claude-profiles\usage-cache.json
 */
function cacheFile(): string {
  return path.join(app.getPath('userData'), 'usage-cache.json');
}

/**
 * Loads the cached readings saved by a previous run.
 *
 * @returns
 */
function loadCache(): void {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'));
    if (parsed && typeof parsed === 'object') {
      for (const [folder, usage] of Object.entries(parsed as Record<string, ProfileUsage>)) {
        cache.set(folder, usage);
      }
    }
  }
  catch {
    // No cache yet, or it is unreadable; start empty.
  }
}

/**
 * Writes the current readings to disk.
 *
 * @returns
 */
function saveCache(): void {
  try {
    fs.mkdirSync(path.dirname(cacheFile()), { recursive: true });
    fs.writeFileSync(cacheFile(), `${JSON.stringify(Object.fromEntries(cache), null, 2)}\n`, 'utf8');
  }
  catch {
    // A failed cache write only costs a slower next launch; ignore it.
  }
}

/**
 * Current cached usage for a profile, or null when none is known.
 *
 * @param folder - Absolute profile folder.
 * @returns Cached usage.
 */
export function usageFor(folder: string): ProfileUsage | null {
  return cache.get(folder) ?? null;
}

/**
 * Whether a usage request for a profile is in flight.
 *
 * @param folder - Absolute profile folder.
 * @returns True while a request runs.
 */
export function isRefreshing(folder: string): boolean {
  return inFlight.has(folder);
}

/**
 * Pauses for a number of milliseconds.
 *
 * @param ms - Milliseconds.
 * @returns Resolves after the wait.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Decides whether a closed profile should be fetched live now.
 *
 * @param folder - Absolute profile folder.
 * @param force - True for a manual refresh (ignores freshness and back-off).
 * @returns True when a request should be made.
 */
function shouldFetch(folder: string, force: boolean): boolean {
  const prev = cache.get(folder);
  if (force) {
    return true;
  }
  if (prev?.expired) {
    return false;
  }
  if (Date.now() < (earliestRetry.get(folder) ?? 0)) {
    return false;
  }
  if (prev && prev.source === 'live' && Date.now() - prev.fetchedAt < FRESH_MS) {
    return false;
  }
  return true;
}

/**
 * Updates an open profile from its own saved history file.
 *
 * Percentages come from the file; the plan and reset times are kept from the
 * last live reading, which the file does not carry. A live reading that is
 * already newer than the file is left in place.
 *
 * @param folder - Absolute profile folder.
 * @returns
 */
function updateFromFile(folder: string): void {
  const file = readUsageFromFile(folder);
  if (!file) {
    return;
  }

  const prev = cache.get(folder);
  if (prev && prev.source === 'live' && prev.fetchedAt >= file.fetchedAt) {
    return;
  }

  cache.set(folder, {
    plan: prev?.plan ?? null,
    fiveHour: file.fiveHour ? { percent: file.fiveHour.percent, resetsAt: prev?.fiveHour?.resetsAt ?? null } : (prev?.fiveHour ?? null),
    weekly: file.weekly ? { percent: file.weekly.percent, resetsAt: prev?.weekly?.resetsAt ?? null } : (prev?.weekly ?? null),
    fable: file.fable ? { percent: file.fable.percent, resetsAt: prev?.fable?.resetsAt ?? null } : (prev?.fable ?? null),
    fetchedAt: file.fetchedAt,
    source: 'file',
    // Claude saved a reading after the login was found expired: it works again.
    expired: false,
  });
}

/**
 * Fetches one closed profile live and folds the result into the cache.
 *
 * @param folder - Absolute profile folder.
 * @returns
 */
async function fetchOne(folder: string): Promise<void> {
  const prev = cache.get(folder);
  inFlight.add(folder);
  onChange();

  try {
    // The plan rarely changes: check it once per launcher run, then reuse it.
    const usage = await fetchUsage(folder, !prev?.plan || !planChecked.has(folder));
    if (usage.plan) {
      planChecked.add(folder);
    }
    if (!usage.plan && prev?.plan) {
      usage.plan = prev.plan;
    }
    cache.set(folder, usage);
    earliestRetry.delete(folder);
  }
  catch (error) {
    if (error instanceof UsageError) {
      if (error.kind === 'expired') {
        cache.set(folder, {
          plan: prev?.plan ?? null,
          fiveHour: prev?.fiveHour ?? null,
          weekly: prev?.weekly ?? null,
          fable: prev?.fable ?? null,
          // When the expiry was seen, so updateFromFile can spot a newer sign-in.
          fetchedAt: Date.now(),
          source: 'live',
          expired: true,
        });
      }
      else if (error.kind === 'blocked' || error.kind === 'network') {
        earliestRetry.set(folder, Date.now() + BLOCK_BACKOFF_MS);
      }
      else if (error.kind === 'locked') {
        // Open, and the saved cookie copy is missing or no longer works.
        updateFromFile(folder);
      }
      // 'noorg' (not signed in) is ignored.
    }
  }
  finally {
    inFlight.delete(folder);
    saveCache();
    onChange();
  }
}

/**
 * Runs one pass over every profile.
 *
 * @param force - True for a manual refresh.
 * @returns Resolves when the pass is done.
 */
async function runPass(force: boolean): Promise<void> {
  if (passRunning) {
    refreshQueued = refreshQueued || force;
    return;
  }
  passRunning = true;

  try {
    let spacedOnce = false;
    for (const target of listTargets()) {
      // An open profile can only be fetched with its saved cookie copy.
      if (target.open && !vault.has(target.folder)) {
        updateFromFile(target.folder);
        onChange();
        continue;
      }
      if (!shouldFetch(target.folder, force)) {
        // An expired one may have signed in again since (even from the tray,
        // where it does not count as open); its own history file tells.
        if (target.open || cache.get(target.folder)?.expired) {
          updateFromFile(target.folder);
          onChange();
        }
        continue;
      }
      if (spacedOnce) {
        await sleep(GAP_MS + Math.random() * JITTER_MS);
      }
      spacedOnce = true;
      await fetchOne(target.folder);
    }
  }
  finally {
    passRunning = false;
  }

  if (refreshQueued) {
    refreshQueued = false;
    await runPass(true);
  }
}

/**
 * Starts the monitor: loads the cache, paints once, and begins the timer.
 *
 * @param targets - Supplies the current profiles and their open state.
 * @param change - Called whenever a reading changes, to repaint.
 * @returns
 */
export function start(targets: () => UsageTarget[], change: () => void): void {
  listTargets = targets;
  onChange = change;
  loadCache();
  onChange();

  void runPass(false);
  timer = setInterval(() => void runPass(false), INTERVAL_MS);
}

/**
 * Forces a refresh of every profile now (the Refresh button).
 *
 * @returns Resolves when the pass is done.
 */
export function refreshNow(): Promise<void> {
  return runPass(true);
}

/**
 * Stops the timer.
 *
 * @returns
 */
export function stop(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
