# PanCode TUI Design System

`PancodeEditor` in [pancode-editor.ts](../../src/interactive/pancode-editor.ts) owns composer editing. The [commands and modes guide](../guide/commands-and-modes.md) lists operator controls.

Boot sequence, presentation modes and the traces that measure them are in [TUI boot presentation and measurement](tui-boot-performance.md).

This document is the reference specification for the PanCode TUI visual layout, styling, and behavior across [src/interactive/](../../src/interactive/interactive-shell.ts).

The governing architectural principle: **the user reads state from color, structure from frames, and identity from brand marks.** Everything that is not state or structure remains visually quiet.

---

## Output Styles

Toggle tiers with **Alt+O** (`compact` → `standard` → `detailed` → `compact`). Standard is the startup tier (`interface.outputDetail: standard`). The persisted values are `compact`, `standard` and `detailed`, and `/settings chat` labels them Compact, Standard and Detailed. The control is **Output detail** in `/settings chat` or `pancode configure --section chat`. The row budgets below are the `SLICES` in [transcript-detail.ts](../../src/interactive/transcript-detail.ts), drawn from the tier table in [presentation-tier.ts](../../src/core/presentation-tier.ts).

| Content | Compact | Standard | Detailed |
| :--- | :--- | :--- | :--- |
| **Answers & Prompts** | Complete | Complete | Complete |
| **Supplied Reasoning** | Single fold marker per run | 3 rows before words, 1 row before action | 12 preview rows |
| **Reads & Searches** | Class fold (`▸ explored N files`) | Action and outcome | 8 result rows |
| **Knowledge Lookups** | Class fold (`§ consulted N`) | Action and outcome | 8 result rows |
| **File Mutations** | Class fold (`± edited N files`) | 8 diff rows | 20 diff rows |
| **User Questions** | Question and answer on 1 row | Question and answer on 1 row | Question and answer on 1 row |
| **Agent Shell Commands** | Command and outcome | Command, outcome and 3 output rows | Command, outcome and 12 output rows |
| **Live Tool Output (while running)** | None | 6 rows | 16 rows |
| **Operator Shell (`!`/`!!`)**| 3 output rows | 6 output rows | 12 output rows |
| **Dispatched Workers** | Identity, execution and validation outcome | Facts line (tokens processed, context, tool calls) + 3 summary rows | Facts line + 8 summary rows + call trail |
| **Helper / Shadow Work** | 1 row (`↳ role · task ✓`) | 1 row (`↳ role · task ✓`), plus the current action while running | Full worker card |
| **Failures & Refusals** | Up to 4 rows actionable reason | Up to 4 rows actionable reason | Up to 12 rows with context |
| **Notices & Retries** | Level mark + bounded message | Level mark + bounded message | Diagnostic detail |
| **Reports** (Doctor, multiline notices, command stdout/stderr, extension results) | Title and counters on 1 row | Counters + up to 8 rows (Doctor lists errors first), then `… N more · Detailed or /views for all` | Every row and detail |
| **Turn Receipt** | One row: outcome glyph, outcome word, duration and local end time | Outcome, duration, then calls, tokens and cache as width allows, and local end time | Outcome, duration, calls, tokens, cache, reasoning, cost, coverage and local end time |
| **Approval & Question Cards** | Every decision input | Every decision input | Every decision input |

