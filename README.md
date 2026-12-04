# 🗂️ Multi Claude Desktop

**Run multiple Claude Desktop accounts side by side on Windows**, without signing out, and see
the usage limits of every account in one place.

![Multi Claude Desktop showing four Claude accounts with their plans and usage limits](docs/screenshot.png)

- **Use several Claude accounts at once**: work, personal and client accounts, each in its own window.
- **See your usage limits**: 5-hour, weekly and Fable usage for each account, and when they reset.
- **Keep everything separate**: logins, Claude Code sessions and MCP settings never mix.

[**Download for Windows**](https://github.com/tohidmalik002/multi-claude-desktop/releases/latest) · free, portable, no installer

Built with **Electron + TypeScript**. No accounts of its own and no tracking. Its only network
calls ask claude.ai for your plan usage; see [Plan usage](#plan-usage).

> Unofficial project, not affiliated with or endorsed by Anthropic.

Made by [**@tohidmalik002**](https://github.com/tohidmalik002) · License: MIT · Platform: Windows 10/11 (Linux experimental)

If you find it useful, please give the repo a ⭐. Bug reports and ideas are welcome as
[issues](https://github.com/tohidmalik002/multi-claude-desktop/issues), and pull requests too.

---

## Table of contents

- [What it is](#what-it-is)
- [Features](#features)
- [Install](#install)
- [First run](#first-run)
- [Run from source](#run-from-source)
- [Development](#development)
- [How it works](#how-it-works)
- [Where data lives](#where-data-lives)
- [Project structure](#project-structure)
- [FAQ](#faq)
- [Troubleshooting](#troubleshooting)
- [Roadmap](#roadmap)
- [Author](#author)
- [License](#license)

---

## What it is

Claude Desktop signs in to one account at a time. Switching means signing out and in again,
and your work and personal accounts share one window, one set of local Claude Code sessions
and one MCP config.

Multi Claude Desktop gives every account its own **profile**: a folder that Claude Desktop
uses for that account alone (`--user-data-dir`). Profiles run at the same time, each in its own
window, and never see each other's sign-in, sessions or settings. The launcher only manages
the folders and starts the real Claude Desktop; it has no chat UI of its own.

## Features

| Feature | Description |
|---|---|
| **Profiles** | Create, launch and delete profiles. Each one is a folder named like `claude-work`. |
| **Side by side** | Run several accounts at once, each in its own Claude window. |
| **Last used first** | The profile list is sorted by when you last launched each one. |
| **Status at a glance** | Shows which profiles have a window open and which account each is signed in to. |
| **Plan usage** | Shows each account's plan, 5-hour, weekly and Fable usage, and when they reset. |
| **Desktop shortcuts** | **Add to desktop** creates a shortcut that opens Claude straight into that profile; click again for another copy. |
| **Safe delete** | Deleting a profile moves its folder to the Recycle Bin, so it can be restored. |
| **First-run setup** | Asks where profiles are stored (default `<home>\claude-accounts`) before anything is created. |
| **Gateway-aware** | Works on Windows accounts that have a gateway (3P) provider set up; see [How it works](#how-it-works). |

## Install

You need **Claude Desktop** installed: <https://claude.ai/download>.

Then get Multi Claude Desktop:

**Option A — Download the ready-made build (easiest):**

Go to the [**Releases**](https://github.com/tohidmalik002/multi-claude-desktop/releases/latest)
page and download **`Multi-Claude-Desktop-<version>-win-x64.zip`**. Extract it anywhere and run
**`Multi Claude Desktop.exe`** inside. It is portable: no installer.

> **SmartScreen note:** builds are **not code-signed**, so Windows may warn "unknown
> publisher". Click **More info → Run anyway**.

**Option B — Build from source:**

```bash
git clone https://github.com/tohidmalik002/multi-claude-desktop.git
cd multi-claude-desktop
npm install
npm run package
```

The app is written to `release/Multi Claude Desktop-win32-x64/Multi Claude Desktop.exe`.

## First run

1. **Choose a folder.** The setup screen suggests `C:\Users\<you>\claude-accounts`. Click
   **Use this folder**, or **Choose another folder…**. Leave **Add a Multi Claude Desktop
   shortcut to my desktop** ticked to get a launcher icon.
2. **Create a profile.** Click **+ New profile** and type a name: `work` becomes `claude-work`.
   Leave it empty to accept the suggestion (`claude-1`, `claude-2`, …).
3. **Launch it** and sign in with your **email and the 6-digit code**.

> Avoid **Continue with Google** for profiles: that sign-in finishes in your browser and can
> land in the default Claude window instead of the profile.

The launcher shortcut can be added or removed later with **Desktop shortcut** under the logo.

## Run from source

```bash
npm install
npm start
```

## Development

### npm scripts

| Script | What it does |
|---|---|
| `npm run build` | Compiles both TypeScript projects into `dist/` and copies the HTML/CSS. |
| `npm start` | `build`, then launches Electron. |
| `npm run typecheck` | Type-checks everything without writing files. |
| `npm run package` | `build`, then packages the Windows app into `release/` with electron-packager. |
| `npm run icon` | Regenerates `assets/icon.{ico,png}` (PowerShell, Windows). |

### Build layout

There are **two** TypeScript configs on purpose:

- `tsconfig.json` → **main + preload**, emitted as **CommonJS** for Electron's Node side.
- `tsconfig.renderer.json` → **renderer**, emitted as a plain browser script.

The renderer can't import from `src/shared`, so it keeps a copy of the shared types in
`src/renderer/global.d.ts`. Keep the two in sync.

### Requirements

- **Node.js 20+** and npm (TypeScript is installed as a dev dependency).
- **Windows 10/11** with Claude Desktop installed. On Linux, set `CLAUDE_DESKTOP_EXECUTABLE`
  if Claude is not in a standard location.

## How it works

Each profile is launched as:

```
claude-desktop.exe --user-data-dir=<profile folder> --claude-first-party-sign-in --restarted-by-app
```

- `--user-data-dir` gives Claude a separate folder for cookies, cache, window state and
  MCP config, so profiles never mix.
- The last two flags are the ones Claude itself uses when it restarts into a Claude account.
  They matter on a Windows account with a **gateway (3P) provider** configured: without them
  Claude boots in gateway mode, shows a gateway window and hands every later launch to it.
  With them it opens the profile directly, signed in or not.
- Launching a profile that is already open just brings its window to the front.

The launcher finds open windows by reading the command lines of running Claude processes,
and reads each profile's signed-in account from its `config.json`.

The UI talks to the main process only through a small `contextBridge` API, with
`contextIsolation` on, `nodeIntegration` off and a strict CSP.

### Plan usage

To show usage, the launcher reads each profile's own claude.ai cookies on your PC and sends
them only to claude.ai, the same request its usage page makes. It does this when the launcher
opens, every 10 minutes while it stays open, and when you press **Refresh**.

Claude locks its cookies while it runs, so the launcher keeps a copy for open profiles,
encrypted by Windows for your user account. A profile opened before the launcher could make
that copy shows percentages only: quit it and reopen it from the launcher once.

This is not an official API, so it can stop working if claude.ai changes.

## Where data lives

| What | Where |
|---|---|
| Profile library (chosen on first run) | e.g. `C:\Users\<you>\claude-accounts\` |
| One profile | `<library>\claude-work\` |
| Profile names and last-use times | `<library>\profiles.json`, `<library>\last-used.json` |
| Launcher settings | `%APPDATA%\Multi Claude Desktop\settings.json` |
| Last usage readings | `%APPDATA%\Multi Claude Desktop\usage-cache.json` |
| Encrypted cookie copies | `%APPDATA%\Multi Claude Desktop\cookie-vault.json` |

Set `CLAUDE_PROFILES_ROOT` to choose the library folder without the setup screen.

> **Keep profile folders private.** They hold sign-in cookies. Don't commit them or share
> them. Copying a profile to another PC does not carry the sign-in: Windows encrypts it for
> the original user.

## Project structure

```
multi-claude-desktop/
├─ src/
│  ├─ main/                # Electron main process (Node)
│  │  ├─ main.ts           # window, IPC, launching Claude
│  │  ├─ platform.ts       # OS lookups: Claude executable, running windows, launch flags
│  │  ├─ profiles.ts       # profile folders, names, last-use order, delete
│  │  ├─ settings.ts       # library folder choice
│  │  ├─ shortcuts.ts      # desktop shortcuts (.lnk / .desktop)
│  │  ├─ cookies.ts        # reads a closed profile's claude.ai cookies
│  │  ├─ cookie-vault.ts   # encrypted cookie copies for open profiles
│  │  ├─ usage.ts          # fetches plan usage from claude.ai
│  │  └─ usage-monitor.ts  # refresh schedule and cache
│  ├─ preload/
│  │  └─ preload.ts        # secure window.claudeProfiles bridge (contextBridge)
│  ├─ renderer/            # UI (sandboxed browser context)
│  │  ├─ index.html
│  │  ├─ styles.css
│  │  ├─ renderer.ts
│  │  └─ global.d.ts       # renderer-local types + window.claudeProfiles typing
│  └─ shared/
│     └─ types.ts          # types shared by main + preload
├─ assets/                 # app icon
├─ scripts/
│  ├─ copy-assets.js       # copies HTML/CSS into dist/
│  └─ build-icon.ps1       # icon generator (npm run icon)
├─ tsconfig.json
├─ tsconfig.renderer.json
├─ package.json
└─ LICENSE
```

## FAQ

**How do I use two Claude accounts on one PC?**
Create a profile for each account, launch both, and sign in once in each. They stay signed in
and run at the same time.

**Can I see how much of my Claude limit is left?**
Yes. Each profile shows its 5-hour and weekly usage and when they reset. A red tag appears when a
limit is used up.

**Does it work with Claude Code and MCP servers?**
Yes. Each profile keeps its own Claude Code sessions from the desktop app and its own MCP config.

**Does it work on a Mac?**
No. It runs on Windows 10 and 11, with experimental Linux support.

## Troubleshooting

| Problem | Fix |
|---|---|
| "Claude Desktop was not found" | Install Claude Desktop, or set `CLAUDE_DESKTOP_EXECUTABLE` to its full path. |
| A profile opens signed in as the wrong account | It was signed in with Google. Sign out in that window and sign in again with email + code. |
| Delete says the profile is open | Quit that profile's Claude (tray icon → Quit), then delete. |
| Status shows "running" after closing a window | Claude keeps running in the tray. Quit it from the tray icon. |
| Old desktop shortcuts open the wrong folder | Shortcuts store the full path. Remove them and use **Add to desktop** again. |

## Roadmap

- An installer with Start-menu shortcuts, next to the portable ZIP.
- Rename a profile from the app.
- Tested Linux support.

## Author

Built by [**@tohidmalik002**](https://github.com/tohidmalik002).

If you find it useful, please give the repo a ⭐. Bug reports and ideas are welcome as
[issues](https://github.com/tohidmalik002/multi-claude-desktop/issues), and pull requests too.

## License

MIT. See [LICENSE](LICENSE).
