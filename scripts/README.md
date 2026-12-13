# Repository tooling

These tools build the checkout, check source and package contents, maintain
catalogs, install PanCode, and build, test and publish a release. The four
shipped installer scripts named in `release/release-manifest.json` stay at the
`scripts/` root (`install.sh`, `install.ps1`, `install.cmd`, `native-install.cjs`);
checkout-only scripts live under `build/`, `ci/`, `hygiene/`, `hub/`, `evals/`,
`maint/`, and `release/`. The release flow itself is described in
[release/README.md](release/README.md).

Keep disposable output in a scratch directory you own outside the checkout, and
set `TMPDIR` to it before running commands that create temporary files. Never
use system `/tmp` or commit run output under `scripts/`.

## Package scripts

| Command | Purpose and effects |
| --- | --- |
| `pnpm run doctor:dev` | Check Node, pnpm, git, rg, fd and the installed dependencies against what this checkout needs; report python3, the git hooks and `dist/` as optional. Exits 1 when a required item is missing. |
| `pnpm run build` / `pnpm run build:release` / `pnpm run dev` | Build the CLI, the source pack, the code map and the preparsed YAML into `dist/`; `build` keeps chunks a running PanCode still loads and prunes the rest, the release build empties `dist/` first, and `dev` watches source changes. |
| `pnpm run check` | Run `typecheck` and Biome (errors only) at once: the few-second loop before `pnpm run lint`. |
| `pnpm run typecheck` / `pnpm run typecheck:compare` | Typecheck source, tests and scripts with `tsrs --fast` (falling back to `tsc` with a notice where tsrs cannot run; `PANCODE_TYPECHECK=tsc` forces `tsc`), or with both TypeScript's own `tsc` and tsrs, failing if their diagnostics differ; `pnpm run ci` runs the second. See [Validation reference](../CONTRIBUTING.md#validation-reference). |
| `pnpm run format` / `pnpm run lint` | Format with Biome, or check formatting and Biome rules (any warning fails), then `check-hygiene.ts`: source boundaries, license headers, hub pins, documentation links, the settings, environment-variable and state-root inventories, packaging and the website's documentation snapshot. No remote package refresh. |
| `pnpm run check:lane` | Run the gates a lane branch most often fails, for its diff against the base: environment guards, typecheck, lint (with the hub pins), the GUI check, OpenAPI freshness, and the test files the diff adds or imports. |
| `pnpm run check:gui` | Typecheck and lint the GUI app, then build its client and check the bundle budgets. |
| `pnpm run test:file -- <files>` | Run focused test files under `tests/harness/tmp-root.ts`, which gives each file its own temporary directory and PanCode home. `scripts/ci/test-file-bound.mjs` holds each file to the suites' file bound (`PANCODE_TEST_FILE_BOUND_MS`, 15 min) and ends what the file left running when it exits; both read `/proc`, so they hold on Linux only. |
| `pnpm run test` / `pnpm run test:gui` / `pnpm run test:local` / `pnpm run test:coverage` / `pnpm run test:list` | Run the default root (`core`), GUI, combined local (`core`, `gui` and `package`), or coverage selection in `ci-tests.mjs`, or list every selection. Root tests need a build. |
| `pnpm run test:full` | Run every root test file. First refuses a `dist/` built from another commit (`check-dist.mjs`). |
| `pnpm run test:package` / `pnpm run check:packed-install -- --tarball <file> --prefix <dir>` | Exercise the installed package, or install a packed tarball alone into an empty prefix and check its commands, SDK exports and extension scaffold. |
| `pnpm run hooks:install` | Install the pre-commit and pre-push guards against committing ignored files. |
| `pnpm run hub:check` / `pnpm run hub:skill:check` | Verify local catalog content and generated projections against committed pins, or only the curated-skill registry. |
| `pnpm run hub:pin` / `pnpm run hub:skill:pin` | Refresh generated catalogs and the curated-skill registry, or only that registry. `hub:pin` also fetches blessed remote packs. |
| `pnpm run hub:review -- --base <ref>` | Review every community row file that differs from a base ref. |
| `pnpm run economy:check` | Validate the public API reference tariff in `models/economy-rates.json` and print witness quotes. `-- --as-of <YYYY-MM-DD>` audits another day. |
| `pnpm run pi:surface-diff` / `pnpm run pi:surface-snapshot` | Review the consumed Pi declarations against their snapshot, or refresh it during dependency maintenance. |
| `pnpm run acp:schema` / `acp:schema:write` / `acp:schema:bump` | Check that the generated ACP wire-shape module matches the pinned upstream schemas, regenerate it from the pin, or move the pin to the newest upstream tags and regenerate. |
| `pnpm run site:dev` | Build and serve the website at `http://localhost:4321/`, regenerating the public guides from current files and rebuilding on change; it rewrites `site/content/` when a guide changed. See `site/README.md`. |
| `pnpm run install:local -- --dry-run` | Preview installing this checkout. A real run can build, replace the launcher and run local repair. |
| `pnpm run ci` | The whole gate on this machine's Node, with the time zone, locale and pinned `rg` and `fd` that CI uses: the checks (`typecheck:compare`, `lint` with the hub pins, `check:gui`) beside a release build, the core, GUI and package test tiers against the built tarball, the npm install check, then the install smoke of this machine's bundle. `node scripts/ci/ci.mjs check` and `node scripts/ci/ci.mjs test <release dir>` run one part. |
| `pnpm run release:build -- --out <dir>` | Build the release directory: the npm tarball, the bundle for this machine (`--targets all` builds every platform), the installers, `SHA256SUMS` and the website. |
| `pnpm run release:smoke -- <dir>/assets` | Install this machine's bundle in a throwaway home with the release's installer, then run it, upgrade it, roll it back and uninstall it. |
| `pnpm run eval:onboarding` | Run the onboarding prompts against a live model in isolated homes and score each run. Calls the model. |
| `pnpm run eval:prompts -- --connection <c> --model <m>` / `pnpm run eval:prompts:selftest` | Score the main-agent prompt on harness-use tasks (see `prompt-eval/README.md`), or check the scorers against recorded runs. Calls the model; writes results under `TMPDIR`. |

