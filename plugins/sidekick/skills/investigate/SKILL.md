---
name: investigate
description: "Use when someone hands you a Sidekick export to find out what went wrong — a run, folder run, recording or session zip from a colleague, from ~/Downloads, or attached in the Sidekick panel. Trigger on: 'investigate this export', 'why did this run fail' with a zip, 'what broke in this session', '/sidekick:investigate', or a prompt that says \"Sidekick export(s) attached by the user\"."
argument-hint: "[path to an export .zip]"
---

# Investigate a Sidekick export

An export is one zip: a run (`run_….zip`), a recording (`….recording.zip`), the last 5 minutes of a
session (`session-….zip`), or a whole folder run (`<folder>-run-<stamp>.zip`, see *A folder run* below). It holds the screen recording, every call, every console line, the actions and
the page context. That is far more than you need, so you read it a little at a time with
`sidekick investigate`: a short index first, then one problem, call or stretch of console per call. Every
view ends with a `Next:` line naming the most useful follow-up, written out in full.

It reads the zip where it sits, in memory, and needs no bridge: a zip a colleague sent works with nothing
running.

## 1. Get the zip

In this order:

1. The argument (`/sidekick:investigate <path>`). Dragging a file into the terminal or VS Code pastes its path.
2. A path in the user's message.
3. An attached export: the prompt says `Sidekick export(s) attached by the user` and gives its path and the
   command to start with.
4. None of those: the newest `session-*.zip`, `run_*.zip`, `*-run-*.zip` or `*.recording.zip` in
   `~/Downloads`. Say which one you took, so the user can stop you if it's the wrong one.

A local run that's still on this machine doesn't need a zip: `sidekick investigate --run <runId>`, and a
local folder run `sidekick investigate --run batch_…`.

## A folder run

A folder-run zip (`<folder>-run-<stamp>.zip`) or `--run batch_…` starts with the folder run's own index:
the folder, when, env and user, the counts, then one line per test, **failed first** (then inconclusive,
passed, not run), each with its run id and why it failed. Its `Next:` names the first failed test.

Go to the failed tests first. Every follow-up names the test: `--test <k>` on every call, and the views
are a run export's (steps 2–3 below), for that one test:

```bash
sidekick investigate <zip> --test 2                  # test 2's index
sidekick investigate <zip> --test 2 --problem p1     # one of its problems
sidekick investigate --run batch_… --test 2 --call c4
```

Say which test each finding is about, and when two tests share a cause. Asked from the panel's **Why did
these fail?**, post one `sidekick run --analyze <that test's runId> --text "..."` per failed test.

## 2. Read the index

```bash
sidekick investigate <zip>
```

It's about 0.5–4 KB: what the export is (kind, env, user, the app's branch and commit, gaps), then one
line per problem, real ones first (failed steps and checkpoints, uncaught exceptions, failed or 4xx/5xx
calls, console errors). Repeats are one line with a count. React's dev warnings are folded into one line
(`25 dev warnings in 16 kinds`); list them with `--warnings` when the real problems don't explain it,
because "Cannot update a component while rendering" is sometimes the bug.

If it says `console: the page's last lines at the failure, not the whole run`, the run is from before
Sidekick kept the whole console: what happened earlier isn't there.

## 3. Pull what you need for the first real problem

```bash
sidekick investigate <zip> --problem p3          # one problem: a step's expected vs observed, an exception's whole stack
sidekick investigate <zip> --call c12            # one call: method, URL, status, headers and bodies (8 KB each; --full)
sidekick investigate <zip> --console --around p3 # the console ±5 s around a problem, a time (12s) or a clock time (14:38:01)
sidekick investigate <zip> --console --level error
sidekick investigate <zip> --console k12         # one console line in full, with its stack
sidekick investigate <zip> --timeline --from 10s --to 20s
sidekick investigate <zip> --problems            # every real problem, past the index's 20
```

A failed step's screenshot is listed as `screenshot: <path> — Read it, it is a PNG`. Read it: it's what
the page showed when the step failed.

Everything printed is redacted. You **never read `replay/`** (rrweb events and stylesheets, for the
player) or **`network.har`** (every call with headers and bodies; `--call` gives you the one you need).
Don't unzip the export either.

## 4. Check the commit

The index's `app <branch> @ <commit>` line is `manifest.app.commit`, the commit the app was running when
the export was taken. Compare it with `git rev-parse HEAD` in the app's repo. When they differ, say so:
the code you're reading may not be the code that failed, and `git log <commit>..HEAD` shows what changed
since. `(uncommitted changes)` means the export came from a working tree you can't see.

## 5. Find the cause in the code

Use `superpowers:systematic-debugging` where it's installed. Go from the evidence (the failing call's
body, the exception's stack, the step's observed text) to the code that produced it. Find the actual
cause, not a restatement of the status: a selector that never resolved, an assertion that compared the
wrong thing, a request that failed, a `crypto.randomUUID` that isn't there on a plain-http origin.

## 6. Reproduce and fix (a run or recording zip)

1. `sidekick record --import <zip>` brings the recording in.
2. `sidekick launch` (the env the export names), then `sidekick run '<name>'` to reproduce.
3. Fix it test first, then run it again.

Every acting command asks the user first, as in the `sidekick` skill. A flow that changes saved data (a
deletion, a payment, a settings change) needs the user's say-so before you replay it.

A session zip has no recording to replay: reproduce by hand, from its actions.

## 7. Report

Say what failed, why, the fix, and the evidence: the problem ids and the lines that showed it. Add the
commit difference from step 4 if there was one. When you were asked from the panel's "Why did it fail?",
post it with `sidekick run --analyze <runId> --text "..."`, not a plain reply.
