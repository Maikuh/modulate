# <img src="assets/icon.svg" alt="" width="36" height="36" align="top"> Modulate

[![Firefox Add-ons version](https://img.shields.io/amo/v/modulate?label=firefox%20add-on&color=ff6a1a)](https://addons.mozilla.org/en-US/firefox/addon/modulate/)
[![Check workflow status](https://github.com/Maikuh/modulate/actions/workflows/check.yml/badge.svg?branch=main)](https://github.com/Maikuh/modulate/actions/workflows/check.yml)
[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue)](LICENSE)

Modulate is a browser extension that changes the pitch and speed of YouTube videos. You can
transpose a song into a key that suits you, or slow down a solo without lowering its pitch.
It remembers the settings for each video.

## Install

- Firefox: [Modulate on Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/modulate/)
- Chrome: coming soon
- Safari: not any time soon, since publishing needs a paid Apple Developer account. If you'd
  like to help cover it, you can sponsor me on [GitHub](https://github.com/sponsors/Maikuh)
  or [Ko-fi](https://ko-fi.com/maikuh). You can also [build it yourself](#build).

## Features

- Transpose up or down by as much as 12 semitones without changing the speed.
- Play at 0.5× to 2× speed without changing the pitch.
- Settings are saved per video and come back when you reopen it. This covers regular videos,
  Shorts, live streams, the miniplayer and YouTube Music.
- Turn it off for a single video, or everywhere at once.
- Search, switch off or delete saved videos from the options page.
- The toolbar badge shows the current pitch change, or `♪` if only the speed is changed. It
  also tells you when the audio is waiting for a click on the page or something failed.

### Keyboard shortcuts

| Action               | Windows / Linux   | macOS                 |
| -------------------- | ----------------- | --------------------- |
| Pitch up / down      | `Alt+Shift+↑ / ↓` | `Control+Shift+↑ / ↓` |
| Speed up / slow down | `Alt+Shift+→ / ←` | `Control+Shift+→ / ←` |

You can change them at `chrome://extensions/shortcuts` in Chrome, or under _Manage Extension
Shortcuts_ in `about:addons` in Firefox.

## Development

Modulate is built with [WXT](https://wxt.dev) and [Preact](https://preactjs.com). You need
[bun](https://bun.sh) to work on it.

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

## Checks and tests

```sh
bun run compile       # tsc --noEmit type check
bun run lint          # oxlint
bun run lint:fix      # oxlint --fix
bun run format        # oxfmt
bun run format:check  # oxfmt --check
bun run test          # vitest (happy-dom)
bun run test:watch    # vitest watch mode
```

The tests don't run a real audio graph or pass messages between the real extension scripts.
After changing either, load the unpacked build and try the popup and options page on a
YouTube video.

## Release

Pushing a `v*` tag starts the [`Release` workflow](.github/workflows/release.yml). It runs the
checks, submits the extension with
[`wxt submit`](https://wxt.dev/guide/essentials/publishing.html) and creates a GitHub Release
with the ZIPs attached. For now it only submits to Firefox Add-ons. The Chrome Web Store steps
are commented out until the listing exists.

One-time setup:

1. Run `bunx wxt submit init`. It asks for your credentials and writes them to a local,
   git-ignored `.env.submit`.
2. Add the resulting values as repo secrets (Settings → Secrets and variables → Actions):
   `FIREFOX_EXTENSION_ID`, `FIREFOX_JWT_ISSUER`, `FIREFOX_JWT_SECRET` (plus
   `CHROME_EXTENSION_ID`, `CHROME_CLIENT_ID`, `CHROME_CLIENT_SECRET`,
   `CHROME_REFRESH_TOKEN` once Chrome is enabled).
3. The extension must already exist in each store it submits to, because `wxt submit` can
   update a listing but not create one.

To ship a release from a clean `main`:

```sh
bun pm version patch  # or minor, major
```

This bumps `version` in `package.json`, commits, tags and pushes. The workflow rejects a tag
that doesn't match `package.json`.

To check your credentials without uploading anything, do a dry run first. It reads
`.env.submit`:

```sh
bun run zip && bun run zip:firefox
bunx wxt submit --dry-run \
  --chrome-zip .output/*-chrome.zip \
  --firefox-zip .output/*-firefox.zip \
  --firefox-sources-zip .output/*-sources.zip
```

## How it works

Pitch shifting uses [Signalsmith Stretch](https://signalsmith-audio.co.uk/code/stretch/),
compiled to WASM and running in an AudioWorklet. If you only change the speed, Chrome and
Firefox use their built-in time-stretching instead. Safari's version warbles, so there
Signalsmith handles speed too.

The audio graph has to run in the page itself (the `MAIN` world). In Firefox, creating the
worklet from a content script throws a `DataCloneError`. That's why the code is split up like
this:

```
popup (Preact) --PopupMessage-->  content script  --ApplyMessage (JSON)-->   injected (MAIN world)
                browser.tabs       |   ^          <--StatusMessage (JSON)--
                .sendMessage       |   |          CustomEvents on the injected <script>
                                   |   | PopupMessage (keyboard commands) /
                                   |   | BadgeMessage (effective state; the open popup listens too)
                                   v   |
                              background (commands + toolbar badge)
```

- `entrypoints/popup/` shows the controls and sends changes to the content script.
- `entrypoints/options/` edits the global switch and saved videos directly in storage.
- `entrypoints/content.ts` runs on YouTube. It reads and writes the settings, works out which
  ones apply to the current video and passes them to the page.
- `entrypoints/injected.ts` runs in the page. It finds the `<video>`, applies the pitch and
  speed, and reports back whether that worked.
- `entrypoints/background.ts` handles the keyboard shortcuts and the toolbar badge.

Settings are kept in `chrome.storage.local`, with one entry per video you've tuned.

[`AGENTS.md`](AGENTS.md) covers the architecture in detail, and [`ROADMAP.md`](ROADMAP.md)
lists planned work.

## Support

Modulate is free and open source. If you find it useful, you can support it on
[GitHub Sponsors](https://github.com/sponsors/Maikuh) or [Ko-fi](https://ko-fi.com/maikuh).

## License

[GPL-3.0-only](LICENSE)
