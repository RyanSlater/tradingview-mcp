# TradingView MCP — Claude Instructions

81 tools for reading and controlling a live TradingView Desktop chart via CDP (port 9222).

> **Overhaul 2026-07-15 (defect-register close-out).** Save-target linkage, encoding transport, CDP tab binding, data extraction, alerts, input mutation, and ergonomics/honesty were audited and fixed. Load-bearing changes below: `pine_open` now relinks the save target via the native flow; `pine_neutralize_buffer` and `tab_bind` are new; `pine_get_source`/`pine_set_source` are ASCII-armored + fingerprinted; `alert_create` applies its condition; `alert_delete` deletes-and-verifies; `indicator_set_inputs` refuses user Pine studies. See the by-design register at the end.
>
> **Phantom-save fix 2026-07-22 (F-B8/F-B1 family, split-panel presentation).** The Monaco finder now binds the editor INSTANCE whose DOM node is the visible container (it used to take `getEditors()[0]` — a detached off-DOM model in the split-panel state, so `pine_set_source` wrote a phantom buffer, fingerprints round-tripped self-consistently, and `pine_smart_compile(commit=true)` reported `committed_save:true` while the server slot never changed). Binding ambiguity now REFUSES instead of guessing. Every committed save (`pine_save`, `pine_compile`/`pine_smart_compile` with `commit=true`, incl. the Ctrl+Enter fallback) is now verified against pine-facade: `server_verified:true` means the server holds the buffer's content (version pre→post reported); an unverified save returns `success:false` — treat it as NOT saved. All pine-facade fetches bypass the HTTP cache (`cache:'no-store'`), closing the stale `pine_list_scripts` catalog after a save.

## Decision Tree — Which Tool When

### "What's on my chart right now?"
1. `chart_get_state` → symbol, timeframe, chart type, list of all indicators with entity IDs
2. `data_get_study_values` → current numeric values from all visible indicators (RSI, MACD, BBands, EMAs, etc.)
3. `quote_get` → real-time price, OHLC, volume for current symbol

### "What levels/lines/labels are showing?"
Custom Pine indicators draw with `line.new()`, `label.new()`, `table.new()`, `box.new()`. These are invisible to normal data tools. Use:

1. `data_get_pine_lines` → horizontal price levels drawn by indicators (deduplicated, sorted high→low)
2. `data_get_pine_labels` → text annotations with prices (e.g., "PDH 24550", "Bias Long ✓")
3. `data_get_pine_tables` → table data formatted as rows (e.g., session stats, analytics dashboards)
4. `data_get_pine_boxes` → price zones / ranges as {high, low} pairs

Use `study_filter` parameter to target a specific indicator by name substring (e.g., `study_filter: "Profiler"`).

### "Give me price data"
- `data_get_ohlcv` with `summary: true` → compact stats (high, low, range, change%, avg volume, last 5 bars)
- `data_get_ohlcv` without summary → all bars (use `count` to limit, default 100)
- `quote_get` → single latest price snapshot

### "Analyze my chart" (full report workflow)
1. `quote_get` → current price
2. `data_get_study_values` → all indicator readings
3. `data_get_pine_lines` → key price levels from custom indicators
4. `data_get_pine_labels` → labeled levels with context (e.g., "Settlement", "ASN O/U")
5. `data_get_pine_tables` → session stats, analytics tables
6. `data_get_ohlcv` with `summary: true` → price action summary
7. `capture_screenshot` → visual confirmation

### "Change the chart"
- `chart_set_symbol` → switch ticker (e.g., "AAPL", "ES1!", "NYMEX:CL1!")
- `chart_set_timeframe` → switch resolution (e.g., "1", "5", "15", "60", "D", "W")
- `chart_set_type` → switch chart style (Candles, HeikinAshi, Line, Area, Renko, etc.)
- `chart_manage_indicator` → add or remove studies (use full name: "Relative Strength Index", not "RSI")
- `chart_scroll_to_date` → jump to a date (ISO format: "2025-01-15")
- `chart_set_visible_range` → zoom to exact date range (unix timestamps)

### "Work on Pine Script"

**Save-target safety (load-bearing):** the Pine Editor keeps ONE linked script that every save writes — and loading source into the buffer (`pine_open`, `pine_set_source`) does NOT relink it. Two live scripts were destroyed by silent saves (2026-05-30, 2026-07-11). The tools now enforce safe defaults:

