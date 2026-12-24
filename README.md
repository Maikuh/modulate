# Modulate

A browser extension that **transposes YouTube video audio by semitones (±12)** and
**time-stretches playback speed (0.5×–2×) while holding pitch constant** — independently,
per video. Settings persist per YouTube video ID, so each video remembers its own pitch
and tempo.

Built with [WXT](https://wxt.dev) + [Preact](https://preactjs.com), using
[Signalsmith Stretch](https://signalsmith-audio.co.uk/code/stretch/) (a WASM phase-vocoder
pitch shifter, in an AudioWorklet) for audio processing. Chrome and Firefox use their
native pitch-preserving playback for speed-only adjustments.

<!-- <a href="https://www.buymeacoffee.com/maikuh" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-orange.png" alt="Buy Me a Coffee" style="height: 48px !important;width: 198px !important;" ></a> -->

## Install

- **Firefox** — [Modulate on Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/modulate/)
- **Chrome** — Soon…
- **Safari** — Requires active Apple Developer Account (100$), not gonna be anytime soon, but donations welcome (soon)

## Features

- **Pitch transpose** — shift audio ±12 semitones without changing speed.
- **Tempo / speed** — 0.5×–2× playback with pitch held constant (no chipmunk effect).
- **Improved speed controls on Safari** — Signalsmith Stretch preserves pitch even for
  speed-only changes to reduce the warble heard with Safari's built-in time-stretch.
- **Per-video state** — each YouTube video keeps its own settings, keyed by video ID —
  watch pages, Shorts, live streams, videos playing in the miniplayer, and YouTube Music.
- **Global + per-video toggles** — a master switch plus an on/off per video.
- **Keyboard shortcuts** — nudge pitch/tempo without opening the popup:
  - `Alt+Shift+Up` / `Alt+Shift+Down` — pitch up / down a semitone
  - `Alt+Shift+Right` / `Alt+Shift+Left` — tempo up / down
  - on macOS, `Control+Shift` instead of `Alt+Shift`
  - rebind them at `chrome://extensions/shortcuts` (Firefox: _Manage Extension Shortcuts_
    in `about:addons`)
- **Toolbar badge** — shows when an effect is active on the current tab, and when it is
  waiting for a click in the page or has failed.
- **Saved-video management** — review, remove, or clear stored per-video settings.

## Install (development)

Package manager is **[bun](https://bun.sh)**.

```sh
bun install
bun run dev          # Chrome (MV3), dev server at .output/chrome-mv3-dev
bun run dev:firefox  # Firefox (MV2)
```

`bun run dev` launches a browser with the unpacked extension loaded. Open a YouTube
watch page and click the toolbar icon for the popup controls.

## Build

```sh
bun run build          # production build, Chrome (MV3)
bun run build:firefox  # Firefox (MV2)
bun run build:safari   # Safari (MV2)
bun run zip            # packaged .zip for store upload (Chrome)
bun run zip:firefox    # packaged .zip for store upload (Firefox)
```

## Develop

```sh
bun run compile       # tsc --noEmit type check
bun run lint          # oxlint
bun run lint:fix      # oxlint --fix
bun run format        # oxfmt
bun run format:check  # oxfmt --check
bun run test          # vitest (happy-dom)
bun run test:watch    # vitest watch mode
```

Tests cover the `lib/` logic, the popup and options pages (Testing Library), each
entrypoint script on its own, and the audio engine against a fake Web Audio graph. They
do **not** run a real audio graph or the real cross-realm message flow — verify those by
loading the unpacked build and exercising the popup and options page on a real YouTube
watch page.

## Release

Releases are automated by the [`Release` workflow](.github/workflows/release.yml) —
pushing a `v*` tag runs the type check, lint, format check and tests, then zips, submits
via [`wxt submit`](https://wxt.dev/guide/essentials/publishing.html), and cuts a GitHub
Release with auto-generated notes and the ZIPs attached. Only Firefox Add-ons is wired up
for now; the Chrome Web Store steps are commented out in the workflow until the listing
exists.

One-time setup:

1. `bunx wxt submit init` — interactive walkthrough that writes credentials to a local,
   git-ignored `.env.submit`.
2. Add the resulting values as repo secrets (Settings → Secrets and variables → Actions):
   `FIREFOX_EXTENSION_ID`, `FIREFOX_JWT_ISSUER`, `FIREFOX_JWT_SECRET` (plus
   `CHROME_EXTENSION_ID`, `CHROME_CLIENT_ID`, `CHROME_CLIENT_SECRET`,
   `CHROME_REFRESH_TOKEN` once Chrome is enabled).
3. The extension must already exist in each store it submits to — `wxt submit` updates
   a listing, it can't create the first one.

To ship a release from a clean `main`:

```sh
bun pm version patch  # or minor, major
```

It bumps `version` in `package.json` (WXT reads it into the manifest), commits and tags;
the `postversion` script then pushes the commit and the tag. The workflow refuses a tag
that doesn't match `package.json`.

Dry-run locally first (uses `.env.submit`) to check auth without uploading:

```sh
bun run zip && bun run zip:firefox
bunx wxt submit --dry-run \
  --chrome-zip .output/*-chrome.zip \
  --firefox-zip .output/*-firefox.zip \
  --firefox-sources-zip .output/*-sources.zip
```

## How it works

The Web Audio graph must run in the page's **MAIN world**, not the content-script
sandbox (Firefox throws `DataCloneError` when an `AudioWorkletNode` serializes a
sandbox-created object into the page-realm worklet). So responsibilities split across
three realms with two message hops:

```
popup (Preact) --PopupMessage-->  content script  --ApplyMessage (JSON)-->   injected (MAIN world)
                browser.tabs       |   ^          <--StatusMessage (JSON)--
                .sendMessage       |   |          CustomEvents on the injected <script>
                                   |   | PopupMessage (keyboard commands) /
                                   |   | BadgeMessage (effective state; the open popup listens too)
                                   v   |
                              background (commands + toolbar badge)
```

- **`entrypoints/popup/`** — Preact UI. A thin remote: sends messages to the active
  tab's content script and renders the returned player state, keeping the engine
  status live while open. Owns no logic.
- **`entrypoints/options/`** — Preact UI. Edits storage directly: global switch and
  saved per-video settings. Content scripts re-apply live via storage watchers.
- **`entrypoints/content.ts`** — runs on YouTube. Owns storage. Injects `injected.js`
  into the page, resolves the effective pitch/tempo, forwards them to the main
  world, and re-applies on SPA navigation.
- **`entrypoints/injected.ts`** — runs in MAIN world. Owns the Web Audio graph
  (`lib/audioEngine.ts`); finds the `<video>`, builds the graph for a transpose, applies
  pitch + tempo, and reports back whether the audio is actually live. Tempo on its own
  uses the browser's native pitch-preserving `playbackRate` and builds no graph.
- **`entrypoints/background.ts`** — drives keyboard `commands` and the toolbar badge.

State lives in `chrome.storage.local`: a master switch (`globalEnabled`) and one
`{ enabled, semitones, tempo, title?, updatedAt? }` entry per tuned video (`video:<videoId>`).

See [`AGENTS.md`](AGENTS.md) for the full architecture and invariants, and
[`ROADMAP.md`](ROADMAP.md) for planned work.

## License

[GPL-3.0-only](LICENSE)
