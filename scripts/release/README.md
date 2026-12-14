# Releasing PanCode

The maintainer's reference for what a release is, how to cut one and the settings it needs. A contributor opening a pull request does not need it; see [CONTRIBUTING.md](../../CONTRIBUTING.md). [scripts/README.md](../README.md) lists the scripts in this directory.

## What a release is

One commit, built once, published to four places:

| Where | What |
| --- | --- |
| npm | `@panstudio/pancode@<version>` under `latest`, for people who bring their own Node.js |
| GitHub release `v<version>` | Marked Latest; one bundle for each of `linux-x64`, `darwin-arm64` and `win-x64` (`pancode-<version>-<target>.tar.gz`), PanTerm archives (`panterm-<panterm-version>-linux-x64.tar.gz`, `win-x64.zip`, `darwin-arm64.tar.gz`), the npm tarball, `install.sh`, `install.ps1`, `install.cmd` and `SHA256SUMS` over all of them |
| `main` | Fast-forwarded to the released commit |
| `gh-pages` | The website (including the hosted installers) and `channel/latest`, one line naming the released version |

A bundle is the Node.js pinned in `scripts/release/node-runtime.json`, npm, and the packed package with the production dependencies `pnpm-lock.yaml` names. The installers and `pancode upgrade` read a channel file, check the bundle against `SHA256SUMS` and unpack it; they resolve nothing from a package registry. Published tags, npm versions and release assets never change.

The package carries two prebuilt native binaries, so neither a checkout nor a release build needs a C compiler: the Windows launchers in `assets/windows-launcher/` and the Linux egress setup helpers in `assets/egress-setup/linux-x64/` and `linux-arm64/`, which every bundle carries. The x64 helper serves the `linux-x64` bundle and both serve npm installs; each is static and links no C library. Each is pinned by SHA-256 in its directory's `pins.json` and rebuilds byte for byte with the zig pinned in `scripts/build/pinned-zig.mjs` (`node scripts/build/build-egress-setup.mjs --check` and `node scripts/build/build-windows-launcher.mjs --check`, which the `build` job runs, with the zig archive cached in `$TMPDIR/pancode-zig-cache` and checked against its pin on every use). `build.mjs` stops when a committed helper is not its pinned bytes or not executable, and records both pins in `release.json` as `egressSetup`. `check-release.mjs` requires both helpers to be `-rwxr-xr-x` in the tarball. `SHA256SUMS` covers the tarball and bundles that carry them.

A version with no suffix (`0.9.9`) or ending in `-rc.N` (`0.9.9-rc.2`) publishes the same way everywhere: npm `latest`, a GitHub release marked Latest (never pre-release), `main`, the website and `channel/latest`. Any other version, such as `0.9.10-dev`, is a development version: it is built and tested on every push and never published.

## The pipeline

`.github/workflows/ci.yml` is the only pipeline. It runs on every push to a version branch, on every pull request, and when dispatched. A pull request runs `check`, `build-npm` and `ci (24)`. A version-branch push, or a dispatch without `release`, also runs `test`, `panterm (macos)`, `panterm (linux, windows)`, `build` and the `install` jobs:

