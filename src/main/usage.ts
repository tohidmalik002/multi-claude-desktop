/**
 * Reads plan usage from claude.ai using a profile's own saved login.
 *
 * Two calls, both with skip_spend=1 so they never count against the plan:
 *   - /api/organizations/{org}/usage  -> 5-hour, weekly and per-model limits
 *   - /api/organizations/{org}        -> the plan name
 * The request is sent with curl so it matches a normal browser closely enough
 * to pass Cloudflare; the cookie is passed on curl's stdin, never on the
 * command line. When the profile is open (cookie store locked) the copy in
 * cookie-vault.ts is used; without a working copy the caller reads the
 * profile's own saved history file instead.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { readClaudeCookieHeader, CookieError } from './cookies';
import * as vault from './cookie-vault';
import type { ProfileUsage, UsageLimit } from '../shared/types';

/** Why a usage fetch failed. */
export type UsageErrorKind = 'noorg' | 'locked' | 'expired' | 'blocked' | 'network';

/** A usage fetch that could not complete. */
export class UsageError extends Error {
  kind: UsageErrorKind;

  constructor(kind: UsageErrorKind, message: string) {
    super(message);
    this.name = 'UsageError';
    this.kind = kind;
  }
}

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';

/**
 * Reads the account's organisation id from the profile's usage history.
 *
 * Claude Desktop records it on every sample, so it needs no decryption.
 *
 * @param folder - Absolute profile folder.
 * @returns Organisation UUID, or null when the profile has no history yet.
 */
function readOrgId(folder: string): string | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(folder, 'plan-usage-history.json'), 'utf8'));
    const samples = (parsed as { samples?: Array<{ org?: unknown }> }).samples;
    if (!Array.isArray(samples)) {
      return null;
    }
    for (let i = samples.length - 1; i >= 0; i -= 1) {
      if (typeof samples[i]?.org === 'string') {
        return samples[i].org as string;
      }
    }
    return null;
  }
  catch {
    return null;
  }
}

/**
 * Runs one GET with curl and returns the status and body.
 *
 * The whole request is written to curl's config on stdin, so the cookie never
 * appears in the process arguments or on disk.
 *
 * @param url - Full request URL.
 * @param cookieHeader - Cookie header value.
 * @returns HTTP status and response body.
 */
function curlGet(url: string, cookieHeader: string): Promise<{ status: number, body: string }> {
  const config = [
    `url = "${url}"`,
    'silent',
    'show-error',
    'max-time 20',
    'write-out "\\n%{http_code}"',
    'header = "Accept: application/json"',
    `header = "Cookie: ${cookieHeader}"`,
    'header = "Referer: https://claude.ai/settings/usage"',
    `header = "User-Agent: ${CHROME_UA}"`,
  ].join('\n');

  return new Promise((resolve, reject) => {
    const child = spawn('curl.exe', ['--config', '-'], { windowsHide: true });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('error', () => reject(new UsageError('network', 'curl could not run')));
    child.on('close', (code) => {
      if (code !== 0 && out === '') {
        reject(new UsageError('network', `curl exited ${code}`));
        return;
      }
      const cut = out.lastIndexOf('\n');
      resolve({ status: Number(out.slice(cut + 1).trim()), body: out.slice(0, cut) });
    });
    child.stdin.end(config);
  });
}

/**
 * Turns one usage object into a limit, preferring the precise percentage.
 *
 * @param obj - A usage sub-object such as five_hour.
 * @returns Limit, or null when nothing is reported.
 */
function toLimit(obj: unknown): UsageLimit | null {
  if (!obj || typeof obj !== 'object') {
    return null;
  }
  const o = obj as { utilization?: unknown, utilization_precise?: unknown, resets_at?: unknown };
  const percent = typeof o.utilization_precise === 'number' ? o.utilization_precise
    : (typeof o.utilization === 'number' ? o.utilization : null);
  if (percent === null) {
    return null;
  }
  return { percent, resetsAt: typeof o.resets_at === 'string' ? o.resets_at : null };
}

