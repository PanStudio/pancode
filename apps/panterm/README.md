# PanTerm (`apps/panterm/`)

PanTerm (version in `upstream.lock`) is PanCode's single-purpose desktop window, maintained as an ordered patch queue in `patches/` over a pinned upstream [Rio](https://github.com/raphamorim/rio) release (`v0.5.32`, commit `54f7f9257ba84af84cccfc087fe4be50da6f1ded`). Rust never enters PanCode's own TypeScript build. Linux x64 and Windows x64 binaries are built via `apps/panterm/build.sh` and packaged as deterministic release archives via `apps/panterm/scripts/pack-archive.py`.

## Layout

- `upstream.lock`: single tracked source of truth for PanTerm's identity and version (`[panterm]`), the pinned upstream Rio tag and full commit SHA (`[upstream]`), the pinned Rust release manifest (`[tools.rust]`), pinned build tools (`cargo-xwin`, LLVM, xwin VS live channel URL and CRT/SDK payload/splat digests, Khronos `glslang`, `cargo-zigbuild`, Zig), declared Linux glibc floor (`[linux].glibc_floor`), ConPTY NuGet package and member hashes, and embedded primary and fallback fonts (`[fonts.jetbrains_mono]`, `[fonts.dejavu]`). The Rust toolchain channel is read directly from upstream's `rust-toolchain.toml` and never duplicated here.
- `patches/`: ordered patch queue (every `*.patch` file under `patches/`), applied in lexical order with `git apply`. New logic lives in new files to minimize upstream merge conflicts when bumping the pin.
- `brand/`: generated transparent-ground PanCode app icons (`panterm.ico`, `panterm-512.png`), macOS bundle template (`Info.plist`), and embedded font licences (`brand/fonts/`).
- `scripts/generate-icons.py`: pure-stdlib Python generator and verifier for `brand/panterm.ico` (8 32-bit BGRA DIB frames, 16–256 px, transparent ground) and `brand/panterm-512.png` (512×512 RGBA8) from `site/assets/brand/pancode-mark.png`.
- `scripts/check-glyphs.py`: scans TypeScript literals under `src/interactive`, `src/engine` and theme, brand and glyph modules in `src`, plus added Rust string and character literals in `patches/*.patch`. It reads both literal Unicode and Rust `\u{...}` escapes, ignoring comments, deletions and diff metadata. Missing Rust glyphs are reported by patch, line and code point.
- `scripts/pack-archive.py`: pure-stdlib Python packager that turns verified `build.sh` output directories into deterministic release archives (`panterm-<version>-linux-x64.tar.gz` and `panterm-<version>-win-x64.zip`, each with a `panterm/` root layout containing the binaries, licences, and `README.md`), checks binary ELF/PE headers and re-reads the staged `.part` archive to verify inner binary SHA-256s before publishing it with a `<archive>.sha256` sidecar and an optional separate `SHA256SUMS` file (`--write-sums`, listing only archives verified in that run).
- `build.sh`: reproducible, isolated builder. Verifies committed brand icons, clones the pin, verifies the full commit SHA, applies every patch in `patches/` in lexical order, stages `panterm.lock`, `panterm.ico`, and pinned fonts, checks glyph coverage, installs the pinned Rust toolchain from its verified release manifest, builds the requested target, runs post-build binary verification (Windows PE resources and static CRT, or Linux ELF glibc floor and static C++ runtime), and assembles the artifact.

## What each patch gives PanCode

Each source path belongs to one patch (`0001`–`0013`, with the window control API folded into its owning patches `0008`–`0013`). Apply the whole series before compiling. Patches 0001–0006 cover build and engine dependencies, 0007–0011 add only PanTerm files, and 0012–0013 connect those modules to Rio. On an upgrade, resolve a changed file in its owning patch rather than adding another patch over it.

