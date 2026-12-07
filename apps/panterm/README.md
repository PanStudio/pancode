# PanTerm (`apps/panterm/`)

PanTerm is PanCode's single-purpose desktop window, maintained as a small ordered patch queue over a pinned upstream [Rio](https://github.com/raphamorim/rio) release. Rust never enters PanCode's own TypeScript build; PanTerm binaries are built from this directory and shipped as release assets.

## Layout

- `upstream.lock` — Single tracked source of truth for PanTerm's identity and version (`[panterm]`), the pinned upstream Rio tag and full commit SHA (`[upstream]`), pinned build tools (`cargo-xwin`, LLVM, xwin CRT/SDK, Khronos `glslang`, `cargo-zigbuild`, Zig), declared Linux glibc floor (`[linux].glibc_floor`), ConPTY package and member hashes, and embedded fallback fonts. The Rust toolchain channel is read directly from upstream's `rust-toolchain.toml` and never duplicated here.
- `patches/` — Ordered patch queue (`0001-identity.patch` through `0004-backend.patch`), applied with `git apply`. New logic lives in new files to minimize upstream merge conflicts when bumping the pin.
- `brand/` — Generated PanCode app icons (`panterm.ico`, `panterm-512.png`), macOS bundle template (`Info.plist`), embedded font licences (`brand/fonts/`), and `config.toml` (the one configuration template).
- `scripts/generate-icons.py` — Generates and verifies `brand/panterm.ico` (8 32-bit DIB frames, 16–256 px) and `brand/panterm-512.png` from `assets/pancode-app-icon-512.png`.
- `scripts/check-glyphs.py` — Derives PanCode's visible non-ASCII glyph repertoire from the TypeScript AST (`src/interactive`, `src/engine`, `src/core/glyphs.ts`, `src/core/brand*`, `src/core/theme*`) and fails the build if any code point lacks an embedded glyph.
- `build.sh` — Reproducible, isolated builder. Clones the pin, verifies the full commit SHA, applies the patches, checks icon and glyph gates, builds the requested target, verifies Windows PE resources and static CRT imports, and assembles the artifact.

## What each patch gives PanCode

