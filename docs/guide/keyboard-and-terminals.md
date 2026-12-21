# Keyboard and Terminals

This guide explains how PanCode's global shortcuts work across terminal emulators, integrated editor terminals, multiplexers, and US or Greek keyboard layouts. For the full keybinding inventory, editor keys, and `Ctrl+C` semantics, see [Commands and modes](commands-and-modes.md#keybindings).

PanCode works in any terminal. Its keys are complete in the PanCode window; elsewhere a host may take a key, and PanCode then spells the actions menu route in hints and in `/help`, and says so once at start.

## Global shortcuts on the `?` card

Press `?` on an empty composer to open the key card. One rule governs the key map: `Alt+<letter>` is PanCode's modifier for actions and each such action has the same `Ctrl+G` menu letter (`Ctrl+\` in hosts that intercept `Ctrl+G`), while `Ctrl` edits text and talks to the terminal, and empty-composer prefixes stay single characters or arrows without `Alt`.

Named exceptions to that rule, with each action's second route:

- `pancode.thinking.cycle`: `Shift+Tab` (menu `t`, `/thinking`)
- `pancode.editor.clear`: `Ctrl+X` (control byte, every terminal)
- `pancode.dictation.toggle`: `Ctrl+Space` (`/voice start|stop`)
- `pancode.leader`: `Ctrl+G` (`Ctrl+\` on hosts that intercept `Ctrl+G`)
- `pancode.exit`: `Ctrl+D` (`/quit`)
- `pancode.suspend`: `Ctrl+Z` (Unix job control; unavailable on Windows)
- Readline `Alt` editing keys from `pi-tui`: `Alt+Left` (`Ctrl+Left`), `Alt+F`/`Alt+Right` (`Ctrl+Right`), `Alt+Backspace` (`Ctrl+W`, `Ctrl+Backspace`), `Alt+D`/`Alt+Delete` (`Ctrl+Delete`), `Alt+Y` (Alt-only readline exception), and `Alt+Enter` (`Ctrl+J`, `Shift+Enter`)

On an unidentified terminal (such as an SSH session with no `LC_TERMINAL`), PanCode assumes `Alt` arrives; `/doctor` shows what was detected, and `Ctrl+G` covers any key that does not arrive.

| Direct key | Menu letter | Action | Slash command |
| --- | --- | --- | --- |
| `Alt+M` | `m` | Model picker | `/model` |
| `Shift+Tab` | `t` | Cycle thinking effort | `/thinking` |
| `Alt+O` | `o` | Cycle output detail (compact, standard, detailed) | |
| `Alt+L` | `l` | Toggle the Hub | `/hub` |
| `Alt+U` | `u` | Open or fold session Details | |
| `Alt+1`–`Alt+5` | `1`–`5` | Panels: Chat, Agents, Tasks, Board, Views (the open panel's own key returns to Chat) | `/fleet`, `/tasks`, `/board`, `/views` |
| `Alt+S` | `s` | Send now (interrupt with draft or flush queue) | |
| `Alt+Q` | `q` | Queue navigator | |
| `Alt+G` | `g` | Edit draft in `$VISUAL` or `$EDITOR` | |
| `Ctrl+X` | | Clear draft (`Ctrl+_` undoes) | |
| `Alt+B` | `b` | Send the innermost running command or dispatch to the background | |
| `Alt+A` | `a` | Rotate inline next-prompt suggestions on an empty composer (`Ctrl+G A`) | |
| `Alt+~` | | Open a focused quick shell pane in the PanCode window (50/50 split; also listed in the actions menu) | |
| | `x` | Dismiss oldest notification | |
| | `y` | Toggle default / YOLO autonomy for this session | |

On an empty composer, `/` opens commands, `!` runs a shared shell command, `!!` runs a private shell command, `@` attaches a file (`→` on a file row opens a [read-only viewer](panes-and-files.md#viewing-files-from-the-composer)), `Tab` accepts a visible inline next-prompt suggestion, `↓` opens Agents, `→` opens Tasks, and `Esc` stops a run (or dismisses an inline suggestion when idle). From top-level Agents or Tasks, `←` or `Esc` returns to chat (in Agents, `↑` also returns when selection cannot move to another run or tab); in the PanCode window, `p` pops out `/tasks` into a pane. One `Ctrl+C` clears a non-empty composer (`Ctrl+_` undoes), while pressing `Ctrl+C` twice on an empty composer exits. On macOS, the composer also supports `Cmd+Left` (line start), `Cmd+Right` (line end), `Cmd+Backspace` (delete to line start), and `Cmd+Delete` (delete to line end). Outside the card, `Ctrl+D` exits an empty idle composer (`/quit`), `Ctrl+Z` suspends PanCode on Unix (resume with `fg`; unavailable on Windows), and the actions menu also offers fullscreen viewport entries (`z` undo, `r` search, `p` and `n` page up and down, `Home` and `End` top and bottom).

## The actions menu leader and host detection

The default actions menu leader is `Ctrl+G`. Pressing it opens a visible menu with no timeout: type the action's letter, or pick an entry with arrow keys and `Enter`. Pressing the leader again, `Esc`, or `Ctrl+C` closes the menu without cancelling an active turn.

At interactive startup, PanCode inspects environment variables and the host platform to identify the terminal layer and any multiplexer layer running above it (for example, `Windows Terminal › herdr` or `VS Code › tmux`).

- **Hosts that take `Ctrl+G`:** In VS Code (`TERM_PROGRAM=vscode`) and zellij (`ZELLIJ`), PanCode binds `Ctrl+\` as the primary leader and keeps `Ctrl+G` bound as a secondary leader so hosts that deliver `Ctrl+G` still work. `Ctrl+\` (`0x1c`, kitty `CSI 92;5u`) does not collide with pi-tui defaults, VS Code's shell-skip list, zellij, tmux, screen, herdr, Windows Terminal, GNOME Terminal, or Konsole; raw mode disables `SIGQUIT`, and the key sits in the same physical position on US and Greek keyboards.
- **Hosts that compose Option or steal `Alt` mnemonics:** For every `Alt+<letter>` chord the host intercepts by default, PanCode spells the leader route (`Ctrl+G <letter>` or `Ctrl+\ <letter>`) in hints and on the `?` card, shows a one-line host configuration hint at the bottom of the `?` card, and prints a startup notice when defaults collide.
- **Stacked layers:** Terminal variables such as `WT_SESSION`, `KITTY_WINDOW_ID`, `KONSOLE_VERSION`, and `TERM_PROGRAM` often survive inside a multiplexer. When tmux (>= 3.2, `TERM_PROGRAM=tmux`) or herdr (`TERM_PROGRAM=herdr`) overwrites `TERM_PROGRAM`, PanCode falls back to inherited signals (`VSCODE_INJECTION`, `VSCODE_IPC_HOOK_CLI`, `__CFBundleIdentifier`, `LC_TERMINAL`, `GHOSTTY_RESOURCES_DIR`, and `TERM=xterm-ghostty`) to recover the outer terminal. When multiple layers are detected, `Ctrl+\` becomes the primary leader if any layer intercepts `Ctrl+G`, affected `Alt` letters are the union across layers, and host hints join with `; `.
- **Customising bindings:** Open `/settings` › **Chat and display** › **Keyboard** (`interface.keybindings`) to edit the key map for the session, the project (`.pancode/settings.local.yaml`), or your user settings. Edits reload live. An explicit user binding for `pancode.leader` overrides the host default; setting `pancode.leader: []` disables the actions menu.
- **Checking your current host:** Run `pancode doctor --verbose` (or `/doctor`; see [Doctor](doctor.md)) and read the `keys` row to see the detected host stack, active leader, whether `Alt` is native or routed through the menu, CSI-u support, and the setting hint for your terminal.

## PanCode window shortcuts

In the PanCode window, the managed window configuration keeps only the ten allowlisted window actions below and unbinds every other terminal default (such as `Alt+Enter`, `Shift+Home`/`End`/`PgUp`/`PgDn`, `Ctrl+Shift+PgUp`/`PgDn`, `Shift+Insert` on Linux, `Ctrl+Backspace` on Windows and WSL, and `Cmd+Q`, `Cmd+H`, `Cmd+Option+H`, `Cmd+D`, `Cmd+Shift+D`, and `Cmd+1` through `Cmd+9` on macOS) so those keys reach PanCode. A build-time hygiene check (`check-hygiene`) refuses any collision between this allowlist and PanCode's TUI keybinding registry.

| Action | Linux | Windows and WSL | macOS |
| --- | --- | --- | --- |
| Copy | `Ctrl+Shift+C` | `Ctrl+Shift+C` | `Cmd+C` |
| Paste | `Ctrl+Shift+V` | `Ctrl+Shift+V`, `Ctrl+V`, `Shift+Insert` | `Cmd+V` |
| New tab | `Ctrl+Shift+T` | `Ctrl+Shift+T` | `Cmd+T` |
| Close tab (closes the tab) | `Ctrl+Shift+W` | `Ctrl+Shift+W` | `Cmd+W` |
| Next tab | `Ctrl+Tab`, `Ctrl+Shift+]` | `Ctrl+Tab`, `Ctrl+Shift+]` | `Ctrl+Tab`, `Cmd+Shift+]` |
| Previous tab | `Ctrl+Shift+Tab`, `Ctrl+Shift+[` | `Ctrl+Shift+Tab`, `Ctrl+Shift+[` | `Ctrl+Shift+Tab`, `Cmd+Shift+[` |
| Font size up | `Ctrl+=`, `Ctrl++` | `Ctrl+=`, `Ctrl++` | `Cmd+=`, `Cmd++` |
| Font size down | `Ctrl+-` | `Ctrl+-` | `Cmd+-` |
| Font size reset | `Ctrl+0` | `Ctrl+0` | `Cmd+0` |
| Fullscreen | `F11` | `F11` | `Ctrl+Cmd+F` |

On Windows and WSL, `Ctrl+Backspace` and `Alt+Enter` pass through to PanCode instead of being consumed by the window. On macOS, the window owns the same ten actions as elsewhere: `Cmd+Q`, `Cmd+H`, `Cmd+Option+H`, `Cmd+D` and `Cmd+Shift+D` pass through to PanCode, while Quit, Hide, Hide Others, Split Right and Split Down stay clickable in the menus.

## Per-terminal reference

| Host | Detection signal | What the host takes | What PanCode does | Setting to change |
| --- | --- | --- | --- | --- |
| VS Code (Windows, Linux) | `TERM_PROGRAM=vscode`, `VSCODE_INJECTION`, or `VSCODE_IPC_HOOK_CLI` | May take `Ctrl+G` (`workbench.action.gotoLine`) and `Ctrl+K` chords depending on shell-skip and chord settings | Uses `Ctrl+\` first (`Ctrl+G` secondary); native `Alt+<letter>` | Use `Ctrl+\` for the actions menu |
| VS Code (macOS) | `TERM_PROGRAM=vscode`, `VSCODE_INJECTION`, or `VSCODE_IPC_HOOK_CLI` on macOS | May take `Ctrl+G`; Option composes characters (`µ`, `ø`, `¬`, ...) and `Option+E`/`U` are dead keys | Uses `Ctrl+\` first (`Ctrl+G` secondary); spells `Ctrl+\ <letter>` hints for all `Alt` letters | `"terminal.integrated.macOptionIsMeta": true` |
| Windows Terminal | `WT_SESSION` or `WT_PROFILE_ID` | `Alt+Enter`, `Alt+Space`, and `Ctrl+Shift` chords (none on the `?` card) | Uses `Ctrl+G`; native `Alt+<letter>`; `Ctrl+J` is the portable composer newline | None needed for card shortcuts |
| PowerShell / conhost | Windows without `WT_*` or `TERM_PROGRAM` | `Ctrl+Z` suspend (unavailable on Windows) | Uses `Ctrl+G`; native `Alt+<letter>` | None needed for card shortcuts |
| Terminal.app (macOS) | `TERM_PROGRAM=Apple_Terminal` or `__CFBundleIdentifier=com.apple.Terminal` | Option composes characters; `Option+E` and `Option+U` are dead keys | Uses `Ctrl+G`; spells `Ctrl+G <letter>` hints for all `Alt` letters | Settings › Profiles › Keyboard › **Use Option as Meta key** |
| iTerm2 (macOS) | `TERM_PROGRAM=iTerm.app`, `LC_TERMINAL=iTerm2`, or `__CFBundleIdentifier=com.googlecode.iterm2` | Left Option defaults to Normal (composes characters) | Negotiates CSI-u; uses `Ctrl+G`; spells `Ctrl+G <letter>` hints for all `Alt` letters | Settings › Profiles › Keys › General › Left Option key: **Esc+** |
| Ghostty | `TERM_PROGRAM=ghostty`, `GHOSTTY_RESOURCES_DIR`, or `TERM=xterm-ghostty` | On macOS, Option composes characters by default | Negotiates kitty / CSI-u; uses `Ctrl+G`; on macOS spells `Ctrl+G <letter>` hints | macOS: `macos-option-as-alt = true` |
| GNOME Terminal (and VTE) | `GNOME_TERMINAL_SCREEN` (`VTE_VERSION` for generic VTE) | `Alt` mnemonics and `F10` only when enabled | Uses `Ctrl+G`; native `Alt+<letter>` | Preferences › General: turn off **Enable mnemonics** and the menu accelerator key |
| Konsole | `KONSOLE_VERSION` | Menu bar takes `Alt+S` (Settings) | Uses `Ctrl+G`; spells `Ctrl+G S`, native `Alt` for other letters | Hide the menu bar (`Ctrl+Shift+M`) |
| kitty | `KITTY_WINDOW_ID` or `TERM=xterm-kitty` | On macOS, Option composes characters by default | Negotiates kitty protocol (flags 7); uses `Ctrl+G`; on macOS spells `Ctrl+G <letter>` hints | macOS: `macos_option_as_alt yes` in `kitty.conf` |
| WezTerm | `TERM_PROGRAM=WezTerm` | Nothing on the `?` card (left Option sends Alt by default on macOS) | Negotiates kitty / CSI-u; uses `Ctrl+G`; native `Alt+<letter>` | None needed |
| Alacritty | `ALACRITTY_WINDOW_ID` or `TERM=alacritty` | On macOS, Option composes characters by default | Uses `Ctrl+G`; on macOS spells `Ctrl+G <letter>` hints | macOS: `[window] option_as_alt = "Both"` |
| JetBrains (Windows, Linux) | `TERMINAL_EMULATOR=JetBrains-JediTerm` | Main-menu mnemonics take `Alt+U` and `Alt+G` | Uses `Ctrl+G`; spells `Ctrl+G U` and `Ctrl+G G` | Settings › Tools › Terminal › **Override IDE shortcuts** |
| JetBrains (macOS) | `TERMINAL_EMULATOR=JetBrains-JediTerm` on macOS | Option composes characters by default | Uses `Ctrl+G`; spells `Ctrl+G <letter>` hints for all `Alt` letters | Settings › Tools › Terminal › **Use Option as Meta key** (and **Override IDE shortcuts**) |
| Zed | `ZED_TERM` | On macOS, Option composes characters by default | Uses `Ctrl+G`; on macOS spells `Ctrl+G <letter>` hints | macOS: `"terminal": { "option_as_meta": true }` |
| Warp | `TERM_PROGRAM=WarpTerminal` | Own editor shortcuts; on macOS, Option composes characters by default | Uses `Ctrl+G`; on macOS spells `Ctrl+G <letter>` hints | macOS: Settings › Features › Keys › **Left Option key is Meta** |
| tmux | `TMUX` | Prefix `Ctrl+B` (not on the card); may block CSI-u by default | Uses `Ctrl+G`; combines with any detected outer terminal layer; `pancode doctor --verbose` prints the `extended-keys` hint (not shown on the `?` card or boot notice) | For CSI-u passthrough: `set -s extended-keys on` |
| screen | `STY` | Prefix `Ctrl+A` (editor line-start; use `Home` or `Ctrl+A a`) | Uses `Ctrl+G`; combines with any detected outer terminal layer | None needed for card shortcuts |
| zellij | `ZELLIJ` | `Ctrl+G` (lock mode) | Uses `Ctrl+\` first (`Ctrl+G` secondary) | Use `Ctrl+\` for the actions menu, or choose zellij's **Unlock-First** preset |
| herdr | `HERDR_ENV` or `TERM_PROGRAM=herdr` | Prefix `Ctrl+B` only (other pane commands use prefix plus key) | Uses `Ctrl+G`; no card collision | None needed |

Stock VS Code does not list `workbench.action.gotoLine` in its default `commandsToSkipShell`, so an unmodified VS Code installation often delivers `Ctrl+G` as well. Spelling `Ctrl+\` first guarantees a working leader whether or not `Ctrl+G` is captured.

## US and Greek keyboard layouts

PanCode's key matching checks exact bindings first, so any explicit binding you put on a literal character always wins. When an exact match fails, PanCode applies two fallback tables.

### Kitty protocol and CSI-u

When the terminal advertises the kitty keyboard protocol, PanCode negotiates flags 7 (which includes alternate and base-layout keys) and falls back to `modifyOtherKeys`. In terminals that send a base-layout key, a non-Latin chord such as Greek `Alt+μ` matches `alt+m` natively.

### Greek keyboard layout

When the terminal sends legacy `ESC <char>`, `modifyOtherKeys` (`CSI 27;<mod>;<cp>~`), or a kitty `CSI <cp>;<mod>u` sequence without a base-layout key, PanCode maps Greek physical-key letters to their Latin QWERTY equivalents under `Alt`, `Ctrl`, or `Super` (`Alt+μ` matches `Alt+M`, `Ctrl+χ` matches `Ctrl+X`) and inside the actions menu. `Shift` alone never triggers a rewrite, so uppercase Greek letters (`Μ`) and shifted punctuation (`:`) type normally:

- **Top row:** `;` → `q` (only under a modifier or in the actions menu, so plain `;` types normally), `ς` → `w`, `ε` → `e`, `ρ` → `r`, `τ` → `t`, `υ` → `y`, `θ` → `u`, `ι` → `i`, `ο` → `o`, `π` → `p`
- **Home row:** `α` → `a`, `σ` → `s`, `δ` → `d`, `φ` → `f`, `γ` → `g`, `η` → `h`, `ξ` → `j`, `κ` → `k`, `λ` → `l`
- **Bottom row:** `ζ` → `z`, `χ` → `x`, `ψ` → `c`, `ω` → `v`, `β` → `b`, `ν` → `n`, `μ` → `m`

Uppercase Greek letters fold to lowercase before lookup.

### macOS Option characters

On macOS hosts where Option composes characters by default (Terminal.app, iTerm2, Ghostty, kitty, Alacritty, VS Code, JetBrains, Zed, and Warp), an Option chord reaches PanCode as the character it typed, such as `µ`, `@` or `#`. PanCode keeps that character as text on the composer, on a permission prompt and in its steer field. A composed character carries no modifier, cannot tell left Option from right, and may be pasted or be a plain letter on another layout, so PanCode never runs a shortcut from one. Use the actions menu (`Ctrl+G <letter>`, or `Ctrl+\ <letter>` in VS Code and zellij), which also accepts Greek letters, or turn on Option as Meta with the setting in the table above.

### Option as Alt in the PanCode window and the graphical app (macOS)

`interface.optionAsAlt` in your user settings decides which Option key runs PanCode shortcuts. `auto` (the default) makes both Option keys Alt on layouts like US, and only left Option where right Option types characters the layout needs, such as `@` on German or `#` on UK. `both` makes either Option key Alt; `left` keeps right Option for typing. A project's settings cannot change it. The PanCode window applies a change when its window config is next written (`pancode gui background install`, or a new PanCode window); the graphical app applies it at its next settings read. Other terminals keep their own Option setting from the table above.

## Submitting messages during an active turn

Submitting a message while a turn is active displays it immediately below the active transcript in the chat panel (`src/interactive/chat-panel/queue-tail.ts`). A newly submitted entry starts marked `sending` while local staging finishes and switches to `queued` once held in PanCode's steering queue (`src/session-control/turn-queues.ts`). Up to three preview blocks render at once in canonical order, with a `+N earlier` row when additional messages wait ahead of them.

Because the steering queue remains the source of truth for those blocks, press `Alt+Q` (`Ctrl+G q`) to open the queue navigator and edit (`e`), toggle between next-slot and end-of-turn delivery (`t`), reorder (`Shift+Up`/`Shift+Down`), send immediately (`Enter`), or remove (`x`) queued items. Press `Alt+S` (`Ctrl+G s`) to send immediately or flush held entries. See [Live Steering](commands-and-modes.md#live-steering).

## Opening links with Ctrl+click

In fullscreen chat, `Ctrl+click` opens hyperlinks under the pointer (`src/interactive/layout.ts`, `src/interactive/chat-link.ts`). Press and release the left mouse button with `Ctrl` held, without `Alt` or `Shift`, and without dragging to another cell; dragging selects text instead of opening the link.

PanCode recognizes OSC 8 terminal hyperlinks and plain `http://` or `https://` URLs, including URLs wrapped across multiple lines, and passes valid HTTP(S) destinations to `BROWSER` or the local platform opener (`open` on macOS, `rundll32.exe` on Windows, `xdg-open` on Linux with `DISPLAY` or `WAYLAND_DISPLAY`, or `wslview` on WSL without a display server; `src/core/open-browser.ts`). Non-HTTP(S) schemes and malformed URLs are blocked. Over SSH (`SSH_CONNECTION`, `SSH_TTY`, or `SSH_CLIENT` set) or on headless Linux without a display server (except WSL with `wslview`), PanCode refuses to launch a browser.

Each click flashes a status notice: `Opened link`, `Blocked unsafe link`, `Cannot open link over SSH`, `No local browser available`, or `Could not open link`. Link clicking requires fullscreen mode and a terminal that delivers SGR mouse events with modifier flags; regular mode leaves URL clicks to the terminal emulator.

## Known limits

- **Reattached multiplexer sessions:** A tmux, screen, zellij, or herdr session reattached from another terminal inherits the environment variables of the terminal where the session started. Host detection reflects that original terminal until the multiplexer's environment is updated.
- **`Cmd` shortcuts on macOS:** In most terminal emulators, Command (`⌘`) chords are handled by macOS and the terminal and never reach the TUI. In the PanCode window, only the ten allowlisted actions above stay with the window; unbound `Cmd` chords (including `Cmd+Q`, `Cmd+H`, `Cmd+Option+H`, `Cmd+D` and `Cmd+Shift+D`) pass through to PanCode.
- **Remote SSH sessions:** Most terminals do not forward `TERM_PROGRAM` over SSH (iTerm2 forwards `LC_TERMINAL=iTerm2`). On an unidentified terminal, PanCode assumes `Alt` arrives and keeps `Ctrl+G`; run `/doctor` to inspect what was detected and use `Ctrl+G` for any key that does not arrive.
