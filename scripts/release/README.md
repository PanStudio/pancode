# Releasing PanCode

The maintainer's reference for what a release is, how to cut one and the settings it needs. A contributor opening a pull request does not need it; see [CONTRIBUTING.md](../../CONTRIBUTING.md). [scripts/README.md](../README.md) lists the scripts in this directory.

## What a release is

One commit, built once, published to four places:

| Where | What |
| --- | --- |
| npm | `@panmorphic/pancode@<version>` under `latest`, for people who bring their own Node.js |
| GitHub release `v<version>` | Marked Latest; one bundle for each of `linux-x64`, `darwin-arm64` and `win-x64` (`pancode-<version>-<target>.tar.gz`), PanTerm archives (`panterm-<panterm-version>-linux-x64.tar.gz`, `win-x64.zip`, `darwin-arm64.tar.gz`), the npm tarball, `install.sh`, `install.ps1`, `install.cmd` and `SHA256SUMS` over all of them |
| `main` | Fast-forwarded to the released commit |
| `gh-pages` | The website (including the hosted installers) and `channel/latest`, one line naming the released version |

A bundle is the Node.js pinned in `scripts/release/node-runtime.json`, npm, and the packed package with the production dependencies `pnpm-lock.yaml` names. The installers and `pancode upgrade` read a channel file, check the bundle against `SHA256SUMS` and unpack it; they resolve nothing from a package registry. Published tags, npm versions and release assets never change.

The package carries two prebuilt native binaries, so neither a checkout nor a release build needs a C compiler: the Windows launchers in `assets/windows-launcher/` and the Linux egress setup helpers in `assets/egress-setup/linux-x64/` and `linux-arm64/`, which every bundle carries. The x64 helper serves the `linux-x64` bundle and both serve npm installs; each is static and links no C library. Each is pinned by SHA-256 in its directory's `pins.json` and rebuilds byte for byte with the zig pinned in `scripts/build/pinned-zig.mjs` (`node scripts/build/build-egress-setup.mjs --check` and `node scripts/build/build-windows-launcher.mjs --check`, which the `ci (24)` job runs). `build.mjs` stops when a committed helper is not its pinned bytes or not executable, and records both pins in `release.json` as `egressSetup`. `check-release.mjs` requires both helpers to be `-rwxr-xr-x` in the tarball. `SHA256SUMS` covers the tarball and bundles that carry them.

A version with no suffix (`0.9.9`) or ending in `-rc.N` (`0.9.9-rc.2`) publishes the same way everywhere: npm `latest`, a GitHub release marked Latest (never pre-release), `main`, the website and `channel/latest`. Any other version, such as `0.9.10-dev`, is a development version and is never published.

## Cutting a release

1. Set the version in `package.json`, `apps/pancode-gui/package.json`, `assets/acp-registry/agent.json` (both `version` and `distribution.npx.package`) and every `packages/*/package.json`; the build refuses manifests that disagree. Also set `version` (the release line, such as `0.9.9`) and `publishedVersion` (the exact version, such as `0.9.9-rc.2` or `0.9.9`) in `site/product.json`, and update the `--branch v<version>` pin in `README.md`.
2. Retitle the first `CHANGELOG.md` section `## <version> - YYYY-MM-DD`. Its body becomes the GitHub release notes. Open the section with a `### What's new` block, written for the person who upgrades and ending at the next `###` heading: the terminal shows it once after an upgrade and on `/whatsnew`, the web app shows it once per browser and from Help, and it leads the GitHub release notes. A section without the block shows no page. To credit issue reporters, run `node scripts/maint/report-credits.mjs --since v<previous> --until v<version> --until-rev HEAD --champions`: it rewrites `CHAMPIONS.md` and prints the `### Thanks` section to paste into the changelog section.
3. Commit on the version branch, then commit the docs snapshot of that commit: `python3 site/sync-docs.py --snapshot-ref <release commit>`.
4. Run the release from the version branch's checkout, with the maintainer's go-ahead:

   ```bash
   pnpm run release                # publishes
   pnpm run release -- --prepare   # optional, earlier: everything up to the point where something becomes public
   ```

`release.mjs` stops in its first seconds on a wrong version, changelog, branch, uncommitted file, or a window that changed without a new version. Then it pushes the branch, dispatches `ci.yml`, and works beside it:

| Where | What | Time |
| --- | --- | --- |
| This machine | `pnpm run ci`: checks, build, every test tier, and this machine's install, upgrade, rollback and uninstall. Skipped for a commit it already passed on here | about 2 min |
| This machine | Only when `apps/panterm` changed: builds the Linux and Windows window and publishes them as `window-<version>`, where the `build` job picks them up | 9 min from nothing |
| `build` | The npm tarball, every bundle, the installers and the website from the commit, and an install of the tarball. Holds no secret | about 4 min |
| `npm` | Hands the tarball to npm | seconds |
| `publish` | Attests what `build` built, then `publish.mjs`: the GitHub release and tag, `main`, the website and `channel/latest` | 1 min |
| `hub index` | Signs and publishes the hub index, changed or not, because a signature is valid for 30 days | 2 min |
| `install` | After the release: `smoke.mjs` on Linux and Windows | 1 to 4 min |

The command approves the `release` environment only after the gate passed here, and `hub-signing` after `main` moved. Run it again after a failure: it restarts the failed jobs and completes only the open steps, and bytes that differ from what an earlier run published stop it.

**npm** scans every version before it serves it, which took 12 to 25 minutes for each version so far. A plain `pnpm run release` publishes directly, so npm follows GitHub by that much. `--prepare` puts the version in npm's staging area instead, where the scan runs while nobody can see it; after `pnpm run release` the maintainer confirms it on npmjs.com (Staged Packages) with their second factor. A staged version that must change has to be rejected there first.

**Mac.** GitHub often has no free Mac, so only an x.y.0 release uses one: it builds a changed Mac window before the release and tries the install after it. Every other release carries the newest Mac window there is, which may be older than the Linux and Windows one.

Every push to a version branch and every pull request runs the parts of `pnpm run ci` side by side on Linux, plus the rebuild check of the native binaries. `ci (24)` passes when all of them did. A release does not wait for it. `pnpm run release:build -- --out <dir>` and `pnpm run release:smoke -- <dir>/assets` run the two halves of a build alone.

After finishing a release line, create the next version branch from `main` and set the next development version.

Then delete what the release finished, so that a branch that still exists always means work that has not landed:

- The version branch just released stays until the next release ships, as the place for an urgent fix. Delete the version branch before it, on GitHub and locally; its release tag keeps every commit. The `version-branches` ruleset forbids deleting a version branch, so save the ruleset's JSON, set its enforcement to `disabled`, delete with `git push origin --force-with-lease=<branch>:<sha> :<branch>`, set enforcement back to `active` and compare the ruleset with the saved JSON.
- Delete every lane branch that landed, together with its worktree. A branch kept on purpose has its reason written down where the leads keep their notes.

### The first release of a package name

npm trusted publishing cannot create a package, so the maintainer publishes the first version of a new name by hand, before anything else is public:

1. `pnpm run release -- --prepare`. The gate and the build pass, then the `npm` job fails, because npm has no trusted publisher for the package yet.
2. `gh run download <run id> --repo panmorphic/pancode --name release --dir <dir>`, then `npm publish <dir>/assets/panmorphic-pancode-<version>.tgz --access public`.
3. When `npm view @panmorphic/pancode@<version>` answers, set up the trusted publisher with the command under "Owner configuration".
4. `pnpm run release` from the same commit. It restarts the failed job, which finds the same bytes on npm, and publishes the rest.

## Rehearsing

A change to the release scripts is rehearsed without publishing anything, against a local bare repository:

```bash
pnpm run release:build -- --out <dir> --targets all --fetch-windows
node scripts/release/publish.mjs <dir> --npm publish --dry-run
node scripts/release/publish.mjs <dir> --remote <bare repository>
```

The second command fast-forwards `main` and writes `gh-pages` in that repository and skips the GitHub release, which only GitHub can hold. The release directory must come from a committed tree with a stable or `-rc.N` version.

## Moving the bundled Node.js

```bash
node scripts/release/pin-node.mjs <version>
```

It rewrites `scripts/release/node-runtime.json` with the archive URL and SHA-256 for every target, after checking the checksum file against the Node.js release keys with `gpgv`. Every build checks each archive against its pin.

## Checking a release as a user

```bash
sha256sum --check --ignore-missing SHA256SUMS
gh attestation verify pancode-<version>-<target>.tar.gz --repo panmorphic/pancode
npm audit signatures
```

