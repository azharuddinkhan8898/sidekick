# Sidekick (Claude Code plugin)

Formerly *dev-chat*. A Chrome extension docked in a Playwright-launched browser, a local bridge, a
CLI, an MCP server and two hooks. Pick an element in a running React app and type an instruction:
Claude works on it in the codebase, inspects or drives the page, and answers in the panel. It can also
record a flow, replay it, and export it as a Playwright spec; a recording can save values from the page
or from API responses as variables and branch its checkpoints on them (when / then / otherwise), and
check every card of a list against an API array ("for each"), pairing cards with items by a field in the
card's text, by a field ↔ a card attribute (`id` / `data-*`), or by position. Runs, recordings and the
session at any moment export their network calls as a HAR file for Chrome DevTools (the panel's Download
HAR, `sidekick har`), each call grouped under the action that caused it. The launcher's page is always
screen-recorded (rrweb, passwords and card fields masked; `replay.enabled: false` turns it off), and a
run, a recording or the last 5 minutes (the panel's Export session, `sidekick session-export`) export as
one zip — the screen recording, the calls, the console, the page context and a `summary.md` any AI can read.
`skills/sidekick/SKILL.md` is how the agent uses it.

> **Upgrading from an in-repo dev-chat copy:** `sidekick migrate-state` moves that copy's `~/.claude-devchat/`
> state here, once.

## Install

Add the marketplace once, then enable the plugin at user scope:

```bash
claude plugin marketplace add /path/to/ai-plugin   # a local clone
claude plugin install sidekick@sidekick
```

That writes `"sidekick@sidekick": true` under `enabledPlugins` in `~/.claude/settings.json`.
Then, in any project: `sidekick launch --url <url>`, or add a `.sidekick/config.js` (see below).
When you're done, `sidekick kill` closes the browser and stops the dev server it started, the bridge and
Claude's poll; `sidekick stop` stops only the bridge.

The first `sidekick launch` installs Sidekick's own browser, once: `playwright-core` (pinned in
`package.json`) and its Chromium, into `~/.claude-sidekick/runtime/`.
Sidekick never uses the project's Playwright, so any repo works, whatever version it has or doesn't have.
Behind a proxy, set `HTTPS_PROXY` first. If the install fails, `sidekick setup-browser` retries it.

