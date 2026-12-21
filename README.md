<p align="center">
  <img src="assets/screenshots/dashboard.svg" width="100%" alt="OC2Token dashboard — day view with four window cards, trend sparkline and breakdown tables" />
</p>

<h1 align="center">OC2Token</h1>

<p align="center">
  <strong>macOS-first terminal dashboard for coding-agent token usage</strong><br/>
  Unified, privacy-preserving telemetry for <code>opencode</code> · <code>codex</code> · <code>antigravity</code> · <code>pi</code> · <code>deepseek</code> · <code>freebuff</code> · <code>Mistral Vibe</code>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/oc2token"><img src="https://img.shields.io/npm/v/oc2token?style=flat-square&color=8B5CF6&label=npm" alt="npm version" /></a>
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/license-MIT-ff8700?style=flat-square" alt="MIT license" /></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D22.12-00d7ff?style=flat-square" alt="node >=22.12" /></a>
  <a href="#platform"><img src="https://img.shields.io/badge/platform-macOS%20%E2%80%A2%20Linux-lightgrey?style=flat-square" alt="macOS • Linux" /></a>
  <a href="https://github.com/kaanyaren/OC2Token/issues"><img src="https://img.shields.io/github/issues/kaanyaren/OC2Token?style=flat-square&color=9a8fc2" alt="issues" /></a>
</p>

<p align="center">
  <code>npx oc2token</code>&ensp;·&ensp;<code>oc2token day</code>&ensp;·&ensp;<code>oc2token --json</code>&ensp;·&ensp;<code>oc2token doctor</code>
</p>

---

### Why OC2Token?

OpenCode 2 records rich token telemetry locally, but the raw message stream is noisy and per-provider. **OC2Token** is a single, fast, terminal-native console that:

- aggregates **seven providers** (`opencode`, `codex`, `antigravity`, `pi`, `deepseek`, `freebuff`, `vibe`) into one unified report
- shows four exact windows — **last 60 minutes · today · this week · last month** (a rolling 30 days) — with local-day and ISO-week semantics
- visualises a **sparkline trend**, per-model / per-provider / per-project breakdowns, and coverage status without ever persisting prompts or keys
- stays instantly usable over pipes (`--json`, `--format table`) for CI and scripting

> `recorded_total = input + output + reasoning + cacheRead + cacheWrite` — an explicit accounting sum, **not** a billing or quota total.

---

## ✨ Highlights

- **Unified multi-provider** — one snapshot, one schema, provider accents (purple · orange · cyan · green · blue · yellow · white)
- **Four exact windows** rendered responsively, from one row down to 20-column terminals
- **CodeBurn-inspired palette** — violet structure, orange focus, cyan inputs; `--no-color` / `NO_COLOR` safe
- **Trend sparkline** per window, not one row per bucket
- **Privacy by design** — only normalized token counters are cached; no prompts, tool inputs, or session titles are stored
- **Resilient collection** — paginated assistant-message aggregation with retry, dedup by `tokenRevision`, fallback when the filtered stats API ignores the range
- **Scriptable** — stable JSON `schemaVersion: 4`, deterministic table output, exit codes `0` / `1` / `3`

---

## 📸 Preview

<table>
<tr>
<td width="50%">

**Dashboard — day (100 cols)**
<br/>Four cards + inline provider stack + trend

<img src="assets/screenshots/dashboard.svg" alt="Dashboard day view" />

</td>
<td width="50%">

**Settings overlay — `s`**
<br/>Toggle providers, scrub refresh interval

<img src="assets/screenshots/dashboard-settings.svg" alt="Settings overlay" />

</td>
</tr>
<tr>
<td>

**Projects — `p`**
<br/>Per-project totals scoped to the selected window

<img src="assets/screenshots/dashboard-projects.svg" alt="Projects overlay" />

</td>
<td>

**Narrow — 60 cols**
<br/>Stacks vertically, never wraps

<img src="assets/screenshots/dashboard-narrow.svg" alt="Narrow 60-col layout" />

</td>
</tr>
</table>