| Job | What it proves |
| --- | --- |
| `check` | Typecheck, lint, GUI check and hub check |
| `build-npm` | `scripts/release/build.mjs --npm-only` builds `dist/`, packs and audits the npm tarball once, and uploads it as `npm-tarball` so the test jobs start without waiting for platform bundles or the website |
| `test` | The core and GUI test tiers on Node 24 against the `dist/` inside `npm-tarball`. Version-branch pushes only; the release requires it |
| `panterm (macos)` | `apps/panterm/macos/build.sh --target aarch64-apple-darwin` builds, ad-hoc signs and checks the `darwin-arm64` PanTerm archive and uploads it as `panterm-macos`. The archive and the compiled Rust packages are cached under the tree hash of `apps/panterm`: an unchanged window restores the archive and builds nothing, and a changed window recompiles only what changed. Caches belong to the branch that wrote them, so the first push of a new version branch builds from nothing |
| `panterm (linux, windows)` | `apps/panterm/build.sh` and `apps/panterm/scripts/pack-archive.py` build, verify and pack `linux-x64` and `win-x64` PanTerm archives and upload them as `panterm-linux-win` |
| `build` | `scripts/release/build.mjs --from-npm` builds every bundle, ingests the `panterm-macos` and `panterm-linux-win` artifacts via `--panterm-dir`, writes the installers, `SHA256SUMS` and the website from `npm-tarball`, and uploads them as the `release` artifact, kept for 14 days |
| `ci (24)` | The package tier and the packed npm install of `npm-tarball` on Node 24. It runs even when `build-npm` fails and fails first in that case, because GitHub counts a skipped required check as passed. This is the required CI check name |
| `install (<target>)` | `scripts/release/smoke.mjs` installs that target's bundle with the release's own installer in a throwaway home, runs the three commands, upgrades to a next version through `pancode upgrade`, rolls back and uninstalls. It runs on Linux x64, Apple Silicon macOS and Windows x64 |

A dispatch with `release` checked builds and tests nothing. It runs two jobs, and publishes the files the push run of the same commit built and tested:

| Job | What it does |
| --- | --- |
| `tested run` | Finds a successful push run of `ci.yml` for the dispatched branch and commit and checks that every gate passed. It records the run and artifact IDs, refuses a rerun during lookup, and downloads that `release` artifact to check its `SHA256SUMS`, commit, version and changelog. No matching run or no unexpired artifact stops the dispatch before approval |
| `publish` | After approval of the `release` environment, downloads the same immutable artifact by ID, checks its `SHA256SUMS` again, attests the release assets and runs `scripts/release/publish.mjs` |

Provenance for every release asset, including `SHA256SUMS`, names the approved release run that publishes the push run's tested files.

All CI tiers run on Node 24. Coverage and the browser suites are not CI gates. `pnpm run ci` runs the checks beside the build, every test tier against the built tarball, then the install smoke of this machine's bundle; `pnpm run test:local` runs the core, GUI and package tiers from the checkout. `pnpm run release:build -- --out <dir>` and `pnpm run release:smoke -- <dir>/assets` run the two halves alone.

## Cutting a release

1. Set the version in `package.json`, `apps/pancode-gui/package.json`, `assets/acp-registry/agent.json` (both `version` and `distribution.npx.package`) and every `packages/*/package.json`; the build refuses manifests that disagree. Also set `version` (the release line, such as `0.9.9`) and `publishedVersion` (the exact version, such as `0.9.9-rc.2` or `0.9.9`) in `site/product.json`, and update the `--branch v<version>` pin in `README.md`.
2. Retitle the first `CHANGELOG.md` section `## <version> - YYYY-MM-DD`. Its body becomes the GitHub release notes. Open the section with a `### What's new` block, written for the person who upgrades and ending at the next `###` heading: the terminal shows it once after an upgrade and on `/whatsnew`, the web app shows it once per browser and from Help, and it leads the GitHub release notes. A section without the block shows no page. To credit issue reporters, run `node scripts/maint/report-credits.mjs --since v<previous> --until v<version> --until-rev HEAD --champions`: it rewrites `CHAMPIONS.md` and prints the `### Thanks` section to paste into the changelog section.
3. Commit on the version branch, then commit the docs snapshot of that commit: `python3 site/sync-docs.py --snapshot-ref <release commit>`.
4. Push the version branch and let the push run of `ci.yml` pass. That run is the release's build, its core and GUI tests and its install smokes; the release publishes its `release` artifact, which it keeps for 14 days.
5. Dispatch the release from the version branch, at the commit that run built:

   ```bash
   gh workflow run ci.yml --repo PanStudio/pancode --ref v099 -f release=true
   ```

6. `tested run` checks the push run's files in about a minute, then `publish` waits. Approve the `release` environment in the run's page. That approval is the release decision; nothing else in the pipeline can publish.

