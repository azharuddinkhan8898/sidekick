# Sidekick

A Claude Code marketplace with one plugin, **Sidekick**: Claude inside your running React app. Pick an
element, send an instruction, let Claude inspect and drive the page, record and replay flows.

## Install

```bash
claude plugin marketplace add /path/to/ai-plugin
claude plugin install sidekick@sidekick
```

That writes `"sidekick@sidekick": true` under `enabledPlugins` in `~/.claude/settings.json`. Usage,
configuration and development: [`plugins/sidekick/README.md`](plugins/sidekick/README.md).

Works on macOS, Linux and native Windows 10/11 (Node.js 20+; Git for Windows recommended). What differs on
Windows: [`plugins/sidekick/README.md#windows`](plugins/sidekick/README.md#windows).

## Layout

```
ai-plugin/
├── .claude-plugin/marketplace.json   # the marketplace (one plugin)
├── plugins/sidekick/                 # the Sidekick plugin: bridge, CLI, extension, skills, hooks
└── player/                           # the replay player (built into plugins/sidekick/vendor/player.html)
```