<details>
<summary>More screenshots</summary>

| View | Screenshot |
|------|------------|
| Hour (`1` / `oc2token hour`) | ![hour](assets/screenshots/dashboard-hour.svg) |
| Help (`?`) | ![help](assets/screenshots/dashboard-help.svg) |
| Table pipe (`--format table`) | ![table](assets/screenshots/table.svg) |

</details>

---

## 📦 Installation

### npm / npx (recommended)

```sh
npm install -g oc2token
# or without installing
npx oc2token
```

Requires **Node.js ≥ 22.12**. The OpenCode 2 local service must be reachable; OC2Token talks to it via `@opencode-ai/client` (beta API subject to change). Reading compressed DeepSeek Harness sessions uses Node's built-in Zstandard API (Node ≥ 22.15) or falls back to the `zstd` CLI.

### From source

```sh
git clone https://github.com/kaanyaren/OC2Token.git
cd OC2Token
npm install
npm run build
npm link          # or: node dist/src/cli.js --help
```

### Verify

```sh
oc2token doctor          # human-readable health checks
oc2token doctor --json   # machine-readable
oc2token --help
```

---

## 🚀 Quick start

```sh
oc2token                # interactive dashboard, refreshes every 5 min
oc2token hour           # start on the rolling last-60-minutes card
oc2token day            # start on today's local-calendar day
oc2token week           # start on the ISO week (Mon–Sun)

oc2token --once --json  # one-shot JSON for scripting
oc2token --format table # deterministic plain table (great for pipes)
oc2token --refresh 0    # manual-only; press r to refresh
oc2token --timezone Europe/Istanbul  # override the local zone
oc2token --no-color     # or NO_COLOR=1 for plain output
```

---

## 🎮 Interactive dashboard

| Key / Click | Action |
|-------------|--------|
| `r` / `R` · **click Refresh** | Refresh now |
| `1` / `2` / `3` / `4` · **click top card, digit, or period name** | Select the visible card in that slot |
| `Tab` / `←` `→` / `↑` `↓` | Cycle visible cards (or breakdown tables when Settings is closed) |
| `Space` · **left/right-click a table header** | Expand/collapse a breakdown table |
| `p` · **click Projects** | Projects panel (click again to close) |
| `s` · **click Settings, a provider row, a table row, a card slot, or the refresh slider** | Settings — toggle providers, show/hide Providers & Projects tables, choose top cards, adjust refresh |
| `?` · **click Help** | Help |
| `q` / `Ctrl+C` · **click Quit** | Quit |

Settings persist under the cache directory (`~/Library/Caches/oc2token` on macOS by default; `$XDG_CACHE_HOME/oc2token` when `XDG_CACHE_HOME` is set, otherwise `~/Library/Caches/oc2token` — see `src/application.ts:47-50`). Override with `--cache-dir`. At least one provider must stay enabled.

**Top cards.** Four or six cards are shown; the Settings panel chooses how many (`Cards shown`) and which windows occupy the slots (`hour`, `day`, `week`, `month` by default, plus dashboard-only `15m`, `30m`, `2h`, `5h`). The same card may occupy two slots. Six-card mode is fixed duration-ascending (`30m`, `hour`, `2h`, `5h`, day, Month); switching back to four restores your remembered four. Hour trends use 15-second buckets, day trends 2.5-minute buckets, week trends 90-minute buckets, and month trends 3-hour buckets, so the 15-minute graph shows 60 bars, the week graph 112, and the month graph 240. The 2-hour card uses dedicated 37.5-second range buckets (192 bars) collected alongside the day window, falling back to sliced day buckets on old caches; the 5-hour card slices one hundred twenty 2.5-minute day buckets. The short ranges are derived from already-collected data and never change collection totals, JSON, table, or CLI output: a card with no evidence in range shows `n/a`. Short-range model/provider splits combine per-bucket stats evidence with record evidence; project splits combine per-project stats calls for that exact range with records.