/**
 * Finds the per-model weekly limit for Fable in the limits array.
 *
 * Entries look like {kind, group, percent, resets_at, scope: {model:
 * {display_name}}}; claude.ai picks per-model weekly limits by
 * kind "weekly_scoped". Matching on the model's display name avoids
 * hard-coding an internal id, and plans without such a limit (Pro) give null.
 *
 * @param limits - The response's limits array.
 * @returns Fable's weekly limit, or null.
 */
function findFable(limits: unknown): UsageLimit | null {
  if (!Array.isArray(limits)) {
    return null;
  }
  for (const entry of limits) {
    const name = entry?.scope?.model?.display_name;
    if (entry?.kind === 'weekly_scoped' && typeof name === 'string' && /fable/i.test(name)) {
      const percent = typeof entry.percent_precise === 'number' ? entry.percent_precise
        : (typeof entry.percent === 'number' ? entry.percent : null);
      if (percent !== null) {
        return { percent, resetsAt: typeof entry.resets_at === 'string' ? entry.resets_at : null };
      }
    }
  }
  return null;
}

/**
 * Maps the organisation's plan code to a short label.
 *
 * @param record - Parsed organisation record.
 * @returns e.g. "Pro", "Max 5x", or null when unknown.
 */
function planLabel(record: unknown): string | null {
  const o = record as { analytics_subscription_plan?: unknown, rate_limit_tier?: unknown, capabilities?: unknown };
  // Seen live: analytics_subscription_plan "claude_max 5x" and rate_limit_tier
  // "default_claude_max_5x"; normalise both to "claude_max_5x".
  const norm = (value: unknown): string => (typeof value === 'string'
    ? value.trim().toLowerCase().replace(/^default_/, '').replace(/[\s-]+/g, '_')
    : '');
  const fromPlan = norm(o.analytics_subscription_plan);
  const fromTier = norm(o.rate_limit_tier);
  const caps = Array.isArray(o.capabilities) ? o.capabilities as string[] : [];

  const known: Record<string, string> = {
    claude_pro: 'Pro',
    claude_max_5x: 'Max 5x',
    claude_max_20x: 'Max 20x',
    claude_team: 'Team',
    claude_enterprise: 'Enterprise',
    claude_free: 'Free',
  };
  const hit = known[fromPlan] ?? known[fromTier];
  if (hit) {
    return hit;
  }
  if (caps.includes('claude_max')) {
    return 'Max';
  }
  if (caps.includes('claude_pro')) {
    return 'Pro';
  }
  if (!fromPlan) {
    return null;
  }
  // Fallback: "claude_something_else" -> "Something else".
  return fromPlan.replace(/^claude_/, '').replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}

/**
 * Classifies a non-JSON or error response as a dead login or a bot block.
 *
 * Cloudflare answers a blocked request with an HTML challenge page; a real
 * authentication failure comes back as JSON with 401/403. Only the latter
 * means the saved login is finished.
 *
 * @param status - HTTP status.
 * @param body - Response body.
 * @returns The matching error kind.
 */
function classify(status: number, body: string): UsageErrorKind {
  const trimmed = body.trimStart();
  if (trimmed.startsWith('<') || /just a moment|cf-|cloudflare/i.test(trimmed.slice(0, 400))) {
    return 'blocked';
  }
  if (status === 401 || status === 403) {
    return 'expired';
  }
  return 'network';
}

/**
 * Copies a closed profile's cookies into the vault, for use once it runs.
 *
 * Called right before the launcher opens a profile. Failures are ignored: the
 * copy from the last closed fetch, or the history file, still serves.
 *
 * @param folder - Absolute profile folder.
 * @returns Resolves when done.
 */
export async function snapshotCookies(folder: string): Promise<void> {
  try {
    await vault.save(folder, await readClaudeCookieHeader(folder));
  }
  catch {
    // Locked (already open), signed out, or unreadable.
  }
}