If `tested run` fails, its log names the reason. A push run that is still going: wait for it, then dispatch again. A push run that failed: fix the cause, push, and dispatch at the new commit. If the artifact expires, including while waiting for approval, rerun the push run with `gh run rerun <push run id> --repo PanStudio/pancode`, then dispatch a new release to select the newly tested artifact. GitHub allows reruns for 30 days from the original run; after that, push a new commit and let its gate pass.

`publish` then runs in this order: the GitHub release and its tag, `main`, `gh-pages`, npm. The channel file moves after the release holds its bundles, so no installer or update check hears about a version before its bundle can be downloaded. npm comes last and the job does not wait for it: npm accepts a version in seconds and serves it 13 to 16 minutes later, and it carries `latest` only. Each step first reads what is already published. If the job fails, fix the cause and rerun it with `gh run rerun <run id> --failed --repo PanStudio/pancode`; it asks for approval again, downloads the same artifact and completes only the open steps. Bytes that differ from what an earlier run published stop it.

After finishing a release line, create the next version branch from `main` and set the next development version.

Then delete what the release finished, so that a branch that still exists always means work that has not landed:

- The version branch just released stays until the next release ships, as the place for an urgent fix. Delete the version branch before it, on GitHub and locally; its release tag keeps every commit. The `version-branches` ruleset forbids deleting a version branch, so save the ruleset's JSON, set its enforcement to `disabled`, delete with `git push origin --force-with-lease=<branch>:<sha> :<branch>`, set enforcement back to `active` and compare the ruleset with the saved JSON.
- Delete every lane branch that landed, together with its worktree. A branch kept on purpose has its reason written down where the leads keep their notes.

### The first release of a package name

npm trusted publishing cannot create a package, so the first version of `@panstudio/pancode` is published by hand. Set `ARTIFACT_ID` to the ID printed by `tested run`, then use that archive:

```bash
gh api "repos/PanStudio/pancode/actions/artifacts/$ARTIFACT_ID/zip" > release.zip
unzip release.zip -d release
npm publish release/assets/panstudio-pancode-*.tgz --access public
```

Do this while `publish` waits for approval, then approve. The job finds that npm already serves those bytes and continues with GitHub, `main` and the website. Then attach the trusted publisher, described under Owner configuration, so later releases need only the approval.

## Rehearsing

A change to the release scripts is rehearsed without publishing anything, against a loopback npm registry such as Verdaccio and a local bare repository:

```bash
pnpm run release:build -- --out <dir>
node scripts/release/publish.mjs <dir> --registry http://127.0.0.1:4873/ --remote <bare repository>
```

The rehearsal publishes to that registry, fast-forwards `main` and writes `gh-pages` in that repository, and skips the GitHub release, which only GitHub can hold. Both flags are refused under GitHub Actions. The release directory must come from a committed tree with a stable or `-rc.N` version.

## Moving the bundled Node.js

```bash
node scripts/release/pin-node.mjs <version>
```

It rewrites `scripts/release/node-runtime.json` with the archive URL and SHA-256 for every target, after checking the checksum file against the Node.js release keys with `gpgv`. Every build checks each archive against its pin.

## Checking a release as a user

```bash
sha256sum --check --ignore-missing SHA256SUMS
gh attestation verify pancode-<version>-<target>.tar.gz --repo PanStudio/pancode
npm audit signatures
```

Every release asset carries a GitHub build attestation naming this repository, `ci.yml` and the released commit, signed by the release run that published the files its push run built. A version published through trusted publishing also carries npm provenance.

## Owner configuration

Configured once on `PanStudio/pancode`, a repository of the GitHub organization PanStudio.

**npm.** The scope `@panstudio` is the npm organization `panstudio`. After the first version exists:

```bash
npm trust github @panstudio/pancode --file ci.yml --repo PanStudio/pancode --env release --allow-publish
```

Then set the package to require two-factor authentication and disallow tokens. No workflow holds an npm token; `publish` authenticates with the run's OIDC identity, which npm accepts only from `ci.yml` in the `release` environment.

