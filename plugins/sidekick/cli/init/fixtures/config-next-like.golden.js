// Sidekick's description of this project, read by `sidekick launch`. `sidekick init --fields` explains every field.
// @sidekick-init 1 — written by `sidekick init` (Sidekick 0.28.0).
// Re-running /sidekick:init adds the fields this file lacks, commented out; it never changes a value you set.
// Paths are relative to this .sidekick/ folder, except export.dir, which is relative to the project root.
module.exports = {
  // name — the name the panel and the launcher show. Defaults to the folder name.
  name: "Todo Next",

  // defaultEnv — the env `sidekick launch` opens when you name none.
  defaultEnv: "local",

  // confirmWords — words that make a recording ask before it runs, besides the payment words (an account change, say).
  // confirmWords: ["delete now", "unsubscribe"],

  // envs — where the app runs, one entry per place you open it with `sidekick launch <env>`.
  envs: {
    local: {
      // envs.local.url — the page the browser opens. Required.
      // The panel appears on its origin, and an auth adapter's headers go only there.
      url: "http://localhost:3001/en",
      // envs.local.extraOrigins — more origins of the app the panel should appear on.
      // Leave identity providers out: the panel has no business on a login page.
      // extraOrigins: ["http://localhost:4000"],
      // envs.local.assetOrigins — origins serving the app's scripts in dev, such as a separate webpack dev server on :3001.
      // Watched for network settle and read for source maps; no panel there, and no auth headers.
      // assetOrigins: ["http://localhost:3001"],
      // envs.local.authOrigins — origins that get the auth adapter's headers. Defaults to the url's origin.
      // Add another only if the browser itself must send those headers there.
      // authOrigins: ["http://localhost:3000", "http://localhost:8080"],
      // envs.local.hostsCheck — check /etc/hosts for the url's host before launching, and print the line to add.
      // For a custom local host such as local.example.com.
      // hostsCheck: true,
      // envs.local.devServer — how to start the app when nothing answers at readyUrl. A running server is reused.
      devServer: {
        // envs.local.devServer.command — the shell command, run from the project root (in a new Terminal window on macOS).
        command: "nvm use && bun run dev",
        // envs.local.devServer.readyUrl — polled until it answers, then the browser opens. Defaults to the env url.
        // readyUrl: "http://localhost:3000/",
        // envs.local.devServer.timeoutMs — how long to wait for readyUrl, in ms. Defaults to 180000; Vite and Next need about 60000.
        timeoutMs: 60000,
      },
      // envs.local.auth — an auth adapter: a module that turns --user and --password into request headers.
      // Leave it out to log in by hand in the window; the browser profile keeps the cookies.
      // auth: "./auth.js",
    },
    "staging-2": {
      // envs.staging-2.url — the page the browser opens. Required.
      // The panel appears on its origin, and an auth adapter's headers go only there.
      url: "https://staging2.example.com/en",
      // envs.staging-2.extraOrigins — more origins of the app the panel should appear on.
      // Leave identity providers out: the panel has no business on a login page.
      // extraOrigins: ["http://localhost:4000"],
      // envs.staging-2.assetOrigins — origins serving the app's scripts in dev, such as a separate webpack dev server on :3001.
      // Watched for network settle and read for source maps; no panel there, and no auth headers.
      // assetOrigins: ["http://localhost:3001"],
      // envs.staging-2.authOrigins — origins that get the auth adapter's headers. Defaults to the url's origin.
      // Add another only if the browser itself must send those headers there.
      // authOrigins: ["http://localhost:3000", "http://localhost:8080"],
      // envs.staging-2.hostsCheck — check /etc/hosts for the url's host before launching, and print the line to add.
      // For a custom local host such as local.example.com.
      // hostsCheck: true,
      // envs.staging-2.devServer — how to start the app when nothing answers at readyUrl. A running server is reused.
      // devServer: { command: "npm run dev" },
      // envs.staging-2.auth — an auth adapter: a module that turns --user and --password into request headers.
      // Leave it out to log in by hand in the window; the browser profile keeps the cookies.
      // auth: "./auth.js",
    },
  },

  // dataLayers — window arrays of analytics events, read by `sidekick context --analytics`. Defaults to dataLayer.
  // dataLayers: ["dataLayer", "digitalData"],

  // serverGlobals — window globals holding server-rendered data, read by `sidekick context --server-data`.
  // serverGlobals: ["__NEXT_DATA__"],

  // testIdAttribute — the attribute recordings and exported specs prefer for selectors. Defaults to data-testid.
  // testIdAttribute: "data-test",

  // probes — scripts that read app state on a pick, pulled with `sidekick context --extra <name>`.
  // 'sidekick:<name>' is one of Sidekick's own (`sidekick init --fields` lists them); a path is this repo's.
  probes: ["sidekick:next-router", "sidekick:next-intl", "./probes/session.js"],

  // redact — keys to remove or mask in everything Sidekick captures, on top of the built-in rules.
  // redact: { maskKeys: ["accountNumber"] },

  // replay — the screen recording of Sidekick's own page, kept for exports. Passwords and card fields are always masked.
  // replay: { block: ["iframe[id^=\"card_\"]"] },

  // export — how `sidekick export` writes a recording as a Playwright spec.
  export: {
    // export.dir — the folder specs are written to, relative to the project root.
    // Leave it out and the panel downloads the spec; the CLI writes it to ~/.claude-sidekick/exports/.
    dir: "tests/e2e",
    // export.template — a module that shapes the spec for this repo's test harness. Relative to .sidekick/.
    // template: "./export-template.js",
    // export.quote — the default template's string quotes, 'single' or 'double'. Defaults to single.
    quote: "double",
  },
};