/**
 * Fetches live usage for a profile.
 *
 * @param folder - Absolute profile folder.
 * @param withPlan - Also fetch the plan name (a second request).
 * @returns Live usage. `plan` is null when withPlan is false.
 */
export async function fetchUsage(folder: string, withPlan: boolean): Promise<ProfileUsage> {
  const org = readOrgId(folder);
  if (!org) {
    throw new UsageError('noorg', 'no organisation id in history yet');
  }

  // A running profile locks its cookie store; then use the copy taken while
  // it was closed.
  let cookieHeader: string;
  let fromVault = false;
  try {
    cookieHeader = await readClaudeCookieHeader(folder);
  }
  catch (error) {
    if (error instanceof CookieError && error.kind === 'locked') {
      const saved = await vault.read(folder);
      if (!saved) {
        throw new UsageError('locked', error.message);
      }
      cookieHeader = saved;
      fromVault = true;
    }
    else {
      throw new UsageError('network', error instanceof Error ? error.message : String(error));
    }
  }

  const usageRes = await curlGet(`https://claude.ai/api/organizations/${org}/usage?skip_spend=1`, cookieHeader);
  if (usageRes.status !== 200) {
    const kind = classify(usageRes.status, usageRes.body);
    if (fromVault) {
      // The copy may be older than the running profile's login, so a refusal
      // says nothing about that login. Drop a rejected copy and let the caller
      // use the history file.
      if (kind === 'expired') {
        vault.drop(folder);
      }
      throw new UsageError('locked', `saved cookie copy failed: ${kind}`);
    }
    throw new UsageError(kind, `usage HTTP ${usageRes.status}`);
  }

  let usage: Record<string, unknown>;
  try {
    usage = JSON.parse(usageRes.body) as Record<string, unknown>;
  }
  catch {
    throw new UsageError(fromVault ? 'locked' : 'blocked', 'usage response was not JSON');
  }

  if (!fromVault) {
    await vault.save(folder, cookieHeader);
  }

  let plan: string | null = null;
  if (withPlan) {
    const orgRes = await curlGet(`https://claude.ai/api/organizations/${org}`, cookieHeader);
    if (orgRes.status === 200) {
      try {
        plan = planLabel(JSON.parse(orgRes.body));
      }
      catch {
        plan = null;
      }
    }
  }

  return {
    plan,
    fiveHour: toLimit(usage.five_hour),
    weekly: toLimit(usage.seven_day),
    fable: findFable(usage.limits),
    fetchedAt: Date.now(),
    source: 'live',
    expired: false,
  };
}

/**
 * Reads the profile's own last saved reading, for when it is open.
 *
 * The history file holds only percentages and the sample time, so reset times
 * and the plan are left for the caller to fill from the cached live reading.
 *
 * @param folder - Absolute profile folder.
 * @returns Partial usage from the file, or null when there is none.
 */
export function readUsageFromFile(folder: string): ProfileUsage | null {
  let samples: Array<{ t?: unknown, u?: Record<string, unknown> }> = [];
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(folder, 'plan-usage-history.json'), 'utf8'));
    const list = (parsed as { samples?: unknown }).samples;
    if (Array.isArray(list)) {
      samples = list;
    }
  }
  catch {
    return null;
  }

  for (let i = samples.length - 1; i >= 0; i -= 1) {
    const sample = samples[i];
    if (!sample || typeof sample.t !== 'number' || !sample.u || typeof sample.u !== 'object') {
      continue;
    }
    const u = sample.u as Record<string, unknown>;
    const pct = (key: string): UsageLimit | null => (typeof u[key] === 'number' ? { percent: u[key] as number, resetsAt: null } : null);

    const fiveHour = pct('fh');
    const weekly = pct('sd');
    if (!fiveHour && !weekly) {
      continue;
    }
    return {
      plan: null,
      fiveHour,
      weekly,
      // The file has no Fable slot ("so" is Opus), so the caller keeps the
      // last live Fable reading.
      fable: null,
      fetchedAt: sample.t,
      source: 'file',
      expired: false,
    };
  }

  return null;
}
