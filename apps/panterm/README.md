# PanTerm (`apps/panterm/`)

PanTerm (`0.5.32-9` in `upstream.lock`) is PanCode's single-purpose desktop window, maintained as an ordered patch queue (`0001-identity.patch` through `0016-wheel-under-pointer.patch`) over a pinned upstream [Rio](https://github.com/raphamorim/rio) release (`v0.5.32`, commit `54f7f9257ba84af84cccfc087fe4be50da6f1ded`). Rust never enters PanCode's own TypeScript build. Linux x64 and Windows x64 binaries are built via `apps/panterm/build.sh` and packaged as deterministic release archives via `apps/panterm/scripts/pack-archive.py`.

## Layout

- `upstream.lock`: single tracked source of truth for PanTerm's identity and version (`[panterm]`), the pinned upstream Rio tag and full commit SHA (`[upstream]`), the pinned Rust release manifest (`[tools.rust]`), pinned build tools (`cargo-xwin`, LLVM, xwin VS channel/manifest/payload/splat digests, Khronos `glslang`, `cargo-zigbuild`, Zig), declared Linux glibc floor (`[linux].glibc_floor`), ConPTY NuGet package and member hashes, and embedded primary and fallback fonts (`[fonts.jetbrains_mono]`, `[fonts.dejavu]`). The Rust toolchain channel is read directly from upstream's `rust-toolchain.toml` and never duplicated here.
- `patches/`: ordered patch queue (`0001-identity.patch` through `0016-wheel-under-pointer.patch`), applied in lexical order with `git apply`. New logic lives in new files to minimize upstream merge conflicts when bumping the pin.
- `brand/`: generated transparent-ground PanCode app icons (`panterm.ico`, `panterm-512.png`), macOS bundle template (`Info.plist`), and embedded font licences (`brand/fonts/`).
- `scripts/generate-icons.py`: pure-stdlib Python generator and verifier for `brand/panterm.ico` (8 32-bit BGRA DIB frames, 16–256 px, transparent ground) and `brand/panterm-512.png` (512×512 RGBA8) from `site/assets/brand/pancode-mark.png`.
- `scripts/check-glyphs.py`: derives PanCode's visible non-ASCII glyph repertoire from the TypeScript AST (`src/interactive`, `src/engine`, `src/core/glyphs.ts`, `src/core/brand*`, `src/core/theme*`) and fails the build if any code point lacks an embedded glyph across `JetBrainsMonoNerdFontMono-Regular.ttf`, `DejaVuSansMono.ttf`, and `DejaVuSans.ttf`.
- `scripts/pack-archive.py`: pure-stdlib Python packager that turns verified `build.sh` output directories into deterministic release archives (`panterm-<version>-linux-x64.tar.gz` and `panterm-<version>-win-x64.zip`, each with a `panterm/` root layout containing the binaries, licences, and `README.md`), checks binary ELF/PE headers and re-reads the staged `.part` archive to verify inner binary SHA-256s before publishing it with a `<archive>.sha256` sidecar and an optional separate `SHA256SUMS` file (`--write-sums`, listing only archives verified in that run).
- `build.sh`: reproducible, isolated builder. Verifies committed brand icons, clones the pin, verifies the full commit SHA, applies `0001`..`0016`, stages `panterm.lock`, `panterm.ico`, and pinned fonts, checks glyph coverage, installs the pinned Rust toolchain from its verified release manifest, builds the requested target, runs post-build binary verification (Windows PE resources and static CRT, or Linux ELF glibc floor and static C++ runtime), and assembles the artifact.

## What each patch gives PanCode

