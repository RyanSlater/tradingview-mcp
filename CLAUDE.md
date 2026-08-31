# TradingView MCP — Claude Instructions

81 tools for reading and controlling a live TradingView Desktop chart via CDP (port 9222).

> **Overhaul 2026-07-15 (defect-register close-out).** Save-target linkage, encoding transport, CDP tab binding, data extraction, alerts, input mutation, and ergonomics/honesty were audited and fixed. Load-bearing changes below: `pine_open` now relinks the save target via the native flow; `pine_neutralize_buffer` and `tab_bind` are new; `pine_get_source`/`pine_set_source` are ASCII-armored + fingerprinted; `alert_create` applies its condition; `alert_delete` deletes-and-verifies; `indicator_set_inputs` refuses user Pine studies. See the by-design register at the end.
>
> **Deploy-blocker fix pass 2026-08-13 (four defects, all found by ONE attended deploy attempt on TV Desktop 3.3.0.7992, server build `3a1a53e`).** Evidence: `Knowledge-Base/outputs/ict-2022-model/ce-line-2026-08-13/DEPLOY-2026-08-13.md`.
>
> 1. **`pine_open` shipped a payload that could not PARSE.** The post-relink buffer-verification payload contained a comment whose own example was written with SINGLE backslashes (`\r\n`). Inside a template literal that is not two characters — it is a real CR/LF, which ended the comment line early and left a lone `/` on the next line: an unterminated regex literal. Every call that reached the overlay or legend-fallback relink route died with `JS evaluation error: SyntaxError: Invalid regular expression: missing /`, caller-independent, with a shorttitle containing zero regex metacharacters. **The comment that broke the payload was the 2026-08-11 note warning about this exact bug class.** Fixed, and the class is now netted: `tests/payload_syntax.test.js` extracts every template literal under `src/` and `scripts/`, applies template escape semantics, and parses every one that is code — anything structurally JavaScript, plus anything passed straight to `evaluate()`/`evaluateAsync()` (bare-expression payloads like `` `${CHART_API}.resolution()` `` carry no structural signal but still ship; 25 of them exist). Prose templates — tool descriptions, error strings — are deliberately excluded. No export and no naming convention is required, which is why the pre-existing guard (exported constants and `*Js` builders only) never saw an inline payload inside a function body.
> 2. **A failed verification no longer erases a completed relink.** The relink happens BEFORE the verification, so letting the verification throw discarded `save_target_relinked`, `editor_linked_title`, `editor_host`, `clicks_performed` and `save_target_state` and returned a bare evaluation error. Live, **TWO** of the four `pine_open` calls in the record's option matrix (`editor_host` unset, and `editor_host="overlay"`) reached this payload and reported nothing but a SyntaxError; the other two never reached it (`multiple_hosts_no_target` with nothing clicked, and the `docked` pin's `menu_items`). The payload is guarded by `if (attempt.relinked)`, so reaching it means the relink had already succeeded — and a caller reading that SyntaxError as "nothing happened" is one Ctrl+S away from the incident class this module exists to prevent. The seam now degrades: `buffer_matches_saved: null` plus a named `buffer_verify_error`, never a clean unverified pass. **This is the most likely explanation of the "same inputs, different failures" observation in the record — INFERRED, not proven: nothing in the record or in the tests confirms the ORDER of those calls.** On that reading it was state-dependence rather than non-determinism — a relink opens the overlay, so a LATER host-unset call correctly refuses with `multiple_hosts_no_target` where an earlier one had a single host to act on. What is not in question is that the first call was never allowed to say it succeeded.
> 3. **`chart_manage_indicator(action="add")`** — the search box is now focused by a hit-tested trusted CDP click before React's native value setter writes it, and BOTH `input` and `change` are dispatched (`change` was missing); the value is read back and a mismatch refuses. Ctrl+A is never sent (TradingView swallows it and the text APPENDS — live: `"ICT 2022 Model RebuildICT 2022"`). The post-add poll was ~5s and timed out on a 90KB script that HAD been applied, reporting failure for a study already on the chart; it is now `settle_timeout_ms` (default 30s) and a timeout after a successful row click is `step_failed:'study_pending'`, distinct from `'result_row'`. A dead content pane is `step_failed:'dialog_render_failed'` with its evidence (`rows_scanned`, `dialog_text_len`) — the live failure was a whole dialog holding 161 characters, sidebar only, for built-ins as well as user scripts, and it was cleared by a restart.
> 4. **`tab_close`** returned `success:true` after a fixed sleep without ever comparing its own counts (live: `tabs_before: 8, tabs_after: 8`, tab still present). It now verifies by CDP target-id diff, adds the `window.close()` fallback on the BOUND tab, and fails honestly with both counts. **`tv_launch(kill_existing=true)`** silently no-opped against a CDP-enabled instance — it only ever force-killed a PORTLESS one — so there was no supported restart path at all and WM_CLOSE is ignored by the app. `kill_existing` now REFUSES with an explanation in that state, and `restart=true` is the real restart path.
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