> **Selector-drift fix 2026-08-03.** TV Desktop 3.3.0 moved the linked-script title out of the `<h2>` header (the document now holds ZERO `<h2>` elements) into the bottom-panel TAB BAR, and moved the "Unsaved version" badge outside the `.monaco-editor` subtree. Both G1 (`editor_linked_title`) and `unsaved_badge` had gone silently dead — the first blocked every guarded save, the second could report a dirty buffer as clean. Resolution is now tiered (`data-qa-id="scripteditor"` → structural active tab → legacy `<h2>`) and FAIL-CLOSED: conflicting candidates resolve to `null` with `title_ambiguous` + `title_candidates` reported, never a guess. `title_source` names the tier that answered.
>
> **Overlay-host fix 2026-08-04 (TWO editors at once).** The chart legend's `{}` → "Source code" — TradingView's PRIMARY open-a-script action — opens the script in a SECOND, **overlay** Pine editor (`editorBaseLayoutContainer-dialog-<hash>`, title `[data-qa-id="pine-script-title-button"]`, save state `[data-qa-id="pine-script-save-button"]`) while the **docked** bottom-panel editor keeps its own separate link. Both were resolved document-wide and independently, so the guards read the DOCKED title while the finder could bind either editor.
>
> **The invariant now enforced: the linked TITLE and the bound MONACO are resolved as a COHERENT PAIR from the SAME host.** Editor HOSTS are resolved first (`docked` | `overlay`); title, dirty badge, Monaco and toolbar controls are then all resolved *within one selected host*, and every result reports `editor_host`. Cross-evaluation hand-offs carry a title **pairing proof** (`expect_title`) so a host that stops linking the expected script mid-operation refuses instead of writing.
>
> **Selection is fail-CLOSED.** One editor open → it is used, and a supplied `target` must match it. Two open → the call must name its script (`target`) or its editor (`editor_host`), EXACTLY ONE host may link that target, and every host's title must be readable; anything else refuses and reports both candidates. The other editor linking a different script is fine and is reported. `pine_get_source`, `pine_set_source`, `pine_compile`, `pine_smart_compile`, `pine_add_to_chart`, `pine_save`, `pine_get_errors`, `pine_open` and `pine_neutralize_buffer` all accept the optional `editor_host` / `target` inputs.
>
> **Legend-fallback relink 2026-08-11 (TV Desktop 3.3.0.7992).** The native Open flow's entry point is gone **from the DOCKED tab caret** on this build — which is the caret that flow clicks (see `pine_open` below). It is **not** gone from the app: the **OVERLAY** editor's own title caret still carries **"Open script… (Ctrl+O)"** (see *Observed, not yet built on* below). So `relink=true` now falls back to the legend's **More → "Source code…"** action, which relinks the **OVERLAY** host. Two hard constraints were measured that night and are both enforced in code:
>
> 1. **OS-VISIBILITY is a precondition.** Electron pauses rendering-dependent UI on an OS-backgrounded or occluded tab — menus do not populate, Monaco does not mount, CDP screenshots go stale — and `tab_switch` re-points the CDP binding **without** moving the native Electron tab strip, so the binding can be correct while the UI is frozen. `document.visibilityState` is the alignment check; it runs BEFORE any click and returns `step_failed:'tab_not_visible'` with `visibility_state` and `save_target_state:'UNCHANGED'` (nothing was clicked). Remedy: front the TradingView window AND its native tab at the OS level, then retry.
> 2. **Menu triggers need REAL pointer input.** `element.click()` does not populate the legend More menu; a CDP `Input.dispatchMouseEvent` press/release at the control's centre does. Hover reveal of the row's control strip (`Hide | Settings | Remove | More`) does work from synthetic pointer events.
>
> Honesty contract: `save_target_state` is `'UNCHANGED'` only while zero clicks have been dispatched **by either route**, and `'UNKNOWN'` from the first trusted click onward (these clicks are aimed at coordinates — a stale one lands on the live chart). The native flow's own `menu_clicked` counts: it clicks the docked editor's script menu to discover the menu is dead, so a legend step that fails **before its own first click** still reports `'UNKNOWN'`, and the error names which route clicked (`native_attempt.menu_clicked`). Every step reports what it actually saw: `legend_rows_seen`, `legend_menu_items`, `controls_seen`, `studies_seen`, `study_ambiguous`, `editor_linked_title`, `clicks_performed`.
>
> **Provenance (read this before trusting a selector here).** The ROUTE was driven end to end by hand in the 2026-08-11 session — DEPLOY-RECORD.md §Write phase G1 + §Incidents 1 in `Knowledge-Base/outputs/regime-dashboard/fb13-dfii-obs/`, with the geometry, the 13-item More-menu roster, the `element.click()`-vs-trusted-press finding, the hover-reveal finding and the reproduction count recorded in that file's §Legend-route measurements (2026-08-11). **The code that automates it has NOT executed against the live app** (uncommitted code cannot reach an MCP session without a server restart). The first live run must be attended, on a **single-chart** layout, with `editor_linked_title` checked before any save. Multi-chart layouts are refused (`step_failed:'legend_pane_ambiguous'`): every pane owns a legend wrapper and the wrapper is resolved first-visible document-wide.
>
> **Observed, not yet built on:** the OVERLAY editor's own title-caret menu on this build carries the FULL script menu — Save script / Make a copy… / Rename… / Version history… / Move script to bottom / Create new (Indicator, Strategy, Library, Built-in…) / **"Open script… Ctrl+O"**. The DOCKED tab caret does not. That makes it the candidate FUTURE-PRIMARY relink route, but it was not exercised end to end on 2026-08-11, so the shipped fallback is the proven legend route only.