**Live TPS.** A large aggregate TPS (tokens per second) readout sits directly under the top cards. One subscription to the local service's global event stream covers every active OpenCode2 session — all open OpenCode2 windows, not just this one. The number is an estimate from streamed text and reasoning deltas, recalibrated as each step ends, because exact provider token counts only arrive at step end. The rate uses a 250 ms rolling window with hold/exponential decay over a 2–3 s active-session window, so it reacts quickly and eases to idle instead of snapping to zero. The TPS rate row under Settings → Display → TPS rate (persisted as `liveTpsRate`) cycles between `2/s`, `3/s`, `4/s`, and `smooth`, showing `TPS rate: 2/s`, `TPS rate: 3/s`, `TPS rate: 4/s`, or `TPS rate: smooth`. The default `2/s` mode updates twice per second (500 ms frame), `3/s` updates three times per second (333 ms frame), and `4/s` updates four times per second (250 ms frame), all with the same readout and metrics. In `smooth` mode the dashboard animates the displayed value with an interruptible critically damped spring that retargets from its current position and velocity. Both modes keep a fixed-width numeric slot and interpolate the rate colour smoothly. Toggle it from Settings → Display → Live TPS, and choose a 1, 3, or 5-row size with the TPS size row; no plugin or extra setup is needed. Colour compares the live rate with the 10-minute average: green at 125% or more, orange between 75% and 125%, red below 75%.

**Theme.** Purple carries structure, orange carries activity and focus, cyan carries inputs. Respects `NO_COLOR` and `--no-color`.

**Help.** `?` opens a keymap panel above the footer (collapse, card slots, mouse actions, settings) instead of echoing the footer. `?` again or `Esc` closes it.

**Height.** In an interactive terminal the status/footer block pins to the bottom row, using the full terminal height; cards, trend, and tables stay top-anchored. Pipes, tests, and `--once` output stay packed as before.

**Rendering.** Frames are event-driven and coalesced: default rendering coalesces to 2 fps (500 ms) for the Live TPS readout; Settings → Display → TPS rate can set `3/s` (333 ms) or `4/s` (250 ms) instead, or `smooth`, which uses up to 30 fps when synchronized output is supported and a 10–15 fps fallback on tmux, SSH, and unsupported terminals. Only changed rows and cells are repainted, and redraws stop once idle or settled. When supported, frames are wrapped in DEC synchronized output (`CSI ?2026h` / `CSI ?2026l`); set `OC2TOKEN_SYNC_OUTPUT=0` to disable or `OC2TOKEN_SYNC_OUTPUT=1` to force it.

**Collapsible tables.** Breakdown tables with more than 3 rows start collapsed, showing the top 3 plus a `+N more · click to expand` hint. Left-click or right-click the table header (or `Tab` to focus a table, then `Space`) to expand/collapse. Collapse state resets to collapsed on each refresh.

---

## 🖥️ CLI reference

```
oc2token 0.1.4

Usage:
  oc2token [hour|day|week]
  oc2token [options]
  oc2token doctor [--source <provider>] [--json]

Options:
  --once                 Collect once and exit
  --json                 Emit stable JSON and exit
  --format <mode>        auto, dashboard, table, or json
  --refresh <seconds>    Auto-refresh cadence; 0 is manual-only (0 or 60–14400)
  --timezone <IANA>      Zone for local day / ISO week boundaries
  --project <id>         Restrict collection to an OpenCode project
  --cache-dir <path>     Override the normalized metadata cache directory
  --source <provider>    Filter providers: opencode, codex, antigravity, pi, deepseek, freebuff, vibe, or all (repeatable)
  --no-color             Disable ANSI colors
  -h, --help             Show help
  -v, --version          Show version
```

### Exit codes

| Code | Meaning |
|------|---------|
| `0` | Success, complete coverage |
| `1` | Connection / validation / usage error |
| `3` | Partial results — JSON emitted but coverage incomplete |

### 💰 Costs (estimates only)