> **Layout-identity guard (2026-08-31) — every layout-MUTATING tool self-verifies before it acts.**
> On 2026-08-11 `TradingViewApi.createNewLayout()` left the URL on the NEW layout slug while the
> in-page API kept reporting the OLD `layoutId()`/`layoutName()`; the next `renameChart()` +
> `saveChartToServer()` silently retargeted the PREVIOUS layout and overwrote a live saved one
> (`Wave3 Paste Test`, slug `I70S4Hgf`) twice. `tab_bind` does NOT refresh those stale values —
> only a hard location reload does.
>
> `chart_set_symbol`, `chart_set_timeframe`, `chart_set_type`, `chart_manage_indicator`,
> `chart_set_visible_range`, `chart_scroll_to_date`, `pane_set_layout`, `pane_set_symbol`,
> `draw_shape`, `draw_clear`, `draw_remove_one`, `indicator_set_inputs`,
> `indicator_toggle_visibility` and `pine_add_to_chart` now read the live identity FIRST and
> **refuse** when the URL slug and `layoutId()` disagree (`stale_layout_identity`). Each also
> accepts an optional **`expect_layout`** pin (slug, numeric id, layout name, or `/chart/<slug>/`
> URL): with it supplied they additionally refuse a `layout_pin_mismatch`, and refuse
> `pin_uncheckable` when the identity cannot be read at all — a pin that cannot be checked is
> never reported as honoured.
>
> Every result carries a **`layout_guard`** record (`checked`, `coherent`, `reason`, `url_slug`,
> `api_layout_id`, `api_layout_name`, `expect_layout`, `read_errors`). **`checked` means COHERENCE
> was proven**: `checked:false` means the identity could NOT be proven and the call proceeded
> anyway — disclosed with a `message`, never a clean pass. A pinned call adds `pin_checked` and
> `pin_matched_field` (which of slug / id / name answered the pin); an honoured pin over an
> unproven identity reports `pin_checked:true` with `checked:false`, because those are two
> different facts and collapsing them made the opt-in strict mode disclose LESS than the default.
> A numeric `layoutId()` against an alphanumeric slug is `identity_incomparable`, and a pair
> differing ONLY in case is `identity_case_mismatch` — neither is treated as staleness (different
> id spaces / an unobserved casing normalization; both branches are UNVERIFIED live). Everything
> else that disagrees within one id space IS refused.
>
> `layout_switch` is deliberately NOT guarded — it changes the identity on purpose and is the
> remedy for a stale one. `pane_focus`, the `replay_*` tools and `watchlist_add` are unguarded
> because they write no layout content. The full guarded/unguarded lists live in
> `src/core/layout_guard.js` as exported DATA, and `tests/layout_guard.test.js` asserts the
> wiring rather than trusting the comment.
>
> **Not yet live-verified** (the MCP server was down when this landed): that `layoutId()` returns
> the slug on the current build, and that a real stale state is caught. See LIVE-VERIFICATION
> NOTES in `src/core/layout_guard.js`.