## Files

`build/` (build and bundling):

- `build/build.ts`: `pnpm run build`. Regenerates the runtime registration module, runs tsup for the CLI and worker bundles, then the three asset steps below in order; `--clean` empties `dist/` first and `--watch` rebuilds the bundles on change.
- `build/tsup.config.ts`: tsup bundle entries, chunk merging, declaration emit, and post-build GUI/grammar/notice asset assembly imported by `build/build.ts`.
- `build/build-runtime-registration.ts`: generates `src/domains/extensions/runtime-registration.mjs` from the SDK's registration rules; lint checks the committed module.
- `build/build-output.ts`: shared stage timing, size and color output for the build steps.
- `build/chunk-merge.ts`: tsup plugin that merges esbuild's split chunks into the few files each boot path loads.
- `build/build-source-pack.ts`: packs the TypeScript source PanCode never reads at runtime into `dist/assets/source.pack`.
- `build/source-pack-plan.mjs` (+ `.d.mts`): decides which source files ship loose and which go into the source pack.
- `build/build-codewiki-asset.ts`: writes the package's own code map, `dist/assets/codemap.json.gz`.
- `build/build-preparsed-yaml.ts`: writes `dist/assets/preparsed-yaml.json` so startup skips parsing package-owned YAML.
- `build/build-windows-launcher.mjs`: builds and checks the native Windows launchers under `assets/windows-launcher/`.
- `build/build-egress-setup.mjs`: builds and checks the native Linux egress setup helpers under `assets/egress-setup/`; `scripts/release/build.mjs` stops on a binary that misses its pin, CI's build job rebuilds them with `--check`, and `release/check-release.mjs` requires them executable in the tarball.
- `build/pinned-zig.mjs`: the zig release both native builds use, pinned by SHA-256 per build host; the archive is kept in `$TMPDIR/pancode-zig-cache` (cached by CI) and checked on every use.
- `build/package-files.ts`: decides whether a repository path ships, from the `package.json` `files` list.
- `build/packed-license.mjs`: checks the packed LICENSE and NOTICE against the committed files.
- `build/third-party-notices.mjs`: writes or checks `THIRD-PARTY-NOTICES.md` for every third-party package the build copies into `dist/`; lint runs the check.

