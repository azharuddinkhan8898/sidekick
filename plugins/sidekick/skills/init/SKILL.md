---
name: init
description: "Use when someone wants Sidekick set up in a repo, or an existing .sidekick/config.js brought up to date. Trigger on: 'sidekick init', 'set up Sidekick in this repo', 'configure Sidekick', '/sidekick:init', '/sidekick:init --review', 'walk me through the Sidekick settings', or `sidekick launch` failing with \"this project has no .sidekick/config.js\"."
argument-hint: "[--review]"
---

# Set Sidekick up in this repo

`sidekick init` (the CLI) does the deterministic parts: it scans, renders and updates files. You do the
judgment and the conversation. The default is **quick**: about two replies from the user on a first run.
`/sidekick:init --review` (or "walk me through it") is the full walk, section by section (§7).

**Always:**
- Never run git. Committing `.sidekick/` is the user's.
- Never edit the app's code. Where a dev-only line would help (a providerless store), suggest it.
- Never ask for secrets, and never write any. The check launch's `--user`/`--password` are for that one
  command and go nowhere else.
- Answers files live in your scratchpad directory (or a `mktemp -d` folder), never in the repo.
- The first message of every run ends with this line: "Want to go through every setting yourself? Run `/sidekick:init --review`."

## 1. Scan (no reply yet)

```bash
SCRATCH="<your scratchpad directory>"   # or: SCRATCH=$(mktemp -d)
sidekick init --scan --json > "$SCRATCH/scan.json"
```

Read `findings`, `notes`, `alsoFound`, `existing`, `style` and `proposal`. For every finding whose
`confidence` is `guess`, open the file in its `evidence` and confirm or correct it before you say anything.
If `findings` has `app` with `needsAnswer`, the repo has several React apps: that is one of your questions,
and after the answer you re-run the scan with `--app <folder>`.

Then branch on `existing.state`: `none` → §2, `marked` → §5, `hand-written` → §6.

## 2. Message 1: "Here's what I'll set up" (first run)

Plain English, no field names. Bullets for:
- where it opens (the url), and how it starts the app (the dev server command), or that it expects the app to be running;
- how login works: an adapter, or "log in by hand in the window once; the browser profile keeps the cookies";
- what each probe reads: `sidekick:react-router` "the route an element sits under", `sidekick:next-router`
  "the page's path and params", `sidekick:redux` "the store's state", `sidekick:tanstack-query` "every
  query in the cache", `sidekick:next-intl` "the locale and message keys", or a repo probe by what it does;
- where exported tests go (`export.dir`), or that the panel downloads them.

Then:
- One "Also found" line for `alsoFound.contexts` (the top three by `files`) and `alsoFound.providerlessStores`,
  for example: `Also found: ChatSessionContext, ThemeContext — say "add ChatSessionContext" for a probe that reads it.`
- 0–3 questions, only from findings with `needsAnswer`, each with its recommended answer (the finding's
  `value`, or `options[0]`). More than three: ask the top three (which app, which dev script, how login works),
  default the rest, and say so.
- If `envs.local.hostsCheck` is proposed and `/etc/hosts` has no line for that host: give the line to add
  (`127.0.0.1 <host>`). It is not a question.
- If `notes` says there is no React: say that picks will carry no component, source or hooks.
- "Reply `ok` and I'll write `.sidekick/` and open the app to check it. `ok, no check` only writes the files.
  Or tell me what to change."
- Last line: "Want to go through every setting yourself? Run `/sidekick:init --review`."

## 3. On `ok`: write

1. Apply the user's answers and changes to `proposal` and write it to `$SCRATCH/answers.json`
   (`{ "config": …, "style": … }`). Leave out repo probes the user asked for (step 3 adds them); catalogue
   probes (`'sidekick:<name>'`) stay in.
2. `sidekick init --write "$SCRATCH/answers.json"`. It refuses if `.sidekick/config.js` exists.
3. The probes the user asked for, each as §8 says.
4. Write `.sidekick/NOTES.md` with three sections, "## Launching", "## Page context" and "## Recording and
   export", filled from the findings: what starts and how, how login works, what each probe and `context`
   section returns, where specs go.

