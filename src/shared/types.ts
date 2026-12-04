/**
 * Types shared by the main process and the preload bridge.
 *
 * The renderer cannot import from here (its own tsconfig has rootDir
 * src/renderer), so src/renderer/global.d.ts keeps a mirror of these types.
 */

/** One limit window: percent used and when it resets. */
export interface UsageLimit {
  /** Percent of the limit used, 0–100 (may carry one decimal). */
  percent: number;
  /** ISO timestamp when this window resets, or null when not reported. */
  resetsAt: string | null;
}

/**
 * A profile's plan usage, as shown in the sidebar.
 *
 * `source` is "live" when read straight from claude.ai, or "file" when taken
 * from the reading the profile's own Claude last saved (used while the profile
 * is open and its cookie store is locked). `expired` means the saved login no
 * longer works, so the numbers cannot be refreshed until the profile is opened.
 */
export interface ProfileUsage {
  /** Plan label, e.g. "Pro", "Max 5x", or null until known. */
  plan: string | null;
  fiveHour: UsageLimit | null;
  weekly: UsageLimit | null;
  /** Per-model weekly limit on Max plans (Fable); null on Pro. */
  fable: UsageLimit | null;
  /** Epoch ms of the reading these numbers come from. */
  fetchedAt: number;
  source: 'live' | 'file';
  expired: boolean;
}

/** One profile as stored on disk. */
export interface Profile {
  slug: string;
  name: string;
  folder: string;
  accountId: string | null;
  usage: ProfileUsage | null;
  lastUsed: number;
}

/** A profile as shown in the window, with live status. */
export interface ProfileView extends Profile {
  desktopOpen: boolean;
  /** True while a usage refresh for this profile is in flight. */
  refreshingUsage: boolean;
  shortcutCount: number;
}

/** Everything the window renders, pushed by the main process. */
export interface AppState {
  configured: boolean;
  suggestedRoot: string;
  libraryRoot: string | null;
  libraryRootShort: string;
  nextProfileName: string;
  desktopPath: string | null;
  platform: NodeJS.Platform;
  appShortcut: boolean;
  appVersion: string;
  profiles: ProfileView[];
}

/** Result of creating a profile. */
export interface CreatedProfile extends Omit<Profile, 'lastUsed'> {
  created: boolean;
}

/** Result of the delete command. */
export interface DeleteResult {
  deleted: boolean;
  name?: string;
}

/** Result of creating a shortcut file. */
export interface ShortcutResult {
  path: string;
}

/** The API the preload script exposes as window.claudeProfiles. */
export interface ClaudeProfilesApi {
  list(): Promise<AppState>;
  create(name: string): Promise<CreatedProfile>;
  open(slug: string): Promise<AppState>;
  remove(slug: string): Promise<DeleteResult>;
  reveal(slug: string): Promise<string>;
  createShortcut(slug: string): Promise<ShortcutResult>;
  removeShortcut(slug: string): Promise<AppState>;
  createAppShortcut(): Promise<ShortcutResult>;
  removeAppShortcut(): Promise<AppState>;
  refresh(): Promise<AppState>;
  chooseRoot(): Promise<AppState>;
  useSuggestedRoot(): Promise<AppState>;
  openRoot(): Promise<string>;
  openRepo(): Promise<void>;
  onState(handler: (state: AppState) => void): void;
}