> Also closed in the same pass: the toolbar click was document-wide (the overlay owns the document's ONLY save-class button, so a docked-targeted commit could have saved the wrong script — a commit outside the target host's own chrome now refuses); the native Open/relink flow was host-blind and always clicked the DOCKED caret, then reported "the save target is unchanged" after a click that may have relinked (it is now host-scoped and reports `save_target_state: 'UNKNOWN'` once the menu was clicked); and the 2026-07-22 phantom exclusion now holds PER HOST.

1. `pine_open` → open a saved script by name. Default `relink=true` drives TradingView's NATIVE Open flow, which RELINKS the editor's save target and verifies it via the editor-linked title (`save_target_relinked: true`). `relink=false` loads source into the buffer only (save target unchanged — a save would write the OLD linked script). Ambiguous names error out (`exact=true` forbids substring matching). **TV Desktop 3.3.0 caveat (live-verified 2026-08-03, re-confirmed 4x on 2026-08-11 incl. after a fresh restart):** the **docked tab** menu — the only caret the native flow clicks — no longer offers "Open script…" or a recently-used list, so on this build the native flow fails at `step_failed:'menu_items'` on every call. A TradingView UX change on this build, not selector drift; note it is a DOCKED-caret change only — the overlay editor's title caret still carries "Open script… (Ctrl+O)" (unexercised, see the host block above). **RESOLVED 2026-08-11 — automatic fallback to the legend Source-code route.** On that one signature (and only it) `pine_open` now drives the chart legend's study row → More → "Source code…", which opens the script in the **OVERLAY** editor properly LINKED. **Provenance: the ROUTE was driven by hand in the 2026-08-11 session** (`editor_linked_title` matched and a follow-up `pine_save(editor_host="overlay")` server-verified rev 14→15 — DEPLOY-RECORD.md §Write phase G1 + §Incidents 1 + §Legend-route measurements); **this implementation has NOT executed against the live app** — first run attended, single-chart, verify `editor_linked_title` before any save. Result reports `method:'legend_source_code'`, `editor_host:'overlay'`, `source:'legend_source_code_ui'`, `menu_clicked`, `clicks_performed`, `legend_expanded`/`layout_left_dirty` (derived from the clicks actually dispatched), and the dead primary route under `native_attempt:{step_failed,reason,menu_clicked}`. **Requirements:** the script's study must already be on the **ACTIVE** chart, exactly once (this route does NOT auto-add it — add via `chart_manage_indicator(action="add", …)` and retry; `step_failed:'study_not_on_chart'` names that remedy and lists the studies it saw, while `step_failed:'study_ambiguous_on_chart'` means it is on the chart MORE THAN once and the remedy is to remove the duplicate, never to add another), a **single-chart** layout (`legend_pane_ambiguous` refuses a multi-pane one), and the TradingView window **and its native tab** must be OS-visible. Pass `editor_host="overlay"` (or `target`) on every follow-up save/compile — the docked editor keeps its own separate link. Other native failure classes still fail CLOSED with no fallback; an explicit `editor_host="docked"` **or a pinned `target`** declines the fallback and says so in `fallback_skipped` (both are host selection — add `editor_host="overlay"` to authorize an overlay relink alongside a target)
2. `pine_set_source` → inject code into editor (buffer only; save target unchanged). Binds the VISIBLE editor's own Monaco instance (`bind_mode` reported) and refuses on instance ambiguity (split-panel phantom state, 2026-07-22). Verifies the buffer fingerprint against the source; chunks large sources to avoid the ~100KB insertText timeout
3. `pine_neutralize_buffer` → disarm a dirty buffer WITHOUT saving (re-pastes the LINKED script's saved source; content-equality clears the "Unsaved version" flag). Run after ANY `tv_launch` relaunch (session-restore resurrects dirty buffers)
4. `pine_add_to_chart` → render the buffer on the chart WITHOUT saving (refuses when a save would be required; reports `needs_native_open` for the dirty-buffer/stale-link state)
5. `pine_smart_compile` → compile + error check. Save-free by default; `commit=true` explicitly authorizes a save (result reports `committed_save` + `save_target`); a committed save is SERVER-VERIFIED against pine-facade (`server_verified`) and returns `success:false` when the server does not confirm it
6. `pine_get_errors` → read compilation errors
7. `pine_get_console` → read log.info() output
8. `pine_get_source` → read current code back from the VISIBLE editor's own instance (refuses on binding ambiguity), ASCII-armored + fingerprint-verified end to end (defends against UTF-8-as-Latin1 mojibake). WARNING: can be very large for complex scripts
9. `pine_save` → save the LINKED script; focuses Monaco first (Ctrl+S with chart focus saves the LAYOUT, not the script); blocks the "already exists" replace dialog; SERVER-VERIFIES the save against pine-facade (`server_verified`, version pre→post) and returns `success:false` when unverified — treat that as NOT saved
10. `pine_new` → DISABLED for safety; use TradingView's native "Make a copy", then `pine_open` the copy and verify `editor_linked_title`

### "Practice trading with replay"
1. `replay_start` with `date: "2025-03-01"` → enter replay mode
2. `replay_step` → advance one bar
3. `replay_autoplay` → auto-advance (set speed with `speed` param in ms)
4. `replay_trade` with `action: "buy"/"sell"/"close"` → execute trades
5. `replay_status` → check position, P&L, current date
6. `replay_stop` → return to realtime

### "Screen multiple symbols"
- `batch_run` with `symbols: ["ES1!", "NQ1!", "YM1!"]` and `action: "screenshot"` or `"get_ohlcv"`

### "Draw on the chart"
- `draw_shape` → horizontal_line, trend_line, rectangle, text (pass point + optional point2)
- `draw_list` → see what's drawn
- `draw_remove_one` → remove by ID
- `draw_clear` → remove all

### "Manage alerts"
- `alert_create` → set price alert. The `condition` (crossing / greater_than / less_than) is APPLIED to the form's condition dropdown (result reports `condition_applied` + `condition_verified` against the created alert's server-side type); if it can't be applied the dialog is cancelled and NO alert is created. Opens via the internal alerts widget (`_alertsWidgetDialog`) — the header button / Alt+A do not mount the dialog on TV Desktop. `message` is best-effort (the form's message field lives in a sub-section).
- `alert_list` → view active alerts (pricealerts REST `list_alerts`)
- `alert_delete` → delete by `alert_ids` (or `delete_all=true`), VERIFIED by re-listing — an id still present after the call is reported as a failure. Uses `delete_alerts` with a `text/plain` content-type (application/json triggers a rejected CORS preflight)