1. **`0001-identity.patch`**: complete PanCode/PanTerm identity with no user-visible Rio strings:
   - Renames the binary to `panterm`, derives `PANTERM_VERSION` and identity fields from `upstream.lock` (`panterm.lock`), and updates XTVERSION (`PanTerm <version>`), `TERM_PROGRAM=PanTerm`, window title (`PanCode`), desktop app ID (`dev.pancode.PanCode` with case preserved so desktop shells match PanCode's `.desktop` entry), notifications, and panic dialogs.
   - Replaces Rio's Windows-only `winres` build step with host-independent resource compilation (`frontends/rioterm/panterm_build.rs` using `llvm-rc` / `rc.exe`), embedding all 8 icon frames, 1 `GROUP_ICON`, and 1 `VERSIONINFO` resource on any build host and failing the build if the resource cannot be produced.
2. **`0002-lock.patch`**: single-purpose PanCode window with PanTerm's own tabs enabled, enforced by the compiler:
   - Classifies every variant of `Action` in an exhaustive `match` with no wildcard arm (`frontends/rioterm/src/panterm_policy.rs`), so an upstream bump adding or renaming an action fails to compile until explicitly classified.
   - Keeps PanTerm's own tab actions enabled (create, close, select, move with `Ctrl+Shift+PageUp` / `Ctrl+Shift+PageDown`, preserved Windows `working_dir` on new tabs, macOS Tab / Dock `New Tab` and `Close Tab`, and `{{ TITLE }}` defaulting to placeholder `PanCode` rather than leaking a launcher wrapper such as `wsl.exe`) so each tab runs the configured `[shell]` (PanCode).
   - On Windows, `Ctrl+V` pastes beside `Ctrl+Shift+V` (outside vi mode), so Windows paste habits and dictation tools such as Handy, which send `Ctrl+V`, paste into PanCode; Linux and macOS keep `Ctrl+V` for the program.
   - Strips refused actions (splits until `0012` reopens them, extra windows/processes, config editor, quake window, command palette, Rio's search/vi/hint modes) from default, platform, mouse, and config binding tables so those chords pass through to PanCode, and drops refused actions again at dispatch, event-loop, and macOS menu boundaries.
   - Makes `--config-dir <path>` the sole configuration and state directory (never reads or writes `RIO_CONFIG_HOME`, `~/.config/rio`, `%LOCALAPPDATA%\rio`, `$XDG_CONFIG_HOME/rio`, or `$XDG_CACHE_HOME/rio` Vulkan pipeline cache), removes `--write-config`, and removes shell fallback so PanTerm exits non-zero with a clear startup error unless `[shell].program` (or `-e` for measurement harnesses) is provided.
3. **`0003-fonts.patch`**: embedded JetBrainsMono Nerd Font Mono primary, DejaVu fallbacks, and fast Windows fallback:
   - Replaces upstream's 2-file variable `CascadiaCodeNF` default with four static `ttfautohint` `JetBrainsMono Nerd Font Mono` v3.4.0 faces (`Regular`, `Bold`, `Italic`, `BoldItalic`) in `sugarloaf/src/font/panterm_embedded.rs` and sets `DEFAULT_FONT_FAMILY = "jetbrainsmononerdfontmono"`, without linking Cascadia Code bytes into release binaries.
   - Embeds `DejaVuSansMono.ttf` and `DejaVuSans.ttf` as fallbacks so every code point in PanCode's repertoire paints on the first frame without consulting system fonts.
   - Replaces the `font-kit` system-font walk in `sugarloaf/src/font/windows.rs` with a single cached DirectWrite `IDWriteFontFallback::MapCharacters` lookup via `dwrote` (already in `Cargo.lock`), eliminating the Windows first-paint fallback stall for arbitrary Unicode output (CJK, emoji, math, symbols).
4. **`0004-backend.patch`**: faster Windows GPU startup without requiring environment variables:
   - On Windows, tries `wgpu::Backends::DX12` alone first in `sugarloaf/src/context/panterm_backend.rs` and falls back to `wgpu::Backends::all()` if DX12 fails to produce a surface, adapter, or device. `WGPU_BACKEND` still takes precedence when explicitly set, and translucent windows keep Rio's alpha-capable adapter path.
5. **`0005-notifications.patch`**: hardened OSC 9 / OSC 777 native OS notifications with PanCode identity:
   - Strips invalid XML 1.0 control characters and XML-escapes payloads before `XmlDocument::LoadXml` in `rio-notifier/src/panterm.rs` so arbitrary terminal or shell text is never silently dropped on Windows; binds the in-process AUMID `dev.pancode.PanCode` via `SetCurrentProcessExplicitAppUserModelID` in `frontends/rioterm/src/main.rs` (no disk or registry writes).
   - Sends freedesktop `desktop-entry` (`dev.pancode.PanCode`) alongside `app_name = "PanCode"` and `app_icon = "dev.pancode.PanCode"` on Linux D-Bus notifications, uses monotonic `UNNotificationRequest` identifiers on macOS, and accepts both 4-param `OSC 777;notify;<title>;<body>` and 3-param `OSC 777;notify;<title>` alongside OSC 9 (preserving `9;4` progress and `9;9` cwd).
6. **`0006-refresh-report.patch`**: monitor refresh-rate reporting over DEC private mode 7701:
   - Implements `CSI ? 7701 h` / `l` and `DECRQM` (`CSI ? 7701 $ p`) with `frontends/rioterm/src/panterm_refresh.rs`.
   - Replies immediately with `CSI ? 7701 ; <millihertz> n` (0 when the platform does not report a positive refresh rate) and broadcasts updated reports to every subscribed tab whenever the window's monitor refresh rate changes (move, resize, scale factor change, focus, un-occlusion, or Wayland output enter/leave), updating `vblank_interval` alongside it.
7. **`0007-hold-on-failed-start.patch`**: hold pane open on abnormal child exit:
   - Fixes Linux PTY master `EIO` exit collection in `rio-vt` and `teletypewriter` (`waitpid(WNOHANG)`) so fast child exits deliver their real exit status instead of failing with `EIO`.
   - Tracks decoded Unix exit codes/signals, Windows exit codes, and PTY reader errors in `frontends/rioterm/src/panterm_exit.rs` and holds the pane open with a clear exit notice whenever the launched command exits abnormally (such as a startup config error) until the user presses a key or closes the window. Clean exits (code 0) still close normally unless `--hold` / `hold = true` is set.
8. **`0008-window-geometry.patch`**: maximized first launch and persisted window geometry:
   - Opens maximized in the monitor work area on first launch (when no saved state exists in `--config-dir`) unless `window.mode = "Fullscreen"` or explicit `window.columns`/`rows` are configured.
   - Tracks unmaximized logical size, physical outer position, and maximized state in `frontends/rioterm/src/panterm_geometry.rs`, atomically saves them to `<config-dir>/window-state.toml` on close (filtered out of `watcher.rs` so saving never triggers a config reload), and restores/clamps geometry on subsequent launches while dropping stale off-screen coordinates if monitors change.
9. **`0009-tray.patch`**: close-to-tray on Windows (`frontends/rioterm/src/panterm_tray.rs`):
   - Closing the window while any tab's command still runs hides it; with no command running, close quits as before. A notification-area icon (the PanCode icon, resource 1) shows the window on a left click and offers Open PanCode, New tab and Quit PanCode on a right click; Quit hangs up every tab as a window close did, and the icon comes back after Explorer restarts.
   - One running instance per `--config-dir`, coordinated by a per-directory `Local\PanTerm.Tray.<hash>` mutex. A plain second start waits briefly for the owner's hidden callback window, grants foreground rights to the owner PID with `AllowSetForegroundWindow`, and exits once the owner acknowledges the show message. A second start with `-e` or `--working-dir` (Jump List actions) forwards its command, absolute working directory, title, hold, and launcher-window state over `WM_COPYDATA`; the owner loads its config and applies them as a direct start would, then opens a new window under the same tray icon, and every window hides to that tray icon alike. Both handovers use `SendMessageTimeoutW`, so a launch the owner does not acknowledge (a hung owner, a config that fails to load or names no program, a working directory that cannot be made absolute) opens its own window instead of being dropped.
   - `--hidden` (Windows only) starts the first window hidden (deferring maximize/fullscreen and uncloak until the first show), so a sign-in entry boots the command before the first click; if Explorer is not ready yet at sign-in, the callback window stays registered for `TaskbarCreated` and close-to-tray activates only after `Shell_NotifyIconW(NIM_ADD)` succeeds. A `--hidden` start that finds a running instance exits. No disk or registry writes; other platforms are unchanged.
10. **`0010-control.patch`**: local control channel for PanTerm's own tabs (`frontends/rioterm/src/panterm_control.rs`):
   - The instance that owns `--config-dir` listens on `<base>/pancode/control-<hash>.sock` (a `0600` unix socket inside a `0700` user-owned directory under `$XDG_RUNTIME_DIR`, or the macOS per-user temp dir, falling back to `<config-dir>/control.sock`, as updated in `0015`) on Linux and macOS, or on `\\.\pipe\PanTerm.Control.<hash>` (a local named pipe whose DACL allows only the current user, `<hash>` being `0009`'s per-directory hash) on Windows. File permissions are the only authentication. A start that finds a live owner runs without a channel; the socket is removed on exit.
   - Every tab's child gets `PANTERM_TAB` (its tab id) and, while this instance owns the channel, `PANTERM_CONTROL` (the socket path or pipe name); both are cleared at start so a nested PanTerm never inherits its parent's channel, and on Windows `WSLENV` names both so they reach PanCode inside WSL.
   - One request per connection and one reply, each a little-endian `u32` byte length followed by UTF-8 fields that each end in NUL (`0009`'s handover encoding). Replies start with `ok`, or `error` and a message. `list` answers `id`, `selected` (`1`/`0`) and `title` per tab; `new`, `cwd`, `title`, `program`, `args`... opens a tab in the focused window running that command (the configured `[shell]` when none) and answers its `id`; `send`, `id`, `text` writes `text` to the tab as typed (`\r` is Enter); `focus`, `id` selects the tab and raises its window.
   - `panterm [--config-dir <dir>] --control <field>...` is the client for shells and for PanCode inside WSL, which cannot open a Windows named pipe but can run `panterm.exe`: it sends the fields to `$PANTERM_CONTROL` (or the channel resolved from `--config-dir`), prints the reply fields each ending in NUL, and exits 0 on `ok`, 1 on `error`, and 2 when the channel is unreachable.
11. **`0011-option-as-alt.patch`**: layout-aware macOS Option (`rio-window/src/platform_impl/macos/panterm_option.rs`):
   - `option-as-alt = "auto"` (`OptionAsAlt::Auto`) makes left Option Alt and keeps right Option for the layout's text when the active keyboard layout types some printable ASCII only with Option or Option+Shift (German `@ [ ] { } | \`, British `#`); otherwise both Option keys are Alt, as on US and ABC. It reads the layout with `TISCopyCurrentKeyboardLayoutInputSource` and `UCKeyTranslate` over every key with a fresh dead-key state, caches the result by input source ID and keyboard type, and reads it again before the next key after either changes. A layout without Unicode key data resolves to left and logs that once.
   - Each macOS key event carries the Option behavior rio-window applied to it (`KeyEventExtMacOS::option_as_alt`), and the ESC-prefix decision in `screen/mod.rs` reads that value instead of testing the config string again. `both`, `left`, `right` and `none` behave as before.
12. **`0012-control-v2.patch`**: panes and control v2 (`frontends/rioterm/src/panterm_control.rs`, `frontends/rioterm/src/layout/panterm_share.rs`):
   - Reopens splits, reversing only the pane parts of `0002`: split right or down, select, move the divider and close panes, each running the configured `[shell]`. Linux and Windows keep no default split chords; macOS gets `Cmd+D` / `Cmd+Shift+D` and Split Right / Split Down in the Tab menu.
   - Gives every tab an id from Rio's route id counter (`Context::tab_id`), so tab and pane ids never collide. A pane's child sees `PANTERM_TAB` (its tab id) and `PANTERM_PANE` (its pane id); `WSLENV` names both.
   - Control v2 over `0010`'s channel and framing. A surface record is `kind` (`tab`/`pane`), `id`, `tab`, `focused` (the selected tab, or the active pane of its tab), `title`, `cwd` and `pid` (Unix; Windows reports the directory a pane was opened in), `exit` (a held pane's exit code; a signal is 128 plus its number) and `tag`. `list` answers every record, per window each tab then its panes in view order; `open`, `cwd`, `title`, `tag`, `program`, `args`... opens a tab and answers its tab and pane ids (it replaces `new`, so a tagged request fails cleanly against an older PanTerm); `split`, `target`, `dir` (`right`/`down`), `ratio`, `cwd`, `tag`, `program`, `args`... answers the new pane's id; `close` (a window's last tab is refused), `focus` (raises the window only while it is visible, so a PanTerm closed to the tray or started `--hidden` stays hidden), `title` (tabs), `resize` (a pane's share of its split, 0.1 to 0.9) and `send` take an id. A tag is the creator's opaque string, kept until the surface closes.
   - `events` keeps its connection and streams `opened` (with a record), `closed`, `exited` (pane and code), `focus` and `title` frames; the event loop compares what its subscribers last heard after every event batch and control request, and reports a child's exit when `RioEvent::ChildExited` records it.
   - `panterm --control-relay` keeps one bridge open for PanCode inside WSL: stdin and stdout carry frames with a leading sequence field, each request gets its own connection and thread, the relay answers `unreachable` when the channel cannot be opened and a bare sequence when a request's connection ends, and it exits when stdin closes.
13. **`0013-pane-env-and-cwd.patch`**: launch environment, each pane's folder and whole Windows arguments (`frontends/rioterm/src/panterm_control.rs`, `rio-vt/src/performer/osc.rs`, `teletypewriter/src/windows/mod.rs`):
   - `open-tab`, `cwd`, `title`, `tag`, `n`, `NAME=value`..., `program`, `args`... and `open-pane`, `target`, `dir`, `ratio`, `cwd`, `tag`, `n`, `NAME=value`..., `program`, `args`... replace `0012`'s `open` and `split`: the `n` variables reach only the new pane's program, on top of PanTerm's environment (`ContextManager::create_context` adds them before `PANTERM_TAB` and `PANTERM_PANE`). A name starting `PANTERM_`, equal to `WSLENV`, or containing `:` or `/` is refused, and an entry's value never appears in an error. On Windows the pane's `WSLENV` also names every variable, so a `wsl.exe` program carries them into WSL. The renamed verbs make an older PanTerm answer a request as unknown, which PanCode reports as outdated, instead of running the count as the program.
   - A pane's `cwd` in `list` and `opened` is the directory it last reported by OSC 7 (`Crosswords::current_directory`, a host naming another machine ignored as Rio already does), else on Unix its foreground process's directory, else the directory it was opened in. Windows PanTerm thereby knows the folder of a shell or PanCode running in WSL.
   - Windows keeps a reported path's leading slash unless a drive letter follows it, so a WSL program's `/home/me` is no longer read as `home/me`.
   - Windows quotes a pane's program and each argument by the Microsoft C runtime's rules (`CommandLineToArgvW`) when it holds whitespace or a quote (`teletypewriter/src/windows/mod.rs`), so a WSL `--cd` folder or a `sh -c` script with spaces reaches the program as one argument, as on Unix; plain arguments are written as before.
14. **`0014-list-current-pane-titles.patch`**: a split pane's current title in `list` and `title` events (`frontends/rioterm/src/context/mod.rs`, `frontends/rioterm/src/panterm_control.rs`):
   - PanTerm renders the title of a pane that is not its tab's current pane lazily, when the pane surfaces. The control channel now renders those stale panes before it reads them (`ContextManager::render_dirty_titles`, called from `surfaces()`), so a split peer's title is the one its program last set, and its `title` event arrives without a focus change.
15. **`0015-macos-menu-and-control-errors.patch`**: macOS menu key allowlist compliance, direct menu dispatch, window-named control errors, and hashed Unix control socket path (`rio-window/src/event.rs`, `rio-window/src/application.rs`, `rio-window/src/event_loop.rs`, `rio-window/src/platform_impl/macos/menu.rs`, `rio-window/src/platform_impl/macos/app_delegate.rs`, `frontends/rioterm/src/application.rs`, `frontends/rioterm/src/main.rs`, `frontends/rioterm/src/panterm_control.rs`):
   - Removes AppKit menu key equivalents for Hide, Hide Others, Quit, Split Right and Split Down while keeping every menu item clickable, so those chords pass through to PanCode.
   - Replaces synthesized-key `Event::HookEvent` menu handling with direct `Event::MenuAction` dispatch so allowlisted menu shortcuts (Copy, Paste, New Tab, Close Tab) and clickable-only menu items (Split Right, Split Down) never depend on the keybinding table.
   - Renames the two control-channel timeout/exit errors from `"PanTerm ..."` to `"The PanCode window ..."`.
   - Moves the Unix control socket to `<base>/pancode/control-<16-hex-hash>.sock` under a private user-owned runtime dir (no group or other access; `$XDG_RUNTIME_DIR`, or the macOS per-user temp dir) when its byte length fits `sun_path`, refusing an unsafe existing `pancode` dir, falling back to `<config-dir>/control.sock` when that fits, and resolving `--config-dir` to an absolute path once at startup before any `chdir`; listener and `panterm [--config-dir <dir>] --control` share `imp::channel_path`.
16. **`0016-wheel-under-pointer.patch`**: mouse wheel and trackpad scrolling routed to the split pane under the pointer without moving focus (`frontends/rioterm/src/application.rs`, `frontends/rioterm/src/layout/mod.rs`, `frontends/rioterm/src/mouse/mod.rs`, `frontends/rioterm/src/screen/mod.rs`):
   - Resolves the hovered split pane via `ContextGrid::find_context_at_position` without changing `ContextGrid::current`, so vertical and horizontal wheel and trackpad scroll events go to the pane under the pointer while keyboard focus and `PgUp`/`PgDn` stay on the selected pane.
   - Programs requesting mouse reports receive wheel events with cell coordinates inside the hovered pane using that pane's own modes (SGR, normal/UTF-8, X10, alternate scroll); plain shell panes scroll their own history and notify their own scrollbar.
   - Scopes `Mouse::accumulated_scroll` to the last scrolled pane's `route_id` so leftover sub-cell scroll distance never carries across panes, and keeps pointer-over-divider, margin, tab bar, outside-window, and in-progress drag selections on the selected pane.

Configuration stays out of the Rust patches and is generated by `pantermConfigFiles` in `src/lib/panterm/config.ts` (`config.toml` with `navigation.mode = "Tab"`, `hide-if-single = false`, `[title]` `content = "{{ TITLE }}"` / `placeholder = "PanCode"`, `shell-integration = false`, `[fonts]` `JetBrainsMono Nerd Font Mono` size 15 with `calt`/`liga` and `use-drawable-chars = true`, `strategy = "Events"`, `[cursor]` `Block` / `blinking = false`, `[window]` `decorations = "Enabled"` / `opacity = 1.0` / `colorspace = "srgb"`, `[shell]`, and `[adaptive-theme]`, `option-as-alt` from `interface.optionAsAlt` on macOS and `both` elsewhere, plus `[bindings]` holding the ten-action window allowlist and `ReceiveChar` unbinds for every other default, alongside `themes/pancode-dark.toml` and `themes/pancode-light.toml` generated from `src/core/theme-token-hex.ts`; `target-fps` stays unset and first-launch maximized geometry persists in `<config-dir>/window-state.toml`).

## Embedded fonts and licences

PanTerm fetches and embeds six TTF files at build time (all archives and extracted members verified by SHA-256 in `upstream.lock`; font binaries are not committed to Git, and upstream `CascadiaCodeNF` is neither embedded nor shipped):

- **JetBrainsMono Nerd Font Mono** (JetBrains Mono 2.304 patched with Nerd Fonts 3.4.0: `Regular`, `Bold`, `Italic`, `BoldItalic`, 4 static `ttfautohint` faces): primary embedded monospace family with contextual programming ligatures (`calt`, `liga`), all 10,410 Nerd Fonts 3.4.0 Mono icons (including `nf-fa-brain` U+EE9C), and native `∀` (U+2200). Licensed under SIL OFL 1.1 (`brand/fonts/LICENSE-JetBrainsMono.txt`, hash-verified against the downloaded archive's `OFL.txt`) plus the MIT Nerd Fonts patch licence (`brand/fonts/LICENSE-NerdFonts.txt`) and third-party glyph-set component notices (`brand/fonts/NOTICE-NerdFonts-Components.txt`), all shipped alongside every artifact.
- **DejaVu Fonts 2.37** (`DejaVuSansMono.ttf`, `DejaVuSans.ttf`): Bitstream Vera / Arev / DejaVu public-domain licence (`brand/fonts/LICENSE-DejaVu.txt`, shipped alongside every artifact). Covers the remaining PanCode Unicode symbols absent from JetBrains Mono (17 arrows/geometric/star symbols plus `⟳` U+27F3 and Braille fallback when `use-drawable-chars` is off).

See `brand/fonts/README.md` for the per-file breakdown. `scripts/check-glyphs.py` enforces zero missing code points across PanCode's source-derived repertoire on every build (130/130 code points).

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

- `--accept-ms-crt-sdk-license` is mandatory for Windows builds: `cargo-xwin` accepts the Microsoft Visual Studio CRT and Windows 11 SDK EULA on the caller's behalf to fetch build-time headers and import libraries (which are never redistributed). `build.sh` verifies the Visual Studio channel manifest, `VisualStudio.vsman`, the CRT/SDK payload table, and the splatted `xwin/` sysroot tree against the SHA-256 pins in `upstream.lock`.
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

## Build verification (`0.5.32-9`, `0001`..`0016`)

CI builds and verifies all four PanTerm release archives on version-branch pushes (`panterm (linux, windows)` via `apps/panterm/build.sh` and `scripts/pack-archive.py`, and `panterm (macos)` via `apps/panterm/macos/build.sh`):

| Target | Archive | Automated checks |
| --- | --- | --- |
| `linux-x64` | `panterm-0.5.32-9-linux-x64.tar.gz` | `generate-icons.py --check`, `check-glyphs.py`, `GLIBC <= 2.28`, zero `GLIBCXX`/`CXXABI`/`libstdc++`, `panterm --version` = `panterm 0.5.32-9`, deterministic archive and inner binary SHA-256 verification |
| `win-x64` | `panterm-0.5.32-9-win-x64.zip` | `generate-icons.py --check`, `check-glyphs.py`, 8 transparent `ICON` / 1 `GROUP_ICON` / 1 `VERSIONINFO` PE resources, static CRT (zero `MSVCP`/`VCRUNTIME`/`CONCRT`), pinned ConPTY `1.25.261109001` member hashes, deterministic archive and inner binary SHA-256 verification |
| `darwin-arm64`, `darwin-x64` | `panterm-0.5.32-9-darwin-{arm64,x64}.tar.gz` | `generate-icons.py --check`, `check-glyphs.py`, ad-hoc `codesign`, `PanTerm.app` layout and binary verification |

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
   - Re-verify `Cargo.lock` hunks in `0003-fonts.patch` if upstream bumped `dwrote` or `sugarloaf` dependencies.
   - Re-verify `0005-notifications.patch` (`rio-notifier/src/panterm.rs`), `0006-refresh-report.patch` (`panterm_refresh.rs` + DEC mode 7701), `0007-hold-on-failed-start.patch` (`panterm_exit.rs` + Linux PTY `EIO` exit collection), `0008-window-geometry.patch` (`panterm_geometry.rs` + `watcher.rs` filter), `0009-tray.patch` (`panterm_tray.rs`, the `CloseRequested` hook in `application.rs`, `RioEvent::PantermTray`), `0010-control.patch` (`panterm_control.rs`, `RioEvent::PantermControl`, the `PANTERM_TAB` push in `context/mod.rs`, and the socket and tray icon removal in `Application::exiting`), `0011-option-as-alt.patch` (`panterm_option.rs`, `KeyEventExtra::option_as_alt`, and the `alt_send_esc` match in `screen/mod.rs`), `0012-control-v2.patch` (`panterm_control.rs`, `layout/panterm_share.rs`, `bindings/mod.rs` Linux/Windows split-chord removal, `Context::tab_id` and the `create_context` tab argument in `context/mod.rs`, the `sync` call in `about_to_wait` and the `exited` call on `RioEvent::ChildExited` in `application.rs`), `0013-pane-env-and-cwd.patch` (`launch_env` in `create_context`, the `Crosswords::current_directory` read in `panterm_control.rs`, the Windows drive check in `rio-vt/src/performer/osc.rs`, and `quote_arg` in `teletypewriter/src/windows/mod.rs`), `0014-list-current-pane-titles.patch` (`ContextManager::render_dirty_titles` in `context/mod.rs` and `surfaces()` in `panterm_control.rs`), `0015-macos-menu-and-control-errors.patch` (`MenuAction` in `rio-window` and `frontends/rioterm/src/application.rs`, stripped non-allowlist equivalents in `menu.rs`, direct `app_delegate.rs` handlers, and `"The PanCode window"` control errors in `panterm_control.rs`), and `0016-wheel-under-pointer.patch` (`scroll_target_node`, `scroll_lines`, `scroll_node`, and `mouse_report_for` in `screen/mod.rs`, `context_with_computed_dimension` in `layout/mod.rs`, `accumulated_scroll_route` and `inside_window` in `mouse/mod.rs`, and `MouseWheel`/`CursorMoved`/`CursorLeft` in `application.rs`).
3. Export the rebased commits back to `apps/panterm/patches/0001-identity.patch` … `0016-wheel-under-pointer.patch` (`git format-patch --no-signature`, keeping each patch scoped to one concern and staging binary assets via `build.sh`, never inside patches).
4. Run `apps/panterm/build.sh` from an empty `--work-dir` for every pinned target and verify:
   - `generate-icons.py --check` and `check-glyphs.py` pass,
   - PE icon/version resources and static CRT checks pass on Windows,
   - Linux ELF `GLIBC <= 2.28` and zero `GLIBCXX`/`CXXABI`/`libstdc++` checks pass on Linux,
   - `panterm --version` reports the new PanTerm version, and
   - no `Rio`/`rio` string appears in artifact filenames, PE resources, XTVERSION, `TERM_PROGRAM`, or created paths.