The two hooks run on every tool call in every project, and do nothing outside the one a session is
serving: the bridge drops tool activity and answers "no" to Stop checks whose `cwd` is outside that
session's project. The PreToolUse stop check is synchronous: measured at a median of 35 ms per tool
call with no bridge running and 37 ms with one (`node verify/bench-hooks.js`, Node 20, on the maintainer's Mac).

An older in-repo dev-chat copy listens on port 4599 too. Where a project still runs one, disable Sidekick
for that project (`/plugin`), or set `SIDEKICK_PORT`.

### Windows

Sidekick runs on native Windows 10/11 as well as macOS (and Linux). Node.js 20+ must be installed: Sidekick finds
it on PATH, through nvm-windows, in Program Files or through Volta; otherwise set `SIDEKICK_NODE` to a `node.exe`.
Git for Windows (Git Bash, which Claude Code uses for its Bash tool) is recommended; with PowerShell only, the
`sidekick` command resolves to `bin/sidekick.cmd` and the hooks run through PowerShell.

What differs from macOS:

- **Dev server.** macOS opens it in a Terminal window; on Windows it starts hidden, through `cmd.exe`, and its
  output goes to `%USERPROFILE%\.claude-sidekick\server.log` (`sidekick context --server-log`).
- **`sidekick kill`** ends the browser, the launcher and that dev server with `taskkill` on their process trees,
  found through Windows PowerShell. As on macOS, a server Sidekick did not start is left running.
- **`hostsCheck`** reads `%SystemRoot%\System32\drivers\etc\hosts`.
- File permissions: the `0600`/`0700` modes Sidekick sets on macOS do not exist on Windows; its files are as
  private as your user profile folder.

How one set of wiring runs on both: `cli/with-node.cmd` is a single file that cmd.exe reads as a batch file and
sh/bash/zsh read as a shell script. The hooks source it (`. "…/with-node.cmd" …`, valid in bash, zsh and
PowerShell), `.mcp.json` starts `cli/with-node` (on Windows that path resolves to `with-node.cmd`), and
`.gitattributes` keeps both halves on LF line endings.

## Set up a repo

In Claude Code, in the repo: `/sidekick:init`. It scans the repo and says in one message what it will set up:
where the app opens, how it starts, how login works, what each probe reads, where exported tests go. It asks
at most three questions, then writes `.sidekick/` and opens the app to check it. `/sidekick:init --review`
goes through every setting instead.

Run it again on a config it wrote and it adds the fields a newer Sidekick has, commented out. A hand-written
`.sidekick/config.js` is never touched: you get `config.suggested.js` beside it and the difference.
`sidekick init --fields` lists every field with what it does. A probe from Sidekick's catalogue is named
`'sidekick:<name>'` in `probes` (`redux`, `tanstack-query`, `react-router`, `next-router`, `next-intl`);
`sidekick init --eject <name>` gives you an editable copy. An unknown field in `.sidekick/config.js` stops
`sidekick launch` and names the nearest real one.

## Next.js projects

Next 14–16, App Router and Pages Router, Turbopack and webpack, under `next dev`. A `.sidekick/config.js`
for one:

```js
module.exports = {
  defaultEnv: 'local',
  envs: {
    local: {
      url: 'http://localhost:3000/',
      devServer: { command: 'npm run dev', readyUrl: 'http://localhost:3000/' }
    }
  },
  serverGlobals: ['__NEXT_DATA__'] // Pages Router only: the page's props, captured as serverData
}
```

- A pick names the file that rendered the element, Server Component or Client Component. A Server
  Component's `source:` line ends `(Server Component)`, and `components:` names it, e.g. `RootLayout (Server)`.
- Under Turbopack (Next 16's default) the lines are exact. Under webpack (`next dev --webpack`, and Next 15
  and older) they are the transpiled module's: the file is right, the line is near.
- `build:` names Next.js, its version, the router and Turbopack, when the page says so.
- A hydration error that rebuilds the document (App Router) no longer takes the panel with it.
- A production build has no source maps unless the app sets `productionBrowserSourceMaps`.

## Player

An export zip opens in the **player**: drop it on `vendor/player.html` (open the file in a browser; it works
offline) or on a copy your team hosts as a static page. "Nothing is uploaded": the zip is read in the tab, and the page
allows itself no network at all, so the replayed app can't fetch anything either. It shows the screen
recording with the steps (or what you did) beside it, a timeline with the actions, problems and gaps, and
Console / Network / Context tabs that follow the playhead; any problem copies for an AI. **Inspect** (left of
play) picks an element in the replay and opens it in an **Elements** tab; the side list and the bottom tabs
resize by drag. The replay shows the app's own fonts: the launcher keeps them and the zip carries them.

`vendor/player.html` is built, not written: its source is the repo's `player/` folder (Vite, React, Tailwind,
shadcn/ui). After changing it, `npm run build` there refreshes `vendor/player.html`, and the two are committed
together (`test/player-vendor.test.js` fails on a stale copy). Developing and testing are in
[`player/README.md`](../../player/README.md).

## Investigating an export

Claude reads an export a little at a time instead of all at once: `sidekick investigate <zip>` prints a short
index of its problems (real ones first, repeats counted, React's dev warnings folded into one line), and
`--problem <id>`, `--call <id>`, `--console --around <id>` and `--timeline` pull one thing each. It reads the
zip where it is, in memory, and needs no bridge, so a zip a colleague sent works with nothing running.
`sidekick investigate --run <id>` reads a local run the same way. A folder run's zip (⤓ All on its card, or
`sidekick run --download <batchId>`) and `sidekick investigate --run <batchId>` start with the folder run's
index, failed tests first; `--test <k>` then reads one test.