`ci/` and `hygiene/` (checks, tests, and CI):

- `ci/check.mjs`: `pnpm run check`.
- `ci/typecheck.mjs`: `pnpm run typecheck`.
- `ci/typecheck-compare.mjs`: `pnpm run typecheck:compare`.
- `ci/check-hygiene.ts`: thin entrypoint `pnpm run lint` runs after Biome, dispatching the checks in `hygiene/`:
  - `hygiene/context.ts`: shared repo root, process runner, file scanners, and failure accumulator.
  - `hygiene/code-contracts.ts`: boundaries, case-portable paths, export hygiene, theme/glyph discipline, recursive mkdir.
  - `hygiene/docs-and-inventories.ts`: documentation links, settings/env/state-root inventories, README install block, prompts and preconditions.
  - `hygiene/hub-spec.ts`: validates every hub `SKILL.md` and `plugin.json` against the Agent Skills and Agent Plugins specifications.
  - `hygiene/packaging.ts`: `package.json` allowlist vs `release-manifest.json` and `resolvePackageRoot()` call sites.
  - `hygiene/repo-and-ci.ts`: CI workflow invariants, hub pin, third-party notices, license headers, runtime registration, site docs snapshot, gitignored references, tracked-ignored paths.
- `ci/check-lane.mjs` (+ `.d.mts`): `pnpm run check:lane`.
- `ci/ci.mjs`: `pnpm run ci`, and the `check` and `test` steps `.github/workflows/ci.yml` runs.
- `ci/ci-tests.mjs`: the root, GUI, package, coverage, local, and full test selections and their runner.
- `ci/ci-tools.mjs`: fetches the pinned ripgrep and fd release archives the test tiers use, locally and in CI.
- `ci/gate-env.mjs` (+ `.d.mts`): pins one time zone and locale for every gate process.
- `ci/gui-no-network-preload.mjs`: preloaded by `test:file` so GUI tests refuse live network calls.
- `ci/test-file-bound.mjs`: enforces the per-file timeout and process cleanup for `test:file` on Linux.
- `ci/check-dist.mjs`: refuses a `dist/` built from another commit before `test:full`.
- `ci/check-packed-install.mjs`: `pnpm run check:packed-install`.
- `ci/pnpm.mjs` (+ `.d.mts`): starts pnpm from scripts, falling back to `corepack pnpm` when no `pnpm` command is on `PATH`.

`hub/` (hub catalogs, plugin servers, and signing):

- `hub/build-plugin-servers.ts`: bundles each first-party plugin's `src/main.ts` into its committed minified `server.mjs` and `mcp.json`; `hub:pin` runs it and `hub:check` reports a stale file.
- `hub/pin-hub.ts`: `pnpm run hub:pin` and `hub:check`; builds the plugin servers, runs the skill pin and writes `hub/index.yaml`.
- `hub/pin-hub-remote.ts`: index rows for first-party and community packs.
- `hub/pin-skills.ts`: `pnpm run hub:skill:pin` and `hub:skill:check`; writes `hub/packs/skills/registry.yaml`.
- `hub/generate-hub-marketplace.ts`: writes `.claude-plugin/marketplace.json` from the pinned packs.
- `hub/hub-review.ts`: `pnpm run hub:review`.
- `hub/hub-root.mjs`: hub index root key tool, run by the maintainer on an offline machine.
- `hub/hub-sign.mjs`: hub index signing tool, run by CI with a certified signing key.