`costs`, `costsByProvider`, `costsByProject`, and per-breakdown `cost` fields are **rough USD estimates**, not bills. Pricing is compiled from public provider pages **as of 2026-12-18** (`src/pricing/pricing.ts:6`); rates change without notice and subscription/Zen at-cost pricing may differ from what you actually pay. `opendesign/*` uses OpenDesign Go list prices, so its cost columns show list usage value — not the subscription fee or plan credit multipliers.

- Unknown models return `undefined` pricing (`pricingForModel` → `undefined`), surfaced as `null` cost in JSON. There is **no generic fallback price** — an unknown model contributes tokens but no dollars.
- `estimatedCostForBreakdowns(breakdowns, strict=true)` returns `undefined` if **any** model is unknown; the non-strict/partial variant skips unknown models instead. Window-level `costs` use the partial (skip-unknown) aggregation.
- `recorded_total` remains the source of truth for usage; costs are a convenience overlay.

### Filtering providers

```sh
oc2token --source codex                 # only Codex
oc2token --source opencode --source codex  # two providers
oc2token --source pi                    # only Pi sessions
oc2token --source deepseek               # only DeepSeek Harness sessions
oc2token --source freebuff               # only Freebuff CLI / Desktop sessions
oc2token --source vibe                   # only Mistral Vibe sessions
oc2token --source all                   # reset filter (default)
oc2token doctor --source antigravity --json
```

Combine with `--once` / `--json` for scripting:

```sh
oc2token --once --json --source codex | jq .totals.day.recorded_total
```

---

## 🔌 Providers

| Provider | Source | Discovery |
|----------|--------|-----------|
| **opencode** | OpenCode 2 local service (`@opencode-ai/client`) | session/message pagination with `tokenRevision` dedup |
| **codex** | `~/.codex/sessions` rollouts (JSONL) | file scan + parse |
| **antigravity** | Antigravity SQLite (`gen_metadata` protobuf via `node:sqlite` + `src/antigravity/proto.ts`) | proto + scanner |
| **pi** | Pi session JSONL (`$PI_CODING_AGENT_SESSION_DIR`, else `$PI_CODING_AGENT_DIR/sessions`, else `~/.pi/agent/sessions`) | file scan; assistant + `usage` entries; fork history skipped |
| **deepseek** | DeepSeek Harness `dsh` sessions (`$DSH_HOME/sessions`, else `~/.dsh/sessions`) | newest `session[.vN].jsonl[.zstd]` generation; zstd frames decoded via Node or the `zstd` CLI |
| **freebuff** | CLI `~/.config/manicode{,-dev,-staging}/projects/*/chats/*/chat-messages.json` (newer CLI `metadata.usage` exact; older CLI without valid `metadata.usage` estimated from message/tool text at ~4 chars/token for output, reasoning, and new-context input; Freebuff marker `base*-free`) and Desktop `~/.config/freebuff-desktop/projects/*/desktop-v2.db` (SQLite WAL; `FREEBUFF_DESKTOP_STATE_PATH` override; `messages.metrics_json` usage + `auto_run_decision_receipts.manager_json` usage exact; `outcome_json` ignored; harness codebuff only). CLI roots overridden by `FREEBUFF_CONFIG_DIR` / `FREEBUFF_DATA_DIR` / `CODEBUFF_DATA_DIR`. | file scan; JSON + SQLite (WAL) |
| **vibe** | Mistral Vibe local sessions (`$VIBE_HOME/logs/session`, else `~/.vibe/logs/session`; `VIBE_SESSION_DIR` / `VIBE_SESSIONS_DIR` override) | file scan; `meta.json`, journal action usage, cumulative projection snapshots and generation checkpoints |

Freebuff CLI estimation note: estimates are character-based approximations (~4 chars/token), not exact provider usage; newer CLI `metadata.usage` and Desktop persisted counters are exact.

Mistral Vibe note: `input_tokens` includes cached/cache-written input and `output_tokens` includes reasoning. OC2Token subtracts those subsets before summing the five disjoint buckets, deduplicates action results, and reconciles cumulative snapshots without counting them twice.

All seven providers emit the same `UsageRecord` shape and are merged by `Aggregator → CachedUsageSource → Dashboard`. `doctor` reports each independently:

