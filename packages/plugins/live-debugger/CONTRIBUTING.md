# Contributing to Live Debugger <!-- #omit in toc -->

Developer notes for the Live Debugger plugin. See the [root contributor guide](../../../CONTRIBUTING.md) for repo setup, formatting, and releases.

## Table of content <!-- #omit in toc -->

<!-- #toc -->
-   [Development](#development)
-   [Hook contract](#hook-contract)
-   [Function IDs](#function-ids)
-   [Symbols](#symbols)
-   [Consumer build canary](#consumer-build-canary)
-   [Runtime benchmark](#runtime-benchmark)
    -   [What it measures](#what-it-measures)
    -   [Interpreting results](#interpreting-results)
<!-- #toc -->

## Development

Run the unit tests and package typecheck while iterating:

```bash
yarn test:unit packages/plugins/live-debugger
yarn workspace @dd/live-debugger-plugin typecheck
```

A few invariants to keep in mind when changing the transform:

-   **Lazy peer dependencies**: Babel packages and `magic-string` are optional peer dependencies. Keep them lazy-loaded so consumers who don't use Live Debugger don't need them installed.
-   **Source maps**: Changes to wrappers, returns, or error handling should preserve source maps (see [`src/sourcemap.integration.test.ts`](./src/sourcemap.integration.test.ts)).
-   **Dormant path and RUM privacy**: Keep `$dd_probes` and `$dd_catch` as bare identifier calls guarded by `globalThis.$dd_probes &&` / `globalThis.$dd_catch`, with ES2015-compatible output and no extra string literals besides the function ID. RUM privacy relies on this form to leave function IDs inline, and avoiding `typeof` / optional chaining keeps the dormant path fast and compatible with older targets.
-   **Symbol scan markers**: Every instrumented function must have one `$dd_probes` call at the start and one `$dd_throw` (or `$dd_catch`) call at the end, anchored to the body's braces.

## Hook contract

The generated code calls these runtime globals provided by the Browser Debugger SDK:

```js
$dd_probes(functionId)
$dd_entry(probes, self, args?)
$dd_return(handle, value?, locals?, args?, self?)
$dd_throw(handle, error, args?, self?)
// Replaces $dd_throw when exceptionReplay is enabled
$dd_catch(functionId, error, self, args, handle)
```

Optional trailing arguments are omitted when unused, or passed as `void 0` when a later argument is present. `$dd_return` and `$dd_throw` omit `this` and `args` unless they may have changed (reassigned parameters, `arguments`/`eval`, or the `$dd_t` receiver alias in derived constructors). Changing hook signatures is a breaking change that must be released together with the Browser Debugger SDK.

## Function IDs

Every instrumented function gets an opaque 12-character ID: the start of the base64url SHA-256 of a readable ID (`<repo-relative-path>;<qualified-name>`, with `#<n>` for duplicates in the same file). See [`src/transform/functionId.ts`](./src/transform/functionId.ts).

Outside the plugin, IDs are opaque and mapped back to files and names via the uploaded symbols. Changing the hash or readable ID format changes every function's ID across builds.

## Symbols

After a production build, [`src/symbol-table`](./src/symbol-table) scans emitted JS chunks for `$dd_probes` and `$dd_throw`/`$dd_catch` pairs, resolves line ranges from final source maps, restores file paths and display names from bundler-cached readable IDs, and uploads them to Datadog's Symbol Database. Errors log warnings and never fail the build.

To inspect the generated symbols locally without waiting on an upload:

```bash
DD_LIVE_DEBUGGER_SYMBOLS_PATH=/tmp/live-debugger-symbols.json yarn build
```

## Consumer build canary

Canary targets build real consumer apps (`excalidraw`, `mastodon`, `chatwoot`) across three variants — `control` (disabled), `all-functions` (defaults), and `named-only` (`namedOnly: true`) — to catch bundler regressions and track build time and bundle size. Implementation lives in [`packages/tools/src/commands/canary/`](../../tools/src/commands/canary).

```bash
# List targets and options
yarn cli canary --help

# Run against a local checkout (defaults to ../<target>)
yarn cli canary <target> [--install] [--phase <phase>] [--root /path/to/checkout]

# Also measure page loads in headless Chrome (for targets with a runtime spec)
yarn cli canary excalidraw --runtime
```

For fresh checkouts or CI, fetch the target and resolve its Node/package-manager toolchain first:

```bash
yarn cli canary-checkout <target> --root /tmp/canary-target --artifacts-dir /tmp/canary-artifacts
yarn cli canary <target> --root /tmp/canary-target --install --no-cleanup --artifacts-dir /tmp/canary-artifacts
```

Each run writes a JSON report (customizable via `--report` or `--artifacts-dir`) and classifies failures as `plugin` (control passed, instrumented failed), `target` (target setup or control failed), or `registry` (npm mirror holdback on newly published packages, exits `75`).

An instrumented build fails the canary unless it reports instrumentation, writes symbols that list functions, and logs no Live Debugger warning that the canary doesn't expect, such as one about functions left out of the symbols. Its build time includes generating the symbols. `mastodon` builds with [`exceptionReplay`](./README.md#livedebuggerexceptionreplay) enabled, and `excalidraw` and `chatwoot` keep the default, so the canary also checks which exception hook the instrumented functions call.

## Runtime benchmark

The opt-in Playwright benchmark measures dormant runtime overhead with the real Browser Debugger SDK loaded and no active probes:

```bash
yarn workspace @dd/tests bench:live-debugger:runtime
yarn workspace @dd/tests bench:live-debugger:runtime --project chrome
```

### What it measures

Each workload runs three variants back-to-back in the same browser session:

-   **baseline**: uninstrumented code.
-   **control**: the same uninstrumented code timed a second time (`control - baseline` is an A/A noise check).
-   **instrumented**: Live Debugger-instrumented code with the dormant SDK loaded. Overhead is estimated from `instrumented - control`.

There are three synthetic workloads representing different call shapes:

-   **Tiny**: a single minimal instrumented call. Shows the measurement floor and minimum dormant overhead.
-   **Hot**: an uninstrumented loop calling a small instrumented kernel. Captures hot-path cost and optimizer disruption (such as lost inlining).
-   **Throw**: an instrumented function that throws on every call. Captures the cost of exceptions passing through a dormant `catch` wrapper (hundreds to thousands of nanoseconds per throw, shown in its own table).

These are controlled reference points, not predictions of whole-app slowdown.

### Interpreting results

Start with three columns:

-   **per-call overhead upper**: conservative upper bound in nanoseconds per instrumented call. Use this as the headline metric when comparing workloads.
-   **quality**: `clean` (safe to use), `caution` (usable, worth rerunning if important), or `unreliable` (rerun before trusting). Diagnostic columns (**95% CI**, **A/A diag**, **Block CI** / **acf(1)**, **Samples**) explain why a row was flagged.
-   **overhead upper**: workload-level percentage. Useful as context, not for comparing `Tiny` vs `Hot` — `Tiny` does almost no baseline work, so a tiny nanosecond cost can look like a large percentage.

Compare variants only within the same browser session, not across machines. Results below ~`0.5 ns/call` (including slight negatives) are within bundle code-layout noise and mean the overhead is too small to resolve.
