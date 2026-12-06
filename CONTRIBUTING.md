# Contributing to PanCode

PanCode is systems software for coding agents, maintained by Anthony Kougkas ([@akougkas](https://github.com/akougkas)). PanCode is pre-1.0, so public interfaces can change between minor releases. User-visible changes go in [CHANGELOG.md](CHANGELOG.md).

## Contributing and validation

Requires Node.js 22.19 or later (CI tests Node 22 and 24), pnpm 10.34.5 (`corepack enable pnpm`), `git`, `rg` and `fd` on `PATH`.

```bash
git clone https://github.com/PanStudio/pancode.git
cd pancode
pnpm install --frozen-lockfile
pnpm run doctor:dev
pnpm run hooks:install
pnpm run build
```

Cut a focused branch from the current version branch (`v` plus the digits of `package.json`'s version, such as `v099` for 0.9.9) and open the pull request against it; `main` moves only when a release ships. Write conventional commit subjects of at most 72 characters. Source files open with two SPDX lines (`node scripts/maint/license-headers.mjs --write`). Repository architecture and contributor invariants live in `PANCODE-DEV.md`, and contributions are accepted under the [Contributor License Agreement](https://github.com/PanStudio/pancode/blob/main/CLA.md).

### Validation reference

| Command | Purpose |
| --- | --- |
| `pnpm run doctor:dev` | Check the local toolchain and installed dependencies. |
| `pnpm run check` | Fast loop: `typecheck` (`tsrs --fast`) and Biome errors at once. |
| `pnpm run typecheck` | Typecheck source, tests and scripts (`PANCODE_TYPECHECK=tsc` forces `tsc`; `typecheck:compare` holds `tsrs` against `tsc`). |
| `pnpm run lint` | Biome formatting and warnings, architecture boundaries (`rule1` to `rule25`), license headers, hub pins and hygiene checks. |
| `pnpm run check:gui` | GUI browser and server TypeScript, lint rules and client bundle budgets. |
| `pnpm run build` | Incremental build of `dist/` safe beside a running checkout (`build:release` cleans `dist/` first for packaging). |
| `pnpm run test:file -- <files>` | Run focused test files under the isolated temporary home harness (`tests/harness/tmp-root.ts`). |
| `pnpm run test` | Default contract suite (`tests/contracts/`). Needs a build. `test:gui` covers the GUI and `test:full` runs every root test file. |
| `pnpm run ci` | Full local CI gate. Slow; run before releases or when asked. |

All package scripts are indexed in `scripts/README.md`, and the release process lives in `scripts/release/README.md`.

## Getting help

- **Questions and setup:** run `pancode doctor` for local diagnostics, read the [documentation map](docs/README.md), or open a [question](https://github.com/PanStudio/pancode/issues/new?template=question.yml) issue.
- **Bugs:** run `/report bug` inside PanCode or `pancode report bug` in a shell (it masks paths, host names and secrets before showing the draft), or open a [bug report](https://github.com/PanStudio/pancode/issues/new/choose).
- **Features:** run `/report feature` or open a [feature request](https://github.com/PanStudio/pancode/issues/new/choose).

## Conduct

Everyone is welcome to ask questions, report bugs or propose changes. Be direct, factual and constructive: critique code and decisions, not people, keep issues and pull requests on topic, disclose conflicts of interest, and never post secrets, private logs or spam. Respect maintainer decisions on scope and release timing; the maintainer may moderate or ban behavior that violates these rules. Report conduct concerns privately to `a.kougkas@gmail.com`.

## Reporting a vulnerability

Do not open a public issue or pull request for a security vulnerability, and do not send one with `/report bug`. Report it privately through GitHub private vulnerability reporting at <https://github.com/PanStudio/pancode/security/advisories/new> (`pancode report security` prints the same link and files nothing public).

Include:

- The affected version (`pancode --version`) or commit.
- The smallest reproduction or proof of concept you have.
- What you observed (information disclosure, code execution, privilege escalation, credential exposure, or a safety or sandbox bypass).
- Whether it needs a specific runtime, connection, model, platform or setting.

Remove secrets from logs and screenshots before sending. Security fixes ship in the newest `0.9.x` release, with acknowledgement targeted within five working days. See the [safety model](docs/architecture/safety-model.md) for sandbox and approval scope.