```sh
oc2token doctor
# oc2token doctor: OK
# ✓ opencode: OpenCode 2 service OK
# ✓ codex: 14 sessions scanned
# ✓ antigravity: 3 projects indexed
# ✓ pi: Found 3 Pi session file(s); usage found
# ✓ deepseek: Found 2 DeepSeek session file(s); usage found
# ✓ freebuff: Found 2 Freebuff session file(s); usage found
# ✓ vibe: Found 5 Mistral Vibe session file(s); metadata JSON parse OK
```

---

## 📊 Output formats

### Table (pipes & logs)

No ANSI, deterministic — safe for `grep`, `awk`, `less`:

```sh
oc2token --format table
```

<p align="center"><img src="assets/screenshots/table.svg" width="100%" alt="Table output" /></p>

### JSON (`schemaVersion: 4`)

```sh
oc2token --json | jq .
oc2token --once --json > snapshot.json
```

Emits **all four windows**, `costs`, `totalsByProvider`/`totalsByProject`, `trends`, and coverage in one stable contract:

```json
{
  "schemaVersion": 4,
  "source": "unified",
  "version": "0.1.4",
  "windows": { "hour": { "kind": "hour", "from": "…", "to": "…", "label": "last 60 minutes" }, "day": {}, "week": {}, "month": {} },
  "totals": { "hour": { "recorded_total": 15582 }, "day": {}, "week": {}, "month": {} },
  "costs": { "hour": 0.042, "day": null, "week": null, "month": null },
  "trends": { "hour": [{ "label": "…", "totals": {}, "from": "…", "to": "…" }], "day": [], "week": [], "month": [] },
  "providersByWindow": { "day": [ { "name": "opencode", "totals": {}, "cost": 0.01 } ] },
  "totalsByProvider": { "day": { "opencode": { "recorded_total": 21785 } } },
  "totalsByProject": { "day": { "/Users/you/project": { "recorded_total": 9001 } } },
  "coverage": { "complete": true, "sessionsScanned": 14, "sessionsDiscovered": 14 }
}
```