### "Navigate the UI"
- `ui_open_panel` → open/close pine-editor, strategy-tester, watchlist, alerts, trading
- `ui_click` → click buttons by aria-label, text, or data-name
- `layout_switch` → load a saved layout by name via in-page URL navigation (preserves the CDP binding; `loadChartFromServer` is a silent no-op on TV Desktop 3.3.x). Navigation DISCARDS unsaved layout changes in the current tab (TV behavior)
- `ui_fullscreen` → toggle fullscreen
- `capture_screenshot` → take a screenshot (regions: "full", "chart", "strategy_tester")

### "Work across tabs"
- `tab_list` → list open chart tabs (index, id, chart_id)
- `tab_switch` → front a tab AND re-point the CDP WebSocket to it (verified from inside the new binding). All subsequent tools act on it
- `tab_bind` → re-point CDP to a tab WITHOUT fronting it (sticky across reconnects until it closes or another bind/switch). Identify by index, chart_id, or target id. (`tab_switch` previously only visually activated a tab while every subsequent call silently ran on the OLD one.)

### "TradingView isn't running"
- `tv_launch` → auto-detect (incl. Windows Store/MSIX installs) and launch TradingView with CDP on Mac/Win/Linux. Reuses an already-CDP-enabled instance; REFUSES to touch a running non-CDP instance (launching over it cannot enable the port) unless `kill_existing=true`
- `tv_health_check` → verify connection is working

## Context Management Rules

These tools can return large payloads. Follow these rules to avoid context bloat:

