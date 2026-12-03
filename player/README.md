# Sidekick player

Opens a Sidekick export zip (a run, a recording, or the last 5 minutes of a session) and shows the
screen recording, the steps or actions beside it, a timeline with actions (blue), problems (red) and gaps
(hatched), and Console / Network / Context tabs that follow the playhead. Any problem copies for an AI.

It's one HTML file. The plugin ships it as `plugins/sidekick/vendor/player.html`: open that file in a
browser (it works offline), or host it as a static page for your team. `sidekick investigate --at` loads
the same file headless.

## Nothing leaves the tab

The zip is read in the tab. The built page carries a Content-Security-Policy that allows no network at all
(`connect-src 'none'`; images, fonts and media only from `data:`/`blob:`; scripts only by hash), and rrweb's
replay frame inherits it. So neither the player nor the replayed app can fetch anything: images show as
placeholders, the same on every machine. Chromium logs one console error per blocked font or image in the
player's tab; that's the policy working.

The app's own fonts come from the zip (since Sidekick 0.35): the launcher keeps each font the page loads, and an
export carries them as `replay/fonts/<hash>.<ext>` with `replay/fonts.json` mapping each URL to its file. The
player turns them into `blob:` URLs and rewrites the matching `url(…)` in the CSS. A font the export doesn't
carry (an export from before 0.35, or one over the 1 MiB / 8 MiB caps) still falls back.

## Inspect

The button left of play/pause picks an element in the replay: hover to see it outlined, click to open it in the
**Elements** tab (the DOM tree, a selector, attributes, size, a box summary and every computed style, and Copy
for AI). Esc, play or the button again stops picking. Chrome DevTools' own picker only finds the `<iframe>`
here: rrweb keeps its replay frame at `pointer-events: none` so a viewer can't change the replay by clicking
it, and DevTools' hit test respects that. The player asks the replayed document directly instead, and draws its
outlines in the player, never inside the replayed page. The side list and the bottom tabs resize by dragging
their edges (double-click resets); the sizes are remembered in this browser.

## Develop

Node 22.12 or later (`source ~/.nvm/nvm.sh; nvm use 22.21.1`).

```bash
npm ci
npm run dev          # Vite dev server (no CSP in dev)
npm test             # Vitest: the export reader, the playback clock, the components
npm run test:node    # the shipped file end to end, in Sidekick's own Chromium, and the fixture check
npm run build        # dist/player.html, stamped and copied to ../plugins/sidekick/vendor/player.html
```

`npm run test:node` needs Sidekick's browser once per pin (`plugins/sidekick/bin/sidekick setup-browser`).

**Commit the build with its sources.** The build writes a stamp of `src/`, `player.html`, the configs, the
lockfile and `scripts/` into the HTML; the plugin's `test/player-vendor.test.js` fails when
`vendor/player.html` doesn't match the sources ("is stale: run npm run build in player/").

**Fixtures** are built, never committed: `fixtures/make.cjs` builds the export zips with the bridge's own
`bridge/bundle.js` into `fixtures/.generated/` (gitignored) before the tests run, so the tests always use the
current export format.

**Real exports** hold real app data and are never committed. To check some:

```bash
node e2e/real-exports.cjs ~/Downloads/session-*.zip ~/Downloads/run_*.zip   # HEADED=1 to watch
```

It opens each one, seeks to every problem, and prints whether it opened, rendered, and how long each seek took.

## Hosting

The built file is static and self-contained (`test/player-vendor.test.js` holds it to 4 MB): any static host
serves it as `index.html`. After deploying, drop an export on the hosted page and check that the replay draws:
if the host adds a Content-Security-Policy of its own, that's the first suspect.

`?src=<url>` is reserved for a later upload-and-link step; today the player ignores it and fetches nothing.