- **Preview Budgets**: Counted *after terminal wrapping*, including the `… N rows · /views` overflow hint. Short terminals scale a budget down to `max(2, floor((terminal rows - 8) / 2))` when that is smaller than the style's own limit (`previewBudget` in [preview.ts](../../src/interactive/renderers/preview.ts)).
- **Worker Inspection**: Retained transcript and output artifacts are inspectable through `/views`; per-artifact readers apply their own bounds.
- **Idle Pre-rendering**: Settled entries are pre-rendered into the two alternative styles during idle time, eliminating delay on Alt+O switching.
- **Background Surfaces**: The tier also bounds surfaces outside the transcript, and a change applies without reopening them. The Fleet runs dock follows [3.5](#35-pinned-islands-and-the-dynamic-transcript). In Compact the Fleet Runs board drops its token, cost, host and account columns and shortens the selected run's facts; an expanded run detail labels connection and model as `route`, shows every fact at every tier and pages with `PgUp`/`PgDn`, and a finished run states how it ended under `ended`. A settled fleet plan card shows no step rows in Compact, 4 in Standard and 12 in Detailed, keeps the first failed step in view, and counts the rest beside `/fleet for detail`. A settled Detailed worker card keeps its answer and failure. `/doctor` lists errors and warnings at every tier and folds passed and informational checks into one `N routine checks folded` line outside Detailed, and Standard also names the passed checks on one `OK` row. `/usage` omits the activity heatmap in Compact, and in Standard when the workspace has no sessions. The `/usage` Health tab in Compact omits the journal and responsiveness sections and shows the connection only when it reports a failure, an SSE pin or fallback, or a recovery ([background-surfaces.test.ts](https://github.com/PanStudio/pancode/blob/main/tests/contracts/background-surfaces.test.ts)).

---

## 1. Color System

Token resolution lives in [src/interactive/theme/tokens.ts](../../src/interactive/theme/tokens.ts); canonical hex values in [src/core/theme-token-hex.ts](../../src/core/theme-token-hex.ts). Raw ANSI SGR escapes, SGR color fragments and hex colors are forbidden in `src/interactive/` outside its `theme/` directory; the `theme-discipline` check in `scripts/ci/check-hygiene.ts` fails on them.

### 1.1 Color Tokens

Renderers ask for semantic roles (`TEXT_ROLES`, `STRUCTURAL_ROLES` and `FUNCTION_ROLES` in [theme-roles.ts](../../src/core/theme-roles.ts)), where text intensity (`subdued`, `supporting`, `reading`, `focal`, `strong`) and accent intent (`neutral`, `ivory`, `cyan`, `turquoise`, `action`, `success`, `warning`, `error`) are independent. The token names below are the compatibility vocabulary for external profiles and configured roster colors; a council roster member's `color` accepts the names in `THEME_NAMED_COLORS` ([defaults.ts](../../src/core/defaults.ts)) or a literal `#rrggbb`. Each token maps to one palette entry in `TERMINAL_PALETTE`.

| Token | Hex (unknown background) and palette entry | Role |
| :--- | :--- | :--- |
| `editor` | `#018567` (`cyanFocal`) | Compatibility name. The composer rails paint the `composerRail` role, which resolves to the same palette entry. |
| `editorDanger` | `#c15149` (`error`) | Compatibility name; no renderer paints it. |
| `editorAction` | `#1178c8` (`orangeFocal`) | Compatibility name; no renderer paints it. |
| `editorYoloBackground` | `#201300` (`yoloSurface`) | Compatibility name. The `yolo` composer surface paints the `composerSurface` role, which resolves to the same palette entry. |
| `editorYoloText` | `#767572` (`ivoryFocal`) | Compatibility name; `yolo` composer text resolves through the role matrix. |
| `accent` | `#018567` (`cyanFocal`) | Selections, prompts, section headings, voice glyph (`■`), active phases. |
| `accentDeep` | `#018467` (`cyanReading`) | Bold CAPS section headers and structural tags. |
| `action` | `#1178c8` (`orangeFocal`) | Active operations: dispatch pills, running fleet badges, steering queue markers. |
| `emphasis` | `#767572` (`neutralFocal`) | Emphasized neutral text. |
| `tool` | `#76746f` (`neutralReading`) | Action-row verbs in the tool ledger. |
| `agent` | `#54789c` (`turquoise`) | Dispatch verbs and active worker counts. |
| `success` | `#4e804d` (`success`) | Positive outcomes (`✓`), clean git state, added diff lines (`+`). |
| `warning` | `#966e04` (`warning`) | Warnings, dirty git trees, retry attempts, blocked tools. |
| `error` | `#c15149` (`error`) | Failures (`✗`), error rails, removed diff lines (`-`). |
| `info` | `#54789c` (`turquoise`) | Informational notices and links. |
| `reason` | `#76746f` (`neutralSupporting`) | Reasoning indicators. |
| `dim` | `#76746f` (`neutralSupporting`) | Scaffolding: separators, shortcuts, durations, timestamps. |
| `muted` | `#76746f` (`neutralReading`) | Secondary text: paths, previews, telemetry counts. |
| `title` | `#767572` (`neutralStrong`) | Overlay and frame headers. |
| `frame` | `#76756f` (`border`) | Borders, dividers, unused context meter space. |
| `frameStrong` | `#018467` (`cyanReading`) | Compatibility name; the transcript scrollbar thumb paints the `scrollMarker` role, which resolves to the same palette entry. |

The palette keeps neutral stone and ivory tones for text, with the brand green and a secondary azure as accents. The palette entry names are historical: the `cyan*` entries and the `cyan` intent carry the brand green, and the `orange*` entries and the `action` intent carry the azure. Near-white is reserved for answers and entered text. Transcript verbs and class marks map from each call's row class onto six category roles in [theme-roles.ts](../../src/core/theme-roles.ts) and [functions.ts](../../src/interactive/theme/functions.ts): observe (blue), write (orange), shell (amber), dispatch (violet), knowledge (green, including interaction calls such as `ask_user`, `decide`, and `finish`), and external (pink, including web calls), leaving teal for live and current work.

The wordmark uses two roles: `wordmark` (focal, `cyan` intent, bold) for Pan and `wordmarkCode` (focal, `action` intent, bold) for Code. `wordmarkName` in [segments.ts](../../src/interactive/theme/segments.ts) sets the name as live text in those two roles, and the block wordmark ([welcome-art.ts](../../src/interactive/welcome-art.ts)) runs one green-to-azure ramp from `wordmark` to `wordmarkCode`; below truecolor the two words are two flat tones.

Each palette entry has three projections in [theme-token-hex.ts](../../src/core/theme-token-hex.ts), one per terminal background, each with a truecolor hex and an indexed xterm color. Background resolution ([terminal-background.ts](../../src/core/terminal-background.ts)) takes `PANCODE_THEME` first (`dark`, `light`, or `neutral` for the unknown column), then the answer to the startup OSC 11 query, then `COLORFGBG`, then unknown. The startup query is followed by DA1 so that a terminal which ignores OSC 11 costs one round trip, with a 200 ms cap. A dark terminal gets the brighter projection, a light terminal gets deeper tones, and on an unknown background text takes the terminal's own foreground, bright or dim, borders, rails, meters and other marks take the terminal's ANSI colors, and PanCode paints no surface behind text unless a skin sets that surface. Truecolor is used when `COLORTERM` or `TERM` names `truecolor` or `24bit`; under GNU screen (`TERM=screen*` outside tmux), which drops 24-bit color unless its own `truecolor` option is on, only a `-direct` `TERM` counts. Otherwise the indexed color applies. `NO_COLOR` set to a nonempty value, `TERM=dumb` and `TERM=unknown` disable color. State is also spelled by labels, meter fill, and motion, so a monochrome terminal does not have to infer it from hue.

### 1.2 Placement Invariants

- **State Indication**: Color is strictly functional. Telemetry and neutral numbers use `muted` or `dim`.
- **Action Scarcity**: The azure `action` accent marks live work and a pending operator decision. Settled rows and idle borders stay green or neutral.
- **Budgeting**: Max one non-neutral token per chip; max one status token per framed card.
- **Status Colors Mean Status**: `success`, `warning` and `error` mark outcomes and conditions only. Categorical color, such as context meter categories, shell flags and code ink, uses brand, `tool`, `info`, `reason` or `agent`, so a healthy screen never shows amber or red.
- **Yolo Surface**: Under `yolo` autonomy only the composer and its docked menus change. They paint on the `yoloSurface` background with ivory input text, azure command hints and `attentionRail` rails; autonomy and `YOLO` status live in the footer status bar and deck rather than on the composer rails. Errors, warnings and selection keep their normal colors ([yolo-surface.ts](../../src/interactive/theme/yolo-surface.ts), [editor-rails.ts](../../src/interactive/editor-rails.ts)).

### 1.3 Composer Rails

The composer is framed by a top and a bottom rail. Both are drawn with bold `━` in the `composerRail` role (`attentionRail` under `yolo` autonomy or `CONFIRM` mode). The rails hold still at rest. Where terminal motion is allowed, a switch between `composerRail` and `attentionRail` cross-fades once, and a parked approval or interview sends one light pass along them ([editor-rails.ts](../../src/interactive/editor-rails.ts)).

| Rail | Content |
| :--- | :--- |
| Top, left | `‖ needs approval` in `CONFIRM` mode; otherwise the draft mode or worker target (`STEER`, `STEER → <agent>`, `<agent> ended`, `<agent> is queued`, `COMMAND`, `FOLLOW-UP`, or `HOLD`) and any draft note (`DRAFT KEPT`, `RESTORED`). |
| Top, right | Hidden-line count (`↑N`) when the draft scrolls, and queued follow-up summary (`› N queued`, plus `<key> review` from 60 columns outside Compact). In fullscreen, `↓ latest` (`v latest` in ASCII) takes the right end when scrolled back. The review hint and then counts yield first. Approval and error text and cancel keys keep priority. |
| Bottom, left | Shell draft disclosure (`$ shared shell` or `$ private shell` with `Enter runs` and visibility note, shortened once learned) and expanded or overflowing line count (`N lines`). |
| Bottom, right | Hidden-line count (`↓N`), and modal permission, steer or autocomplete key hints. |

Context occupancy and thinking effort live in the footer status bar and the `Alt+U` deck drawer ([context-rail.ts](../../src/interactive/footer/context-rail.ts), [status-line.ts](../../src/interactive/footer/status-line.ts)). The status bar's context bar is 6 cells wide; in the deck drawer it takes the room its reading leaves, up to 16 cells. Outside ASCII mode both fill in eighths of a cell. The thinking unit pairs the level word with four static marks (`<level> ● ○ ○ ○`): `off` fills none, `minimal` and `low` fill one, `medium` two, `high` three, and `xhigh`, `max` and `ultra` four, with `max` and `ultra` in `thinkingMaximum`. Marks are `●` and `○`, or the Nerd Font brain glyph when `PANCODE_NERD_FONT=1`. The unit falls back to `think <level>` (with any note appended) for binary or forced thinking capabilities, an unsupported level, screen-reader mode, color-disabled terminals and ASCII mode, and narrows to the level word alone under width pressure.

---

## 2. Glyph Vocabulary

All symbols are defined in the `GLYPH` object in [src/core/glyphs.ts](../../src/core/glyphs.ts), which CLI and core modules outside `src/interactive` share and [theme/glyphs.ts](../../src/interactive/theme/glyphs.ts) re-exports beside the spinner. A glyph means one thing everywhere; a surface that needs a new meaning asks for a new constant rather than borrowing a shape. Facts on one row join through `GLYPH.sep` (`·` in Unicode, `|` in ASCII) so ASCII mode reads alike. `PANCODE_ASCII=1`, `TERM=dumb`, `TERM=unknown`, and a bare `C` or `POSIX` locale (`LC_ALL`, `LC_CTYPE`, or `LANG`; `C.UTF-8` keeps Unicode) select a parallel ASCII table (`ASCII_GLYPHS`) with the same keys and meanings. `UNICODE_GLYPH` is the Unicode table in every mode, for reading text a mode-blind producer wrote, never for drawing. `MARKER` holds in-band code points PanCode writes for its own parsers (code-block spacing and line tags, export fences, the pasted-`!` guard), which keep one value in every mode. Lint's `glyph-discipline` check requires every `ASCII_GLYPHS` value to be an ASCII literal.

| Glyph | `GLYPH` key | Token | Meaning | Used by |
| :--- | :--- | :--- | :--- | :--- |
| `◥▼◤` | `brand` | `wordmark`, `warning`, `wordmarkCode` | PanCode mark: three facets of the Panos mark in emerald, amber and azure, `[V]` in ASCII | Launchpad, session header, exit summary, deck and footer status bar. |
| `■` | `agent` | `accent` | Agent voice | First row of agent prose; `error` on a failed turn. |
| `▌` | `userBar` | `accent` | Operator input | Gutter of every prompt row. |
| `›` | `user` | `action` | Quoted operator text | Steering queue entries, `/btw` and `/draft` request echoes, command reference cards. |
| `❯` | `cursor` | `accent` | Focus | Selected row in lists, menus and overlays; `pi-tui`'s `SelectList` renders it through the public `selectedText` theme hook. |
| `▸` | `toolHeader` | `tool` | Observe or search | Reads, listings, searches. |
| `§` | `classKnowledge` | `tool` | Knowledge or skill | Context, docs, the hub, evidence, skills. |
| `±` | `classMutate` | `tool` | Mutate | Writes, patches, edits. |
| `$` | `classExecute` | `tool` | Execute | Shell commands, checks, git. |
| `↗` | `classNetwork` | `tool` | Network | Web fetches. |
| `?` | `classInteraction` | `warning` | Operator question | Approvals and `ask_user`. |
| `⇢` | `classExternal` | `tool` | External call | MCP tools and gateways. |
| `◇` | `workerHuman` | `accent` | Run the operator started | Worker block, board origin column, footer count. |
| `◆` | `workerAgent` | `agent` | Run the model started | Same surfaces as `◇`. |
| `·` | `workerInternal` | by audience | Internal run | Board origin column only; elsewhere `·` is the unit separator. |
| `↳` | `subProcess` | by audience | Helper or shadow run | One-row helper lines. |
| `●` | `running` | `accent` | Running | Status marks, island rows, live threads in the side rail and thread header. |
| `◌` | `queued` | `dim` | Queued or pending | Status marks, task island, held boot submissions. |
| `▹` | `phaseTool` | `muted` | Worker tool call | Tool calls a worker made; the hollow form of `▸`. |
| `‖` | `phaseBlocked` | by surface | Wait on the operator | A rail lead that waits for the operator; it never animates. |
| `✓` | `ok` | `success` | Done | Outcomes, reviewed trust verdicts. |
| `✗` | `error` | `error` | Failed | Outcomes, compromised trust verdicts. |
| `⊘` | `cancelled` | `dim` | Cancelled | Aborted turns and runs. |
| `↻` | `phaseRetry` | `warning` | Retry | Provider retries and failover. |
| `i` | `info` | `info` or tool category | Information | Notices and the model's `finish` declaration. The turn receipt gives the assessed outcome. |
| `!` | `warn` | `warning` | Warning | Warning notices, quota limits, stale state. |
| `│` | `rail` | `frame` | Rail | Island sides, column separators. |
| `╌` | `innerDivider` | `frame` | Inner divider | Rows inside an island. |
| `…` | `ellipsis` | inherits | Cut | A single cell for truncation, including thread titles, previews and hints. ASCII mode uses `...`. |
| `↺` | `recent` | `dim` | Recently used | Model picker mark column. |
| `━` `─` | `meterFull` `meterEmpty` | by meter | Meter cells | Quota and resource bars. |
| `→` | `next` | inherits | Next step | Key chords and steer targets. |
| `•` | `bullet` | inherits | List item lead | List items; the mask over each typed character of a secret. |
| `−` | `minus` | inherits | Decrease | Beside a `+`, as wide as it. |
| `╭` `╮` `╰` `╯` | `roundTopLeft` `roundTopRight` `roundBottomLeft` `roundBottomRight` | `border` | Round corners | A box a view asks to draw round. |

Trust verdicts on a dispatch card print `✓` for reviewed (`success`) and `✗` for compromised (`error`). Grounded (`info`) and unverified (`body`) print the verdict word alone, because a diamond on that line would read as an origin.

---

## 3. Structural Layouts

### 3.1 The Island (Framed Block)
Framed blocks are built by `frame()` and `innerDivider()` in [rules.ts](../../src/interactive/theme/rules.ts) (notices, the steering queue and the exit summary) and by `boxIsland()` on `raisedSurface` (the `Alt+U` deck islands, extensions island, idle capability map, and the cards of a roomy Tasks or Fleet Runs page). Fleet Runs draws its run table inside those cards, or bare on a smaller page. No surface draws its own corners, tees or rounded frame.
- **Header**: Embedded in the top border in bold `heading`: `┌─ Title ─────────── meta ─┐`. Optional right metadata is `annotation`. A title wider than the island is clipped with `…` before the corner.
- **Body**: `│ ` + content padded to the inner width + ` │`. Sections inside one island are separated by a full-width `╌` row, never by a `├┤` tee.
- **Width**: Every row is exactly the island width in visible cells (minimum 4). Content is truncated with `…`, never wrapped past the rail.
- **Color**: Corners and fills use the `border` role; the inner divider uses `divider`.

### 3.2 Docked Surfaces and Overlays
Every modal surface (`/settings`, pickers, `/views`, `/tasks`, `/usage`, permission cards, interviews) lives in the dock ([dock.ts](../../src/interactive/dock.ts)), the composer's own slot, instead of floating over the transcript. The engine keeps one overlay per frame so focus and input routing stay unchanged, but that overlay paints nothing: the frame registers with the dock and the composer draws it in normal flow between its rails, the way slash autocomplete is drawn. The transcript keeps its position and its scrollback and stays selectable by the terminal. A docked body is at most 16 rows (`DOCK_BODY_ROWS_MAX`) and shrinks to leave two rails, the footer and a sliver of transcript, with a floor of 3 rows. An interview, `/tasks`, `/views`, the Board and Agents are pages instead: they take every row the rails, the footer and two rows of conversation leave, down to one row. In fullscreen every frame but a permission card opens and closes on one 220 ms height spring. A permission card keeps the composer's draft visible beneath its body, because a steer typed while a call is parked is what the `CONFIRM` label is for.
- **Title**: The frame's title, with its breadcrumb, rides the top rail; keys ride the bottom rail, and a key the rail drops is drawn above it by `keyLegendRows`.
- **Keys**: One grammar, `pageVerb` in [overlay-frame.ts](../../src/interactive/overlay-frame.ts). `↑`/`↓` move items, `Tab`/`Shift+Tab` move between sibling sections, `Enter` or `→` goes one layer in, `←` or `Backspace` one layer out, `PgUp`/`PgDn` and `Ctrl+U`/`Ctrl+D` page, `Home`/`End` jump, `/` focuses a filter and `Space` toggles. `j`/`k` and `g`/`G` alias the arrows and `Home`/`End` while no text field has focus. `Esc` backs out one layer through [escape-layers.ts](../../src/interactive/escape-layers.ts) and closes at the root.
- **Selection**: A focused row carries `❯`. Self-drawn lists use `selectionMark` and `selectionLabel` in [overlay-frame.ts](../../src/interactive/overlay-frame.ts) for an `accent` marker and bold `accent` label. Rows built from the design primitives use `selectionRow` in [primitives.ts](../../src/interactive/theme/primitives.ts). `pi-tui`'s `SelectList` uses the public `selectedText` hook to replace its leading arrow with `❯` and style the selected row in bold `selectedOption`, including its description. No subclass or dependency patch is used.
- **Permission card**: From the top, an identity row with the tool in its transcript glyph and color, the action class in a risk tone and the rule that fired; the target in a gutter block that folds and is never clipped; a fact table (`why`, `effect`, `mutation`, `asked by`, `authority`, `advisory`); the unattended countdown; and allow, deny and stop as choice rows with their consequences ([permission-overlay.ts](../../src/interactive/permission-overlay.ts), [permission-card-rows.ts](../../src/interactive/permission-card-rows.ts)). A short dock folds the choices to one wrapped row, then pins the identity and choices around a scrolling window, and on the shortest cards the choices join the window. The rail carries only the keys the card's rows do not name, and takes allow, deny and stop back whenever those rows are off screen. The deny row in the terms reads `Esc twice`. The first press closes the terms and the second denies the call. On the card face, one press denies it.
- **Non-capturing key card**: The `?` key card is a non-capturing docked frame.
- **In-process panels and extension keys**: `Alt+1` to `Alt+5` switch between the Chat, Agents, Tasks, Board and Views panels inside PanCode in any terminal, and the open panel's own key returns to Chat ([panel-router.ts](../../src/interactive/panel-router.ts)). An extension's global keys yield to every PanCode binding and leader letter, and a second press of the same key within 400 ms reaches the extension as a double press ([extension-keys.ts](../../src/interactive/surfaces/extension-keys.ts), [key-gate.ts](../../src/domains/extensions/services/key-gate.ts)). When started interactively inside an operator's own Herdr pane (`HERDR_ENV=1` with `HERDR_SOCKET_PATH` and `HERDR_PANE_ID`), PanCode runs in that pane as it does under tmux or zellij and reports its state and session to that Herdr through [outer-reporter.ts](../../src/lib/herdr/outer-reporter.ts), using the coordinates `outerHerdrCoords` reads ([terminal-host.ts](../../src/core/terminal-host.ts)). [The terminal PanCode runs in](../guide/panes-and-files.md#the-terminal-pancode-runs-in) describes the operator side.

### 3.3 Dispatch Status Marks
A run's status is a glyph and a word from `dispatchStatusPresentation` in [dispatch-row-model.ts](../../src/interactive/dispatch-row-model.ts):

| Status | Word | Mark | Token |
| :--- | :--- | :--- | :--- |
| running | `running` | `●` | glyph `activity`, word `dispatchAction` |
| enqueued | `queued` | `◌` | `body` |
| retrying | `retrying` | `↻` | `warning` |
| cancelling | `canceling` | `⊘` | `warning` |
| stale | `not responding` | `!` | `warning` |
| completed | `completed` (`done` when compact) | `✓` | `success` |
| failed | `failed` (`fail` when compact) | `✗` | `error` |
| dead | `stopped responding` | `✗` | `error` |
| aborted | `canceled` | `⊘` | `annotation` |

Live work may animate through `activityCue`; waits on the operator hold a static mark. Nothing animates under `PANCODE_REDUCE_MOTION=1`, screen-reader mode, `NO_COLOR` or the ASCII glyph set.

### 3.4 Width Degradation

No row exceeds the terminal width in visible cells at any width. The thresholds below are constants in the named modules.

| Surface | Rule |
| :--- | :--- |
| Launchpad | On first boot, the 11-row stacked wordmark sits beside the facts from 76 columns and 24 rows (wide letters from 100 columns), or the 5-row one-band wordmark sits above from 57 columns and 24 rows. On subsequent boots, Standard and Detailed show the one-band wordmark from 57 columns and 30 rows, and Compact uses only `◥▼◤`. Under 44 columns fact labels stack above their values; under 20 rows every tier drops to the Compact form. |
| Session header | One row with `◥▼◤`, `PanCode`, version, and an untrusted-config warning when present (which outlasts the name and version under pressure), followed by wrapped `Instructions` rows when project preloads exist. |
| Fleet & Loop band | Mounted in the footer stack at Standard and Detailed when terminal rows are at least 20 and no dock or overlay is open. |
| Context progress | Full-width rail in the footer stack when terminal rows are at least 20, shown while a compaction, init, refresh or reset runs and for 6 seconds after it ends. |
| Council card | Side-by-side columns while every column is at least 34 cells wide after 2-cell gutters, otherwise stacked. |
| Status line | One `raisedSurface` status bar plus Row 2 (`standard` and `detailed` when the deck is closed) and an alert row only when an alert is live. Under 44 columns, under 20 rows, or while an overlay owns the dock, only the status bar and urgent or error alerts render. Under 80 columns a cut alert keeps its `Alt+U more` key while dropping dismiss. |
| Deck drawer (`Alt+U`) | Three boxed islands (`Route`, `Work`, `Context`) from 80 columns (`Context & Spend` from 112 at Detailed), two islands from 60 columns, one stacked `Details` island from 44 columns; auto-folds under 44 columns, under 20 rows, or while `/fleet` or a modal overlay owns the dock. |
| Transcript | Prompt and prose rows wrap. Tables, code and diagrams are fitted to the width (see [5.1](#51-assistant-text-rendering)). Fullscreen reserves the last column for the scrollbar. |

Gutters stay 2 columns with hanging indents.

### 3.5 Pinned Islands and the Dynamic Transcript

The viewport has two kinds of content.

- **Pinned**: the dock below the transcript in [layout.ts](../../src/interactive/layout.ts) and [dashboard.ts](../../src/interactive/footer/dashboard.ts), from top to bottom: any active extension workspace band and the pending submissions / steering queue (`Steering Queue` island) above the composer, the composer itself, and the footer stack below it: live alert row, the transient Fleet & Loop band ([fleet-band.ts](../../src/interactive/footer/fleet-band.ts)), the context progress rail (when terminal rows are at least 20), the `Alt+U` boxed island deck drawer ([deck-drawer.ts](../../src/interactive/footer/deck-drawer.ts)), pinned decision history, the status bar and key/whisper row ([status-line.ts](../../src/interactive/footer/status-line.ts)), and any extension lifecycle hint. While runs or loops are live at `standard` and `detailed`, the transient Fleet & Loop band renders up to three per-worker rows sorted worst-first plus an overflow summary, folding to zero rows when idle, under 20 rows, or when `/fleet` or a modal overlay owns the dock. At `compact`, worker and loop counts stay on the two-row status ceiling. A one-second ticker reconciles the board and repaints elapsed times only while a run, context progress or an open task is live; idle, it stops, and the next run event or context change starts it again ([interactive-tickers.ts](../../src/interactive/interactive-tickers.ts)). Open task progress renders in the footer's Row 2 and the deck's `Work` island; the decision board stays a capturing docked surface (`/decisions`), because a decision needs the keyboard and an island may not hold it.
- **Dynamic**: everything in the transcript. Dispatch, council and worker state render as transcript blocks that update in place; the islands summarize them and never become a second history.

**Hydration.** The instant shell paints `createBootWelcome` with the settings already read, at the same geometry as the hydrated launchpad. A resumed session replays its turns through the same panel operations a live turn uses (`rehydrateChatPanelFromTurns` in `src/interactive/chat-renderer.ts`), including rebuilding resumed councils into their council cards from sealed reports ([worker-replay.ts](../../src/interactive/worker-replay.ts)), and the settled entries are pre-rendered in the other output styles while idle. In fullscreen, the first layout of a resumed transcript renders only the entries that cover the viewport and two screens past it, and the history above them joins in idle steps; it joins at once when the transcript changes or the viewport leaves the end. The replayed turns' spend receipts read the telemetry view in idle steps as well, newest first, and the next frame draws a visible receipt's changed rows. In the regular screen, a receipt above the viewport that a drawn run already covers is only pre-rendered in its idle step, and the receipts staged this way are committed together in one redraw when the backlog finishes. A new telemetry view, a layout, size or output-style change, a switch to fullscreen, a transcript change or a turn start commits them sooner. Pre-rendering in the other output styles waits until the receipt backlog has drained ([receipts.ts](../../src/interactive/chat-panel/receipts.ts)).

**Stream ticks.** The chat panel returns a frame as `ChatPanelRegions` ([chat-panel.ts](../../src/interactive/chat-panel.ts)): ordered `pieces` (runs of settled entries, a live entry's leading gap, a live turn's settled head, and its open rows), total `rows`, and an optional viewport `shift`. Reused pieces keep their array identity across stream ticks, so the regular-mode root and fullscreen's pooled document skip rewriting any piece already at the same row. A settled entry is a committed prompt, a non-live replay block, a finished worker, a retry row, or an assistant entry with no pending message and no running tool. A stream tick renders the live entry and reuses every cached one, so `ChatPanelRenderMetrics.entriesRendered` is 1 per tick while one entry streams. Inside that entry, a running turn's settled head also joins the freeze. The head is its segments up to its last finalized text, with every call before that text finished, and it is joined once. A tick then walks only the segments after the head (`segmentsRendered`), so a turn that streams thousands of messages copies only its live rows. A head segment that changes, through its text or a settled call's revision, drops the head and the head's part of the freeze. A live worker card is cached too: its own state changes drop its render, and while it has a running tool the render key also carries the panel's 100 ms clock tick, so only elapsed time re-renders it. An entry that changes after it settles, such as a retry row for the same attempt, drops its cached render and the freeze behind it.

**Prose reuse.** Inside an entry, each assistant text segment and each reasoning stretch keeps its wrapped rows for up to three layouts (width and fence mode, plus the preview budget for reasoning), keyed by its source text, whether it is finalized and the skin epoch. Another entry streaming or a running tool's clock therefore never re-wraps earlier prose. A worker card projects its answer preview and redaction incrementally over appended deltas, and caches each redacted display field by its source text ([worker-entry.ts](../../src/interactive/renderers/worker-entry.ts)).

**Streaming reasoning.** An open reasoning rail with a row budget keeps the reasoning up to its last certified line break wrapped once and holds only that part's last rows, so a delta redacts and wraps only the text after the break and its cost does not grow with the length of the reasoning ([chat-thinking-rail.ts](../../src/interactive/chat-thinking-rail.ts)). A break is certified only where no redaction pattern can cross it: not after a line whose last token leads into a value (a flag, a credential word, `:`, `=` or a quote) or a `curl` or `docker` line, and not before a token that holds `:`, `=` or a quote. The text on each side then redacts as the whole text would. The rail looks for a new break once at least 2,048 characters have accumulated past the last one.

**Streaming reply.** While an answer streams, a frame's work stays off the rows it did not change. Text segments change only by append or replace, and an append feeds the prose and redaction projections only the new text ([assistant-prose.ts](../../src/core/assistant-prose.ts), [redaction.ts](../../src/lib/secrets/redaction.ts)), so a frame neither flattens nor compares the whole reply. The gutter rows of unchanged leading rows are reused, and the suggestion and stray-mark checks follow the appended text instead of scanning the reply ([chat-panel.ts](../../src/interactive/chat-panel.ts), [chat-entry-rows.ts](../../src/interactive/chat-entry-rows.ts)). Markdown itself re-lexes only the open tail ([5.1](#51-assistant-text-rendering)). In the regular screen, the pi-tui patch runs the OSC 133 prompt-marker strip only on rows that start with the marker, where stock pi-tui runs it on every row of every frame ([patch notes](https://github.com/PanStudio/pancode/blob/main/patches/README.md)). The rendered rows are the same either way.

**Finished work.** A running turn's assistant entry keeps the rows of its finished calls, and a late result or an attached worker card drops them; a Compact fold re-renders only when it grows. An entry and each finished call in it keep their rows for up to three layouts, the three output styles at one width, so rendering the other styles ahead never evicts the rows on screen ([chat-entry-rows.ts](../../src/interactive/chat-entry-rows.ts)). A call's closed arguments are redacted once per arguments object and the projection is reused on every later frame, while arguments still streaming arrive as a new object on each delta ([redaction.ts](../../src/lib/secrets/redaction.ts)). An idle step renders a settled turn's calls ahead only until its deadline, and a turn with more calls than one step renders continues in the next step. A worker card compares the telemetry values it prints, so a batch that moved none of them keeps its rows and the run of settled rows around it. In fullscreen the root takes the whole viewport from a zero flex basis instead of measuring itself, so a frame renders the application, and the transcript beside a side rail, once and at one width ([terminal-lease.ts](../../src/interactive/terminal-lease.ts)). Fullscreen composes its document only when the header or transcript changes, and a streamed token writes the header and the changed row pieces into a pooled array that already holds the settled runs.

**Pacing.** While pacing is active, a delta landing on an empty queue is released at once, and only a burst's excess is spread out, over a window of at most 250 ms that follows the provider's cadence ([stream-pacer.ts](../../src/interactive/stream-pacer.ts)). Past 20 KiB of open reply, answer text is applied no more often than keeps its Markdown layout under 30 percent of the main thread, at most 2 seconds apart, so a keystroke's frame reuses the last layout. Every ordered boundary releases the held text first ([chat-renderer.ts](../../src/interactive/chat-renderer.ts)).

**Measuring.** `src/interactive/render-trace.ts` records frames, panel `entriesRendered`, `segmentsRendered` and `cacheHit`, a chat submit's phases from Enter to admission, bytes written per commit, and `rowsChanged`: the number of root rows that differ from the previous frame at the same index. Set `PANCODE_RENDER_TRACE` to a file path to arm the trace. `rowsChanged` is computed only while a trace file is armed and is an estimate of pi-tui's differential write, since a viewport move, a resize or an overlay can make pi-tui repaint more rows. `scripts/evals/bench-tui.ts` drives provider-free render workloads and does not include terminal painting. Tests never assert wall-clock time.

### 3.6 Screen Modes

`interface.mode` selects the renderer: `regular` (default) preserves terminal scrollback and appends the dock after the transcript, and `fullscreen` uses the alternate screen with a scrolling transcript view above a pinned dock. In fullscreen the transcript view follows the end until the operator scrolls, `interface.fullscreenScrollbar` (`hidden`, `auto` default, `always`) controls the scrollbar, and a submission returns the view to the live edge. The scrollbar column is reserved whenever a scrollbar can appear, so it never reflows rows. When the viewport changes height, the next frame recomputes short transcripts’ padding to keep the launchpad centered or the last turn just above the composer. Scrolling away from the live edge adds a clickable `↓ latest` marker to the upper composer rail ([pancode-editor.ts](../../src/interactive/pancode-editor.ts)). The transcript keeps every row. Crossing the live edge refreshes the composer in that scroll frame. Scrolling within history can reuse the dock. Menus use free space on the title rail and decision islands use free space after the keys on their lower rail. A width change re-wraps the rows above a scrolled-up reader, so the view's top moves by the same share of the content height and the reader stays near their place; a view that follows the end keeps following, and a height-only change keeps its row ([layout.ts](../../src/interactive/layout.ts)). Paging, search and mouse scrolling exist only in fullscreen; regular mode relies on the terminal's own scrollback and Find. Search matches and the search box's buttons take the theme's colors (`transcriptSearchTheme` in [components.ts](../../src/interactive/theme/components.ts)).

### 3.7 Overlay Input and the Mouse Wheel

One application input gate registers on the TUI before any other listener ([application-input-tui.ts](../../src/engine/application-input-tui.ts)), so PanCode's policy sees every key before `pi-tui`'s viewport shortcuts and the focused widget. Key-release events are dropped there, and bracketed paste reaches the policy as literal data.

In fullscreen with any overlay visible, the mouse wheel scrolls the transcript and never moves list choices. `pi-tui` would offer the wheel to the overlay under the pointer, where its select and settings lists turn it into selection moves; the gate instead scrolls the transcript and consumes the event. The step follows the wheel's speed, as it does with no overlay open: one row for an isolated notch and up to six rows per report on a fast spin, and five times that with Alt. A local macOS terminal already accelerates the wheel, so each report moves one row there. A selection is dropped when the transcript scrolls under an overlay, because its cells would then show other text. Choices move only on keys.

Pointer and focus reports are not keys ([terminal-reports.ts](../../src/interactive/terminal-reports.ts)). Fullscreen turns on mouse tracking and focus reporting, and the router classifies those reports before any key handling: they never disarm the `Ctrl+C` exit, close the key card or the action menu, or reach a focused overlay. With no overlay open, and while transcript search is focused, a pointer report goes on to `pi-tui`'s viewport, which drives selection and the search box's buttons. While a modal overlay owns the keyboard, the pointer gate lets a left press on the visible `↓ latest` marker through to the editor. The modal body receives only text selection (`selectPastOverlay`), so a drag selects and copies without moving or confirming a choice. Inside tmux, zellij, screen and Herdr, fullscreen asks only for button-motion tracking (DECSET 1002, not 1003), so a pointer moving with no button held sends no reports.

Ctrl+Z suspends PanCode from every modal owner: the suspend action is checked before transcript search, the side question, the context view, a permission card or the dispatch board can consume the key ([application-controller.ts](../../src/interactive/application-controller.ts)).

In fullscreen, a mouse selection in the transcript copies the text as it was written, not the painted rows ([selection-text.ts](../../src/engine/selection-text.ts)). The chat panel prefixes each prose, code, prompt and action row with a zero-width copy mark that says whether the row starts a line or continues the row above and how many decoration cells follow. The renderer strips the marks before a row is painted or diffed, and rebuilds the copied text from them through the patched `selectionText` hook. A wrapped paragraph, list item or prompt line copies as one line; a wrapped code line copies as its source line without the block indent or the `↪` wrap mark; and the turn glyph, the 2-cell gutter, the prompt bar and an action row's glyph are left out. Table rows copy as drawn, without the gutter, and a tab copies as the three spaces Markdown expands it to. Where a wrap sits beside a Chinese, Japanese or Korean letter, the mark is read from the source text, so no space is added at the wrap and a space between Korean words is kept; Korean wrapped within a few characters of bold or code markup can still gain a space inside a word. The same holds for a transcript selection beside the search box, the key card or a modal card, while a press that lands on an overlay's own cells selects screen rows. A selection is dropped on the first frame at a new width, because every row re-wraps; a height-only change keeps it. Regular mode and `/export` carry no marks, and the terminal owns selection there.

The copy goes through the system clipboard and the flash reports the outcome ([clipboard.ts](../../src/engine/clipboard.ts)). `pi-tui`'s own copy writes only an OSC 52 sequence and says `Copied!`, which many terminals ignore. PanCode tries tools whose exit status confirms delivery: `pi-tui`'s native clipboard on macOS and Windows, `clip.exe` (single-line ASCII only) and `powershell.exe` on Windows and WSL, `pbcopy` on macOS, and `wl-copy`, `xclip` or `xsel` on Linux when a Wayland or X display is set. Over SSH only a forwarded X11 display is tried, because a local tool would fill the remote machine's clipboard; without one, OSC 52 is the only path and the flash reads `Sent to terminal clipboard (OSC 52)`. When no tool confirms, the OSC 52 sequence still goes out as a last resort and the flash reads `Copy unconfirmed: <reasons>; OSC 52 sent`. A copy a tool confirmed sends no OSC 52 unless the operator opts in with `PANCODE_CLIPBOARD_OSC52=1`, for remote multiplexers and IDE daemons that drop the SSH markers; with it set, a confirmed copy also writes the OSC 52 sequence, and an unconfirmed one flashes `Sent to terminal clipboard (OSC 52)`. A newer selection supersedes a slower older copy instead of racing it, and a flash repeated while the same message still shows renews that one row's timer instead of stacking a second row.

A native `ask_user` interview holds a terminal-selection lease (`useTerminalSelection` in [instrumented-tui.ts](../../src/engine/instrumented-tui.ts)) for as long as it is open. The lease turns off mouse tracking (DECSET 1000, 1002, 1003 and 1006) so the terminal can select text on the stable interview screen, and it turns off alternate-scroll mode 1007. On the alternate screen without mouse tracking, mode 1007 makes a terminal send the wheel as arrow keys that arrive identical to real ones and would move the interview's choice. When the last lease releases, tracking comes back (1003 is skipped under tmux, zellij, screen and Herdr) together with 1007, the common terminal default.

---

## 4. Screen Surfaces & State Choreography

The visual hierarchy coordinates four primary screen surfaces: Header, Transcript, Composer, and Footer.

### 4.1 Welcome Launchpad & Session Header

The header operates in two distinct modes:
- **Launchpad (before the first prompt)**: On the first boot in a project, the 11-row stacked wordmark sits beside the facts from 76 columns and 24 rows (wide letters from 100 columns), or the 5-row one-band wordmark sits above from 57 columns and 24 rows. On subsequent boots, Standard and Detailed show the 5-row one-band wordmark above the facts from 57 columns and 30 rows, and Compact uses the `◥▼◤` mark alone. On a terminal that draws Kitty graphics, such as PanTerm, the launchpad shows the Panos mark as a four-row image centred over the one-band wordmark or the `PanCode` row, in place of the `◥▼◤` mark; the stacked first-boot wordmark is unchanged ([mark-image.ts](../../src/interactive/theme/mark-image.ts)). Under 20 rows every tier drops to the Compact form, and under 44 columns fact labels stack above their values. Compact shows the identity row, any blockers (`/config connects a model`, `/config repairs the route`, or untrusted project configuration), and a tagline. Standard adds `project` (when the project root differs from cwd), `awareness` (`/context init`, `/context refresh`, `/context`, or `up to date` with preloaded instruction files), `usage` when connected subscription quota is available, and `last here` (the latest earlier session and `/resume`). Detailed adds `health` (route health verdict) and `sandbox` (OS sandbox verdict). Welcome-only reads happen off the render path. The ASCII glyph set (`PANCODE_ASCII=1`, `TERM=dumb` or `TERM=unknown`) and screen-reader mode (`PANCODE_SCREEN_READER=1`) render the one-row identity header instead ([welcome-dashboard.ts](../../src/interactive/welcome-dashboard.ts)).
- **Session Header (after prompt admission)**: One live line with `◥▼◤`, `PanCode`, version, and an untrusted project-configuration warning when present, followed by wrapped `Instructions` rows when project preload files are active. Route, autonomy, workspace and context stay in the footer status bar and deck. `/new` restores the tier-appropriate launchpad.

### 4.2 Composer (PancodeEditor)

The input surface (`PancodeEditor`) frames the operator's prompt:
- **Rails**: Framed by the top and bottom rails of [1.3](#13-composer-rails). The empty composer reads `Ask Panos…`. At compact output it adds `? keys · / commands` until the operator presses `?`, for at most three sessions. Its prompt changes while a parked call, a preparing turn or a compaction owns the composer (see [4.4](#44-turn-phases-and-composer-placeholders)).
- **Steering Affordance**: Messages queued for a live run show in a `Steering Queue` island above the composer, which previews at most three of them and leads its key row with `+N more` when more wait, with its action hints: the queue key to review them (`a` in the navigator restores all to the composer) and the send-now key ([follow-up-queue-panel.ts](../../src/interactive/follow-up-queue-panel.ts)).
- **New lines**: `Shift+Enter`, `Ctrl+J` and `Alt+Enter` insert a newline. `Alt+Enter` is bound explicitly so it also works under the kitty keyboard protocol, which reports it as its own key ([keybindings.ts](../../src/domains/config/keybindings.ts)).
- **Slow attachments**: While a submitted `@file` PDF is being read, the footer shows `reading <path> · Esc cancels and keeps your message`. `Esc` or `Ctrl+C` aborts the read, sends nothing, prints no error and returns the line to the editor; a chat line enters history only after its expansion finishes.
- **Dictation (`Ctrl+Space`)**: Tap `Ctrl+Space` to start and again to stop, or hold while speaking ([dictation.ts](../../src/interactive/dictation.ts)). `transcribe.cpp` installs on first use as a per-user npm component with a pinned English streaming model and the platform's audio recorder, so nothing loads at boot. The microphone line rides the footer's urgent slot, and the resulting transcript lands in the draft for review without auto-sending.

### 4.3 Progressively Disclosed Footer

The bottom status line ([status-line.ts](../../src/interactive/footer/status-line.ts)) anchors a `raisedSurface` status bar at the bottom of the screen, adding a key/whisper row in Standard and Detailed when the deck is closed and a dedicated alert row above it only when a live alert exists:
- **Status Bar (Row 1, or Row 2 when Compact is busy)**: The left side shows the `◥▼◤` mark, effective autonomy (`default` drops under 96 columns; `YOLO` and non-default autonomy never drop), working directory, Git branch with `*` when dirty, and the live phase or idle readiness (`✓ ready`, route blockers, background calls, or live run counts). The right side shows context occupancy (`ctx █▌──── N%`, stepping down to `ctx N%` or `N%`), thinking effort when idle, and the active model (with `<connection> · ` from 112 columns outside Compact, plus `[session]` in `accent` whenever a session-scoped route override is active). Under 44 columns, under 20 rows, or while a modal surface owns the dock, only the status bar and urgent or error alerts render.
- **Key / Whisper Row (Row 2, Standard and Detailed when the deck is closed)**: Keeps `Alt+U details` anchored on the right edge. The left side shows setting feedback, a one-time contextual moment, busy controls (`Enter steers · Esc cancels`), draft key hints ([key-hints.ts](../../src/interactive/footer/key-hints.ts)), last-turn/throughput/task facts once `?` and `/` are learned, or `? keys · / commands` before then. The right prefix fits workspace leave hints, scheduled loops, live extension facts, or an idle whisper cue. Compact stays within two rows: when busy, Row 1 carries the live phase, `Esc cancels`, active workers and loops above the status bar; when idle, setting feedback renders below the status bar.
- **Alert Row**: A single row above the status bar for the highest-priority live alert: an armed quit (`Ctrl+C again to quit`) or leader key, error notice, ending YOLO window, critical weekly quota, silence note, warning notice, or (outside Compact) info notice. A multi-line or cut alert keeps `Alt+U more` (`Alt+U +<n> more` when others wait) even under 80 columns, including when reserving the dismiss hint would cut the message. From 80 columns, dismissable notices add `<dismissKey> dismiss` if it fits alongside any needed `more` hint.

`Alt+U` toggles the [deck drawer](../../src/interactive/footer/deck-drawer.ts). It opens by default at Detailed (except on the launchpad), starts closed at Compact and Standard, and folds under 44 columns, under 20 rows, or while a modal overlay owns the dock. The header pairs an activity title with active work only. An idle header uses the version. Rows align on a shared label column. Below 68 inner cells, `ALERT`, `AGENT`, `SETUP` and `TURN` replace `NEEDS YOU`, `BG AGENT`, `STANDING` and `LAST TURN`. `BUDGET` and `SESSION` stay whole. Setup includes the board, memory, handbook and extensions. Session tool counts and last-turn metrics have separate rows when space permits. Machine counters live on the Health tab of `/usage` (`machineBlock` in [pages.ts](../../src/interactive/footer/pages.ts)) and are sampled only while that tab is visible. Worker counts in the footer include running, queued, cancelling, retrying and stale runs.

### 4.4 Turn Phases and Composer Placeholders

The live phase is rendered by `renderPhaseSegment` in [status-line.ts](../../src/interactive/footer/status-line.ts) on the status bar, the Compact busy row, and the deck's `Work` island.

| Phase | Status wording |
| :--- | :--- |
| Preparing a consumed prompt | `preparing` |
| Waiting for the model | `waiting for model` (`waiting` under 96 columns) |
| Thinking | `thinking` |
| Writing | `writing`, or `preparing tool` while a tool call forms |
| Tool running | `<tool> \`<subject>\`` (dropping `bash ` under 104 columns), `running <tool>` (`<tool>` under 96 columns), `checking permission` while the safety judge reviews, `needs input` (`input` under 80 columns) for `ask_user`, or `waiting for <N> worker(s)` for `dispatch` |
| Dispatch in flight | `waiting for <N> worker(s)` (`<N> worker(s)` under 112 columns) |
| Approval required | `needs approval` (`approval` under 96 columns), with `‖ needs approval` on the composer's top rail |
| Retrying | `retrying (<attempt>/<max>)` or `retrying (<ordinal> wait)` (`retry …` under 80 columns) |
| Compacting | `summarizing`, `saving`, or `compacting context` (`compacting` under 96 columns) |
| Cancelling | `canceling` |
| No output | `no output` (`quiet` under 80 columns) |
| Idle or ended | `✓ ready`, `✗ last turn failed` (`failed` under 96 columns), `! no answer`, `! route unavailable`, or `✗ cannot reach <connection>` |

While the composer is empty its placeholder follows the mode ([pancode-editor-model.ts](../../src/interactive/pancode-editor-model.ts)): `Ask Panos…` when idle, `A parked call is waiting for your decision` in `CONFIRM`, `PanCode has your prompt` in `PREPARING` (leaving the word `preparing` to the status line), and `PanCode is compacting the session context` in `COMPACTING`.

### 4.5 Exit Summary

A clean interactive exit prints a branded session summary in the island frame when `interface.exitSummary` is `on` (the default); `off` prints only the command that resumes the session. Output detail caps the summary at 5 rows in compact, 12 in standard and 24 in detailed, never taller than the terminal allows. A settings file that holds `auto`, `brief`, `standard`, `report` or `full` is refused. In regular mode the last frame stays in scrollback, so the exit frame drops the dock, the composer with its rails and the footer included, and the summary follows the transcript ([layout.ts](../../src/interactive/layout.ts)). Contents, timing and suppression are in [Exit summary](../guide/commands-and-modes.md#exit-summary).

---

## 5. Transcript & Gutter Grammar

Every transcript row follows a rigid 2-column gutter format:
```text
<gutter:2> <content>
```
- **Prose Head**: `■ ` followed by text in standard color.
- **Prose Continuation**: `  ` indented 2 spaces.
- **Tool Action Row**: Class glyph (`▸`, `§`, `±`, `$`, `↗`, `?`, `i`, `⇢`) + verb + scalar target + outcome (`✓ · 12ms`). A batch `read` names how many files it read (`read 3 files`, [presentation.ts](../../src/tools/presentation.ts)). A command that succeeded with no output states `no output` and points at no fuller-output file ([tool-facts.ts](../../src/interactive/renderers/tool-facts.ts)). A failed command that states a nonzero exit ends on `✗` alone (`exit 1 ✗`) rather than repeating `failed` ([tool-subline.ts](../../src/interactive/renderers/tool-subline.ts)).
- **Operator Grant**: A call that ran because the operator allowed it at a permission card keeps a rail row under its action row, `? allowed by you · safety-net rail <rule>` or `· autonomy level <level>`, with `?` in `warning`. Compact never folds such a call into its neighbors. The row is live only, because the approval facts never reach the session ledger.
- **YOLO Receipt**: A risky call that actually started under `yolo` keeps `YOLO auto-approved · no prompt` under its action row, and a chain keeps it above its step rows. Compact never folds it away. A local read, a call at `default`, a one-shot grant and a call refused before it started carry none. Unlike an operator grant, the mark is stored with the call, so it returns on replay and on resume after switching to `default`, and calls inside delegated runs and chains keep it.
- **Edit Preview**: An `edit` call shows its diff as soon as its arguments close, before it runs, in Standard and Detailed, folding unchanged lines between its changes. Compact keeps the row alone. Long-running write, edit and command output streams in the fixed-height live windows of the output-style table.
- **Structured Diffs**: File mutations (`edit`, `write`, `configure_pancode`) emit a versioned `DiffDocument` ([diff-model.ts](../../src/core/views/diff-model.ts)) classified as `code`, `prose`, `structured`, `table`, `binary`, `empty`, or `text`. `projectDiff` ([diff-presentation.ts](../../src/core/views/diff-presentation.ts)) projects each document into a `DiffViewModel` for the active output style (`compact` one or two lines of summary, `standard` bounded context around changes, `detailed` expanded rows and full provenance), shared across the terminal renderer ([diff.ts](../../src/interactive/renderers/diff.ts)), session history and export, and the desktop GUI.
- **Tool Images**: On a terminal that speaks the Kitty or iTerm2 graphics protocol, a settled tool card in Standard and Detailed draws its result's images under the body: the image blocks the model saw or, on a text-only route, the screenshot files the tool named (at most 4 per card, each at most 18 rows by 100 columns; a screenshot file over 8 MiB is skipped). Compact keeps its one row, an export writes no image escapes, and other terminals keep the path and `[image ...]` lines. VS Code's terminal draws iTerm2 images only with `terminal.integrated.enableImages` and its WebGL renderer, which it reports through the sixel parameter of its reply to the startup device-attributes query; PanCode then draws iTerm2 images there (`applyTerminalImagePolicy`, [interactive-shell.ts](../../src/interactive/interactive-shell.ts)), and otherwise an image-bearing card in VS Code adds one line, `Images off in VS Code; enable terminal.integrated.enableImages (WebGL)`.
- **Worker Rows**: The origin mark (`◆` model, `◇` operator) heads the worker block; a tool call inside it shows `▹` ([worker-entry.ts](../../src/interactive/renderers/worker-entry.ts)).
- **Turn Settlement**: The final outcome closes the block with its mark in the gutter. Every tier closes the receipt with the turn's local end time, with the date when the turn ended on another day; a replayed or resumed session shows each turn's recorded end time. Compact and Standard reserve the clock before adding optional facts. A tight row shortens `waiting on you` to `wait`. If the required facts still overflow, they wrap between facts with a hanging indent. Compact normally ends with one dim row of the outcome glyph, outcome word, duration and end time (`✓ Done · 900ms · 18:42`, [chat-turn-receipt.ts](../../src/interactive/chat-turn-receipt.ts)). Standard prints the outcome and duration, then, as the width allows, the call, retry and move counts, a coverage note, tokens and the cached amount (`✓ Done · 1m4s · 3 calls · 18:42`). Token amounts and their cache breakdown appear together or drop as a group without a placeholder. A turn that ends while workers it or the operator started still run is not Done: it closes with the dispatch mark as `⇲ Turn ended · 2 workers running · 14s · 18:42`, and the workers' own cards report when they settle. A turn whose last reply the repetition guard stopped reads `Generation stopped`, not `Canceled`, in the footer, the receipt and replay; an operator cancel renders as `Canceled`. When the host's completion seal lowers a live turn's declared `done` to `partly_done` or `not_done`, the receipt follows the seal (`Partly done` or `Not done`, [run-settle.ts](../../src/interactive/chat-panel/run-settle.ts)). Detailed adds the call count when more than one, input (`new in` beside a cache read, else `in`) and output tokens, cache read and write, reasoning (`≈` when estimated), cost, why a cold cache was expected, how many calls reported no usage, and the end time (`✓ Done · 14s · 3 calls · in 100k · out 380 · 18:42`).
- **Context Progress**: Known stage counts fill the bar; unknown work advances an unfilled marker monotonically within the stage without claiming a percentage. Helper timing stays live, showing elapsed seconds, the limit and the run id.

### 5.1 Assistant Text Rendering

Assistant text renders through stock pi-tui `Markdown` ([chat-markdown.ts](../../src/interactive/chat-markdown.ts)): one component per finished text segment, and while a segment streams, a settled head of whole blocks rendered once per width plus the open tail, which is all a delta lexes again. A turn is a sequence of text and tool segments in event order, so a reply interleaved with tool calls has several segments. The head grows only at cuts [markdown-blocks.ts](../../src/interactive/renderers/markdown-blocks.ts) proves render the same apart as within the whole: after a blank-line run, or between two blocks with no blank line where a heading, fence or rule closes the block above (the head then adds the spacing row `pi-tui` draws there), whose next line is complete, with no reference definition in the text, no display-math block or inline-math fence open across it, and no `$$` or `\[` line above it that `pi-tui` still reads as text, since a closing line arriving later makes one math block from there on. A tail that is one top-level fence still open draws its complete lines once per width and style, each inked from the lexer state the lines above leave, so a delta draws only the line still open. A piece never ends on a line `pi-tui` would trim there as a closing fence still being typed, such as a template literal's lone backtick, and a fence that a carriage return, a closing line marked reads (extra marker characters, a tab indent) or inline math set differently in a piece could change renders whole. Markdown renders each top-level block independently and caches by text and width, which keeps the rows above the open block byte-stable while text arrives and lets a finished answer restyle at most the block that was still open. PanCode adds no second renderer or post-processor; the changes reach Markdown through its theme and transform hooks.

- **Code fences**: Ink comes through the theme's `highlightCode` hook, keyed on the first word of the info string, which is the only part used (`ts title="a.ts"` is read as `ts`). The chat panel draws no fence rows for a top-level block: the block opens with its language word as a quiet label, `code` in the live transcript when the fence names none, and its closing fence draws nothing. A code line longer than the row wraps under the block's indent behind a `↪` mark in the live transcript.
- **Tables**: A pipe table is kept for `pi-tui` to draw while the width allows 15 cells per column plus one. Narrower than that, it becomes one block per row of `header: value` lines separated by rules.
- **Math**: `renderLatex` is on.
- **Mermaid**: A top-level fence whose language word is `mermaid` is drawn as a diagram with box-drawing rows ([mermaid.ts](../../src/interactive/renderers/mermaid.ts)). A flowchart or graph declared `LR` that is wider than the terminal is retried as `TD`. The fence falls back to its source only when the diagram cannot be drawn, is still wider than the terminal after the retry, or is taller than 120 rows. Once the fence is closed, the source is followed by `Mermaid diagram shown as source: it <reason>.`, with the reason stated as `could not be drawn`, `is N columns wide and the terminal fits M`, or `is N rows tall, over the 120-row limit`. A fence still streaming shows no note. Fences nested in lists or quotes are not drawn as diagrams.
- **Reasoning**: Supplied reasoning is a separate italic excerpt rail. Inline emphasis markers are dropped from it and its length follows the output style.

PanCode cannot inspect how its replies render on the operator's screen. The surface lays out the generated text using the terminal width and the settings above; the drawn rows are not returned to the model. A report of an incorrect display therefore describes rendering that the model cannot inspect. Guidance for this limitation, including keeping diagrams top-to-bottom with short labels, is in the attended-only `identity.pancode-attended` fragment, so headless runs and workers do not receive it.

### 5.2 Cards

A card is the block the TUI draws about one piece of work: a tool call, an approval, a question, a diff or a notice. Inline cards share one geometry from [card.ts](../../src/interactive/card.ts):

```text
$ ran `npm test` · exit 1 ✗ · 4.1s       head: hanging wrap, status tail never split
  │ not ok 3 - retries once               body: rail, budgeted by output style
  │ … 12 earlier lines · /views            what was cut, and where to read it
```

- **Head**: Wraps with a hanging indent in the content column. The status tail (glyph, duration) joins the last row when it fits and otherwise takes a row of its own, whole (`cardHead`).
- **Body**: Rows sit behind a `│` rail in `gutter`, or in `error` on a failed card so the whole block reads as the failure (`cardRail`, `cardRows`).
- **Callouts**: A framed notice is indented by the gutter and stops growing at 88 columns. Docked approval and question cards follow the same limit, so their sentences do not stretch across a wide dock; the approval's inspection keeps the dock's full width, because the column a character sits in is what it shows.
- **Foreground cards**: Approval and question cards wait on the operator. They show every decision input at every output style: the target, the reason, the effect, the mutation, the safety judge's advisory, the timer and the choices. Output style budgets apply to background cards only.
- **Interview details**: On a short card, the decision tier stays above the question. Expanded explanations scroll with the question so the focused answer stays visible as the operator moves or pages.
- **Nothing twice**: While an approval card is docked, its call's transcript row keeps only its head (`‖ awaiting approval`). The reason and target return to the row if the card leaves unanswered or cannot mount. A single waiting `ask_user` question leaves the question text to its docked card (`‖ waiting for you`), and a single question has no `Question 1 of 1` row. A shell row names the model that asked for it only when the turn had more than one model, because `Reply from` already names it. A succeeded command that printed nothing shows `no output` with no body and no offload pointer, and a failed command that printed nothing shows `exit N ✗` with no body and no size.
- **Inspection**: `/views` and the inspect toggle show a card in full without changing the output style.

---

## 6. Overlays & Inspection

- Lists with explicit search show `[/] search` to focus the text field. In `/hub`, `[f] kind` cycles the package kind or component in both Browse and Installed.
- **First run and `/tour`** open a walkthrough over the conversation. `←` or Backspace goes back, `→` or Enter advances and Esc skips. On the last step Enter sends the displayed prompt to Panos. Narrow steps shorten navigation labels and show the prompt above the button when it cannot fit inside. On short screens the tour can cover the composer to keep the controls visible. The approvals step points to `/settings safety` for autonomy. ASCII and screen-reader users get a text overview from `/tour` ([onboarding-tour.ts](../../src/interactive/onboarding-tour.ts)).
- **`/settings`**: The settings center is one docked surface over `SETTINGS_AREAS` in [settings-areas.ts](../../src/core/settings-areas.ts): Everyday settings, Models, Chat and display, Workers, Context and memory, Safety and limits, Workspace, Advanced. Control names and explanations come from the shared core catalog; live profile and host entries and guided actions stay beside their owning controls. The Connections group in Models offers **Add a connection**, **Connect by URL** and an Edit action for URL, runtime and default model; the docked connection wizard drives them through `src/cli/configure-host.ts`, loaded only when setup starts. Save writes global connection settings; Esc goes back, and Ctrl+C cancels setup without quitting PanCode. Browser sign-in stores credentials immediately. Existing explicit routing defaults remain in place; per-role route editing lives in `/routes`. The [settings walkthrough](../guide/configuration-and-connections.md) explains navigation and the TUI's save scopes.
- **`/routes`**: Docked route table built on `RouteRow` ([route-rows.ts](../../src/core/route-rows.ts), [routes.ts](../../src/interactive/overlays/routes.ts)). Lists `main`, every side role, and dispatched agents grouped by latency class (`agents.fast`, `agents.balanced`, `agents.deep`), showing each row's active target, origin scope, fallbacks, fleet hosts, ordering mode (`listed` or `measured`), and live residency or health state (`resident`, `cold`, `cooling`, `quota`, `unavailable`). Supports inspecting measured ordering reasons (`why`), switching route sets (`use`), clearing a key at a specific scope, and applying the computed default route plan (`plan`, writing `main` only when unrouted).
- **`/model`**: Docked model picker showing each route's residency, capabilities, auth and health, stating `health unknown` for an unprobed route ([model-selector-detail.ts](../../src/interactive/overlays/model-selector-detail.ts)), followed by the 4-scope save card ([model-scope.ts](../../src/interactive/overlays/model-scope.ts): This session, This thread, This project, and All projects). Empty list and board states offer only keys that do something.
- **`/config`**: An alias for `/settings models`, as `/login` is. It opens the settings center on Models with the connections first, works during a turn and never leaves the TUI. The full-screen wizard is `pancode configure` in a terminal.
- **`/views transcript`**: Inspect retained transcript entries and tool results through the artifact providers.
- **`/usage`**: 6 tabs (Activity, Accounts, Session, Models, Workers, Health) with consumption vs budget percentages. Activity opens first. In Detailed, and in Standard once the workspace has a session, it leads with a Monday-first workspace session heatmap of up to 182 days (fewer weeks on small terminals); Activity also shows working-tree changes loaded asynchronously, session consumption and the first reported plan window. Session also counts verified outcomes and the tokens and cost per outcome, the figures the exit summary's `Session verified` row prints ([usage-words.ts](../../src/interactive/usage-words.ts)). Every tab scrolls within the dock.
- **`/tasks`**: Session task board showing goals and subgoals, status, blockers, evidence and linked worker runs; the project operator inbox remains a separate store ([task-board.ts](../../src/domains/session/task-board.ts)).
- **`/doctor`**: In-session diagnostic reports with severity-ordered findings.
- **Key card**: On an empty composer, `?` opens a docked key card, `↓` opens Agents, `→` opens Tasks, and `←` expands or collapses the side rail where one is mounted. The card is not modal, and the next key dismisses it and is consumed. With a draft, these keys keep their editing meaning. `Ctrl+G e` focuses the thread header ([thread-header.ts](../../src/interactive/thread-header.ts)), where `←`/`→` move across state, goal, config chip, folder chips, attach, and sessions, `Enter` invokes the focused item, and `Esc` returns focus to the composer.
- **Side rail `Agents` section**: Under the fleet list in the rail's `THREADS` view, [sidebar-agents.ts](../../src/interactive/sidebar-agents.ts) shows the creation tree (`treeOrder`) from the mail host's listing: this session's creator, direct children, and live dispatched workers, followed by dimmed see-only rows for other live sessions on this machine (surfacing orphans). Other sessions' heartbeat states render as `!` (waiting on operator), `○ idle`, `◐` (working), or ended. Right-clicking a row opens its popup (Message, Focus tab, Open tab, Close), wired to PanTerm through the terminal host; host-side operator messages cross hops while model sends follow one-hop rules.

### 6.1 PanTerm 0.5.32-10 Integration

PanTerm (`apps/panterm/`, version `0.5.32-10`) is PanCode's bundled terminal window, built as 13 patches (`0001-identity.patch` through `0016-wheel-under-pointer.patch`) over Rio `v0.5.32`. Each PanCode build runs only the exact PanTerm version it ships (`readPantermVersion()` in [package-root.ts](../../src/core/package-root.ts)), and its configuration (`config.toml` and generated light/dark themes) is written by `pantermConfigFiles` in [config.ts](../../src/lib/panterm/config.ts).

The [window configuration](../../src/lib/panterm/config.ts) sets both window and panel margins to zero so opening a tab preserves the terminal grid. Split panes keep a four-pixel gap between neighbors.

- **Control channel v2** ([control.ts](../../src/lib/panterm/control.ts), [control-types.ts](../../src/lib/panterm/control-types.ts)): Little-endian `u32`-length-prefixed, NUL-delimited UTF-8 frames up to 1 MiB over the socket or pipe named in `PANTERM_CONTROL`. On Linux and macOS the socket binds at `<runtime dir>/pancode/control-<hash>.sock` inside a private user-owned runtime directory with no group or other access (`$XDG_RUNTIME_DIR`, or the macOS per-user temp directory), refusing an unsafe pre-existing `pancode` directory and falling back to `<config-dir>/control.sock` when no private runtime directory exists or the hashed path exceeds the Unix socket path limit; `panterm [--config-dir <dir>] --control` shares the same resolver. Panes inherit `PANTERM_TAB`, `PANTERM_PANE`, and `PANTERM_CONTROL`. Surface records carry nine fields (`kind, id, tab, focused, title, cwd, pid, exit, tag`). Verbs are `list`, `open-tab`, `open-pane`, `close`, `focus` (keeping hidden or tray windows hidden), `title`, `resize`, `send`, and the streaming `events` subscription (`opened`, `closed`, `exited`, `focus`, `title`). Under WSL, PanCode reuses one `panterm.exe --control-relay` process over stdio with sequence-prefixed frames to reach the Windows named pipe.
- **Patch 0010, 0015 and 0016 behavior**: Patch `0010-control.patch` adds explicit per-launch environment maps on `open-tab` and `open-pane` (rejecting `PANTERM_*` and `WSLENV`, forwarding names through `WSLENV` on Windows), reports each pane's current folder via OSC 7 (falling back to Unix foreground cwd or launch folder), which interactive PanCode also emits so the rail matches tabs even where PanTerm lists no pid, renders stale split panes' titles before `list` and `title` events read them so unfocused split panes report their current title, names native control-channel errors `"The PanCode window ..."`, and binds the Unix control socket at the hashed runtime-dir path. Patch `0015-macos-menu.patch` replaces synthesized-key `Event::HookEvent` menu handling on macOS with direct `Event::MenuAction` dispatch and drops menu key equivalents from Hide, Hide Others, Quit, Split Right and Split Down so `Cmd+H`, `Cmd+Option+H`, `Cmd+Q`, `Cmd+D` and `Cmd+Shift+D` pass through to PanCode while every menu item stays clickable. Patch `0016-wheel-under-pointer.patch` routes vertical and horizontal mouse wheel and trackpad scrolling to the split pane under the pointer without moving selection or keyboard focus, using that pane's own cell coordinates and modes and scoping leftover sub-cell scroll distance per pane while keeping pointer-over-divider, margin, tab bar, outside-window, and drag selections on the selected pane.
- **Linux X11 runtime requirements**: Running PanTerm under X11 requires `libxkbcommon-x11.so.0` and `libxcb-xkb.so.1` alongside `libxkbcommon.so.0`.

---

## 7. Source Implementation Map

| Subsystem | Source Location | Key Exports |
| :--- | :--- | :--- |
| Theme & Tokens | [tokens.ts](../../src/interactive/theme/tokens.ts) | `PancodeToken`, `createPancodeTheme`, `withThemeContext` |
| Glyph Constants | [core/glyphs.ts](../../src/core/glyphs.ts), [theme/glyphs.ts](../../src/interactive/theme/glyphs.ts) | `GLYPH`, `UNICODE_GLYPH`, `MARKER`; `spinnerFrame`, `activityCue` |
| Frames and rules | [rules.ts](../../src/interactive/theme/rules.ts) | `frame`, `innerDivider`, `rule`, `boxIsland` |
| Output style budgets | [transcript-detail.ts](../../src/interactive/transcript-detail.ts) | `transcriptDetail` |
| Cards | [card.ts](../../src/interactive/card.ts) | `cardHead`, `cardRail`, `cardRows` |
| Layout | [layout.ts](../../src/interactive/layout.ts) | `buildLayout` |
| Dock | [dock.ts](../../src/interactive/dock.ts) | `dockMount`, `DOCK_BODY_ROWS_MAX` |
| Welcome Dashboard | [welcome-dashboard.ts](../../src/interactive/welcome-dashboard.ts) | `buildWelcomeDashboardLines`, `createBootWelcome` |
| Composer | [pancode-editor.ts](../../src/interactive/pancode-editor.ts) | `PancodeEditor` |
| Footer | [dashboard.ts](../../src/interactive/footer/dashboard.ts), [status-line.ts](../../src/interactive/footer/status-line.ts), [deck-drawer.ts](../../src/interactive/footer/deck-drawer.ts) | `buildFooterDashboard`, `renderStatusLineParts`, `renderDeckDrawer` |
| Session transcript | [session-transcript.ts](../../src/interactive/session-transcript.ts) | `createSessionTranscript` |
| Assistant text | [chat-panel.ts](../../src/interactive/chat-panel.ts) | `createChatPanel` |
| Mermaid | [mermaid.ts](../../src/interactive/renderers/mermaid.ts) | `createMermaidMarkdownTransform` |
| Permission overlay | [permission-overlay.ts](../../src/interactive/permission-overlay.ts) | Permission presentation |
| Terminal lease | [terminal-lease.ts](../../src/interactive/terminal-lease.ts) | `createProcessTerminalLease` |
| Input gate and wheel | [application-input-tui.ts](../../src/engine/application-input-tui.ts) | `ApplicationInputTuiAltScreen` |
| Interview selection lease | [instrumented-tui.ts](../../src/engine/instrumented-tui.ts) | `InstrumentedTuiAltScreen.useTerminalSelection` |
| Exit summary | [exit-summary.ts](../../src/interactive/exit-summary.ts) | `renderExitSummary` |
| Routes overlay & model scope | [routes.ts](../../src/interactive/overlays/routes.ts), [model-scope.ts](../../src/interactive/overlays/model-scope.ts) | `openRoutesOverlay`, `openModelScopeOverlay` |
| Side rail agents & thread header | [sidebar-agents.ts](../../src/interactive/sidebar-agents.ts), [thread-header.ts](../../src/interactive/thread-header.ts) | Agent tree rows, popup actions, keyboard header focus |
| Composer dictation | [dictation.ts](../../src/interactive/dictation.ts) | `Ctrl+Space` speech-to-draft through `transcribe.cpp` |
| PanTerm control v2 | [control.ts](../../src/lib/panterm/control.ts), [control-types.ts](../../src/lib/panterm/control-types.ts), [config.ts](../../src/lib/panterm/config.ts) | `listPantermSurfaces`, `openPantermTab`, `splitPantermPane`, `subscribePantermEvents`, `pantermConfigFiles` |
| Structured diffs | [diff-model.ts](../../src/core/views/diff-model.ts), [diff-presentation.ts](../../src/core/views/diff-presentation.ts), [diff.ts](../../src/interactive/renderers/diff.ts) | `DiffDocument`, `DiffViewModel`, `projectDiff` |
| Shared view words | `src/core/views/` | Approval, count, diff-row, hub, run lifecycle, slash, tool and usage words the GUI renders too, such as `actionClassWords`, `countNoun`, `hubCopyStateWords`, `reduceRunLifecycle`, `renderArgsSpec`, `toolSubject` and `usageFigure` |