- **In the terminal:** `/sidekick:investigate <path>` (drag the file in to paste its path). With no path it
  takes the newest export in `~/Downloads` and says which.
- **In the panel:** drop or paste the zip into the composer, or use 📎 at the bottom left of the composer (up to
  32 MB, 4 a message). It shows as a 📦 chip, and Claude gets its path with the message. A message with only
  the zip asks Claude to investigate it.
- **"Why did it fail?"** on a failed run starts Claude on `sidekick investigate --run <id>`.

📎 attaches **any** file, not just an export: a PDF, a log, a screenshot picked from disk. Anything that isn't
an export shows as `📄 name · size`, and Claude gets its path to read. A screenshot pasted or dropped into the
composer stays a thumbnail, as before.

## The panel's controls

- **Ask / Auto**, beside With context / Only message: in Ask, Claude asks with a card before it clicks, types or
  navigates. In Auto it just does it, and the transcript logs `Allowed automatically` for each one. It goes back
  to Ask on every launch, and it doesn't touch Claude Code's own permission prompts.
- **⚙ Settings → Screen recording:** off stops the recording at once, and rrweb doesn't run in the page at all
  until it's back on. The off stretch shows as a gap (`off in Settings`) in exports. The setting is
  machine-wide (`~/.claude-sidekick/settings.json`), so it stays off across reloads and relaunches.
  `replay: { enabled: false }` in `.sidekick/config.js` locks it off, and the switch says so.
- A card waiting for an answer always shows at the bottom of the conversation, below the turn's progress.

A run's replay links its stylesheets and fonts to one shared copy in `~/.claude-sidekick/blobs/` instead of
keeping its own, and `runs/` keeps at most 20 runs and about 200 MB.

## Inputs: one recording, any board or todo

A step recorded inside a repeated list (a board card's button, a todo row's +) can act on **the row an input
or a variable names** instead of the row that was clicked. Press **{x} Input** on the record bar before the
click, or **{x} which …?** on the step in the save card after Stop; a fill or select gets **{x} from input**.
The form's live check must find exactly one row before Save. Then:

- `sidekick run '<name>' --var todo="Get milk"` runs it for that value (repeat `--var` for more inputs;
  an empty value is the default). Exactly one row must match, or the step fails saying how many did.
- **Rows:** ▶ Run on such a recording opens the Run table — one row per test, edited, added (＋ Row, up to
  20), pasted from a spreadsheet, or reset, and saved with the recording when you press Run. The rows run one
  after another as a batch, with one confirmation, one Stop and one result card. From a terminal:
  `sidekick run '<name>' --rows '[{"todo":"A"},{"todo":"B"}]'` or `--rows rows.csv` (not saved), and
  `sidekick run --report <batchId>` for the batch.
- The exported spec has a `skRows` block, one Playwright test per row: the saved rows, after any rows already
  in the file. Edit the rows in the file; a forced re-export keeps them. `SIDEKICK_TODO=… npx playwright
  test <file>` runs one row of that value.
- `confirmWords: ['delete now', 'unsubscribe']` in `.sidekick/config.js` makes a run that clicks an
  account-changing control ask first, the way a payment always has.

## Develop

Point a directory marketplace at your clone, so the plugin runs from it and edits are never lost to a
cache update:

```bash
claude plugin marketplace add /path/to/ai-plugin
claude plugin install sidekick@sidekick
```

For a throwaway session next to an installed copy: `cd "$(mktemp -d)" && SIDEKICK_PORT=4698 claude --plugin-dir /path/to/ai-plugin/plugins/sidekick`.