- `chart_set_symbol` → switch ticker (e.g., "AAPL", "ES1!", "NYMEX:CL1!")
- `chart_set_timeframe` → switch resolution (e.g., "1", "5", "15", "60", "D", "W")
- `chart_set_type` → switch chart style (Candles, HeikinAshi, Line, Area, Renko, etc.)
- `chart_manage_indicator` → add or remove studies (use full name: "Relative Strength Index", not "RSI"). Saved USER Pine scripts go through the Indicators dialog; pass `settle_timeout_ms` (default 30000) when adding a LARGE script — compile time scales with source size. Failure states are distinct and mean different things: `result_row` = the dialog rendered rows and none matched (fix the name); `dialog_render_failed` = TradingView drew no content pane at all (restart, do NOT re-guess the name); `study_pending` = the row WAS clicked but no study id appeared in time (check `chart_get_state` before retrying — a retry double-adds)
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
> **Legend-fallback relink 2026-08-11 (TV Desktop 3.3.0.7992).** The native Open flow's entry point is gone **from the DOCKED tab caret** on this build — which is the caret that flow clicks (see `pine_open` below). It is **not** gone from the app: the **OVERLAY** editor's own title caret still carries **"Open script… (Ctrl+O)"** (verified live — see the overlay-caret block below). So `relink=true` now falls back to the legend's **More → "Source code…"** action, which relinks the **OVERLAY** host. Four hard constraints are enforced in code:
>
> 1. **OS-VISIBILITY is a precondition.** Electron pauses rendering-dependent UI on an OS-backgrounded or occluded tab — menus do not populate, Monaco does not mount, CDP screenshots go stale — and `tab_switch` re-points the CDP binding **without** moving the native Electron tab strip, so the binding can be correct while the UI is frozen. `document.visibilityState` is the alignment check; it runs BEFORE any click and returns `step_failed:'tab_not_visible'` with `visibility_state` and `save_target_state:'UNCHANGED'` (nothing was clicked). Remedy: front the TradingView window AND its native tab at the OS level, then retry.
> 2. **REAL pointer input is needed for the HOVER as well as the press.** `element.click()` does not populate the legend More menu; a CDP `Input.dispatchMouseEvent` press/release at the control's centre does — settled live 2026-08-11 on the legend's own More button.
>
>    **RETRACTED (2026-08-11, round 2 second pass): "hover reveal works from synthetic pointer events" was WRONG**, and it is what made the first automated run fail. The control strip never mounts or unmounts — it is laid out permanently and gated with `pointer-events:none; opacity:0`, so a rect-based probe reports `Hide | Settings | Remove | More` whether or not anything is hovered. That is all the earlier "the strip mounted" observation saw. Dispatched events cannot set CSS `:hover`, so the button stayed gated and `document.elementFromPoint` at its centre answered the chart **CANVAS** — the live failure verbatim: `at_point CANVAS "Chart for CME_MINI:NQ1!, 5 minutes"` vs `intended BUTTON aria "More"`. Measured on the same button, same run: pointer **off** the legend → `pointer-events:none, opacity:0, h24`; pointer **on the row title** → `pointer-events:auto, opacity:1, h22`. So `pine_open` now parks the REAL pointer on a hit-tested anchor **inside** the row, re-measures the More button under that hover (the rect changes), moves onto it, hit-tests, and only then presses — and sustains the pointer into the menu for the "Source code…" press. **The row's own centre is not a hover target**: the row div is itself `pointer-events:none` and its rect spans the full chart width, so its centre is a point over the chart — the same defect class as the wrapper centre, one level down.
> 3. **The legend renders study SHORTTITLES, not script names** (live 2026-08-11). The row for `[L.G.C. Trades] NQ Odds Panel` reads **"NQ Odds"**; `… Inside Night Flag` reads **"InsideNite"**. A name-only row matcher cannot match at all — that is how the first live run failed (`step_failed:'legend_row'`). `pine_open` now resolves the shorttitle from the chart API (`getStudyById(id)._study.metaInfo → shortDescription`) and matches on it as a co-equal wanted string; callers still pass the script NAME, and `exact=true` remains safe (it matches the shorttitle exactly — verified live).
> 4. **A Pine editor CAN occlude the chart legend — but that is LAYOUT-dependent, not a property of "an overlay is open."** A **maximised** overlay dialog does bury it (measured `l16 t50 w2544 h1304` of 2560×1354), and a coordinate click there would land **inside a live Monaco buffer**. A **half-width** one does not (measured `l1282 t50 w1278 h1304`) — the legend stayed fully reachable and the route relinked repeatedly with an overlay open, including immediately after its own success. The earlier blanket claim is **corrected**. `pine_open` never predicts occlusion from host state: the hit-test detects it and refuses with `step_failed:'legend_occluded'`. Remedy when it is real: resize/un-maximise, dock ("Move script to bottom"), or close the overlay and retry — or skip the legend and relink through the overlay's own title caret, which carries the native **"Open script… (Ctrl+O)"** on this build (`pine_open(name, editor_host="overlay")`).
>
> **Every coordinate is hit-tested before its trusted click** (`document.elementFromPoint` must resolve to the intended control or a descendant). A non-zero rect proves only that an element has a box — not that the box is on screen, un-occluded, or still where it was measured. This is both the occlusion check and the freshness check, and it is why no step can fire at a remembered coordinate. The legend's expand click targets the **toggler button** (w29 h21), never the wrapper's centre: the wrapper's rect spans the full chart width, so its centre (x≈1246) is a point **over the chart** — round 1 aimed there.
>
> Honesty contract: `save_target_state` is `'UNCHANGED'` only while zero clicks have been dispatched **by either route**, and `'UNKNOWN'` from the first trusted click onward (these clicks are aimed at coordinates — a stale one lands on the live chart). The native flow's own `menu_clicked` counts: it clicks the docked editor's script menu to discover the menu is dead, so a legend step that fails **before its own first click** still reports `'UNKNOWN'`, and the error names which route clicked (`native_attempt.menu_clicked`). Every step reports what it actually saw: `legend_rows_seen` (the SHORTTITLES the legend showed), `legend_menu_items`, `controls_seen`, `studies_seen`, `study_ambiguous`, `study_short_title`, `editor_linked_title`, `clicks_performed`, `occluded_by`, `warnings`, `confirm_dialog_text` / `confirm_dialog_cancelled`, and the legend-shape diagnostics `anchored_row_count` / `row_titles` / `toggler_label`. These are promises about the CALLER-FACING result, not just about the step: every one of them survives the failure seam (`legendFailureResult`) — a diagnostic that a step computes and the seam drops is the same defect as never computing it. `clicks_performed` names the legend expand click **`legend_toggler`**; the pre-2026-08-11 `sources_wrapper` token is gone (the wrapper's centre is a point over the chart and is never clicked), so a caller string-matching the old token will never match again. New fail-closed steps: `legend_occluded` (a Pine editor covers the legend), `legend_menu_ambiguous` (≥2 unrelated "Source code…" items — more than one menu open), `confirm_dialog` (a save/replace prompt appeared after the Source-code click; it is cancelled and the route stops, because clicking through could commit a dirty buffer to the OLD linked script).
>
> **Provenance — the legend ROUTE is DRIVEN END TO END BY THIS CODE, live.** 2026-08-11 round 2 (second pass), standalone CDP client against the running app, attended, **zero saves**. Every step of the route has live evidence: visibility precondition → study scan incl. shorttitle resolution → wrapper/collapse probe → row match (exact tier, on the shorttitle, *with* `exact=true`, over a 3-study legend; the ambiguity refusal also exercised — wanted `"n"` → 2 candidates → refused) → **sustained real hover** → More hit-test → trusted press → menu populates → "Source code…" hit-test → trusted press → the OVERLAY host links the script.
>
> **Scope of that evidence — read this before quoting it.** The client called `tryOpenScriptViaLegend` **directly**, so what ran live is the ROUTE, not the TOOL. `pine_open`'s composition layer — the relink-outcome seam, the legend failure shape, and the post-open buffer verification — was **not** in the live path and carries unit-test evidence only.
>
> > **UPDATE 2026-08-13 — the composition layer WAS exercised live, and it failed.** The first real end-to-end `pine_open` calls on 3.3.0.7992 reached the post-open buffer verification and died there with `SyntaxError: Invalid regular expression: missing /`: the payload was not parseable JavaScript (see the fix-pass block at the top of this file). This is the concrete cost of the scope gap above — the ROUTE had four live reproductions while the layer wrapping it had never run once. Both defects are fixed and covered by tests, but note what is and is not now proven: the composition layer has **unit-test evidence plus one live failure**, not a live success. The next `pine_open` on this build is still an ATTENDED first run. The JSON below is therefore the **route-level result, verbatim**; the `pine_open` result built from it adds `success`, `script_id`, `opened`, `save_target_relinked`, `lines`, `buffer_matches_saved`, `source` and `audit_note` around it. **Reproduced 4× as recorded here** — the implementer's report says 5×, counting one further run against the final code; the discrepancy is unresolved (no session record adjudicates it), so 4× is the defensible count, and **no** reproduction in this artifact is documented as having run against the FINAL code state:
>
> ```json
> { "relinked": true, "method": "legend_source_code", "editor_host": "overlay",
>   "editor_linked_title": "[L.G.C. Trades] NQ Odds Panel", "study_id": "qmCffe",
>   "study_match_type": "exact", "study_short_title": "NQ Odds", "row_match_type": "exact",
>   "added_temporarily": false, "removed_after": false, "legend_expanded": false,
>   "layout_left_dirty": false, "menu_clicked": true,
>   "clicks_performed": ["legend_more", "source_code_item"] }
> ```
>
> **Row discrimination was proven, not assumed:** the same call for `[L.G.C. Trades] Inside Night Flag` returned a *different* `study_id` (`FWX7yh`), shorttitle `InsideNite`, and that script's `editor_linked_title` — so the route clicks the row it matched, not merely *a* row. An independent host read-back after the run showed overlay → `[L.G.C. Trades] NQ Odds Panel` while docked kept its own separate link (`JS MidnightEST`), which is the two-host invariant this layer exists to hold.
>
> **Still manual-only:** the SAVE that follows. DEPLOY-RECORD.md §Write phase G1 + §Incidents 1 + §Legend-route measurements in `Knowledge-Base/outputs/regime-dashboard/fb13-dfii-obs/` remains the only evidence that a following `pine_save(editor_host="overlay")` server-verifies (rev 14→15). This route never saves — verify `editor_linked_title` before any save.
>
> **NOT exercised live, in any round:** the collapsed-legend expand branch (the probe chart's legend was expanded throughout), the multi-chart refusal (`step_failed:'legend_pane_ambiguous'` — fixture-tested only; a real 4-up layout has not been driven), and every failure path other than the hit-test refusals actually hit.
>
> **VERIFIED LIVE 2026-08-11 (round 2) — the overlay caret is a WORKING relink path, and it is the documented remedy for the two-host / occluded states.** A hit-tested trusted click on the overlay editor's title button (`[data-qa-id="pine-script-title-button"]`) opened, verbatim: **Save script Ctrl + S / Make a copy… / Rename… / Version history… / Move script to bottom / Create new / Open script… Ctrl + O** — then Escape closed it. The DOCKED tab caret still carries none of it. So after a legend fallback (or whenever an overlay is open and occluding the legend), `pine_open(name, editor_host="overlay")` reaches the existing, already-tested native Open-script machinery with **no coordinate clicks at all**. The route PRIORITY was deliberately not re-architected this round; the menu walk is verified and documented, and `multiple_hosts_no_target` / `host_title_unreadable` refusals now name `editor_host:"overlay"` explicitly.

> Also closed in the same pass: the toolbar click was document-wide (the overlay owns the document's ONLY save-class button, so a docked-targeted commit could have saved the wrong script — a commit outside the target host's own chrome now refuses); the native Open/relink flow was host-blind and always clicked the DOCKED caret, then reported "the save target is unchanged" after a click that may have relinked (it is now host-scoped and reports `save_target_state: 'UNKNOWN'` once the menu was clicked); and the 2026-07-22 phantom exclusion now holds PER HOST.

1. `pine_open` → open a saved script by name. Default `relink=true` drives TradingView's NATIVE Open flow, which RELINKS the editor's save target and verifies it via the editor-linked title (`save_target_relinked: true`). `relink=false` loads source into the buffer only (save target unchanged — a save would write the OLD linked script). Ambiguous names error out (`exact=true` forbids substring matching). **TV Desktop 3.3.0 caveat (live-verified 2026-08-03, re-confirmed 4x on 2026-08-11 incl. after a fresh restart):** the **docked tab** menu — the only caret the native flow clicks — no longer offers "Open script…" or a recently-used list, so on this build the native flow fails at `step_failed:'menu_items'` on every call. A TradingView UX change on this build, not selector drift; note it is a DOCKED-caret change only — the overlay editor's title caret still carries "Open script… (Ctrl+O)" (menu walk verified live 2026-08-11; see the host block above). **RESOLVED 2026-08-11 — automatic fallback to the legend Source-code route.** On that one signature (and only it) `pine_open` now drives the chart legend's study row → More → "Source code…", which opens the script in the **OVERLAY** editor properly LINKED. **Provenance: the ROUTE was live-exercised END TO END by this code, 2026-08-11 round 2, reproduced 4× with correct per-script row selection** — the composition layer `pine_open` returns through was not in that live path (see the provenance block above for the scope statement and the verbatim route-level result). Still verify `editor_linked_title` before any save — this route never saves, and the post-relink save itself is manual-session evidence only. Result reports `method:'legend_source_code'`, `editor_host:'overlay'`, `source:'legend_source_code_ui'`, `menu_clicked`, `clicks_performed`, `study_match_type`, `study_short_title`, `row_match_type`, `legend_expanded`/`layout_left_dirty` (derived from the clicks actually dispatched), `warnings` — on success **and** on failure — (e.g. an already-open overlay whose UNSAVED buffer "Source code…" replaced, or one whose unsaved state could not be READ: reported as UNKNOWN, never as clean — disclosed, never blocked on), and the dead primary route under `native_attempt:{step_failed,reason,menu_clicked}`. **Requirements:** the script's study must already be on the **ACTIVE** chart, exactly once (this route does NOT auto-add it — add via `chart_manage_indicator(action="add", …)` and retry; `step_failed:'study_not_on_chart'` names that remedy and lists the studies it saw, while `step_failed:'study_ambiguous_on_chart'` means it is on the chart MORE THAN once and the remedy is to remove the duplicate, never to add another), a **single-chart** layout (`legend_pane_ambiguous` refuses a multi-pane one), and the TradingView window **and its native tab** must be OS-visible. Pass `editor_host="overlay"` (or `target`) on every follow-up save/compile — the docked editor keeps its own separate link. Other native failure classes still fail CLOSED with no fallback; an explicit `editor_host="docked"` **or a pinned `target`** declines the fallback and says so in `fallback_skipped` (both are host selection — add `editor_host="overlay"` to authorize an overlay relink alongside a target). **2026-08-13:** the post-open buffer verification can no longer take the whole result down with it — a verification that throws or whose in-page fetch rejects returns `buffer_matches_saved: null` plus `buffer_verify_error`, with the relink facts (`save_target_relinked`, `editor_linked_title`, `editor_host`, `clicks_performed`) intact. Treat `buffer_verify_error` as UNKNOWN, never as a clean pass, and still verify `editor_linked_title` before any save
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
- `alert_create` → set a PRICE alert or an INDICATOR-CONDITION alert.
  - **Price alert:** pass `price`. The `condition` (crossing / greater_than / less_than) is APPLIED to the form's condition dropdown (result reports `condition_applied` + `condition_verified` against the created alert's server-side type).
  - **Indicator-condition alert (2026-08-31, L136):** pass `indicator` — the study must already be on the ACTIVE chart, and the dialog's first (SOURCE) dropdown lists it by **SHORTTITLE + version** ("InsideNite v1.0"), which the tool matches from a script name, a shorttitle, or the versioned label; an ambiguous match REFUSES and lists the candidates. The script's `alertcondition` auto-fills when it defines exactly one — name it with `study_condition` when it defines several. `price` is optional on this path and the price gate does not fire when no price was asked for.
  - **`trigger` is load-bearing:** the dialog default "Only Once" is a **ONE-SHOT** that deactivates after the first fire. A standing daily alert needs `trigger: "once_per_bar_close"`. Other values: `once`, `once_per_bar`, `once_per_minute`, `every_time`, or the exact dialog label.
  - Every step FAILS SAFE: anything it cannot do cancels the dialog and creates **NO** alert, reporting `visible_options` / `controls_seen` so the failure is diagnosable.
  - **The indicator path is NOT live-verified** — it was written 2026-08-31 with the tradingview MCP server down, and the SOURCE dropdown's DOM shape is not known to this repo, so the source control is identified STRUCTURALLY (the dropdown-like control preceding the operator one inside the Create dialog). First use is an ATTENDED run: check `alert_list` afterwards and see LIVE-VERIFICATION NOTES in `src/core/alerts.js`.
  - Opens via the internal alerts widget (`_alertsWidgetDialog`) — the header button / Alt+A do not mount the dialog on TV Desktop. `message` is best-effort (the form's message field lives in a sub-section).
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
- `tab_close` → close the bound tab, VERIFIED by CDP target-id diff (2026-08-13: it used to return success after a fixed sleep without comparing its own counts — observed closing nothing while reporting `tabs_before: 8, tabs_after: 8`). Route 1 is the Ctrl+W accelerator, which Electron swallows on long-uptime TradingView; route 2 is `window.close()` on the BOUND tab. A failure returns `success:false` with both counts and `route_errors`. Closing the bound tab necessarily kills the CDP binding — the result says so (`cdp_binding: "lost"`), and every later tool refuses until you `tab_bind`/`tab_switch` again

### "TradingView isn't running"
- `tv_launch` → auto-detect (incl. Windows Store/MSIX installs) and launch TradingView with CDP on Mac/Win/Linux. Reuses an already-CDP-enabled instance; REFUSES to touch a running non-CDP instance (launching over it cannot enable the port) unless `kill_existing=true`
  - **Restarting a HEALTHY instance needs `restart=true`, not `kill_existing`** (2026-08-13). `kill_existing` only ever addressed a PORTLESS instance; against a live CDP instance it used to return `already_running` + "nothing launched, nothing killed" — a silent no-op, and with WM_CLOSE ignored by the app there was no supported restart path at any level. `kill_existing` now REFUSES in that state and names `restart=true`, which force-kills (the only route that works), waits for the port to be released, and relaunches. `restart=true` is DESTRUCTIVE: unsaved chart/layout/Pine-editor state is gone and every prior tab binding is stale — re-bind with `tab_list` + `tab_bind`/`tab_switch`, and run `pine_neutralize_buffer` if session-restore resurrects a dirty buffer. A restart is the known remedy for the `dialog_render_failed` state above — proven on 2026-08-13 with a manual `Stop-Process` restart; the `restart=true` code path itself has unit-test evidence only and has never been run live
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
