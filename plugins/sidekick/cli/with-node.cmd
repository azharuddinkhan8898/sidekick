: << 'CMDBLOCK'
@echo off
REM plugins/sidekick/cli/with-node.cmd: run Node with the given arguments, finding Node first.
REM
REM One file, two languages, so a single hooks.json / .mcp.json / bin works on macOS, Linux and Windows:
REM   - cmd.exe runs this batch half. Line 1 is a label to cmd, so nothing is echoed before `@echo off`
REM     (stdout is the MCP server's protocol channel).
REM   - sh, bash and zsh read line 1 as a no-op heredoc that swallows the batch half, and run the POSIX
REM     half below `CMDBLOCK`.
REM Who runs it how:
REM   - hooks.json: `. "<this file>" <script>`, which bash, zsh and PowerShell all parse. bash/zsh source the
REM     POSIX half (no execute bit needed); PowerShell, on Windows without Git Bash, runs the batch half.
REM   - .mcp.json and the exec form: cli/with-node, which on Windows resolves to this file through PATHEXT.
REM   - bin/sidekick (sh) and bin/sidekick.cmd (PowerShell, cmd.exe).
REM The batch half has no labels and no goto: cmd.exe misreads those in a file with LF line endings, and
REM the POSIX half needs LF (.gitattributes pins both).
REM
REM Order: %SIDEKICK_NODE%, then PATH (never the current directory), then nvm-windows, Program Files and
REM Volta. The exit code passes through: the stop hook's exit 2 is what blocks a tool call.

setlocal
set "SK_NODE="
if defined SIDEKICK_NODE if exist "%SIDEKICK_NODE%" set "SK_NODE=%SIDEKICK_NODE%"
if not defined SK_NODE if defined SystemRoot for /f "delims=" %%N in ('"%SystemRoot%\System32\where.exe" $PATH:node.exe 2^>nul') do if not defined SK_NODE set "SK_NODE=%%N"
if not defined SK_NODE if defined NVM_SYMLINK if exist "%NVM_SYMLINK%\node.exe" set "SK_NODE=%NVM_SYMLINK%\node.exe"
if not defined SK_NODE if defined ProgramFiles if exist "%ProgramFiles%\nodejs\node.exe" set "SK_NODE=%ProgramFiles%\nodejs\node.exe"
if not defined SK_NODE if defined LOCALAPPDATA if exist "%LOCALAPPDATA%\Volta\bin\node.exe" set "SK_NODE=%LOCALAPPDATA%\Volta\bin\node.exe"
if not defined SK_NODE if defined ProgramFiles if exist "%ProgramFiles%\Volta\node.exe" set "SK_NODE=%ProgramFiles%\Volta\node.exe"
if not defined SK_NODE echo [sidekick] no Node.js found on PATH, nvm-windows, Program Files or Volta. Set SIDEKICK_NODE to a node.exe. 1>&2
if not defined SK_NODE exit /b 1

REM Outside any parenthesised block: cmd expands %ERRORLEVEL% in a block when it parses it.
"%SK_NODE%" %*
exit /b %ERRORLEVEL%
CMDBLOCK

# ---- POSIX half: macOS, Linux, and Git Bash on Windows ------------------------------------------------
# Claude Code starts hooks, MCP servers and the Bash tool with its own process environment. Launched from
# the Dock or Spotlight on macOS, that PATH is /usr/bin:/bin:/usr/sbin:/sbin, with no nvm, Volta or
# Homebrew, so a bare `node` is "command not found" (exit 127) on every call. The activity hook then never
# reached the panel, the stop hook never ran, and the MCP server failed to connect, all silently.
#
# Order: $SIDEKICK_NODE, then PATH, then nvm's default alias, the newest nvm install, then the usual fixed
# locations (Windows ones last, for Git Bash). `exec`, so the exit code passes straight through. Nothing here
# may print to stdout. This half may be sourced by bash or zsh (hooks.json), so it uses no globs (zsh fails
# a glob that matches nothing) and only POSIX syntax.

# A `.` that drops its arguments (dash) leaves nothing to run; node would read the hook's stdin as a program.
if [ "$#" -eq 0 ]; then
  echo "[sidekick] with-node: no script to run" >&2
  exit 1
fi

# The exec-form launcher (.mcp.json) needs its execute bit; a copy installed without one gets it back here.
if [ -n "${CLAUDE_PLUGIN_ROOT:-}" ] && [ -f "$CLAUDE_PLUGIN_ROOT/cli/with-node" ] && [ ! -x "$CLAUDE_PLUGIN_ROOT/cli/with-node" ]; then
  chmod +x "$CLAUDE_PLUGIN_ROOT/cli/with-node" 2>/dev/null
fi

sidekick_find_node() {
  if [ -n "${SIDEKICK_NODE:-}" ] && [ -x "$SIDEKICK_NODE" ]; then printf '%s\n' "$SIDEKICK_NODE"; return 0; fi
  if command -v node >/dev/null 2>&1; then command -v node; return 0; fi

  sk_nvm_dir="${NVM_DIR:-$HOME/.nvm}"
  if [ -d "$sk_nvm_dir/versions/node" ]; then
    # nvm's default alias is a version prefix ("20.3.1", "22"), possibly via another alias ("lts/*" is not
    # resolved here; the newest install below covers it).
    sidekick_newest_matching() {
      ls "$sk_nvm_dir/versions/node" 2>/dev/null | sed -n 's|^v||p' | grep "^$1" | sort -t. -k1,1n -k2,2n -k3,3n | tail -1
    }
    if [ -f "$sk_nvm_dir/alias/default" ]; then
      sk_want=$(sed 's/^v//' "$sk_nvm_dir/alias/default" | tr -d '[:space:]')
      sk_picked=$(sidekick_newest_matching "$sk_want")
      if [ -n "$sk_picked" ] && [ -x "$sk_nvm_dir/versions/node/v$sk_picked/bin/node" ]; then
        printf '%s\n' "$sk_nvm_dir/versions/node/v$sk_picked/bin/node"; return 0
      fi
    fi
    sk_newest=$(sidekick_newest_matching '')
    if [ -n "$sk_newest" ] && [ -x "$sk_nvm_dir/versions/node/v$sk_newest/bin/node" ]; then
      printf '%s\n' "$sk_nvm_dir/versions/node/v$sk_newest/bin/node"; return 0
    fi
  fi

  for sk_candidate in \
    "$HOME/.volta/bin/node" \
    "$HOME/.local/share/fnm/aliases/default/bin/node" \
    "$HOME/.asdf/shims/node" \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    "${NVM_SYMLINK:-/nonexistent}/node.exe" \
    "${ProgramFiles:-/nonexistent}/nodejs/node.exe" \
    "${LOCALAPPDATA:-/nonexistent}/Volta/bin/node.exe"; do
    [ -x "$sk_candidate" ] && { printf '%s\n' "$sk_candidate"; return 0; }
  done
  return 1
}

sk_node_bin=$(sidekick_find_node) || {
  echo "[sidekick] no Node.js found (PATH, nvm, Volta, fnm, asdf, Homebrew, /usr/local). Set SIDEKICK_NODE to a node binary." >&2
  exit 1
}
exec "$sk_node_bin" "$@"