1. **`0001-identity.patch`**: Build the `panterm` binary, wire up dependencies and derive PanCode identity and Windows resources from the staged lock and icon.
2. **`0002-lock.patch`**: Require the managed configuration directory and filter bindings and native events through `panterm_policy.rs`. The exhaustive action match makes new Rio actions a compile-time decision.
3. **`0003-fonts.patch`**: Embed JetBrains Mono Nerd Font and DejaVu and use DirectWrite for Windows fallback.
4. **`0004-platform.patch`**: Adapt `rio-window` and `rio-notifier` for native menus, layout-aware macOS Option, window identity and desktop notifications.
5. **`0005-terminal.patch`**: Route VT progress and refresh reports by pane, collect child exit status and grow the PTY read buffer on demand.
6. **`0006-graphics.patch`**: Select the Windows GPU backend, share Vulkan pipelines, grow WebGPU glyph textures on demand and composite clipped pane layers in Sugarloaf.
7. **`0007-window.patch`**: Handle startup, Windows tray handover, `window-state.toml`, monitor refresh and native events in PanTerm modules. `panterm_ticks.rs` sends a pane that leases them (`CSI ? 7702 h`) one tick per refresh of the window, which PanCode draws its frames on.
8. **`0008-model.patch`**: Manage stable IDs, launch, transfers, parked tabs, grouping, folding, zoom, tab/pane arrangement and exit policy. Project live tabs and recovery placeholders into islands and projects, with sidebar preferences in `sidebar.json`. Read `workspace.json` v1/v2/v3 and write v3. The `restore-on-launch` setting controls reopening saved sessions without replaying commands. An SSH tab runs `ssh` like any other command.
9. **`0009-strip.patch`**: Draw the native vertical left sidebar with island cards, project folders, grouped tabs, pins and status counts. `Ctrl+Shift+B` toggles the sidebar and compact tab strip. The slim top bar shows the active breadcrumb and next-waiting badge when expanded, and integrates window controls on Wayland. `screen/panterm/sidebar_input.rs` and `screen/panterm/strip.rs` route actions by ID.
10. **`0010-control.patch`**: Provide the local socket or pipe, WSL relay, legacy requests, `place-pane`, window control API verbs (reorder, group, fold, stack, zoom, label, swap, layout), `watch-window` and `watch-window-2`. See the [wire contract](../../src/lib/panterm/control-types.ts).
11. **`0011-panes.patch`**: Manage split shares, floating rectangles, zoom, pane transfer and swap, clipping, docking, pointer capture and wheel targeting in the layout, renderer and screen modules.
12. **`0012-window-hooks.patch`**: Connect Rio's entry point, application, context manager, router and configuration watcher to PanTerm's window and model.
13. **`0013-pane-hooks.patch`**: Connect Rio's layout, mouse, screen and renderer to PanTerm's panes and strip. Rio's original island remains in place; the strip reuses its drawing and animation helpers.

Configuration stays out of the Rust patches and is generated by `pantermConfigFiles` in `src/lib/panterm/config.ts` (`config.toml` with `navigation.mode = "Tab"`, `hide-if-single = false`, `[title]` `content = "{{ TITLE }}"` / `placeholder = "PanCode"`, `shell-integration = false`, `[fonts]` `JetBrainsMono Nerd Font Mono` size 15 with `calt`/`liga` and `use-drawable-chars = true`, `strategy = "Events"`, `[cursor]` `Block` / `blinking = false`, `[window]` `decorations = "Enabled"` / `opacity = 1.0` / `colorspace = "srgb"`, `[shell]`, and `[adaptive-theme]`, `option-as-alt` from `interface.optionAsAlt` on macOS and `both` elsewhere, plus `[bindings]` holding the ten-action window allowlist and `ReceiveChar` unbinds for every other default, alongside `themes/pancode-dark.toml` and `themes/pancode-light.toml` generated from `src/core/theme-token-hex.ts`; `target-fps` stays unset and first-launch maximized geometry persists in `<config-dir>/window-state.toml`).

## Embedded fonts and licences

PanTerm fetches and embeds six TTF files at build time (all archives and extracted members verified by SHA-256 in `upstream.lock`; font binaries are not committed to Git, and upstream `CascadiaCodeNF` is neither embedded nor shipped):

