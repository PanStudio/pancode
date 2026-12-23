# Install on a cluster

Install PanCode on a login node with an old glibc, a proxy, or no internet.

## Install without root

On Linux x64 with glibc 2.28 or newer, run the installer as your login user, not with `sudo`. For older systems, use the package manager instructions below. The bundle includes Node.js and its dependencies; there is no module to load or package registry to reach.

```sh
curl -fsSL https://pancode.dev/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
pancode doctor
```

It needs `curl` or `wget`, `tar`, `gzip` and a SHA-256 tool. The installed versions go under `~/.local/share/pancode-install` and the launcher under `~/.local/bin`. Compute nodes that mount the same home directory run the same launcher.

## Work on the cluster

Ask for scheduler work in words, such as "submit job.sh and tell me when it starts". `sbatch`, `squeue` and the other Slurm, PBS, LSF and Flux clients run outside the sandbox with the same review as `ssh`.

The safety judge decides first and asks you when it has no verdict, so name the action you want. Call the scheduler client directly. A wrapper script stays inside the sandbox and may not reach the scheduler.

To let a sandboxed command write outside the project and temporary directories, add an absolute path in your user `settings.yaml`:

```yaml
safety:
  scratchRoots: [/scratch/alice]
```

Keep results out of Git with `pancode store put results run-042.h5`; every checkout of the project on this host sees them.

## Old glibc, proxies, and quotas

If the login node has glibc older than 2.28, use a compatible Node.js build from conda-forge and install PanCode with `npm install -g @panmorphic/pancode`. Forcing `PANCODE_TARGET=linux-x64` does not change the glibc requirement.

Export `https_proxy` before running the installer behind a proxy. The installer checks free space at the install root before unpacking, and the optional Claude Agent SDK is downloaded only with `--include-claude-sdk`. On a small home quota, move the install root:

```sh
curl -fsSL https://pancode.dev/install.sh | sh -s -- --install-dir /project/$USER/pancode
```

## Verified downloads

The installer compares the bundle's SHA-256 with the release's `SHA256SUMS`, and a mismatch stops the install. Every release file also has a GitHub build attestation, which `gh attestation verify <file> --repo panmorphic/pancode` checks on a machine with the GitHub CLI.

## Install offline or use a system runtime

With no route out, download the bundle for the cluster and `install.sh` from the GitHub release on a connected machine. Copy both over and run `sh install.sh --bundle pancode-<version>-<target>.tar.gz`. Nothing else is fetched.

A site that mirrors the releases sets `PANCODE_RELEASE_MIRROR` to the mirror's base URL, which can be a `file://` URL on a shared filesystem.

If the site already provides Node.js 24.7.0 to <26, or 26.15.1+ (Node 26.0.0 to 26.15.0 is refused), you can install with its npm instead: `npm install -g @panmorphic/pancode`. When an older `node` comes first on `PATH`, set `PANCODE_NODE` to the newer binary.

Pin an installer version with `--version`. Run `pancode upgrade --rollback` to return to the previous installed version.