1. **Always use `summary: true` on `data_get_ohlcv`** unless you specifically need individual bars
2. **Always use `study_filter`** on pine tools when you know which indicator you want — don't scan all studies unnecessarily
3. **Never use `verbose: true`** on pine tools unless the user specifically asks for raw drawing data with IDs/colors
4. **Avoid calling `pine_get_source`** on complex scripts — it can return 200KB+. Only read if you need to edit the code.
5. **Avoid calling `data_get_indicator`** on protected/encrypted indicators — their inputs are encoded blobs. Use `data_get_study_values` instead for current values.
6. **Use `capture_screenshot`** for visual context instead of pulling large datasets — a screenshot is ~300KB but gives you the full visual picture
7. **Call `chart_get_state` once** at the start to get entity IDs, then reference them — don't re-call repeatedly
8. **Cap your OHLCV requests** — `count: 20` for quick analysis, `count: 100` for deeper work, `count: 500` only when specifically needed

### Output Size Estimates (compact mode)
| Tool | Typical Output |
|------|---------------|
| `quote_get` | ~200 bytes |
| `data_get_study_values` | ~500 bytes (all indicators) |
| `data_get_pine_lines` | ~1-3 KB per study (deduplicated levels) |
| `data_get_pine_labels` | ~2-5 KB per study (capped at 50) |
| `data_get_pine_tables` | ~1-4 KB per study (formatted rows) |
| `data_get_pine_boxes` | ~1-2 KB per study (deduplicated zones) |
| `data_get_ohlcv` (summary) | ~500 bytes |
| `data_get_ohlcv` (100 bars) | ~8 KB |
| `capture_screenshot` | ~300 bytes (returns file path, not image data) |

## Tool Conventions

- All tools return `{ success: true/false, ... }`
- Entity IDs (from `chart_get_state`) are session-specific — don't cache across sessions
- Pine indicators must be **visible** on chart for pine graphics tools to read their data
- `chart_manage_indicator` requires **full indicator names**: "Relative Strength Index" not "RSI", "Moving Average Exponential" not "EMA", "Bollinger Bands" not "BB"
- Screenshots save to `screenshots/` directory with timestamps
- OHLCV capped at 500 bars, trades at 20 per request
- Pine labels capped at 50 per study by default (pass `max_labels` to override)

## Architecture

```
Claude Code ←→ MCP Server (stdio) ←→ CDP (localhost:9222) ←→ TradingView Desktop (Electron)
```

Pine graphics path: `study._graphics._primitivesCollection.dwglines.get('lines').get(false)._primitivesDataById`. Primitive `x` values are ordinals into the study's `_graphics._indexes` table (NOT chart indices); resolve to time via that table then the bar series' own timestamps (exact) or `timeScale().indexToUserTime`. `xloc.bar_time` drawings live in the `.get(true)` bucket (the `data_get_pine_*` tools read both).

## By-design register (confirmed 2026-07-15 — no code fix owed)

These are TradingView-platform limitations, not tool defects. Documented so they are not re-investigated:

- **`draw_clear` skips locked shapes** — TradingView's `removeAllShapes()` does not remove locked drawings.
- **`data_get_indicator` is unusable on protected/encrypted studies** — inputs are encoded blobs; use `data_get_study_values` for current values.
- **Alert actual-firing is unobservable by any tool** — alerts run server-side on creation-time snapshots; `last_fired` in `alert_list` is the only signal.
- **`symbol_info` lacks a back-adjustment flag** — TradingView does not expose continuous-contract back-adjustment state.
- **`layout_switch` / URL navigation discards unsaved layout changes** in the current tab (TV behavior — save the layout first if it matters).
- **`alert_create` / `alert_delete` remain DOM/REST (no `_alertService` API)** — `window.TradingViewApi._alertService` exposes no enumerable methods on TV Desktop; alerts go through the alerts-widget form + the pricealerts REST endpoints.
- **`watchlist_get` / `watchlist_add` remain DOM-fallback** — TV Desktop's internal `watchlist()` API is unimplemented and no REST endpoint exists (commit `9274ff3`); tagged `dom_fallback`.
- **`scripts/pine_pull.js` / `pine_push.js` now use the canonical instance-binding `FIND_MONACO` imported from `src/core/pine.js`** (R1 ported 2026-07-22, same evening as the core fix): they bind the VISIBLE editor's own instance, refuse on binding ambiguity (`pine_pull` exits 2 with the reason; `pine_push` probes the binding BEFORE any write), and every in-page snippet guards the error contract. What is NOT ported is R2 — there is still NO pine-facade server-side save verification in these scripts — so **`pine_push.js --commit` remains GATED OFF (refuses)**; use the MCP `pine_save` / `pine_smart_compile(commit=true)` tools for saves (they server-verify against pine-facade). Save-free `pine_push.js` (no `--commit`) and read-only `pine_pull.js` work normally.