- **JetBrainsMono Nerd Font Mono** (JetBrains Mono 2.304 patched with Nerd Fonts 3.4.0: `Regular`, `Bold`, `Italic`, `BoldItalic`, 4 static `ttfautohint` faces): primary embedded monospace family with contextual programming ligatures (`calt`, `liga`), all 10,410 Nerd Fonts 3.4.0 Mono icons (including `nf-fa-brain` U+EE9C), and native `∀` (U+2200). Licensed under SIL OFL 1.1 (`brand/fonts/LICENSE-JetBrainsMono.txt`, hash-verified against the downloaded archive's `OFL.txt`) plus the MIT Nerd Fonts patch licence (`brand/fonts/LICENSE-NerdFonts.txt`) and third-party glyph-set component notices (`brand/fonts/NOTICE-NerdFonts-Components.txt`), all shipped alongside every artifact.
- **DejaVu Fonts 2.37** (`DejaVuSansMono.ttf`, `DejaVuSans.ttf`): Bitstream Vera / Arev / DejaVu public-domain licence (`brand/fonts/LICENSE-DejaVu.txt`, shipped alongside every artifact). Covers the remaining PanCode Unicode symbols absent from JetBrains Mono (17 arrows/geometric/star symbols plus `⟳` U+27F3 and Braille fallback when `use-drawable-chars` is off).

See `brand/fonts/README.md` for the per-file breakdown. Every build runs `scripts/check-glyphs.py` with `JetBrainsMonoNerdFontMono-Regular.ttf` first, followed by `DejaVuSansMono.ttf` and `DejaVuSans.ttf`. The primary face must cover the native Nerd Font icons, and the three fonts together must cover every visible non-ASCII code point in the scan.

## Building

`build.sh` requires a Linux x86_64 host with `git`, `curl`, `tar`, `bzip2`, `xz`, `unzip`, `python3` (3.11+), `sha256sum`, `rustup`, and (for Linux builds) `objdump`, `readelf`, `pkg-config`, `fontconfig`, `freetype2`, `xkbcommon`, `libx11`, and `libwayland` development headers. The GLSL-to-SPIR-V shader compiler (`glslangValidator`), `cargo-zigbuild`, `zig`, `cargo-xwin`, LLVM tools, and the Rust toolchain components (from the pinned release manifest) are all fetched and SHA-256 verified from `upstream.lock`, so no system `glslc`/`glslang-tools` package or global `~/.rustup` writes are needed.

Both `--work-dir` and `--out-dir` must point outside the repository checkout (and must not enclose the checkout). All downloads, caches (`CARGO_HOME`, `RUSTUP_HOME`, `XWIN_CACHE_DIR`, `ZIG_*_CACHE_DIR`, `XDG_CACHE_HOME`, `TMPDIR`), cloned sources, and build targets stay inside `--work-dir`.

### Windows x64 (cross-built from Linux/WSL)

```bash
apps/panterm/build.sh \
  --target x86_64-pc-windows-msvc \
  --work-dir /path/outside/repo/work \
  --out-dir /path/outside/repo/out \
  --accept-ms-crt-sdk-license
```

- `--accept-ms-crt-sdk-license` is mandatory for Windows builds: `cargo-xwin` accepts the Microsoft Visual Studio CRT and Windows 11 SDK EULA on the caller's behalf to fetch build-time headers and import libraries (which are never redistributed). `build.sh` follows the live Visual Studio `channel_url` to `VisualStudio.vsman` and verifies the CRT/SDK package payload digests (`payloads_sha256`) and the splatted `xwin/` sysroot tree (`splat_sha256`) against `upstream.lock`.
- The binary links the MSVC CRT statically (`+crt-static`) while preserving upstream's `--cfg windows_slim_errors`. `build.sh` fails if `llvm-readobj --coff-imports` finds any `MSVCP*`, `VCRUNTIME*`, or `CONCRT*` import, or if `llvm-readobj --coff-resources` does not confirm 8 `ICON`, 1 `GROUP_ICON`, and 1 `VERSIONINFO` resource with PanTerm's identity strings and zero `rio` hits.
- Output lands in `<out-dir>/panterm-x86_64-pc-windows-msvc/` containing `panterm.exe`, pinned `conpty.dll`, `x64/OpenConsole.exe`, and licence/notice files (`LICENSE`, `LICENSE-ConPTY.txt`, `LICENSE-JetBrainsMono.txt`, `LICENSE-DejaVu.txt`, `LICENSE-NerdFonts.txt`, `NOTICE-NerdFonts-Components.txt`). `.pdb` debug symbols remain in `--work-dir/target` and are never copied into the artifact.

### Linux x64 (glibc 2.28 floor via `cargo-zigbuild` + Zig)

```bash
apps/panterm/build.sh \
  --target x86_64-unknown-linux-gnu \
  --work-dir /path/outside/repo/work \
  --out-dir /path/outside/repo/out
```

- `build.sh` reads `[linux].glibc_floor` (`2.28`, covering RHEL 8, Ubuntu 20.04, Debian 11, and newer) from `upstream.lock` and builds `--target x86_64-unknown-linux-gnu.2.28` with pinned `cargo-zigbuild` and `zig` (no container daemon or host glibc downgrade required).
- Compiling C++ dependencies (`glslang-sys`, `spirv-cross-sys`, `simdutf`) through `zig c++` links Zig's bundled `libc++`/`libc++abi`/`libunwind` statically, avoiding any `libstdc++.so.6` (`GLIBCXX_*`) host dependency.
- `build.sh` verifies post-build with `objdump -T`, `readelf -V`, and `readelf -d` that no `GLIBC_*` version exceeds `2.28` and that no `GLIBCXX_*`/`CXXABI_*`/`libstdc++` dependency is present.
- Runtime libraries linked dynamically are `libfreetype.so.6` and `libfontconfig.so.1` (only unversioned core FreeType <= 2.6 / Fontconfig <= 2.10 symbols), plus `libvulkan.so.1`, `libwayland-client.so.0` / `libX11.so.6`, and `libxkbcommon.so.0` loaded via `dlopen` at runtime. An X11 session also needs `libxkbcommon-x11.so.0` and the `libxcb-xkb.so.1` it links: PanTerm panics at startup on X11 without them, and a Wayland session never loads them. Installers must check for `glibc >= 2.28` before installing PanTerm on Linux x64.
- Output lands in `<out-dir>/panterm-x86_64-unknown-linux-gnu/` containing `panterm` and the licence/notice files (`LICENSE`, `LICENSE-JetBrainsMono.txt`, `LICENSE-DejaVu.txt`, `LICENSE-NerdFonts.txt`, `NOTICE-NerdFonts-Components.txt`).

### macOS (Apple Silicon and Intel x64 via GitHub macOS runners)

`apps/panterm/macos/build.sh` builds `panterm-<version>-darwin-arm64.tar.gz` (`MACOSX_DEPLOYMENT_TARGET=11.0`) and `panterm-<version>-darwin-x64.tar.gz` (`MACOSX_DEPLOYMENT_TARGET=10.15`) on a macOS host from the same `upstream.lock` pin, embedded fonts, and patch queue, packing each `PanTerm.app` deterministically with `apps/panterm/macos/pack-app.py`. The bundled `PanTerm.app` is ad-hoc signed (`codesign --force --deep --sign -`), not Apple Developer ID signed or notarized: PanCode's installer (`scripts/install.sh`) downloads the release archive with `curl`, so macOS does not attach a `com.apple.quarantine` extended attribute and `PanTerm.app` opens directly under `<data>/tools/panterm/<version>/bundle.noindex/PanTerm.app`, whereas a copy downloaded manually through a web browser carries `com.apple.quarantine` and requires `xattr -dr com.apple.quarantine /path/to/PanTerm.app` before first launch.

### Unsupported targets (in `build.sh`)

Other targets are intentionally refused by `build.sh`:

- `x86_64-unknown-linux-musl` and older glibc floors such as glibc 2.17 are not supported (Linux x64 targets glibc 2.28).
- `aarch64-pc-windows-msvc` and `aarch64-unknown-linux-gnu` stay refused until their inputs are pinned.
- `aarch64-apple-darwin` and `x86_64-apple-darwin` are not cross-built from Linux; macOS builds run on native macOS runners.

## Release archives

Verified `build.sh` output directories are packaged into deterministic release archives outside the repository with `scripts/pack-archive.py` (pass repeatable `--target` / `--input-dir` pairs to write one combined `SHA256SUMS` covering only the archives verified in that run):

```bash
python3 -S apps/panterm/scripts/pack-archive.py \
  --target x86_64-unknown-linux-gnu \
  --input-dir /path/outside/repo/out/panterm-x86_64-unknown-linux-gnu \
  --target x86_64-pc-windows-msvc \
  --input-dir /path/outside/repo/out/panterm-x86_64-pc-windows-msvc \
  --out-dir /path/outside/repo/out/release \
  --write-sums
```

- **Linux x64**: `panterm-<version>-linux-x64.tar.gz` (USTAR `.tar.gz`, normalized `0/0` ownership and fixed mtime), containing `panterm/panterm` (`0755`), `panterm/LICENSE`, `panterm/LICENSE-PanCode.txt`, embedded font licences/notices, and `panterm/README.md`.
- **Windows x64**: `panterm-<version>-win-x64.zip` (standard DEFLATE `.zip`, normalized permissions and fixed mtime), containing `panterm/panterm.exe` (`0755`), `panterm/conpty.dll`, `panterm/x64/OpenConsole.exe` (`0755`), `panterm/LICENSE`, `panterm/LICENSE-PanCode.txt`, `panterm/LICENSE-ConPTY.txt`, embedded font licences/notices, and `panterm/README.md`.
- Each published archive is accompanied by a `<archive>.sha256` sidecar; `--write-sums` also writes an optional separate `SHA256SUMS` listing only the archives verified in that invocation.
- Both archives carry zero `rio`-named members and zero `.pdb` files. `pack-archive.py` checks ELF/PE x86_64 binary headers upfront and verifies each staged `.part` archive byte-for-byte against the source binary SHA-256s before publishing it or writing checksums.

## Build verification

`pnpm run release` builds a changed Linux and Windows window on the maintainer's machine (`apps/panterm/build.sh` and `scripts/pack-archive.py`), and the `mac window` job of an x.y.0 release builds the Mac one (`apps/panterm/macos/build.sh`):

| Target | Archive | Automated checks |
| --- | --- | --- |
| `linux-x64` | `panterm-<version>-linux-x64.tar.gz` | `generate-icons.py --check`, `check-glyphs.py`, `GLIBC <= 2.28`, zero `GLIBCXX`/`CXXABI`/`libstdc++`, `panterm --version` = `panterm <version>`, deterministic archive and inner binary SHA-256 verification |
| `win-x64` | `panterm-<version>-win-x64.zip` | `generate-icons.py --check`, `check-glyphs.py`, 8 transparent `ICON` / 1 `GROUP_ICON` / 1 `VERSIONINFO` PE resources, static CRT (zero `MSVCP`/`VCRUNTIME`/`CONCRT`), pinned ConPTY `1.25.261109001` member hashes, deterministic archive and inner binary SHA-256 verification |
| `darwin-arm64`, `darwin-x64` | `panterm-<version>-darwin-{arm64,x64}.tar.gz` | `generate-icons.py --check`, `check-glyphs.py`, ad-hoc `codesign`, `PanTerm.app` layout and binary verification |

Windows interactive window checks (taskbar icon appearance, tray handover, Toast display, hold-on-failed-start, and geometry restore on a Windows desktop) are exercised on a Windows host rather than from headless Linux cross-builds.

## Regenerating icons

PanTerm's desktop icons (`brand/panterm.ico` and `brand/panterm-512.png`) are generated from the transparent-ground PanCode mark (`site/assets/brand/pancode-mark.png`) rather than an opaque black square. Whenever `site/assets/brand/pancode-mark.png` changes:

```bash
python3 -S apps/panterm/scripts/generate-icons.py
```

`build.sh` runs `python3 -S apps/panterm/scripts/generate-icons.py --check` on every build and fails if `brand/panterm.ico` or `brand/panterm-512.png` drifts from `site/assets/brand/pancode-mark.png`.

## Bumping the upstream Rio pin

1. Update `[upstream].tag`, `[upstream].sha` (full 40-character commit hash), and `[panterm].version` (`<rio-version>-<n>`) in `apps/panterm/upstream.lock`. If upstream updated `rust-toolchain.toml`, update `[tools.rust].dist_manifest_sha256` to match the new channel's release manifest. If upstream updated `misc/windows/conhost/fetch.ps1`, update `[packages.conpty]` and member hashes to match.
2. Clone upstream into a temporary directory outside the repository at the new commit and apply each patch in `apps/panterm/patches/` with `git am` (or `git apply --3way`), resolving any conflicts:
   - Check `frontends/rioterm/src/panterm_policy.rs` (`0002-lock.patch`): if upstream added or renamed an `Action` variant, `cargo check` will fail on the exhaustive match until you classify the new variant.
   - Check `0001-identity.patch` for any new user-visible `"Rio"` strings or config paths added upstream.
   - Re-verify `Cargo.lock` in `0001-identity.patch` against the frontend manifest and the `dwrote` dependency in `0003-fonts.patch`.
   - Re-verify notifications, refresh reporting, failed-start holds, geometry and tray handover. For `0010-control.patch` check tab and pane ids, launch variables, Windows quoting, OSC 7 folders, split titles, event delivery and socket cleanup. Check macOS Option and menu dispatch and wheel targeting separately.
3. Export the rebased commits back to `apps/panterm/patches/` in lexical order (`git -c diff.suppressBlankEmpty=true format-patch --no-signature --no-stat --full-index --zero-commit`). Preserve the ownership filenames. The builders stage `panterm.lock`, the icon and six fonts after applying the queue; keep these eight paths out of the patches.
4. Run `apps/panterm/build.sh` from an empty `--work-dir` for every pinned target and verify:
   - `generate-icons.py --check` and `check-glyphs.py` pass,
   - PE icon/version resources and static CRT checks pass on Windows,
   - Linux ELF `GLIBC <= 2.28` and zero `GLIBCXX`/`CXXABI`/`libstdc++` checks pass on Linux,
   - `panterm --version` reports the new PanTerm version, and
   - no `Rio`/`rio` string appears in artifact filenames, PE resources, XTVERSION, `TERM_PROGRAM`, or created paths.