**The `release` environment** has the owner as required reviewer and admits a Tag rule `v*` and the Branch rules `v[0-9][0-9][0-9]` and `v[0-9][0-9][0-9][0-9]`, so only a version branch reaches the approval. It holds the variable `RELEASE_APP_ID` and the secret `RELEASE_APP_PRIVATE_KEY`. On the GitHub Free and Team plans, GitHub enforces required reviewers only for a public repository. Leave Prevent self-review unchecked, because the owner also dispatches releases.

**The `hub-signing` environment** (used by `.github/workflows/hub-index.yml` once `HUB_SIGNING` is `on`) has the owner as required reviewer and a branch policy admitting `main` and `v[0-9][0-9][0-9]*`, although only a push to `main` that changes `hub/` (Markdown aside) starts the workflow. A release that moves `main` over changes under `hub/` therefore starts it, and its `publish` job waits for the owner's approval. It holds the `HUB_SIGNING_KEY` and `HUB_PQ_SIGNING_KEY` secrets plus the `pancode-agent` variable `RELEASE_APP_ID` and secret `RELEASE_APP_PRIVATE_KEY`, kept out of repository-level secrets so only protected environments can mint the App token. Only its `publish` job uses the environment: it installs no dependencies, signs and verifies both chains (Ed25519 + detached ML-DSA-65 sidecar) with `scripts/hub/hub-sign.mjs` on plain Node against `hub/keys/signing.json` and `hub/keys/signing.mldsa65.json`, and pushes all four `/hub-index/` files to `gh-pages` (clients in this release check Ed25519; the next release requires both). The `check` job before it installs dependencies and checks the index against the last published one with no environment and no secrets. The first publication, when `gh-pages` has no `hub-index/index.yaml` yet, needs the repository variable `HUB_INDEX_BOOTSTRAP` set to `true`; `check` refuses otherwise.

**The GitHub App `pancode-agent`** has Contents read and write, Workflows read and write and Metadata read, no webhook, is owned by the PanStudio organization and is installed on this repository only. Its bot is also the identity PanCode's commit attribution names, and `publish` commits to `gh-pages` as that bot. `publish` mints its installation token after approval and uses it for the release, the tag, `main` and `gh-pages`. Workflows permission lets the `main` promotion carry workflow changes, and the App's `gh-pages` push starts the Pages build, which a `GITHUB_TOKEN` push does not.

**Rulesets.** `main` cannot be deleted or force-pushed by anyone. Changes reach `main` by pull request with `ci (24)`, and the App bypasses that to promote a release whose run passed it. Only the App creates `v*` tags. Nobody updates or deletes a `v*` tag. A version branch matching either Branch rule above cannot be deleted or force-pushed.

**Release immutability** (Settings, Releases) seals a published release's tag and assets. `publish` attaches every asset to a draft and then publishes it, which is the order immutability needs.

**Pages** serves `gh-pages` with the custom domain `pancode.dev`. The first release creates the branch; point Pages at it once.

The first release of a repository starts with the version branch as the default branch. Make `main` the default after it exists.

## Contributor license check

The contributor check is CLA Assistant (cla-assistant.io), a hosted GitHub App.
It sets the commit status `license/cla`, keeps signatures in its own service and
comments on the pull request; it writes no file, branch or commit in this
repository. Set it up before the repository is made public:

1. Publish the text of `CLA.md` as a public gist owned by `akougkas`.
2. Sign in at cla-assistant.io as `akougkas` and link `PanStudio/pancode` to that
   gist.
3. Allowlist the `pancode-agent` GitHub App, so its pull requests and pushes
   need no signature.
4. Add `license/cla` as a required status check in the ruleset that protects
   the version branches and `main`, with the owner and the `pancode-agent` App
   on its bypass list.
5. Open a test pull request from a second GitHub account and confirm the status
   goes from pending to success once that account signs.

When `CLA.md` changes, update the gist; CLA Assistant then asks contributors to
sign the new version.