Every release asset that the release run built, and `SHA256SUMS`, carries a GitHub build attestation naming this repository, `ci.yml` and the released commit. The window archives are built before that run, so `SHA256SUMS` vouches for them. A version published through trusted publishing also carries npm provenance.

## Owner configuration

Configured once on `panmorphic/pancode`, a repository of the GitHub organization Panmorphic.

**npm.** The scope `@panmorphic` is the npm organization `panmorphic`. After the first version exists:

```bash
npm trust github @panmorphic/pancode --file ci.yml --repo panmorphic/pancode --env release --allow-publish --allow-stage-publish
```

Then set the package to require two-factor authentication and disallow tokens. No workflow holds an npm token; the `npm` job authenticates with the run's OIDC identity, which npm accepts only from `ci.yml` in the `release` environment.

**The `release` environment** has the owner as required reviewer and admits a Tag rule `v*` and the Branch rules `v[0-9][0-9][0-9]` and `v[0-9][0-9][0-9][0-9]`, so only a version branch reaches the approval. It holds the variable `RELEASE_APP_ID` and the secret `RELEASE_APP_PRIVATE_KEY`. On the GitHub Free and Team plans, GitHub enforces required reviewers only for a public repository. Leave Prevent self-review unchecked: `release.mjs` dispatches the release and approves it with the owner's login once the gate passed.

**The `hub-signing` environment** (used by `.github/workflows/hub-index.yml` once `HUB_SIGNING` is `on`) has the owner as required reviewer and a branch policy admitting `main` and `v[0-9][0-9][0-9]*`, although the workflow signs only `main`. `release.mjs` starts it after every release and gives the approval its `publish` job waits for with the owner's login. It also runs every Monday, and asks the owner for that approval only when the published index has less than 14 days left, so a month without a release does not let it expire. An approval left open keeps later weekly runs waiting behind it. A change under `hub/` that reaches `main` without a release is published with `gh workflow run hub-index.yml --ref main`. It holds the `HUB_SIGNING_KEY` and `HUB_PQ_SIGNING_KEY` secrets plus the `pancode-agent` variable `RELEASE_APP_ID` and secret `RELEASE_APP_PRIVATE_KEY`, kept out of repository-level secrets so only protected environments can mint the App token. Only its `publish` job uses the environment: it installs no dependencies, signs and verifies both chains (Ed25519 + detached ML-DSA-65 sidecar) with `scripts/hub/hub-sign.mjs` on plain Node against `hub/keys/signing.json` and `hub/keys/signing.mldsa65.json`, and pushes all four `/hub-index/` files to `gh-pages`. The `check` job before it installs dependencies and checks the index against the last published one with no environment and no secrets. The first publication, when `gh-pages` has no `hub-index/index.yaml` yet, needs the repository variable `HUB_INDEX_BOOTSTRAP` set to `true`; `check` refuses otherwise.

**The GitHub App `pancode-agent`** has Contents read and write, Workflows read and write and Metadata read, no webhook, is owned by the Panmorphic organization and is installed on this repository only. Its bot is also the identity PanCode's commit attribution names, and `publish` commits to `gh-pages` as that bot. `publish` mints its installation token after approval and uses it for the release, the tag, `main` and `gh-pages`. Workflows permission lets the `main` promotion carry workflow changes, and the App's `gh-pages` push starts the Pages build, which a `GITHUB_TOKEN` push does not.

**Rulesets.** `main` cannot be deleted or force-pushed by anyone. Changes reach `main` by pull request with `ci (24)`, and the App bypasses that to promote a release that the gate passed on the maintainer's machine. Only the App creates `v*` tags. Nobody updates or deletes a `v*` tag. A version branch matching either Branch rule above cannot be deleted or force-pushed.

**Release immutability** (Settings, Releases) seals a published release's tag and assets. `publish` attaches every asset to a draft and then publishes it, which is the order immutability needs.

**Pages** serves `gh-pages` with the custom domain `pancode.dev`. The first release creates the branch; point Pages at it once.

The first release of a repository starts with the version branch as the default branch. Make `main` the default after it exists.

## Contributor license check

The contributor check is CLA Assistant (cla-assistant.io), a hosted GitHub App.
It sets the commit status `license/cla`, keeps signatures in its own service and
comments on the pull request; it writes no file, branch or commit in this
repository. Set it up before the repository is made public:

1. Publish the text of `CLA.md` as a public gist owned by `akougkas`.
2. Sign in at cla-assistant.io as `akougkas` and link `panmorphic/pancode` to that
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
