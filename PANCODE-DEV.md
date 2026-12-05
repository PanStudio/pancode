# PanCode

PanCode (`pancode`) is a coding agent written in TypeScript for Node.js. It runs its own agent loop and offers terminal, headless, ACP and desktop interfaces. `src/` is authoritative for behavior. This handbook is written by hand for work on this repository and is the contributor contract for code changes; you do not need to read `CONTRIBUTING.md`. A release task reads `scripts/release/README.md`.

## Hard invariants

Rule ids are checked by `tests/boundaries/check-boundaries.ts`, which `pnpm run lint` runs.

1. Only `src/engine/**` imports `@earendil-works/pi-*`, `import type` included; other code takes erased shapes from `src/engine/types.ts` and TUI primitives from `src/engine/tui.ts` (rule1).
2. `src/worker/**` value-imports `src/domains/**` only through the allow-listed provider rehydration modules; an inline `{ type X }` counts as a value import in every rule, so write `import type` (rule2). Worker stdout is NDJSON only.
3. A domain never imports another domain's `extension.ts`; go through `src/domains/<name>/index.ts` (rule3).
4. Layering: `src/tools/**` never imports `src/interactive/**` (rule4); `src/session-control/chat-loop.ts`, the `turn-*.ts` modules and the modules under `chat-loop/` and `turn-*/` never import `src/entry/**` (rule5); `src/session-control/**`, `src/engine/**` and `src/acp/**` never import `src/interactive/**`, type-only included (rule8, rule9); `src/lib/turn-control/**` imports no interactive, engine, ACP, tools or worker module and reaches other domains only through their `index.ts` (rule7).
5. Value imports from outside the Stage 0 closure, and every import from `src/cli/**`, reach `src/interactive/**`, `src/session-control/**`, `src/engine/**` and `src/acp/**` only through a module in `STAGE0_SEAMS` (rule6); the instant-shell budget test fails only after a full build.
6. `src/entry/orchestrator.ts` only wires services: no feature-internal imports, no new module-scope function or arrow constant, at most 1350 lines. Put new logic and its wiring in the owning domain (rule15).
7. Only `src/session-control/chat-loop.ts` composes `ChatTurnState`; other modules take the view `src/session-control/turn-state.ts` declares, and naming the type anywhere else fails (rule16).
8. Owner capabilities such as `MiddlewareRegistrar` go only to the composition that owns the domain, and `getContract(name)` takes its type from `DomainContractMap`, never from a type argument (rule17).
9. Only the telemetry domain writes under the telemetry root (rule11); the import closure of `src/core/telemetry/producer.ts` does no persistence, no `JSON.stringify` and no synchronous write (rule13).
10. Outside `src/engine/**` provider usage is never mutated or put on a ledger payload (rule12); money renders only through `src/core/telemetry/render.ts` (rule10); `src/interactive/**`, `src/acp/**` and `src/cli/**` sum no token or cost field (rule14).
11. Tests and dev runs never touch the operator's real home or the host's `/tmp`: run tests only through the root pnpm test scripts with `TMPDIR` exported to a scratch directory, and make scratch files and temporary PanCode homes with `mktemp -d` under that `TMPDIR`, never at a literal `/tmp/...` path. A bare `node --test` writes the real home.
12. Never commit a path `.gitignore` excludes (lint's tracked-ignored check fails it), never add tracked paths that differ only by case, and never join a gitignored literal onto the checkout root in `scripts/` or `src/`.
13. Published tags and artifacts are immutable, `npm publish` is never run directly, and nothing is pushed, tagged or released without the maintainer's instruction.
14. No function under `src/` spans more than 500 lines (rule23): split one that grows past it into functions that each do one job. `FUNCTION_LINE_EXEMPTIONS` held the functions over the ceiling when the rule landed and is empty; never add an entry.
15. PanCode starts git only through `src/core/internal-git-run.ts`, which hardens every argv; no other call under `src/` runs git, except the calls `GIT_SPAWN_EXEMPTIONS` names with a reason (rule24).
16. On value imports, `src/core/**` and `src/lib/**` import only `src/core/**` and `src/lib/**`, a domain reaches another domain only through its `index.ts`, and a lifecycle domain imports another lifecycle domain only when its manifest's `dependsOn` reaches it. The edges that predate the rule are counted in `LAYER_EXEMPTIONS` (`tests/boundaries/layer-exemptions.ts`), and a count may only fall (rule25).

## Map

- `src/entry/orchestrator.ts` is the composition root (`bootOrchestrator`), and its boot stages live in `src/entry/boot/`. The TUI, headless `run` and ACP boot through it; `run --agent` does not and composes its own domain set in `src/cli/run.ts`.
- `src/session-control/` holds the chat loop (`chat-loop.ts` and its stages in `chat-loop/`), the turn modules (`turn-*.ts` and their `turn-*/` directories) and slash commands (the registry in `slash-commands.ts`, most entries grouped in `slash-handlers/*.ts`), shared by TUI, `run` and ACP.
- `src/engine/` holds PanCode's agent loop (`loop.ts`, `agent.ts`), the `pi-ai` and `pi-tui` library boundary, provider wire adapters (`apis/`, `claude/`, `codex/`, `copilot/`), session files on disk (`session.ts`), and the worker runtime (`worker-runtime.ts` and its stages in `worker-run/`). The ACP server and wire types live in `src/acp/` (`server.ts`, `types.ts`, `commands.ts`).
- `src/domains/<name>/` holds feature logic. A loaded domain has `manifest.ts`, `extension.ts`, `contract.ts`, `index.ts` (the public contract only), `module.ts` (its `DomainModule`, imported only by `src/entry/` and `src/cli/`) and a row in `DomainContractMap`; the rest are plain modules behind `index.ts`. Owners: `dispatch` (worker runs, `worker-spawn.ts`), `safety` (admission, `policy-engine.ts`), `prompts` (`compiler.ts`, `fragments/`), `session` (contract, compaction, tree), `telemetry` (journals, read model), `config` (live snapshot, `classify.ts`), `context` (handbook generator, codewiki, working set), `providers` (connections, runtimes, auth), `hub` (hub packs, skill and prompt loaders), `agents` (recipes in `builtins/`, playbooks), `panes` (terminal panes and the files pane).
- `src/tools/` holds tool specs, `registry.ts` and planes (`policy.ts`); placement lives in `src/core/tool-surface.ts`. `src/tools/gateway/` is the gateway tool; the MCP client is `src/domains/mcp/`.
- `src/interactive/` is the terminal UI only: `interactive-application.ts`, `chat-panel.ts` and its `chat-*.ts` modules, `overlays/`, `footer/`, `theme/`.
- `src/cli/` has one lazily imported file per subcommand, listed in `COMMAND_HANDLERS` in `src/cli/index.ts`; headless modes are in `src/cli/modes/`.
- `src/core/` holds shared leaves: `config.ts` (schema, validation), `defaults.ts`, `tool-names.ts`, `domain-loader.ts`, `telemetry/` (hub, producer, renderer; no I/O).
- Tests are flat `<topic>-<aspect>.test.ts` files with no source mirroring: `tests/contracts/` and `tests/extended/` import source, `tests/smoke/` drives the built CLI, `tests/harness/` holds helpers. Find the tests for a module with `grep -rl "<module>.js" tests`.

## Tests
- The directory is the tier: `pnpm run test` runs every file in `tests/contracts/`, `pnpm run test:full` adds `tests/extended/` and `tests/smoke/`, and `pnpm run test:gui` runs every top-level file in `apps/pancode-gui/tests/`. Put a new root test in `tests/contracts/` only when it belongs in the default gate.
- Choose the smallest existing check that reaches the changed behavior. Search for the caller or observation, not just the module name; run selected files from the repository root with `pnpm run test:file <files>`.
- A test that spawns the built CLI or starts a dispatched worker runs `dist/`, so it sees the last build, not your edit; run `pnpm run build` first. `pnpm run test` refuses to start while `dist/cli/index.js` or `dist/worker/entry.js` is missing. Only `test:full` checks that `dist/` was built from `HEAD` (`scripts/check-dist.mjs` builds a missing one), and it cannot see uncommitted edits.
- While iterating, `pnpm run check` runs `typecheck` (tsrs) and Biome together. Use typecheck for type contracts and lint for static boundaries; neither substitutes for exercising a changed runtime. If `typecheck` surprises you, `pnpm run typecheck:compare` holds it against `tsc`, which is authoritative. The suites (`pnpm run test`, `test:gui`, `test:package`, `test:full`) are heavy and `pnpm run ci` is the whole gate, which replaces `dist/` with its release build's: run one only when the brief asks.
- When changing a user-visible name or default, check whether an existing test asserts the old behavior and flag any needed update.
- A run with skipped tests is missing evidence, and a red test is yours until the same file fails on your base commit.
- No wall-clock thresholds, and never swap `process.stdout.write` across an `await`.
- Fixtures isolate PanCode state with `scratchPancodeEnvVars` from `tests/harness/scratch-env.ts` and never create `.git` at the temp root. A headless subprocess uses `runCli` from `tests/harness/headless-run.ts`.
- Ask before creating or modifying tests (including GUI tests), fixtures, snapshots or harnesses. Name the behavior and the smallest change, then wait; a fix request alone is not permission.

## Gotchas
- Export hygiene: an `export function` in product source whose name occurs in only one `.ts` or `.mjs` file across `src/`, `tests/` and `apps/` fails lint; a `.tsx` use does not count. Remove the keyword, then run `pnpm exec biome check --write <file>`.
- Parallel changes collide in `src/session-control/slash-commands.ts`, `src/interactive/interactive-application.ts`, `src/interactive/overlay-lifecycle.ts`, `src/core/defaults.ts`, `src/core/settings-validate.ts` and `src/entry/orchestrator.ts`. Add one hunk, leave neighbours as they are, and never add a required field to a shared entry type inside a feature commit.
- `pnpm run build` keeps the chunks a live process still loads and prunes the rest, but `pnpm run build:release` (`build.ts --clean`) empties `dist/` first, so every process started from that tree fails on the next module it has not loaded. Never run a clean build in a tree another session runs from.
- "Gateway" is the `gateway` tool (`src/tools/gateway/`), which also reaches MCP servers; a connection that routes models upstream (LiteLLM, OpenRouter) is a model router (`modelRouter`, `src/domains/providers/model-routed-provider.ts`). "Fleet" is a multi-worker run; a saved multi-step workflow is a playbook.
- Feature behavior such as a startup notice or an environment read goes in the module that owns it (terminal behavior under `src/interactive/`), never in the composition root.
- Module stems must differ by more than case.

## Conventions
- Formatting is tabs, double quotes, trailing commas, 120 columns and organized imports (`biome.json`); a formatting-only diff fails `pnpm run lint`. Biome skips the GUI app, which `pnpm run check:gui` covers.
- `tsconfig.json` is strict with `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noUnusedLocals` and `noImplicitOverride`: pass an optional as `...(x !== undefined ? { x } : {})`, never `x: undefined`. Relative imports end in `.js`, in the GUI client too.
- Supported Node is 22.19 and later; landing gates run on Node 22 and Node 24, so code that depends on timer, stream or child-process lifetime is checked on both.
- PanCode writes only to the XDG directories and the project's `.pancode/`, never another top-level path in a project. The main sandbox binds `.pancode` read-only, so data a sandboxed script produces goes to the state dir through a path the harness hands it, as `PANCODE_BOARD_FACTS` does.
- A new manifest field, CLI verb, settings key or file convention needs a second consumer that exists today; one consumer earns a skill, a script or a project-local plugin, not an API.

## Change recipes

- Settings key touches seven places, and missing one fails a check or silently drops the key: `src/core/defaults.ts` (the field on its settings type and its `DEFAULT_SETTINGS` value; a new home's `settings.yaml` is the short `SETTINGS_SCAFFOLD_YAML`, which names no keys); `src/core/settings-validate.ts` (the parse branch in `validateSettings` and the matching `issues.unknownKeys` list; a `connections[]` key's list is in `settings-validate-connection.ts`, and a `systemOne`, `telemetry`, `prompts`, `models`, `report`, `store`, `safety.homeReads`, `safety.egress`, route, external agent, fleet host or keybinding key's in `settings-validate-sections.ts`); `src/core/settings-fields.ts` (leaf name in `SETTINGS_FIELD_NAMES`); `src/core/settings-change-kind.ts` (an effect-timing set; unlisted means restart); `src/core/settings-controls.ts` (label, and `CHOICES` for an enum); `src/core/settings-areas.ts` (placement); `docs/guide/configuration-and-connections.md` (row with default and effect timing under `## Settings inventory`).
- Removed or renamed settings key: delete it from every place above; PanCode keeps no retired-key tables, migrations or aliases, so a user file that still carries it gets the ordinary unknown-key report.
- Environment variable: read it as `process.env.PANCODE_X` and add its row to `docs/guide/environment-variables.md`; a row for a variable no code reads also fails lint.
- State file: a new entry under the state root is named in `docs/architecture/artifact-placement.md`.
- Tool: name in `src/core/tool-names.ts`; plane in `src/tools/policy.ts` and a matching case in `src/domains/safety/action-classifier.ts` (a mismatch fails at boot); placement in `src/core/tool-surface.ts`; metadata in `src/tools/builtin-tool-catalog.ts`; a row in `src/tools/presentation.ts`; registration in `src/tools/core-bootstrap.ts` or `src/tools/bootstrap.ts`; a heavy implementation loads through `src/tools/lazy-tool.ts`.
- CLI subcommand: one lazy row in `COMMAND_HANDLERS` in `src/cli/index.ts`, a spec module under `src/cli/specs/` with its row in `COMMAND_SPECS` (`src/cli/specs/table.ts`), which `--help --all` and `help --json` read, and a line in the root `HELP` unless the spec is `hidden`; a static import breaks the instant shell.
- Slash command: an entry in its group's `src/session-control/slash-handlers/<group>.ts` list (or in `src/session-control/slash-commands.ts`, which assembles `BUILTIN_SLASH_COMMANDS`) needs `name`, `description`, `group`, `rank`, `acp`, `kinds` and `handle`; add it as one hunk. Follow through in `src/interactive/slash-autocomplete.ts` (completions) and `src/acp/commands.ts` (what ACP admits).
- Prompt fragment: a Markdown file under `src/domains/prompts/fragments/` with frontmatter `id`, `version: 1` and `description`, selected by id in `src/domains/prompts/compiler.ts`; an unreferenced fragment never renders.
- GUI contract: after changing `src/core/telemetry/dto.ts`, its `dto-*.ts` leaves or the schema modules they import, `src/acp/types.ts` and its `types-*.ts` modules or `apps/pancode-gui/contracts/*.ts`, run `pnpm --filter pancode-gui run openapi` and commit `apps/pancode-gui/contracts/openapi.json`; only `pnpm run test:gui` catches a stale file.
- GUI server code imports root `src/` only through the shims in `apps/pancode-gui/server/pancode/`; a new symbol is added to that shim's allow-list in `apps/pancode-gui/tests/boundaries.test.ts`. GUI client code may import `src/core/views/` directly; words both the terminal and the GUI show belong there, and a module there stays pure and imports no Node builtin.
- Packaged resource: a path resolved from `resolvePackageRoot()` must be covered by `package.json` `files`; `scripts/`, `tests/` and `patches/` do not ship.
- Hub pack: after changing one under `hub/packs/`, bump its version (`plugin.json`, and also `SKILL.md` for a skill pack; `pancode-extension.yaml` for an extension), run `pnpm run hub:pin` and commit the regenerated `hub/index.yaml`, `hub/packs/skills/registry.yaml`, `hub/packs/skills/skill-marketplace.json` and `.claude-plugin/marketplace.json`; never hand-edit them.
- Keybinding: the key table in `docs/guide/commands-and-modes.md` must equal the registry (`tests/contracts/keyboard-model.test.ts`).

## Git and release
- Work on a branch cut from the current version branch (`v` plus the digits of the `package.json` version, `v090` for 0.9.0); `main` moves only when a release ships.
- Conventional commits; a tracked-issue fix ends with `fixes #N`, one issue per commit. Never hand-write attribution trailers or set the author: PanCode's commit hook appends its own trailers and authors worker and headless commits.
- All worktrees share one `.git/config`, stash and object store: never `git stash`, never move a branch by relative ref, never amend a commit you did not just make, and unset `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR` and `GIT_PREFIX` for any command a git-driven runner such as `git bisect run` executes.
- Publication is the maintainer's release flow in `scripts/release/README.md`: only the `publish` job of the CI workflow publishes, after the maintainer approves it.

## Docs and prose
- No `docs/` edits unless the brief includes docs, except the inventory rows lint demands; `CHANGELOG.md` belongs to release work. Put proposed changelog lines and deferred docs in your report.

## Operating PanCode on this repository

- The running PanCode and the workspace are usually different trees: prompt fragments, built-in recipes and tool code come from the build that started the session, while this handbook and `.pancode/rules/` come from the workspace. The checkout supplies the two self-development skills as a fallback; an installed owner suppresses it and a native skill override takes precedence. Test a workspace edit in a candidate built from the workspace (`pnpm run build`, then `node dist/cli/index.js` with an isolated home), never by rebuilding or relinking the running install.
- From other projects, `/skill pancode-dev` and `/skill pancode-test` can load the bundled copies on request; their availability does not activate them. Main sessions in this repository automatically activate the ready `pancode-dev` and `pancode-test` skills at startup through normal admission. Apply the development instructions when editing and the testing instructions when choosing evidence; do not reload them or read every reference up front.
- Choose, scope and triage unassigned PanCode work from the open issues; report sharing is off in this build, so `pancode dev flywheel` ranks no backlog.
- A dispatched worker receives this handbook's invariants and the sections for its role, cut to 6000 characters and filtered by the paths its task declares; it does not receive your loaded skills. Declare the paths, put any other rule it needs in the task, and write gate commands for a verifier in backticks.
- Headless `pancode run` denies every permission ask and has no `ask_user`; put decisions in the task text.