> `costs` / `cost` fields are **estimates only** (see [Costs](#-costs-estimates-only)). Unknown models yield `null`/`undefined` cost, never a guessed price. `totalsByProject` keys are absolute project paths — treat snapshots as containing PII if you share them.

Use `--format json` for pretty-printed JSON without exiting interactive mode fallback.

---

## ⚙️ Configuration

| Option | CLI | Env / Persisted |
|--------|-----|-----------------|
| Timezone | `--timezone Europe/Berlin` | Local system zone by default; validated as IANA |
| Refresh | `--refresh 300` (`0` manual-only, or 60–14400) | Persisted via Settings panel (`s`) |
| Cache dir | `--cache-dir /tmp/oc2` | `~/Library/Caches/oc2token`, or `$XDG_CACHE_HOME/oc2token` when set |
| Project filter | `--project my-project` | Scopes OpenCode collection only |
| Providers | `--source codex` | Persisted via Settings panel |
| Color | `--no-color` | `NO_COLOR=1` disables all ANSI |
| Synchronized output | — | `OC2TOKEN_SYNC_OUTPUT=0` disables; `OC2TOKEN_SYNC_OUTPUT=1` forces |

A corrupt or future cache is ignored — the live service is always the authority; the cache is an optimization.

---

## 🔒 Privacy

OC2Token stores **only normalized usage metadata**:

- `input`, `output`, `reasoning`, `cacheRead`, `cacheWrite`, `recorded_total`, model / provider / project names, timestamps

It **does not** persist:

- prompts, tool input/output, API keys, session titles, message bodies

All collection is local-first; no network calls besides the loopback OpenCode service.

### Paths are PII

`project` is persisted as an **absolute filesystem path** (e.g. `/Users/you/work/client-app`) in the normalized cache, in `--json` output (`totalsByProject`, `projects*`), and in table/dashboard project rows. Sharing a snapshot, cache directory, or screenshot exposes your directory layout and username. There is **no `--redact-projects` flag** — if you need to share output, scrub paths manually before posting.

### Snapshot sanitizer is denylist-based

`src/cache/schema.ts:47,225-259` strips known-sensitive keys (`prompt`, `tool_input/output`, `api_key`, `authorization`, `password`, `secret`, `session_title/name`, `raw_content`, plus `content`/`parts`/`title`) from cached snapshots. This is a **denylist, not an allowlist**: a future field with a novel sensitive name would pass through. Treat the cache as usage-metadata-only by construction (records go through `normalizeRecord`), and review sanitizer keys when new snapshot fields are added.

### `doctor` prints the endpoint

`oc2token doctor` prints `Endpoint: <url>` (loopback server URL) and per-provider status lines. The URL itself is not a credential (auth headers are never printed), but redact it in public bug reports anyway.

---

## 🧭 How it works

```
opencode transport ─┐
codex scanner ──────┤
antigravity scanner ┤
pi scanner ─────────┤
deepseek scanner ───┤
freebuff scanner ───┼──► ┌─────────────┐
vibe scanner ───────┘    │ Aggregator  │  dedup by sessionID/messageID + tokenRevision
                         └──────┬──────┘
                                ▼
                         ┌──────────────┐  file lock · schema 2 · atomic writes
                         │ CachedUsage  │
                         └──────┬──────┘
                                ▼
                      ┌───────────────────┐
                      │  dashboard / json │  normalize → renderDashboard | renderTable | renderJSON
                      └───────────────────┘
```

- Windows are derived with `Intl.DateTimeFormat` — including DST-aware local-day resolution.
- Filtered stats responses are range-validated; if the service ignores the range, OC2Token falls back to full pagination rather than mislabelling all-time usage as filtered.

---

## 🛠️ Development

```sh
npm install
npm test            # build + node --test
npm run typecheck
npm run pack:check  # dry-run npm pack
npm run build
```

Project layout:

```
src/
  accounting/   reducer for normalized records
  collector/    parallel/serial message collection
  opencode/     transport & doctor
  codex/        rollout discovery & scanner
  antigravity/  sqlite + proto + scanner
  pi/           session JSONL discovery & scanner
  deepseek/     dsh generation discovery, zstd frames & scanner
  freebuff/     Freebuff CLI JSON + Desktop SQLite discovery & scanner
  vibe/         Mistral Vibe session/journal/generation discovery & scanner
  usage/        shared record-result finalization
  cache/        filesystem lock & store (schema 2)
  dashboard/    render, state, settings
  domain/       windows, tokens, records, contracts
  output/       dashboard / table / json renderers
```

**Testing.** The suite uses `node:test` with a serial oracle vs parallel aggregator equivalence check, ANSI-gating invariants, and window-boundary coverage.

---

## 🤝 Contributing

Contributions are welcome — bug reports, new provider adapters, render polish, docs.

1. Fork & create a feature branch
2. Add tests for new behaviour (`npm test`)
3. Run `npm run typecheck`
4. Open a PR with a clear description and screenshots for UI changes

Please read the [MIT License](LICENSE). By contributing you agree to license your contributions under the same terms.

> Be kind. This project follows the spirit of the [Contributor Covenant](https://www.contributor-covenant.org/).

---

## 🙏 Acknowledgments

- [OpenCode 2](https://github.com/sst/opencode) for the local token telemetry API
- The CodeBurn palette inspiration (violet · orange · cyan)
- Built with TypeScript, `node:test`, and a lot of terminal love

---

## 📄 License

MIT © 2026 [Kaan Yaren](https://github.com/kaanyaren)

See [LICENSE](LICENSE) for details.

---

<p align="center">
  <sub>OC2Token is not affiliated with OpenCode. <code>recorded_total</code> is an accounting sum — not a billing total.</sub><br/>
  <sub><a href="https://github.com/kaanyaren/OC2Token">github.com/kaanyaren/OC2Token</a> · <code>npm i -g oc2token</code></sub>
</p>