1. **`0001-identity.patch`** — Complete PanCode/PanTerm identity with no user-visible Rio strings:
   - Renames the binary to `panterm`, derives `PANTERM_VERSION` and identity fields from `upstream.lock` (`panterm.lock`), and updates XTVERSION (`PanTerm <version>`), `TERM_PROGRAM=PanTerm`, window title (`PanCode`), desktop app ID (`dev.pancode.PanCode` with case preserved so desktop shells match PanCode's `.desktop` entry), notifications, and panic dialogs.
   - Replaces Rio's Windows-only `winres` build step with host-independent resource compilation (`frontends/rioterm/panterm_build.rs` using `llvm-rc` / `rc.exe`), embedding all 8 icon frames, 1 `GROUP_ICON`, and 1 `VERSIONINFO` resource on any build host and failing the build if the resource cannot be produced.
2. **`0002-lock.patch`** — Single-purpose window lock enforced by the compiler:
   - Classifies every variant of `Action` in an exhaustive `match` with no wildcard arm (`frontends/rioterm/src/panterm_policy.rs`), so an upstream bump adding or renaming an action fails to compile until classified.
   - Strips refused actions (tabs, splits, new windows/processes, config editor, quake window, command palette, Rio's search/vi/hint modes) when building default, platform, mouse, and config binding tables so those chords pass through to PanCode, and drops refused actions again at dispatch and event-loop boundaries (including macOS menus and dock actions).
   - Makes `--config-dir <path>` the sole configuration directory (never reads `RIO_CONFIG_HOME`, `~/.config/rio`, `%LOCALAPPDATA%\rio`, or `$XDG_CONFIG_HOME/rio`), removes `--write-config`, and removes shell fallback so PanTerm exits non-zero with a clear startup error unless `[shell].program` (or `-e` for measurement harnesses) is provided.
3. **`0003-fonts.patch`** — Eliminates the ~540 ms Windows first-paint fallback stall and guarantees zero missing PanCode glyphs:
   - Replaces the `font-kit` system-font walk in `sugarloaf/src/font/windows.rs` with a single cached DirectWrite `IDWriteFontFallback::MapCharacters` lookup via `dwrote` (already in `Cargo.lock`), fixing fallback stalls for arbitrary Unicode output (CJK, emoji, math, symbols) rather than special-casing one glyph.
   - Embeds `DejaVuSansMono.ttf`, `DejaVuSans.ttf`, and `SymbolsNerdFontMono-Regular.ttf` via `sugarloaf/src/font/panterm_embedded.rs` so every glyph in PanCode's repertoire paints on the first frame without consulting system fonts.
4. **`0004-backend.patch`** — Faster Windows GPU startup without requiring environment variables:
   - On Windows, tries `wgpu::Backends::DX12` alone first in `sugarloaf/src/context/panterm_backend.rs` and falls back to `wgpu::Backends::all()` if DX12 fails to produce a surface, adapter, or device. `WGPU_BACKEND` still takes precedence when explicitly set, and translucent windows keep Rio's alpha-capable adapter path.

Configuration stays in `brand/config.toml` rather than patches (`navigation.mode = "Plain"`, `shell-integration = false`, PanCode dark palette, `strategy = "Events"`, `target-fps` left unset).

## Embedded fonts and licences

Upstream Rio bundles `CascadiaCodeNF.ttf` / `CascadiaCodeNFItalic.ttf` (Microsoft Corporation, SIL OFL 1.1; copyright and full SIL OFL 1.1 text copied from upstream into every artifact as `LICENSE-CascadiaCode.txt`). Against PanCode's source-derived glyph repertoire, `CascadiaCodeNF.ttf` has 18 missing visible code points (including `∀` U+2200, `⟳` U+27F3, and `nf-fa-brain` U+EE9C). PanTerm fetches and embeds three redistributable fallback faces at build time (verified by SHA-256 in `upstream.lock`; binaries are not committed to git):

- **DejaVu Fonts 2.37** (`DejaVuSansMono.ttf`, `DejaVuSans.ttf`) — Bitstream Vera / Arev / DejaVu public-domain licence. Full text in `brand/fonts/LICENSE-DejaVu.txt`, shipped alongside every artifact. Covers all 17 standard Unicode gaps in PanCode's repertoire.
- **Nerd Fonts Symbols Only 3.4.0** (`SymbolsNerdFontMono-Regular.ttf`) — MIT licence (`brand/fonts/LICENSE-NerdFonts.txt`) plus third-party glyph-set component notices (`brand/fonts/NOTICE-NerdFonts-Components.txt`, covering Font Awesome, Codicons, Material Design Icons, Octicons, Devicons, Pomicons, Powerline, Weather Icons, Seti-UI, IEC Power Symbols, Font Awesome Extension, and Font Logos), both shipped alongside every artifact. Covers PanCode's opt-in Nerd Font symbols (including U+EE9C).

## Building

`build.sh` requires a Linux x86_64 host with `git`, `curl`, `tar`, `bzip2`, `xz`, `unzip`, `python3` (3.11+), `sha256sum`, `rustup`, and (for Linux builds) `pkg-config`, `fontconfig`, `freetype2`, `xkbcommon`, `libx11`, and `libwayland` development headers. The GLSL-to-SPIR-V shader compiler (`glslangValidator`) is fetched and SHA-256 verified from `upstream.lock`, so no system `glslc`/`glslang-tools` package is needed.

Both `--work-dir` and `--out-dir` must point outside the repository checkout. All downloads, caches (`CARGO_HOME`, `RUSTUP_HOME`, `XWIN_CACHE_DIR`, `XDG_CACHE_HOME`, `TMPDIR`), cloned sources, and build targets stay inside `--work-dir`.

### Windows x64 (cross-built from Linux/WSL)

```bash
apps/panterm/build.sh \
  --target x86_64-pc-windows-msvc \
  --work-dir /path/outside/repo/work \
  --out-dir /path/outside/repo/out \
  --accept-ms-crt-sdk-license
```

- `--accept-ms-crt-sdk-license` is mandatory for Windows builds: `cargo-xwin` accepts the Microsoft Visual Studio CRT and Windows SDK EULA on the caller's behalf to fetch build-time headers and import libraries (which are never redistributed).
- The binary links the MSVC CRT statically (`+crt-static`) while preserving upstream's `--cfg windows_slim_errors`. `build.sh` fails if `llvm-readobj --coff-imports` finds any `MSVCP*`, `VCRUNTIME*`, or `CONCRT*` import, or if `llvm-readobj --coff-resources` does not confirm 8 `ICON`, 1 `GROUP_ICON`, and 1 `VERSIONINFO` resource with PanTerm's identity strings.
- Output lands in `<out-dir>/panterm-x86_64-pc-windows-msvc/` containing `panterm.exe`, pinned `conpty.dll`, `x64/OpenConsole.exe`, and licence/notice files (`LICENSE`, `LICENSE-ConPTY.txt`, `LICENSE-CascadiaCode.txt`, `LICENSE-DejaVu.txt`, `LICENSE-NerdFonts.txt`, `NOTICE-NerdFonts-Components.txt`). `.pdb` debug symbols remain in `--work-dir/target` and are never copied into the artifact.

### Linux x64 (glibc 2.28 floor via `cargo-zigbuild` + Zig)

```bash
apps/panterm/build.sh \
  --target x86_64-unknown-linux-gnu \
  --work-dir /path/outside/repo/work \
  --out-dir /path/outside/repo/out
```

- `build.sh` reads `[linux].glibc_floor` (`2.28`, covering RHEL 8, Ubuntu 20.04, Debian 11, and newer) from `upstream.lock` and builds `--target x86_64-unknown-linux-gnu.2.28` with pinned `cargo-zigbuild` and `zig` (no container daemon or host glibc downgrade required).
- Compiling C++ dependencies (`glslang-sys`, `spirv-cross-sys`, `simdutf`) through `zig c++` links Zig's bundled `libc++`/`libc++abi`/`libunwind` statically, avoiding any `libstdc++.so.6` (`GLIBCXX_*`) host dependency.
- `build.sh` verifies post-build with `objdump -T` and `readelf -V` that no `GLIBC_*` version exceeds `2.28` and that no `GLIBCXX_*`/`CXXABI_*`/`libstdc++` dependency is present.
- Runtime libraries linked dynamically are `libfreetype.so.6` and `libfontconfig.so.1` (only unversioned core FreeType <= 2.6 / Fontconfig <= 2.10 symbols), plus `libvulkan.so.1`, `libwayland-client.so.0` / `libX11.so.6`, and `libxkbcommon.so.0` loaded via `dlopen` at runtime. Installers must check for `glibc >= 2.28` before installing PanTerm on Linux x64.
- Output lands in `<out-dir>/panterm-x86_64-unknown-linux-gnu/` containing `panterm` and the licence files.

Other targets (`aarch64-pc-windows-msvc`, `aarch64-unknown-linux-gnu`, `aarch64-apple-darwin`, `x86_64-apple-darwin`) are intentionally refused until their inputs are pinned and built in CI.

## Regenerating icons

Whenever `assets/pancode-app-icon-512.png` changes:

```bash
python3 apps/panterm/scripts/generate-icons.py
```

`build.sh` runs `generate-icons.py --check` on every build and fails if `brand/panterm.ico` or `brand/panterm-512.png` drifts from the source asset.

## Bumping the upstream Rio pin

1. Update `[upstream].tag`, `[upstream].sha` (full 40-character commit hash), and `[panterm].version` (`<rio-version>-<n>`) in `apps/panterm/upstream.lock`. If upstream updated `misc/windows/conhost/fetch.ps1`, update `[packages.conpty]` and member hashes to match.
2. Clone upstream into a temporary directory outside the repository at the new commit and apply each patch in `apps/panterm/patches/` with `git am` (or `git apply --3way`), resolving any conflicts:
   - Check `frontends/rioterm/src/panterm_policy.rs`: if upstream added or renamed an `Action` variant, `cargo check` will fail on the exhaustive match until you classify the new variant.
   - Check `0001-identity.patch` for any new user-visible `"Rio"` strings or config paths added upstream.
   - Re-verify `Cargo.lock` hunks in `0003-fonts.patch` if upstream bumped `dwrote` or `sugarloaf` dependencies.
3. Export the rebased commits back to `apps/panterm/patches/0001-identity.patch` … `0004-backend.patch` (`git format-patch --no-signature`, keeping each patch scoped to one concern and staging binary assets via `build.sh`, never inside patches).
4. Run `apps/panterm/build.sh` from an empty `--work-dir` for every pinned target and verify:
   - `generate-icons.py --check` and `check-glyphs.py` pass,
   - PE icon/version resources and static CRT checks pass on Windows,
   - `panterm --version` reports the new PanTerm version, and
   - no `Rio`/`rio` string appears in artifact filenames, PE resources, XTVERSION, `TERM_PROGRAM`, or created paths.