`evals/` (benchmarks and prompt evaluations):

- `evals/bench-tui.ts`: provider-free terminal UI render benchmarks (see `docs/architecture/tui-design.md`).
- `evals/handbook-bench.mjs`: scores a handbook by what it does for the agents that read it.
- `evals/eval-onboarding.ts`: `pnpm run eval:onboarding`.
- `evals/prompt-eval/`: `pnpm run eval:prompts`; see its README.
- `evals/working-set-replay/run.ts`: replays session ledgers or made-up chats through the working-set rules and counts what each rule throws away too early; needs no model.

`maint/` (maintenance and local setup):

- `maint/doctor-dev.mjs`: `pnpm run doctor:dev`.
- `maint/check-economy-rates.ts`: `pnpm run economy:check`.
- `maint/license-headers.mjs` (+ `.d.mts`): inserts or checks the two SPDX lines on every tracked source file in scope; lint runs the check.
- `maint/git-guard.mjs`: the git hooks `pnpm run hooks:install` installs.
- `maint/install-local.sh`: `pnpm run install:local`.
- `maint/acp-schema.ts`, `maint/acp-schema.pin.json`: `pnpm run acp:schema` and the upstream schema pin it reads.
- `maint/pi-surface-diff.ts`: `pnpm run pi:surface-diff` and `pi:surface-snapshot`.
- `maint/media-assets.py`: synchronizes and verifies tracked media assets (see `assets/README.md`).
- `maint/report-credits.mjs`: lists reporters who opted in to credit and regenerates `CHAMPIONS.md`.
- `maint/report-dataset.ts`: turns consented report bundles into a dataset release.

Shipped installers (root):

- `install.sh`, `install.ps1`, `install.cmd`: the installers for Unix, PowerShell and CMD. They are release assets, the website serves them, and they ship in the package, where `pancode upgrade` runs them.
- `native-install.cjs`: the installers' step inside the installed package that writes the launcher and install record and switches versions.

`release/` (release; see [release/README.md](release/README.md)):

- `release/build.mjs`: `pnpm run release:build`. Builds the npm tarball, the bundles, the installers, `SHA256SUMS` and the website into one directory.
- `release/bundle.mjs`: assembles one bundle per target from the pinned Node.js, the npm tarball and the lockfile's production dependencies.
- `release/panterm.mjs`: validates and ingests local `--panterm-dir` PanTerm archives into the release's `assets/` directory and `SHA256SUMS`.
- `release/node-runtime.json`, `release/pin-node.mjs`: the Node.js release every bundle carries, with the SHA-256 of its archive per target, and the script that writes that file after checking the Node.js release signature.
- `release/smoke.mjs`: `pnpm run release:smoke`.
- `release/publish.mjs`: the `publish` job's step: the GitHub release, `main`, the website and the channel files, then npm.
- `release/tested-run.mjs`: the `tested run` and `publish` jobs' check: finds the green push run of the commit being released and checks its `release` artifact against `SHA256SUMS` and the commit.
- `release/release-version-policy.mjs` (+ `.d.mts`): which package versions and changelog headings a checkout or release accepts.
- `release/check-release.mjs`: audits the built `dist/` and the packed tarball's contents.
- `release/release-manifest.json`: runtime files the installed package must contain.
- `release/release-audit.mjs` (+ `.d.mts`): audits the exact bundled dependency versions for advisories.

CI builds the npm tarball once in `build-npm` and assembles the platform bundles,
PanTerm archives and website in `build` (consuming `panterm (macos)` and
`panterm (linux, windows)`). The required checks `ci (22)` and `ci (24)` run
the package tier and the packed npm install of that tarball on every pull request
and push. Version-branch pushes add `test` (the core and GUI tiers on Node 24
against the tarball), the PanTerm build jobs, `build` and the `install` jobs,
which test the bundles on each platform; a release publishes the same files from
the `publish` job.