Ask for no further confirmation: only new files are written.

## 4. The check (skip it on `ok, no check`)

1. Run `sidekick launch` in the background (Claude Code: `run_in_background`; GitHub Copilot: `mode: "async"`
   with `detach: true`), on the default env. With an auth adapter,
   ask for `--user` and `--password` for this run only.
2. Message 2: "Log in in the window if it asks. Then click Pick, click anything inside the app, and send `check`."
3. `sidekick poll`. When `check` arrives: `sidekick health`; read the `build:` line of the message; then
   `sidekick context --extra <name>` for each probe, `sidekick context --analytics` and `sidekick context --server-data`.
4. Reply in the panel (`sidekick reply`) and here: a ✓/✗ list, one line per item, a one-line fix for each ✗,
   and an offer to fix and check again. The files stay written whatever the result.
5. Wrap up: the files written, three commands to try next (`sidekick launch`, `sidekick context --extra <probe>`,
   `sidekick record`), and that committing `.sidekick/` is theirs.

## 5. Re-run, a file init wrote (one reply)

`sidekick init --update --dry-run` shows the fields this Sidekick has that the file lacks. One message: those
settings (they go in commented out), new findings the config lacks (proposed: a probe, an env), the short
diff, and the `--review` line. On `ok`: `sidekick init --update`, then write each agreed repo probe (§8), then
make each agreed change as a targeted edit to `.sidekick/config.js`. Never rewrite a block. Write a new env over several lines (`staging: {`, then one
field per line), not on one line, so a later `--update` can add its field comments.

## 6. A hand-written file (one reply)

One message: `.sidekick/config.js` won't be touched; `.sidekick/config.suggested.js` will be written in init's
format; how the two differ (`sidekick init --suggest "$SCRATCH/answers.json" --dry-run`); the `--review` line.
Put only the new findings in `answers.json`: `--suggest` merges them over the current values. A new repo probe
goes in `probes` as the whole list (the current entries plus its path): `--suggest` replaces a list, it doesn't
append. On `ok`, write each agreed repo probe first (§8), then run `--suggest` without `--dry-run`. Adopting
the format is the user renaming the file over `config.js`.

## 7. Review mode (`/sidekick:init --review`, "walk me through it")

Five sections, one message each, in this order: project and envs, page data, probes, export, auth. Each is a
table (field · proposed · confidence · evidence) and an "also found, not proposed" list: the
`envs.local.extraOrigins` candidates (identity providers marked), test fixtures that could back a custom
export template, the app's contexts. The user replies `ok`, an edit in plain words, or `all defaults` (accept
the rest). `sidekick init --fields` has every field's explanation. Then `--write --dry-run` (or
`--update --dry-run`, or `--suggest … --dry-run`), a yes, the write with any repo probes written as §8 says,
and the same check as §4. The first message still ends with the `--review` line.

## 8. Writing a probe the user asked for

Write the probe's file before any config names it: `sidekick launch` refuses a `probes` path with no file
behind it (`probe not found: …`) and doesn't start. A catalogue probe (`'sidekick:<name>'`) has no file, so
this doesn't apply to it.

- **An app context:** read its provider (the context's `evidence`) and pick 2–4 keys its `value` always has.
  Run `sidekick init --skeleton <kebab-name> --keys <a,b,c>`, then `node --test .sidekick/probes/<kebab-name>.test.js`.
- **A deep probe** (only when asked): write the probe and its test by hand, against the app's own logic, the
  way a project's probe mirrors the resolver it reads. Run its test.
- **A providerless store:** suggest `if (process.env.NODE_ENV !== 'production') window.__APP_STORE__ = useStore`
  in the app, with `serverGlobals: ['__APP_STORE__']`. Don't add the line yourself. No probe file.

Once the file exists and its test passes, name it as `'./probes/<kebab-name>.js'`. For a file init wrote (§3,
§5), add the path to `probes` in `.sidekick/config.js` as a targeted edit. For a hand-written file (§6), put it
in `answers.json` instead, so it lands in `config.suggested.js`, and leave `config.js` alone. If the test
fails, fix the probe or drop it, and don't name it until the test passes.