- **Start a session** from the scratch Claude session with `sidekick launch --url <url>`, or `cd <project> && sidekick launch <env>`. Everything stays on `SIDEKICK_PORT`.
- **Work in the clone.** Edits under `~/.claude/plugins/cache/` are overwritten on update.
- **Reloading:** reload the window after changing SKILL.md, hooks or the MCP server. Bridge and extension changes take effect on the next session start.
- **GitHub Copilot (VS Code) runs a copy.** It runs the plugin from a snapshot in
  `~/Library/Application Support/Code/agentPlugins/<plugin>/<nonce>/`, and the nonce is the modification time
  of `plugins/sidekick/` itself. An edit inside a subfolder (`skills/`, `bridge/`, `.claude-plugin/`) does not
  change it, so Copilot keeps the old copy. After editing, refresh the copy, then start a new Copilot chat:

  ```bash
  touch plugins/sidekick && touch plugins/sidekick/.mcp.json   # new nonce, then an event VS Code watches
  ```

  Check with `ls -t ~/Library/Application\ Support/Code/agentPlugins/file-*sidekick/`: the newest folder is
  the one Copilot uses. A bridge started from an older copy restarts on the next `sidekick` command once
  `version` differs.
- **Stale bridges:** a bridge left over from an older Sidekick version restarts by itself (`/health` reports `version`). A bridge that isn't Sidekick's is never touched: Sidekick refuses its port and says so.
- **Shipping:** bump `version` in `.claude-plugin/plugin.json`. It's the only version number.
- **Bumping Playwright:** change `sidekick.playwrightCoreVersion` in `package.json`, run `./bin/sidekick setup-browser`,
  then `node verify/capture-act-errors.js` (act's error text, captured from the new version), `npm test`,
  `verify/*.test.js`, live-check and live-check-next (Turbopack, webpack, Next 14). All green means it's done.
  `SIDEKICK_PLAYWRIGHT=<a playwright-core directory>` runs everything on another version without changing the pin.
- **State and env vars:** state lives in `~/.claude-sidekick/`. The env vars are `SIDEKICK_PORT`, `SIDEKICK_STATE_DIR` and `SIDEKICK_MCP_PROGRESS_MS`; the old `DEV_CHAT_*` names are still read.

## Verify

Tests need Node 22, because on 20.3 `node --test` cancels everything inside a `describe`. Pass globs,
not directories.

```bash
source ~/.nvm/nvm.sh && nvm use 22.21.1
npm test                                   # every suite: bridge, cli, hooks, extension, mcp, packaging

# real-engine suites run on Sidekick's own Playwright: install it once per pin
./bin/sidekick setup-browser
SIDEKICK_PLAYWRIGHT=/path/to/node_modules/playwright-core npm test   # optional: on another Playwright version

node --test bridge/export-replay-roundtrip.test.js     # export must emit what replay resolved
node --test extension/record-geometry.test.js extension/panel-collapse.test.js   # layout in a real engine
node verify/bench-drive.js                 # drive-path latency against an isolated bridge
node verify/bench-hooks.js                 # what the stop hook costs each tool call
```

`verify/live-check.js` drives the whole loop in a real, headed Chromium on its own port, state dir,
profile and project root, against four pages it serves itself: a React 17 page (UMD builds from the
project it is run for, `SIDEKICK_REACT_DIR`, or installed once), a React 19 dev page (CJS builds from
`SIDEKICK_REACT19_DIR` or installed once), a strict-CSP page, and an SSO-style hop. Pass
`SIDEKICK_INSTALL_REACT=1` to install the React builds into `~/.claude-sidekick/runtime/` the first time.

```bash
CLAUDE_PROJECT_DIR=/path/to/a/project/with/react node verify/live-check.js
node --test verify/react-umd.test.js verify/react19.test.js   # verify/ is outside npm test's globs
```

`verify/live-check-next.js` runs the same loop against a real Next.js project's `next dev`, on its own ports.
It is opt-in, and it never installs Next. It refuses to start while the project's own `next dev` is running,
because the two would share `.next/`:

```bash
SIDEKICK_NEXT_PROJECT=~/projects/todo-next SIDEKICK_NEXT_ROUTE=/setup SIDEKICK_NEXT_LINK_ROUTE=/settings \
  node verify/live-check-next.js
SIDEKICK_NEXT_BUNDLER=webpack …   # Next 16's next dev --webpack
```

Its header lists the other knobs (`SIDEKICK_NEXT_CLIENT`, `SIDEKICK_NEXT_SERVER`, `SIDEKICK_NEXT_LINK`).
