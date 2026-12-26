# Changelog

## 0.9.17 - 2026-12-26

### What's new

- **A calmer terminal.** In a conversation the header is one row: folder and branch on the left, your last message on the right once it has scrolled away. The footer opens only as high as it needs.
- **Three output details that really differ.** `Alt+O` switches the whole screen at once, also far up in the text and while a turn runs. Compact keeps the steps, the words and a short receipt. Standard also shows the model's thinking and the end of each command's output. Detailed adds when each step began, and in the header the last check, the linked issue or pull request, the changed files and the session's age.
- **Your unsent text survives.** Close the terminal with half a message in the input box and it is back, marked `restored`, when you open the session again. It is never sent by itself.
- **A playbook goes on where it stopped.** After a failure, a stop or a kill, `pancode fleet run --resume` keeps every finished step whose change is still in the files and starts the others from clean files. What a broken step had changed is put aside and named.
- **`/rewind` tells you everything first.** The preview lists every path it restores or removes, the files you changed by hand, what still runs and could write over them, and nested repositories that will not come back.
- **A garbled tool call no longer ends the turn.** When a model sends broken or empty arguments, it is told what is wrong and tries again.
- **Windows asks before it contacts another computer.** At the default level, a path on a server or a mapped drive is left alone until you say yes, and the card names the computer. A project's own files that are links to a server stay unread at the start, and PanCode says which.

### Changed, look here first

- On Windows, reading or writing a path on another computer asks every time at the default level. Only you can allow it, and no answer is kept.
- Compact shows one footer row and no rows for the model's thinking.
- A project's `settings.yaml` with a wrong value is named at every start with file, line and reason, in the terminal, in `pancode run` and in `pancode doctor`.
- `pancode configure --url` refuses an address that cannot be a server's, such as one that ends in `/v1/chat/completions`.
- Quitting pauses a loop instead of ending it. The next start of the session names it and the command that continues it.
- `/restart` refuses while a background command runs.
- A resume that names an older run of a playbook continues from the last run in the same worktree. It is refused when PanCode cannot tell which one that is.
- A playbook run recorded by an earlier version starts from its first step on a resume. A check-and-repair loop that ran out of tries starts over on top of its earlier repairs.
- We did not try this version on a Mac before the release. If something breaks there, `/report` reaches us.

### Terminal

- The footer says when YOLO runs without a sandbox. Opened, it also lists the command the turn itself runs.
- A session's generated title follows what you talk about. A title you typed stays.
- A session that holds only a council, a poll or an oracle is named as the last one here.

### Workers and playbooks

- Files that Git ignores are no longer lost when a worker crashes, or when only a command wrote them.
- A worker's answer is kept when Git refuses to commit its work.
- `pancode fleet land` prints the folder and the one command that moves the work on when it cannot go on.
- A run whose owner died is called `orphaned` in `fleet view`, `status` and `list` alike.
- A reviewer's verdict counts only as its sealed report states it.

### Sessions and settings

- Saving a setting keeps your comments and aliases in `settings.yaml`.
- A background command that was lost when the session closed is named on the next start, and the model is told.
- Mail that arrived just before a session ended is delivered again.
- `/rewind` brings a deleted private file back as private.
- `pancode doctor` reports the route `pancode run` really takes when none is saved, and says when bash or git is missing, what does not work without it and how to install it. `pancode run` warns once too.

### Models and packages

- Muse-Glimmer 1.5 runs at the thinking level you choose. It cannot stop thinking, so `off` runs at `low` and says so.
- The guidance for some local models no longer shows them raw tool markup, which made them send empty calls.
- The code-review, map-codebase and literature packages in PanHub offer first prompts again (#117). They need 0.9.16 or later.

### Windows

- A rule for a path holds against every spelling of it: short names, `/c/repo`, a trailing dot, links and mapped drives.
- The places where tools keep their logins on Windows are protected.
- The files a `cmd` or PowerShell command touches are seen.
- `pancode store` reads and verifies the same blob more than once.

### For contributors

- The full gate on GitHub takes 2 min 39 s to 2 min 52 s with filled caches (two runs) and 3 min 28 s without (one run), instead of 9 min 51 s, the mean of the nine runs before. The tests are the same, spread over six machines.
- A release build takes 58 s instead of 149 s on our test machine.

## 0.9.16 - 2026-12-25

### What's new

- **A new look in the terminal.** PanCode opens on its name in light, over the folder you are in and the session where you stopped. With your first message it rises into a header that stays: folder and branch on the left, the session's title on the right. The input box is one line between two thin rules and grows with your text. The footer says what runs, who needs you, the model, whether it asks first, and how full the context is.
- **One key for everything that runs.** `Alt+U` opens the footer. With an empty input box, `Up` and `Down` choose a worker, a command or a loop, `x` stops it, `Enter` opens it and `Esc` closes the footer.
- **Faster from the first key.** On our Linux test machine a new session is ready in 0.85 s instead of 1.1 s and a resumed one in 1.5 s instead of 2.0 s. The slowest key press while tools run took 138 ms instead of 267. After 300 turns, a message leaves 0.03 s after `Enter` instead of 0.9 s. Workers start in about half the time, and memory in long sessions grows more slowly.
- **Windows, much closer to Linux.** Coding CLIs, MCP servers and checks that npm installed as `.cmd` start. No stray console windows open. What a command started ends with it, `/rewind` keeps line endings and Git LFS files, and output with umlauts stays readable.
- **Does this rule help?** `pancode arena "<task>" --without PANCODE.md#tests --gate tests` runs the same coder with and without one section, rule file or skill, for 8 rounds by default, and compares passes, tokens, time and cost. `--pick none` compares models the same way without choosing a winner.
- **Climbs that learn.** From round 2 on, `pancode climb` tells each coder what earlier rounds tried and gained. `resume --hint` adds your own words, and `--holdout <check>` measures the result once more on a check no coder was told about.
- **See the prompt before you pay for it.** `pancode run --dry-run` lists every part of the system prompt with its source and estimated tokens. `--show-system-prompt` prints the whole text.
- **The web app wakes up.** When a worker or a background command ends after its turn, Panos goes on by itself, and the page says that PanCode started the turn.
- **First prompts from your skills and plugins.** A package can offer up to three starter prompts. They stand on the home screen and on a new task in the web app; choosing one fills the box and sends nothing. The packages in PanHub get theirs in a later release, because 0.9.15 cannot install a package that has them.

**Changed, look here first**

- The terminal's rows changed. The key hints, the tips, the voice row, the row of past decisions and the loop countdown are gone from the footer. `YOLO` always stands in the footer, and the input box no longer changes color with it.
- The old `Alt+U` drawer and its pages are gone. `/context`, `/decisions` and `/usage` open those pages. `Alt+U` needs a terminal of at least 60 columns and 23 rows.
- The header, the footer and the input box take no clicks, so a click no longer moves the cursor. In full screen, a right click pastes into the input box. The header's actions for the goal, the folder and the links are one card, `Thread header` in the actions menu.
- In terminals with 256 or fewer colors, with `NO_COLOR` and with `PANCODE_ASCII`, the welcome and the header are plain lines.
- The tour no longer opens by itself. The welcome names `/tour`. `PANCODE_NERD_FONT` has no effect any more.
- On a question card, `+` opens your note. Typing words opens the typed answer.
- `pancode run` now exits 1 with the cause `no_answer` in every output format when the answer ends on tool calls the model only wrote out as text. The text format used to print a warning and exit 0.
- `--allow-tools`, `--deny-tools` and `--delegate-tools` refuse a name no tool has, instead of ignoring it.
- A run has one word for its state everywhere. `pancode fleet list --json` says `stopped` where it said `aborted`, and stopped work reads `canceled`. Scripts that compare these words need the new ones.
- `pancode doctor --fix` no longer changes an unknown key under `safety`. It names the key and leaves it to you.
- PanCode saves through a `settings.yaml` that is a link, instead of replacing the link. A link to a file outside your home is refused.
- After you remove a plugin and install it again, PanCode asks once more before it starts the plugin's MCP server.
- On Linux, performance baselines are now measured in the sandbox the check runs in. Record yours again: `pancode verifiers baseline <check>`.
- A package that offers starter prompts does not install on 0.9.15 or older.
- We did not try this version on a Mac before the release. If something breaks there, `/report` reaches us.

### Terminal

- `/tree` opens on sessions with thousands of messages. It used to crash.
- One background command can be stopped without ending the session: `x` on its row, or Panos stops it for you.
- `Esc` stops `/council`, `/oracle` and `/poll`, and stops a turn that is still being prepared.
- An approval that waits shows over whatever the main turn is doing, and the card says how many more wait.
- A failed or stopped worker is named in the turn's receipt, and a stopped worker's kept work is named with its folder and the command that shows it.
- The footer says what the chat route is missing: the address that did not answer, the key that is unset, or the model the server does not list.
- `/routes` shows a route whose account is out of quota.
- The keys that change a model's thinking level are drawn with signs every terminal has.

### Command line and headless runs

- A run is told its own limits: time, requests, tool calls and cost. Workers of a run with `--timeout` stop early enough for their reports to be used.
- `pancode run --agent` says where a worker's change is kept when it is not in your checkout, and how to preview and land it.
- `pancode run` says when it waits on a provider, names the calls and writes that failed, and no longer claims a change when a check failed.
- Commands end once their output is written, even when a server they asked never answers.
- `--output-schema` refuses a schema that is not valid, and checks the answer against the draft the schema names.
- `config set` and `config unset` can repair the very key that keeps `settings.yaml` from loading. A project file that keeps a session from starting is named with its line and key.

### Workers, fleet and checks

- `pancode fleet land` names the uncommitted and ignored files a kept worktree holds, says as which commit a task already landed, and puts your checkout back when a landing stops halfway. Two landings at once no longer collide.
- When admission refuses some tasks of a batch, the others run and each refusal is named.
- A silent network loss reconnects to a remote worker instead of stopping it. A lost read-only run moves to another host.
- `fleet cancel` stops a whole fleet run, and a stopped worker reads as stopped only once its commands are.
- A council wider than the worker slots waits instead of being refused.
- A check that could not run, or that a stop cut short, no longer counts as failed.

### Sessions and `/rewind`

- Sessions start again after a power cut that left an empty or damaged lock or state file (#112).
- `/rewind` takes back what a worker wrote in the shared folder. It no longer deletes a file it had left out, such as an ignored `.env`, keeps permissions, and names files it could not write.
- A branch that starts at a tool call takes the call's result along.
- A compaction summary says who wrote each message.

### Editors (ACP)

- Edits and writes arrive as diffs an editor can draw.
- A failed turn says why and what to do. A message reaches a prompt that was just accepted, and one that is refused names the session.
- PanCode passes acpx's `acp-core-v1` suite, 14 of 14 with a mock model behind PanCode (#113).

### Web app

- Several clients agree on who holds a task. A task whose owner has gone can be claimed, and one whose commands still run is not parked.
- A scheduled loop, mail and other turns PanCode starts are marked as such, also in exports.
- An interrupt stops a message from the moment it was accepted.

### Models and prompts

- Opus 5.6 and Fable 5.2 get working notes of their own.
- PanHub validation reports instruction wording that costs tokens on current models.

### Security

- Secrets that a call writes into a file, or that its result repeats, are hidden in diffs, exports, ACP and JSON output. The pieces of a streamed tool call in `run --agent` no longer spell one out.
- PanCode asks about Git hooks and Git settings that would run a program outside the sandbox, in more places than before, and refuses when it cannot verify them.
- A plugin's MCP server loses its trust when the plugin is removed.
- A worker's shared result is never read as your own words.

### Thanks

- @ikourkouta-svg reported the sessions that would not start after a hard reboot (#112).

## 0.9.15 - 2026-12-23

### What's new

- **PanCode moved to `@panmorphic/pancode`.** This is the first release under the new npm name. **If you installed PanCode with npm, move by hand once:** `npm uninstall -g @panstudio/pancode`, then `npm install -g @panmorphic/pancode`. With pnpm or Bun, remove the old name and add the new one the same way. `@panstudio/pancode` stays at 0.9.14, so `pancode upgrade` finds nothing new there. If you used the installer from pancode.dev, there is nothing to do: `pancode upgrade` and the automatic update bring you here. Your settings, sessions and sign-ins stay where they are either way.
- **Panmorphic is the new home.** PanCode, its GitHub repository and PanHub's own packages now belong to `panmorphic`: https://github.com/panmorphic/pancode. Old GitHub links redirect.
- **PanClip joins PanHub.** `pancode hub install plugin:panclip` gives you and Panos one clipboard: save, tag and find snippets across sessions.
- **New releases in PanHub.** PanTLDR 0.5.0 writes short briefs whose claims link back to their evidence. Zulip is at 0.9.0, KeepIndex at 1.4.1, PanCite at 0.5.1 and PanWrite at 1.4.2.
- **A new website.** https://pancode.dev is rebuilt from the first page to the last, in light and dark: a new overview, one entry for guides and tutorials, a Research section, and a PanHub page that says what each package contains and may run. If your system asks for less motion, the front page stays still.

**Changed, look here first**

- PanHub packages you installed from the publisher `panstudio` get no more updates. Remove each one and install it again, for example `pancode hub remove plugin:pancite`, then `pancode hub install plugin:pancite`.
- PanCode 0.9.14 and older refuse the PanHub index that comes with this release. They keep the packages they have, and get no package updates and no new revocations until you move to 0.9.15.

### Dependencies

- es-toolkit is at 1.54.0 and Hono at 4.13.27. Both close published security alerts. PanCode does not use the affected Hono adapters, and reaches es-toolkit only through Mermaid.
- The PanCode window is 0.5.32-22. Only the source address in its README changed. Macs keep 0.5.32-21.

### Releases

- Every release now signs the PanHub index again, and a weekly check asks for a new signature before the old one runs out, so a quiet month no longer lets it expire.
- A prepared release can be retried when npm refuses it, and preparing one can no longer approve the step that makes it public.
- The installers download from the `panmorphic` organization instead of relying on GitHub's redirect.

## 0.9.14 - 2026-12-22

### What's new

- **Who does what.** `/routes` now answers one question: which model does which job. It lists your main chat, your coding agents, memory, compaction, the safety judge and the rest in plain names. Pick a model, tick every job it is for, and save them all at once. In the terminal the choice holds for this session, this folder or everywhere. The web app has the same list under Settings, Models, Who does what.
- **Let models compete for a change.** `/arena` or `pancode arena` gives 2 to 4 models one task, each in its own copy of the project. You see the changes as A, B, C and D, vote, and then learn who built which. A judge or a check can pick instead. Gates rule out a change that breaks something, the winner is on a branch, and `standings` ranks the models by the rounds they won in your repository. A bare `/arena` opens a screen in the terminal, and the web app has a page, Arena & Climb.
- **Climb a number.** `/climb` or `pancode climb` improves one number that a check prints, round by round from the last winner. A change stays only when the gain holds up over repeated measurements and every gate passes. It shares the screen and the page of the arena. Both commands take rounds, a time limit and a cost limit, can be cancelled and resumed, and never touch your checkout.
- **One route table for a whole team.** In a session that started others, ask Panos to change a route with the `team` scope. Each session it started moves at its next turn, unless you changed that route there yourself. The workers of your own session move too, and its chat model stays. `agents` with `action: "list"` shows which sessions took the change.
- **Will it fit?** `pancode fleet capacity` says whether a workload fits your machines and models: workers, disk, memory, CPUs, GPUs and the model route. It answers `fits`, `blocked` or `unknown`, each with a reason, from what PanCode already recorded. It starts nothing.
- **Never pay twice for one request.** `pancode run --idempotency-key <key> --output-format json` starts a request once. Repeating the request returns the first run, or its status while it is still going. `--status` and `--result` read a run without starting one.
- **Follow work without touching it.** `pancode acp --guardian --grant-file <path>` lets another program watch the states of the sessions and runs in one repository. It sends no task text and has no controls. Delete the grant file to end it.
- **What a task led to.** `pancode evidence inspect <runId> --json` joins every attempt at a task with its checks, its review and what landed. It also names the agent and the version of its definition that did each run.

**Changed, look here first**

- `/routes` looks different. It calls a route set a Setup, and names one as in use only when it decides at least one job. `/model` and `/routes` no longer save for this thread, and `p` in `/routes` saves at the level you chose instead of always everywhere.
- The `arena`, `campaign` and `research` extensions are gone, and with them `pancode campaign`, `pancode research`, `/campaign`, `/research` and the Arena and Research pages of the web app. An installed copy no longer loads. Remove it with `pancode hub remove extension:<name>`.
- `/arena` and `pancode arena` are new commands under the old name, and `/climb` takes the place of `/research`. Elo ratings, suites, notes on a vote, scope globs and campaign rosters are gone. Old arena matches and research campaigns stay in `.pancode/data/`, and the new commands do not read them.
- A check that runs in a task worktree can only read the git directory it shares with your checkout, so a check that runs `git fetch` fails.
- Extensions can no longer add a `pancode <verb>`, answer a bare `/name`, or start runs, worktrees and checks. A package whose manifest still declares `cli`, `state.project`, a command's `alias` or `long`, or the `runs`, `worktrees`, `verify` or `claims` service is refused as invalid.
- A hosted model that no catalog lists now has an unknown context window. PanCode used to assume 200,000 tokens. The chat no longer compacts at a share of the window; it compacts at `context.compaction.maxTokens` (400,000 by default), or once when the provider refuses a request as too long. Set the real window with `pancode configure` or `connections[].capabilities.contextWindow`.
- On Claude Code, Opus 4.6 and Sonnet 4.6 are planned at the 200,000 tokens Claude Code gives them. Add `[1m]` to the model id for the 1M window.
- Agent mail between two machines needs 0.9.14 on both. A machine still on 0.9.13 is refused, with a message that names both mail protocol versions.

### Models and routes

- The web app's routing page can save. It used to refuse every change.
- When you pick a model for a job, the list puts the best fit first and says why. A model that cannot do a job says so and cannot be chosen for it.
- `s` in `/model` opens the same card as `/routes`, so one pick can cover more jobs than the main chat.
- A window you set for a connection is no longer capped by a default that PanCode took for a report from the server.
- Model aliases such as `opus` keep their window and tier when a model listing expires.
- `pancode models` prints the limits a run would use.
- `config set`, `config get` and `config unset` read a dotted route key such as `routes.agents.fast` as one key.
- `configure_pancode` saves the route change its preview shows, dotted keys and whole tables included, and compares it with the file it is saved to. Rolling back a project change leaves your user settings alone.
- `context(scope="plan")` shows the session's current main route after you switch models.
- `pancode fleet run --route <role=target>` sets the routes of one playbook run, as `pancode run --route` does. A step's own `route` still wins.

### Command line

- `pancode session start` no longer waits until it times out when setup, a detected route or a folder needs your answer. It returns one sentence that says what is needed, and changes no settings.
- `pancode run --output-format json` writes its whole result to a pipe. A long result used to be cut short while the run still exited 0. A failed run keeps its exit code when the reader goes away.
- The `run_end` result has a new field, `answerDelivery`: `delivered`, `truncated` or `none`. It tells a delivered answer apart from a declared completion or a passed check. `pancode/sdk/run-result` exports a test for it, and `schemas/run-end-fixtures.json` holds examples.

### Workers and checks

- A check whose `npm`, `pnpm`, `yarn`, `bun` or Node is missing now reads as unavailable, with the program, the reason and the remedy. It used to read as a failed check. The automatic merge is held, and `pancode fleet land` names the checks that never ran.
- The approval card shows the script that a `pnpm`, `yarn` or `bun` command runs, as it does for `npm`.
- A new conversation can create jobs again after another one was parked on the same host. A refusal says which condition failed and what to do.
- A fleet host stops reading as offline once a later check reaches it.
- `pancode fleet land` and Land cards record what a landing changed, including when it changed nothing.

### Memory

- `/forget undo` brings back a forgotten task note. An entry it cannot bring back no longer blocks the ones before it.
- A purge is final for every later undo, and `/forget` no longer writes the forgotten text into the session file.
- Memory returns after a compaction or handoff when the model's window is unknown.

### Speed

- Every command starts from cached code once PanCode is set up.
- A local worker starts to load while PanCode prepares its task.
- The terminal loads less before its first frame, and sandboxed commands start with less setup.
- Updating the project index reads only the files that changed.
- Long replies in the web app and from Copilot take less work per update.

### Sandbox

- On Linux, a sandboxed command that writes into a new `.vscode`, `.claude` or similar folder inside a temp folder is no longer refused. What it writes there is thrown away.

### Security

These gaps were in 0.9.13 and are closed here.

- An installed extension could place a program in the home folder of a run it started, and PanCode ran that program outside the sandbox.
- An installed extension could replace its run folder with a link to a folder elsewhere on your machine.
- A check on a sub-agent's change in its own worktree could move your branches or drop your stash, even with the sandbox on.
- A check in a repository inside a temp folder could change files in your checkout.
- A model that ran `pancode --cache-dir <dir> config set` was not recognized as changing your settings.
- A `pancode gui` command that a model ran outside the sandbox could get a sign-in to the web app you have running.

## 0.9.13 - 2026-12-20

### What's new

- **Native window sidebar and unified Wayland chrome.** The PanCode window adds a collapsible, drag-resizable vertical left sidebar (`Ctrl+Shift+B`) leading with Workspace and direct Projects before Islands cards when present, with inline per-project `+` new-tab buttons, vector status marks and a unified Graphite and Cream palette. On GNOME Wayland, the duplicate client-side frame is suppressed so tabs live in one title bar with desktop-ordered themed controls.
- **Reopen your window on launch.** Set user-only `window.restoreOnLaunch: true` (restart required) so the PanCode window automatically reopens and resumes saved tabs, sessions and fleet-host tabs when you start it.
- **Immediate queued prompts and Ctrl+click links.** Prompts sent while a turn is running appear right away below the active transcript (`You · sending`, `You · queued · steer`, `You · queued · later` or `You · queued · held`), and `Ctrl+left-click` in fullscreen chat opens OSC 8 links and plain `http://` or `https://` URLs across wrapped lines.
- **Route set previews.** The `/routes` preset picker (`u`) previews each set's `routeSets.<name>.description` (or an automatic summary) alongside resolved role assignments, while `/routes use <set>` autocomplete shows each set's description or summary with its declared `main` model hint when available and space permits.
- **Multi-ticket reporting.** The `report` tool can draft multiple tickets per session and queue them for your review without sending anything; only you send. When the turn settles, one queued draft opens individual review and several open batch review, and you can send one or more ids or `--all` via `/report send` (which also accepts bare `all` or no ids) or `pancode report send`.
- **Metered-call guard and priced spend tracking.** User-only `safety.meteredCalls` (default `ask`) prompts before an unapproved foreground metered call in attended sessions, showing pricing and session spend against `safety.limits.sessionCostUsd`. Headless runs and contained YOLO refuse unapproved calls unless you set `safety.meteredCalls: allow` in user settings, and `/usage` adds a `Priced spend` section.
- **Terminal control in `herdr`, `tmux` and `zellij`.** The `terminal` tool now works outside the PanCode window in attended `herdr`, `tmux` and `zellij` sessions, launching with private one-shot `--env-file` credentials and reporting unsupported actions clearly.
- **Cross-host agent mail and remote task watching.** Sessions across user-registered `fleet.hosts` exchange untrusted mail over an SSH relay with mutual HMAC-SHA256 authentication and isolated outboxes that survive dropped links. Direct creators can discover and watch remote tasks with `agents` `list` (`to="@<hostId>"`) and `status` (`to="session:<id>@<hostId>"`), and attached clients receive structured task updates.
- **SSH worker recovery after restart.** After a restart, PanCode can recover detached SSH worker runs from encrypted remote storage with monotonic boot-clock expiry, write-ahead reconciliation of remote Git deltas and declared outputs that preserves drifted trees, Ed25519 receipts signed after the home machine verifies the saved result on disk, and clear notice once the rented host is no longer needed.
- **Smarter worker routing and workspace peer sharing.** Multi-target worker routes reorder alternatives by live load, quota warnings and known cost headroom with consistent cross-process slot reservations and live explanations in `pancode routes --why <role>`. Live sessions in the same canonical Git workspace can exchange `agents` peer messages and view sibling board entries while task control stays strictly between a direct creator and its direct children.
- **Urgent command interrupts, child tool visibility and parallel architect plans.** Urgent `agents` mail from a direct creator or operator stops a foreground `bash` or `run_script` command without cancelling the turn, `agents` `list` and `status` expose live direct-child active tool progress and silence warnings without leaking content, and parallel `architect` dispatches can run concurrently with disjoint `intent.write_roots` under `.pancode/artifacts/`.
- **Opt-in home map and smoother long-running context.** Enable `context.homeMap.enabled` for an owner-only local project summary that informs prompt orientation, start-screen suggestions and `/cwd` completions. Background auto-compaction pre-compacts ahead of the threshold and rebases newer turns, while long `bash` and `monitor` waits on routes with short-lived prompt caches return running status before cache expiry so you can keep waiting or collect the result without losing the command's original timeout.
- **Refined terminal, web app, Windows WSL 2 setup and PanHub trust.** Terminal and web app views sharpen narrow-width layouts, recency-ordered workspaces, session sidebars that keep the selected session and approval or answer requests at the top, keyboard-accessible collapsible diffs, clearer reconnect banners and smoother streaming. Fresh interactive Windows installs via `install.ps1` now offer guided Linux (WSL 2) setup with Plain Windows one choice away, and PanHub client refresh now enforces dual Ed25519 and ML-DSA-65 verification.

**Changed, look here first**

- PanCode refuses to start on Node.js 26.0.0 through 26.15.0, whose `JSON.parse` can corrupt memory on malformed input (CVE-2026-143945), and `engines.node` is now `>=24.7.0 <26 || >=26.15.1`. Use Node 24, or Node 26.15.1 or later; the installer's bundled Node 24 is not affected.
- Removed the terminal `HOME | THREADS | FOLDERS` side rail (`Alt+H`, `Ctrl+G h`, and `Left` on an empty composer) in favor of the PanCode window's native vertical left sidebar (`Ctrl+Shift+B`). `/resume`, `/views`, `/tree`, `/fleet` and the `Ctrl+G` menu remain in the terminal, and `Alt+I` (`Ctrl+G i`) still opens Panes & Tabs inside the PanCode window.
- PanHub client refresh now enforces both Ed25519 and the detached ML-DSA-65 companion signature (`index.mldsa65.json`) against both compiled-in root keys with no single-algorithm fallback, and upgrades local trust state to v2.
- Added user-only `safety.meteredCalls` (`ask`, `allow` or `deny`; default `ask`, hot-reloaded; project values ignored, and project settings cannot override `connections[].pricing` to free or zero). Under `ask`, attended sessions prompt before an unapproved foreground metered call (`Allow once`, `Allow for this session`, or `Deny`), showing pricing, session spend against `safety.limits.sessionCostUsd`, and a spend breakdown when priced spend is positive. Headless runs and contained YOLO refuse unapproved metered calls; set `safety.meteredCalls: allow` in user settings for unattended use.
- Idle Look back (`context.memory.surfaces.history`, relabeled from "History mining", default `off`) now reads only future terminal or ACP conversations you started that opted in and were confirmed at close, skipping older, unclosed, flow-restricted, memory-off, headless and agent-launched sessions by metadata alone without reading their transcripts.
- On eligible 64-bit Windows desktop hosts, fresh interactive runs of `install.ps1` now recommend Linux (WSL 2) setup for OS sandboxing and native workers when bubblewrap is available, while keeping Plain Windows one choice away in the same prompt or directly via `-PlainWindows`.
- Removed the remaining window-side remote-tab host chooser entries; ask Panos to open a fleet-host tab with `terminal` (`action="open"`, `kind="panos"`, `host="<fleet host>"`, and an absolute remote `cwd`, or `kind="command"`).

### PanCode window

- Updated the bundled PanCode window (PanTerm) to 0.5.32-21.
- Added a collapsible, drag-resizable vertical left sidebar (`Ctrl+Shift+B`, saved in `sidebar.json`) leading with Workspace and direct Projects before Islands cards when present, with inline per-project `+` new-tab buttons, live tabs, vector status marks, collapsed attention pills, and drag or menu project assignment; jumping to the next waiting tab expands its project.
- Removed the terminal `HOME | THREADS | FOLDERS` side rail (`Alt+H`, `Ctrl+G h`, and `Left` on an empty composer) in favor of the native left sidebar. `/resume`, `/views`, `/tree`, `/fleet` and the `Ctrl+G` menu remain in the terminal, and `Alt+I` (`Ctrl+G i`) still opens Panes & Tabs inside the PanCode window.
- Removed the remaining window-side remote-tab host chooser entries; ask Panos to open a fleet-host tab with `terminal` (`action="open"`, `kind="panos"`, `host="<fleet host>"`, and an absolute remote `cwd`, or `kind="command"`).
- Added a top-bar breadcrumb, waiting badge, compact strip layout, and a unified Graphite (dark) and Cream (light) palette across window chrome, focused split segments and floating panes.
- Added dynamic Linux Wayland title-bar unification so GNOME suppresses the duplicate client-side frame and places tabs in one title bar with desktop-ordered themed window controls, drag move, double-click maximize, right-click window menu, and edge or corner resize, while KDE Plasma, X11, Windows and macOS keep one native title bar.
- Added the user-only `window.restoreOnLaunch` setting (boolean, default `false`, restart required; project values ignored) to automatically reopen and resume saved tabs, sessions and fleet-host tabs on launch when enabled.
- Added shortcut tooltips and pointer cursors on header controls, prevented clicks on hidden controls in narrow headers, and improved breadcrumb clipping when space is tight.
- Hardened sidebar drag-and-drop and edge autoscroll with hover overflow arrows, and added `Home`, `End`, `PageUp` and `PageDown` navigation plus overflow indicators to context menus.
- The PanCode window avoids unnecessary redraws and keeps the sidebar responsive while scrolling.
- Fixed split and pane lifecycle edge cases: capped split depth, cleared zoom when hiding a tab, restored parked split panes into their original split with fallback pane lookup on show, and documented that `terminal` `send` takes a real carriage return (`U+000D`) for Enter.

### Terminal

- Prompts sent while a turn is running appear immediately below the active transcript (`You · sending`, `You · queued · steer`, `You · queued · later`, `You · queued · held`, plus an overflow row), copy cleanly without margin characters, move cleanly into the transcript when picked up, and keep the follow-up queue panel concise.
- `Ctrl+left-click` in the fullscreen transcript opens OSC 8 links and plain `http://` and `https://` URLs across wrapped lines, preserving balanced parentheses and brackets, trimming trailing punctuation, launching via `$BROWSER` or platform openers (including `wslview` on WSL), and showing clear notices over SSH or in headless sessions while preserving composer focus and mouse selection.
- The `/routes` preset picker (`u` to use a set) previews each set's `routeSets.<name>.description` (or an automatic summary when unset) alongside resolved model assignments (`main`, `coder`, `reviewer`, `scout`, plus optional `side` and `architect`), inherited versus overridden roles, extra keys, and warnings when session overrides shadow a set, with `Home`, `End` and page navigation.
- `/routes use <set>` slash autocomplete shows each set's description or summary with its declared `main` model hint when available and space permits.
- The `report` tool drafts multiple tickets per session (`action="draft"`) and queues review (`action="review"` with `draft_id`, `draft_ids`, or neither for all unsent session drafts) without sending or deleting anything; only you send. `/report send` accepts one or more draft ids, `--all`, bare `all`, or no ids, while CLI `pancode report send` accepts one or more ids (`<id...>`) or `--all` (not bare `all`).
- When a turn with queued report reviews settles, one queued draft opens individual review and several open batch review (or PanCode shows a `/report send` notice if another interaction takes precedence). In batch review, `Space` toggles inclusion, `v` inspects, `e` edits in `$EDITOR`, `m` opens masks (where `Space` toggles an eligible mask), `f` then `d` forgets, and `Enter` advances to the send step, where `c` toggles credit, `r` toggles available reply checks and `s` sends the selected drafts sequentially.
- Added a line-count chip to the multiline composer, extended folder-first `@` completions, and led the welcome screen's `last here` row with `/resume`.
- Improved narrow-width terminal layouts: `/usage` and list overlay tab bars collapse to a single active tab row, the thread header keeps the goal title visible before dropping right-hand labels, permission cards wrap cleanly across Unicode text, and wrapped diffs and code fences render more cleanly.
- Quieted settled Panos headers, styled `/views` links inside folded tool bursts, unified footer wait indicators on static glyphs, improved layout and scroll-key sync for interactive question prompts, and preserved list selection and scroll position across refreshes.

### Web app

- Ordered the Home workspace menu by recency (active workspace first, then most recently opened) with keyboard row navigation and clearer selected state styling.
- The session sidebar puts the selected session first, followed by sessions that need your approval or answer (`Needs your approval`, `Needs your answer`). `Waiting for a slot` and `Paused` sessions keep visible state labels beside their elapsed age, and pagination shows exact next-page counts (`Show <n> more workspace(s)` and `Show <n> more`).
- Distinguished `Not connected` (`Not connected to live updates.`) from `Reconnecting…` (`Live updates are reconnecting.`) in conversation banners, and displayed a dash instead of zeros on Fleet when data is unavailable or a refresh fails.
- Limited starter prompts to open empty sessions (closed empty sessions show `No recorded messages.`), and announced loading status on Evidence.
- Added keyboard-focusable diff regions (`Diff for <path>`) and two-way collapse toggles on long diffs (`Show all <n> lines` and `Show fewer lines`) with focus restoration.
- Routed interactive question flows to the first unanswered question (`Next unanswered`) before `Review answers` and scrolled the active step into view.
- Moved session readouts and telemetry into a dedicated non-clipping header band below the top bar, added two-row wrapping tool headers, and unified composer controls across Home and Conversation.
- Improved narrow-screen wrapping and touch targets, and smoothed streaming, scroll-follow and live session overview updates.

### Fleet, agents and multiplexing

- Extended the `terminal` tool to work outside the PanCode window in attended `herdr`, `tmux` and `zellij` sessions, passing sensitive launch keys through private one-shot `--env-file` launches and reporting unsupported operations clearly.
- Added cross-host agent mail across user-registered `fleet.hosts` (user `settings.yaml` only, pinned by host id and endpoint hash; project-only and unregistered hosts are refused). Sessions exchange untrusted mail over an SSH relay with mutual HMAC-SHA256 authentication and isolated outboxes that survive dropped links without duplicate delivery on reconnect.
- Direct creators can discover remote sessions with `agents` `action="list"` (`to="@<hostId>"`) and watch remote tasks and active tools with `agents` `action="status"` (`to="session:<id>@<hostId>"`, with optional `timeoutSeconds`).
- Attached clients receive structured task updates in their status and brief views.
- After a restart, PanCode can recover detached SSH worker runs from encrypted remote storage with monotonic boot-clock expiry (failing closed on reboot or clock rollback), encrypted home control logs for at-most-once approval and hook replay protection across reconnects, and safe write-ahead reconciliation of remote Git deltas and declared outputs that preserves drifted trees.
- For recovered SSH workers, the home machine verifies the sealed saved result on disk before signing an Ed25519 receipt authorizing remote cleanup, and reports that the rented host is no longer needed (`This job no longer needs the rented host`) only after settlement and receipt confirmation, with no unreturned or unaccounted work.
- Multi-target worker routes reorder alternatives by live endpoint load, quota warnings or denials and known cost headroom, reserve slots consistently across processes, fail over automatically on unpinned single tasks, and explain choices in `pancode routes`, `pancode routes --why <role>` and plan cards.
- Live sessions and workers in the same canonical Git workspace (including linked worktrees) can exchange `agents` `send` and `reply` messages and view sibling board entries. Task control (`assign`, receipts, close and command interrupts) stays strictly between a direct creator and its direct children, and other workspaces remain isolated.
- Urgent `agents` `send` and `reply` mail (`urgent: true`) from a direct creator or operator stops a foreground `bash` or `run_script` command without cancelling the turn; background `bash` commands and workspace peers are excluded.
- `agents` `list` and `status` expose a direct child's active tool name, elapsed time, output volume and silence warning without leaking arguments, paths or output.
- Parallel `architect` dispatches now run concurrently with disjoint `intent.write_roots` under `.pancode/artifacts/` (`artifact(kind="plan", path=...)`), with targeted conflict advice while shared contract paths stay protected.

### Context, memory and routing

- Restricted idle Look back (`context.memory.surfaces.history`, relabeled from "History mining", default `off`) to future terminal or ACP conversations you started that opted in and were confirmed at close, checking metadata only without reading transcripts of older, unclosed, flow-restricted, memory-off, headless or agent-launched sessions.
- Added an opt-in per-machine Home map (`context.homeMap.enabled`, default `false`; `context.homeMap.ignore`; `context.homeMap.extraRoots`) storing an owner-only `home-map.json` summary of local projects (project markers, sanitized Git remotes and README titles) under the state root for prompt orientation, start-screen suggestions and `/cwd` completions.
- Added asynchronous background compaction: when `context.compaction.auto` is enabled (excluding native compaction on `openai-codex`), PanCode pre-compacts a snapshot in the background as context fills and rebases newer turns at the threshold, invalidating cleanly on route, rewind or branch navigation changes.
- Long blocking `bash` and `monitor` waits on routes with short-lived prompt caches return the current running status before the cache expires and tell you how to continue waiting or collect the result (`monitor(mode="collect", ...)` for background commands, `monitor(mode="wait", ...)` for jobs and worker runs), while the command keeps its original timeout.
- Improved prefix-cache reuse across workers, forks, side calls, compaction, System One, next-prompt suggestions, vision sidecars and extensions, along with local completion timing support for llama.cpp and LM Studio.
- Added tool preservation on structured-output rounds, route-aware context eviction and local model-residency checks.
- Classified `gemini-helium` as small tier (moving `helium` variants out of frontier tiers), added `gemini-helium` to Copilot subscription tier lists, and propagated `thinkingLevel` from decide routes through System One.

### Safety, installers and hub

- `bin/pancode.cjs` refuses Node.js 26.0.0 through 26.15.0 before loading `dist/` due to `JSON.parse` memory corruption (CVE-2026-143945), and `engines.node` is now `>=24.7.0 <26 || >=26.15.1`.
- Added user-only `safety.meteredCalls` (`ask`, `allow` or `deny`; default `ask`, hot-reloaded; project values ignored, and project settings cannot override `connections[].pricing` to free or zero). Under `ask`, attended sessions prompt before an unapproved foreground metered call (`Allow once`, `Allow for this session`, or `Deny`), showing pricing, session spend against `safety.limits.sessionCostUsd`, and a spend breakdown when priced spend is positive.
- Headless runs and contained YOLO refuse unapproved metered calls under `ask`; set `safety.meteredCalls: allow` in user settings for unattended use. `/usage` adds a `Priced spend` section.
- Updated the Windows installer (`install.ps1`) so fresh interactive installs on eligible 64-bit Windows desktop hosts recommend Linux (WSL 2) setup for OS sandboxing and native workers when bubblewrap is available, while keeping Plain Windows one choice away (or directly via `-PlainWindows`).
- Guided WSL 2 setup reuses existing WSL 2 distributions without changing the default, discloses download, disk, restart, UAC scope and the separate Linux filesystem before making changes, isolates elevation to Windows feature enablement, stages a self-cleaning SHA-256-verified `RunOnce` resume handoff, verifies `install.sh` against release `SHA256SUMS`, and falls back cleanly to Plain Windows on refusal, policy blocks or step failures.
- Enforced mandatory dual-signature PanHub verification on remote index refresh: clients require both Ed25519 and the detached ML-DSA-65 companion signature (`index.mldsa65.json`) verified against both compiled-in root keys with no single-algorithm fallback, and upgrade local trust state to v2 while preserving sequence and revocation floors.
- `pancode hub status --json` exposes `ed25519RootKey`, `mlDsa65RootKey`, `pqCertificateSequence` and `pqKeyId`, while plain-text `pancode hub status` shows the combined `root key` status along with `pq certificate sequence` and `pq signing key`.

## 0.9.12 - 2026-12-16

### What's new

- **A fuller prompt editor.** Drag, double-click or triple-click in the composer to select and auto-copy text, right-click to paste, extend selections with `Shift+arrows`, and scroll through long drafts. macOS `Cmd` deletion and movement keys work alongside Linux and Windows keys, `/preview` renders Markdown before you send, `/template` fills in structured task, bug or review prompts, and a single `Ctrl+C` clears a non-empty composer (`Ctrl+_` undoes it).
- **Next-prompt suggestions.** When the `suggest` route has an eligible small model distinct from the main model, the empty composer can show a follow-up suggestion after a turn. Press `Tab` to accept it, or `Alt+A` (`Ctrl+G A`) to cycle through `recommended`, `bold`, `safe` and `stop` options. Turn it off with `interface.nextPromptSuggestions`.
- **Themes, contrast and fonts.** Configure `interface.theme` (`auto` or six curated themes including dark, light, soft and high-contrast variants) and `interface.contrast` (`normal` or `high`) for the terminal and PanCode window, and `interface.fontFamily` and `interface.fontSize` for the PanCode window.
- **Structured file diffs everywhere.** File edits render as structured diffs across the terminal transcript, CLI exports, ACP clients and the web app.
- **Interactive worker tabs.** Open a running worker's tab in the PanCode window to watch its redacted file diffs and command output live, press `Space` to steer it, or press `x` twice to stop it.
- **PanWiki inside the conversation.** Run `/context wiki generate`, `update`, `continue` or `stop` in chat with a zero-model-call preview of pages, model and likely cost before starting. Turn on `context.wiki.autoUpdate` for idle side-route refreshes, read the new operations page, and see freshness hints when source files change after landing.
- **Repository scratchpad for Panos.** Panos keeps short per-repository working notes separate from your durable memory via the `scratchpad` tool. Inspect, export or clear them with `pancode memory scratchpad`.
- **Shared window map, quick shell and task board.** The PanCode window strip, side rail, workers and web app share one live map of open and hidden tabs. The window map and Agents hub show live process-tree memory for hidden tabs on Linux when available, and the tab strip shows a hidden-tab count and rolled-up status. Press `Alt+~` for a focused shell pane beside or below Panos; the same key hides it and brings it back without restarting it. Press `Right` or `/tasks` for the in-chat task board and `Down` for Agents; `p` on either pops it out into a floating pane.
- **Panos runs the window.** Panos can reorder, group, fold, pin, colour, mark, stack, zoom, swap, label and lay out tabs and panes through its `terminal` tool, and every change answers with the state the window confirmed.
- **Your own tab and pane controls.** `Alt+I` (`Ctrl+G i`, or the Panes chip in the footer) opens a Panes & Tabs manager: focus, hide and show, move, rename and close tabs and panes with the keyboard or the mouse.
- **Tabs on fleet hosts.** `terminal open host=<fleet host>` opens a tab that runs `ssh` into a keep-alive `tmux` session on that host, so closing the tab detaches and opening it again reattaches. A Panos opened there gets its task and sends its receipts over one ssh mail relay.
- **Agent mail reaches a busy session.** Task receipts and replies arrive at the next steering slot instead of when a long turn ends, other mail announces itself with one short notice, `agents` action `inbox` reads it mid-turn, and a sender can take back unread mail with `withdraw` or send a correction with `replaces`.
- **Attach at session start.** Set the user-only `session.attach` (`observe`, `approve` or `pair`) and every interactive session, including window and side-rail tabs, opens its attach socket when it starts; from another machine, `ssh -t <host> pancode session attach <id> --role pair` joins it.
- **Persistent terminals and broader attach.** Start a persistent terminal on Linux with `pancode --persist` and reconnect with `pancode session reattach <id>`. On Unix, headless `pancode run` and `pancode acp` hosts accept `--attach observe|approve|pair` (ACP sessions also support `/attach`; headless permission requests remain denied).

**Changed, look here first**

- Minimum Node.js version raised from 22.19.0 to 24.7.0.
- Retired built-in runtimes: `alcf` (along with its Globus PKCE OAuth flow), `typesafe-jev`, `lemonade`, `lemonade-anthropic`, and the `flm` dialect.
- Pressing `Ctrl+C` once now clears a non-empty composer (press `Ctrl+_` to undo). Pressing `Ctrl+C` on an empty composer still exits on the second press.
- `Alt+O` now controls output density only and no longer opens the footer drawer. Press `Alt+U` (`Ctrl+G u`) to open the Expanded Footer switcher (Details, Fleet, Context and Decisions).
- The sealed diagnostic share format now uses v2 X-Wing hybrid encryption (sharing remains disabled in builds without a configured recipient key), and the hub index publishes a detached ML-DSA-65 companion signature alongside Ed25519.
- On native Linux over SSH with neither `DISPLAY` nor `WAYLAND_DISPLAY` set, `install.sh` skips the PanCode window and its shell prompt hook unless you pass `--gui` or set `PANCODE_INSTALL_GUI=1`.
- Non-loopback HTTP and WebSocket connection URLs now show transport warnings across onboarding, settings edits, trust cards and `pancode doctor` (loopback warnings are suppressed), alongside a separate network HTTP warning on `pancode gui --listen`.
- The remote tab lane is gone. A tab on another machine is now a plain tab that runs `ssh` into a `tmux` session there (`terminal open host=<fleet host>`); the window's new-tab host chooser still lists fleet hosts but opens a local session until the next window release removes it.

### Terminal

- The prompt editor supports mouse drag selection, double-click word selection, triple-click line selection, edge auto-scroll, auto-copy on release, right-click paste, `Shift+arrows` selection, scrollable long drafts, and macOS `Cmd+Backspace`, `Cmd+Delete`, `Cmd+Left` and `Cmd+Right` alongside Linux and Windows keys.
- Added `/preview` (and a conditional `Ctrl+G` entry when the composer is non-empty) to render a Markdown preview of your draft, and `/template` with task, bug and review presets that insert unsent text into the composer.
- Pressing `Ctrl+C` once clears a non-empty composer (`Ctrl+_` restores it); pressing `Ctrl+C` twice on an empty composer exits as before.
- When the `suggest` route has an eligible small model distinct from the main model, the empty composer can show a follow-up suggestion after a turn. Press `Tab` to accept it, or `Alt+A` (`Ctrl+G A`) to cycle `recommended`, `bold`, `safe` and `stop` paths. Set `interface.nextPromptSuggestions: false` to disable it.
- Four user-only settings configure appearance: `interface.theme` (`auto`, `pancode-dark`, `pancode-light`, `pancode-dark-soft`, `pancode-light-soft`, `high-contrast-dark`, `high-contrast-light`) and `interface.contrast` (`normal` or `high`) apply to both the terminal and PanCode window, while `interface.fontFamily` and `interface.fontSize` apply to the PanCode window only.
- File edit tool results render as structured diffs in the terminal transcript and CLI exports.
- Dock panels and extension workspaces share unified Full, Half and Small layout tiers. The Expanded Footer opens focused on `Alt+U` (`Ctrl+G u`) with a keyboard- and mouse-accessible switcher across Details, Fleet, Context and Decisions (`Left`/`Right`, `Tab`, `1` through `4`, `Esc` to return to chat), while `Alt+O` stays output density only.
- Chat history distinguishes You and Panos speaker headers and uses single semantic glyphs for settled action outcomes.
- Press `Left` or `Esc` to return to chat from Agents or Tasks. In Agents, `Up` also returns when it cannot move to another run or tab.
- Pressing `Right` on an empty composer or running `/tasks` opens the in-chat task board everywhere, and `Down` opens Agents. Inside the PanCode window, press `p` on either board to pop it out into a floating pane beside the chat; a board you popped out comes back when you resume.
- Press `Alt+~` inside the PanCode window to open a focused local shell pane beside or below Panos. The same key hides it and brings it back without restarting it, `Ctrl+G !` closes it, and it closes by itself when the shell exits.
- `Alt+I` (`Ctrl+G i`, or the Panes chip in the footer) opens the Panes & Tabs manager to focus, hide, show, move, rename and close tabs and panes by keyboard or mouse.
- Settled Fleet failure entries clear from the footer after ten seconds.
- The `report` tool lists up to 15 reports from this session (without draft bodies, secrets or local paths) and queues reviews only when an interactive review surface is available (refusing headless and ACP callers while keeping the draft). In the review overlay, press `f` then `d` to forget an unsent draft.
- Attended `pancode models` lists detected, unconfigured loopback local model servers without modifying your settings.
- Improved transcript scrolling while streaming and session resume responsiveness, and restored a send-now draft to the composer when submission declines admission.

### PanCode window

- Updated the bundled PanCode window (PanTerm) to 0.5.32-18.
- Worker view tabs render bounded, secret-redacted file diffs and command output using the main session's renderers, with owner-authenticated `Space` to steer and two-press `x` to stop.
- The tab strip, side rail, terminal tool, dispatched workers and web app share one live window map and unified surface state marks across tabs and panes.
- Hidden tabs appear in the window map and Agents hub with live process-tree memory on Linux when available, and in the tab strip's hidden-tab count menu with rolled-up status marks. PanCode sessions are never opened hidden or hidden later.
- The `terminal` tool can move panes, place floating views, hide or show tabs and split panes (a hidden pane keeps running), and reorder, group, fold, pin, colour, mark, stack, zoom, swap, label and lay out tabs and panes; each change waits for the window to confirm it and answers with the changed rows.
- `terminal open host=<fleet host>` opens a tab that runs `ssh` into a keep-alive `tmux` session `pc-<name>` on that host; the approval card names the host and shows the exact ssh line that runs.
- Finished tabs and tabs needing attention use distinct tab island colors, and split tabs keep status marks per pane with the most urgent state rolled up to the tab.
- Tabs belonging to a session group together, and background groups fold into stacks that count waiting and working tabs.
- A popped-out floating task board or Agents board stays open across turns and comes back when you resume the session.
- A pane bound to a PanCode session closes on a clean exit and is saved as a session, not as a held command, and `kind=dashboard` without `run` opens the task board in a tab or split as well as a float.
- Worker tabs open on request instead of automatically on dispatch, and new PanCode tabs launch the currently activated PanCode version.
- Fixed divider drags, menus and cursor state when the window loses focus or a control mutation arrives, spared foreign panes added to an owned tab before close, cleared tab marks when PanCode exits, dropped alt-screen Kitty image placements with the discarded alt grid, and excluded floating panes from tiled layout queries.

### Web app

- File edits in transcripts render as structured diffs matching the terminal.
- Added `GET /api/v1/window-surfaces` and wired live PanCode window surfaces into Mission Control.
- `pancode gui --listen` warns clearly when serving over plaintext HTTP without TLS.
- Fixed busy session close handling and replay turn detail processing, and added a PanWiki preview action in the wiki reader.

### Context and wiki

- Added `/context wiki generate`, `update`, `continue` and `stop` inside chat with checkpointed staging (`generate`, `update` and `continue` show a zero-model-call preflight preview of planned pages, model and likely cost, while `stop` pauses without a preview). The CLI `pancode context wiki` adds `--preview`, `--side` and `--max-pages`.
- Added per-project `context.wiki.autoUpdate` for idle side-route wiki refreshes, processing up to three changed pages per pass on `routes.side`.
- PanWiki generates an operations page when operational sources are present alongside contracts and module interfaces, marks out-of-date pages in `<wiki>` prompt hints, and flags source changes after a fleet landing.
- Wiki generation keeps partial pages a writer finishes with a limitation, repairs non-path citations, and bounds fresh generate previews by the planner ceiling. Sparse wiki plans now cover more repository areas.
- `context.toolResultMaxBytes` is now honored end-to-end for Bash and MCP tool results, including mixed-media MCP responses and gateway chains.
- Settings validation now warns when `safety.limits.observationBytesPerTurn` or `safety.limits.templateObservationBytesPerTurnMax` is set below the 1024-byte slice floor.
- `context init` retries bootstrap after wrapped schema refusals and omits shell variable assignments from generated CI verification steps.

### Sessions and memory

- Added a repository-only Panos scratchpad stored per Git repository at `<stateDir>/memory/scratchpad/<repoKey>.json` (owner-only, up to 64 entries, 30-day default lifetime, rejecting secrets), accessible via the `scratchpad` tool and `pancode memory scratchpad list|export|clear`.
- On Unix, `pancode run` and `pancode acp` accept `--attach observe|approve|pair`, and ACP sessions also support `/attach`. Headless permission requests remain denied.
- Added the user-only `session.attach` setting (`off`, `observe`, `approve` or `pair`; default `off`): every interactive session opens its owner-only attach socket when it starts, an explicit `--attach` wins, `/attach off` closes it for that session, and a project cannot set it.
- Agent mail reaches a busy session mid-turn: task receipts and replies arrive at the next steering slot, other mail announces itself there with one short notice, and `agents` action `inbox` reads waiting mail without waiting for the turn to end. Monitor, job and attached-dispatch waits return early when agent mail arrives.
- A sender can take back agent mail its recipient has not read yet with `agents` action `withdraw`, or send a correction in its place with `replaces` on `send` and `reply`.
- A Panos opened on a fleet host gets its first task and sends its receipts over one ssh mail relay; mail waits on either side while the link is down, and a late refusal is recorded for the sender.
- Added persistent full terminals on Linux via `herdr` using `pancode --persist` and `pancode session reattach <id>`, with kernel birth-token verification before signaling or claiming their processes and cleanup of stale sockets and dead hosts.
- Unresponsive compaction streams and provider streams now cut cleanly on turn cancel instead of hanging.
- Hardened ACP session lifecycle: serialized hosted reopens, rolled back failed `session/new` and session restores, cancelled all queued permission cards when a turn is cancelled, routed attach interrupts through ACP cancel with input-grant checks, and avoided running replay preparation twice on `session/load`.
- Queued messages not delivered before a turn ends return to the queue, and session boards stay synchronized on reattach.

### Models and connections

- Retired the built-in `alcf` runtime (and its Globus PKCE OAuth flow), `typesafe-jev`, `lemonade`, `lemonade-anthropic` and the `flm` dialect.
- Only live probes and fresh cached listings count as confirmed model inventories, including empty lists. Configured models and catalog or subscription hints remain distinguishable fallbacks, keeping automatic routing, pins, model refusals and SDK cache freshness grounded in confirmed inventories.
- Setup and attended `pancode models` passively discover unconfigured local model servers on loopback addresses only without altering saved connections.
- `pancode connections` flags expired stored OAuth tokens as `expired` with the next step from `pancode doctor`, and `--json` includes `authExpired` and `authDiagnostic`.
- Onboarding offers an existing GitHub Copilot login only when one is actually detected.
- Added transport warnings for non-loopback HTTP and WebSocket connection URLs across onboarding, settings edits, batch previews, discovery, trust cards and `pancode doctor` (loopback warnings are suppressed), alongside the separate `pancode gui --listen` network HTTP warning.
- Long-context compaction uses the model's price tiers when available and otherwise consults the reference tariff.

### Workers and verification

- Host-confirmed pre-existing test failures are now verified against an isolated host base and no longer mark clean worker runs as failed, regardless of how the worker names the failing check.
- Dispatched worker prompts place external tasks under a clear heading, and empty no-assignment worker reports are rejected.
- Slimmed the built-in `verifier` and `tester` agent recipes for tighter verification runs.
- `verify` resolves exact declared gate names when a checker names a package script, and prints the executed command and exit 0 when a check passes.
- Bash timeout results now carry `details.timedOutBy` (`timeout`, `run-deadline` or `idle`), with a unified default timeout across Bash, `!` lines and ACP terminals.
- The loop guard now stops alternating shell commands whose output never changes.
- Live local orphan workers whose parent orchestrator died are reaped after verifying real kernel birth tokens.
- Worker status stays accurate across session switches and repeated crashes, and settled worker flow restrictions attribute to the owning session and its forks.

### Safety, hub and command line

- Raised the minimum supported Node.js version to 24.7.0.
- The sealed diagnostic share format now uses v2 X-Wing hybrid encryption (sharing remains disabled in builds without a configured recipient key), and fixed regex handling on large shares and UTC expiry validation.
- The hub index now publishes a detached ML-DSA-65 companion signature alongside Ed25519 (with Ed25519 verification in this release ahead of dual enforcement), preserving sequence and revocation floors across refresh.
- Added the native `skill:harden` pack with a Node-builtin `tls-probe.mjs` script for TLS key-share inspection.
- `install.sh` skips provisioning the PanCode window and adding its shell prompt hook on headless Linux SSH sessions unless `--gui` or `PANCODE_INSTALL_GUI=1` is set.
- Sandboxed workers need fewer unnecessary approvals for commands that write only inside their allowed workspace or scratch directory.
- Linked Git worktrees can reuse the main checkout's approval for identical settings files.

## 0.9.11 - 2026-12-13

### What's new

- **Send work to the background.** Press `Alt+B` while a long command or a worker runs, and keep talking. A notice names each one when it finishes.
- **A faster model picker.** `/model` or `Alt+M` opens at once on your favourites, recent models and each connection's default. `Tab` shows every model, and `Left`/`Right` pick the thinking level before `Enter`.
- **Pick settings from a list.** Every value in `/settings` and the web app's Settings opens as a short list of choices, each saying what it means, with the current one marked. "Enter my own value…" is the last entry.
- **Know where your data goes.** Every connection has one of three data classes: "Yours", "Hosted, nothing kept" or "Hosted". You see it in `/model`, `/routes` and the footer. Set it with `connections[].data`. Memory and titles stay on your session's own connection or one marked "Yours" or "Hosted, nothing kept".
- **Move a conversation.** `/cwd <folder>` carries the whole conversation to another folder and restarts there, asking you to trust that folder's settings first.
- **See and stop sessions from the side rail.** The side rail shows which sessions are running, waiting or idle elsewhere, offers Focus tab instead of opening a second one, and **Stop session** ends a live one while keeping its history.
- **Share a session in the browser.** A second tab or device joins a running session as a viewer, and the holder can hand it control without ending the session.
- **Use PanCode from your phone.** Setup and Settings show a one-time Tailscale sign-in QR code, and **Find my machines** lists your own computers to add as worker hosts.
- **This page.** After an upgrade the first terminal start shows what changed in every release you skipped. Run `/whatsnew` to open it again, or set `interface.whatsNew: false` to stop it. The web app shows it once per browser and from Help.

**Changed, look here first**

- The `beta` update channel is gone. Installs follow `latest`; reach a release candidate with `--version <version>`.
- The installer covers Linux x64 with glibc 2.28 or newer, Apple Silicon Macs and Windows x64. Elsewhere, install with `npm install -g @panstudio/pancode`.
- In the `Ctrl+G` menu, `b` now sends work to the background and `d` leaves an extension workspace.
- Removed: `/interrupt`, `/editor`, `/background`, `/notifications`, `pancode context replay`, `pancode version --worker-specs` and `pancode session attach --protocol`.
- `/draft` takes its count from `--count N`.
- A `.pancode/safety.yaml` above the repository, such as in your home folder, no longer applies. A project's `.pancode/model-catalog.d/` applies only once you trust the project's settings.
- On a Mac, sandboxed commands under `safety.egress` `proxied` now go through PanCode's network proxy. They can still call servers on `localhost`; `off` closes that too.
- `pancode configure --import` refuses a connection with its own `url` that needs a key unless it names `auth.apiKeyEnvVar`.

### Terminal

- `Alt+B` sends the running `bash` command, or else the newest attached dispatch, to the background and says what is still in front. The hint row shows the key while something can go, the deck lists background commands in a SHELL row, and a notice names each one when it finishes. Word-left stays on `Alt+Left` and `Ctrl+Left`.
- A finished background command is named once at the next tool call and collected into the next turn. Esc leaves background commands running and says so, and `/new`, `/resume` and fork stop the replaced conversation's commands with a notice.
- In the `Ctrl+G` menu, `b` now sends work to the background, like `Alt+B`, and `d` leaves an extension workspace (it was the other way round).
- The first terminal start after an upgrade opens a short What's new page covering every release you skipped, written as a `### What's new` block at the top of each CHANGELOG section. `/whatsnew` reopens it, `interface.whatsNew: false` stops it, and the one-line "upgraded X to Y" notice is gone.
- The model picker (`/model`, `Alt+M`) opens on rows that are already built and no longer moves or redraws while open. Favourites, recents, the active model and each connection's default come first; `Tab` shows every model grouped by connection and keeps your filter and row. Each row shows its price or funding, context, capabilities and data class, and `Left`/`Right` choose the thinking level before `Enter`. Toggling a favourite writes only `chat.modelPicker.favorites` to your user settings.
- `/help` marks each key that does not arrive in this terminal and names the `Ctrl+G` route that does, `Ctrl+G R` reclaims a lost ask-user prompt where `Alt+R` cannot arrive, and `Ctrl+Delete` deletes the next word.
- The home rail, goal session lists and agents list show when a session is open elsewhere (running, waiting or idle, with its host when it is on another computer), offer Focus tab instead of a second tab, explain why Open here is unavailable while it is live, and **Stop session** stops a live session without deleting its history. Focus tab brings up the session's attach tab when it has one instead of opening another, and for a session on another computer the rail says how often that computer checks for the stop request.
- A prompt sent while the previous one is still starting, such as a quick second line from tmux, waits in the queue like any steer and shows once when delivered, instead of being marked `not sent` and drawn twice. A prompt that is really refused goes back to the composer and its row says so, or says to copy it from the row when the composer already holds other text.
- The thread header clears its live dot and run count as soon as a worker finishes or a turn settles. After `/cwd` or Fork here into another folder it shows the new folder beside the home folder, with the live session marked.
- One click in the chat takes the keyboard back from the side rail, the context board or the thread header and closes any open rail menu, so the next letters land in the composer. Moving focus away from the side rail closes its popup menus too.
- Rail Copy path in the FOLDERS and HOME views copies the literal path and reports `Copied path`, without terminal control sequences in the notice. Deleting a folder from the FOLDERS rail refuses the folder PanCode is running in.
- The fullscreen transcript search box opens inside the scroll view beneath the header instead of covering it.
- In fullscreen, the `↓ latest` marker for a scrolled-up transcript sits at the right end of the composer rail instead of covering the transcript's last row, and a click on it still returns to live output, also with a menu or decision open.
- Slash completion now completes `/views verify <runId>`, `/run --route`, `/research start --connection` and `--model`, and `/campaign run --routes`.
- `/draft` takes its candidate count from `--count N` (2 to 4), so `/draft 5 ideas for the intro` is drafted as typed.
- `/interrupt`, `/editor`, `/background` and `/notifications` get the ordinary unknown-command answer; the note that each "is now a key" is gone.
- `/export` writes default exports under the project root's `.pancode/exports/` with owner-only files, and size-capped HTML exports keep full detail, telemetry receipts and continuity blocks.
- `/rewind` reads snapshots from the folder where they are taken, so a session resumed from another folder can rewind edits made here, and `git switch -f`, `--force` or `--discard-changes` takes a snapshot first.
- `/voice phone` notices when `/attach` is off and offers to open a read-only observer line.
- `/login` masks pasted authorization codes and redirect URLs.
- The Provider compaction setting (`context.compaction.provider`) in `/settings` applies and saves when switched to `native`.
- Every setting value in `/settings` and the web app's Settings opens as a short list of presets with plain-English meanings, the current value marked, durations and sizes written for people (with `0` named when it means no limit), a value you typed earlier shown as your own, and "Enter my own value…" as the last entry.
- `pancode configure` and the web app's Settings explain what `on` and `off` mean for the session summary on exit. `interface.outputDetail` and `interface.exitSummary` report a bad value with the usual "expected one of ..., got ..." wording, and `exitSummary: off` written as a YAML boolean loads as `off` (`pancode doctor --fix` rewrites it).
- Approval cards for worker escalations close when the main agent or the safety judge settles them, the status rail stays on waiting-for-operator while other approvals are pending, mutation previews wrap by display width so wide CJK and emoji lines stay inside the frame, and wrapped diff lines keep their addition or removal color.
- Text a model writes into ask-user option details, `/decisions`, `/btw`, `/draft`, handoff review and live session wait records has terminal control sequences removed before it is drawn.
- The Agents hub no longer files workers waiting between model rounds under "Needs input", matching the side rail and the footer.
- A cancelled worker card whose reason wraps keeps its muted cancelled style instead of turning red.
- The startup banner has a new tagline, and headless runs no longer print the keyboard notice to stderr.
- The Health tab of `/usage` names an NVIDIA card from its driver and says to run `nvidia-smi` for its load, instead of saying the GPU is unavailable.

### Sessions

- `/cwd <folder>` moves the conversation you are in to another folder: PanCode asks you to trust that folder's project configuration first when it has any, then restarts there with the whole conversation, and the model is told once that it moved. `/cwd` alone shows the current folder.
- `/restart` refuses while a scheduled job is active or paused and says how many, and after `/new` or `/resume` it reopens the conversation you are in. Two sessions restarting at once no longer overwrite each other's handoff or drop a carried task.
- A session started in a repository subfolder works from the project root: it guards ancestor `.pancode/` files, loads `.pancode/quality.yaml`, `.pancode/validation.yaml` and `.pancode/verifiers.yaml` from the root for verify, safety and `pancode verifiers`, reloads project settings when they change, finds handoffs in `.pancode/handoffs` at the root, and ignores task worktrees through `.pancode/.gitignore` (adding a rule to `.git/info/exclude` only when an existing `.pancode/.gitignore` does not cover them).
- Each declared check run from a subfolder resolves its interpreter, runs, records its proof and counts as evidence at the root that declared it: a nested package's test no longer satisfies a root quality rule, the approval card shows the interpreter that actually runs, and a bare `validation.yaml` in the subfolder raises rigor again.
- When a model ends a turn right after tool or worker results with only a short line beside `finish` and the turn changed nothing, PanCode asks once for the actual reply.
- Resuming a session that ended in the middle of a tool closes the interrupted turn without a stray `Done` receipt.
- Forked sessions can read stored tool details from their parent sessions.
- `/handoff` matches settled decision keys on whole words, so unrelated decisions whose words contain a short key are kept.
- Attach `approver` clients can take input control from the host to decide approvals and answer questions, without gaining `say` or `interrupt`. The attach v2 manifest lists `control.stop` and no longer advertises `control.rescue`, and a phone approver asking for work is told it cannot hand work over.
- Memory: asking to forget "port 80" no longer deletes "port 8080", and a line such as "Forget about it" no longer matches a memory that contains those letters inside another word. Stores larger than 16 MiB give workers their rules again, count their records and support semantic search.
- Memory records proposed from claims redact secret-shaped text, and task-bank snapshots and history-review cursors are owner-only files.
- Agent mail no longer steers or queues messages into a cancelling run or another session while a session switch is under way, and mail waiting on a paused YOLO run or a deferred ACP turn retries once a second instead of keeping a CPU core busy.

### Web app

- The browser can take over a running session without ending it. A second tab or device joins as a read-only viewer, the holder hands control to a chosen viewer, any pending question stays open for the new holder, and only the owner can reclaim control after a disconnect.
- The web app shows the same What's new page once per browser after an upgrade (unless `interface.whatsNew` is off), and Help has a What's new button.
- The route picker is the same model list as the terminal's, in the same order, with the filter, `Tab` for every model and the thinking level chosen on the row, and it no longer probes the connection or changes while open.
- Settings has an "Add a phone" QR code under Signed-in devices when a Tailscale address is published, and the Hosts page has **Find my machines**, which lists your own Tailscale computers and SSH aliases and fills in the Add host dialog.
- The Models settings page has a data-class control for each configured connection (`connections[].data`).
- Terminal-held sessions refresh their saved transcript every 5 seconds while visible and recheck terminal exit every 30 seconds, project session lists refresh every 30 seconds and on window focus, and session and overview views show a Refresh button with the last update time.
- Multi-word search in Settings, Hub, Programs, System health, External coding agents, Effective settings and the setup wizard matches separate words in any order.
- Typing `/research` opens Research, the System One settings note names `routes.decide`, run traces name each worker event, and `tasks` tool calls show the tasks chip.
- "Forget this browser" also clears saved prompt history, unsent attachment drafts and unsubmitted interview answers, and hidden tabs stop refreshing session activity so idle agents can park.
- The `fleet.rosters` editor edits `label`, `route`, `color` and `agent` so saved rosters pass validation, the usage report drops the unused `opportunities` field, and the generated OpenAPI document keeps `properties` and `patternProperties` maps inline.
- `pancode gui --tailnet` without Tailscale ready says that `pancode gui` without `--tailnet` serves this computer only, and no longer follows the reason with "Server or lifecycle log failed" and a settings read error.
- On the `--listen` network listener, a request claiming a loopback `Host` header is no longer treated as loopback, and the folder picker runs only on loopback requests.
- On WSL with a custom `automount.root`, the web app finds the Windows drive mount root instead of assuming `/mnt`.

### PanCode window

- Drag the side rail's right edge to widen it. The width is kept across tabs and restarts, a double-click on the edge restores the default, and the hovered or selected row shows the part of a clipped thread, session or folder name.
- A remote tab removes control characters from the remote host's text before printing it.
- End and Manage orphans work on a remote tab that is open: End closes the view and stops the remote session, Manage orphans leaves the view and lists the host's sessions, and an End is never kept for a later reattach.

### Models and connections

- Every connection has one of three data classes, "Yours", "Hosted, nothing kept" or "Hosted", which you can declare with `connections[].data`. `pancode connections`, `/model`, `/routes` and the footer show it, and a free hosted model reads Hosted with a note that no charge says nothing about where the data goes. Background memory and titles use only the session's own connection or a Yours or nothing-kept connection unless you route them elsewhere, and a model that costs nothing no longer counts as local.
- First-run setup, `pancode configure` (Workspace) and terminal Settings (Workers, Hosts) offer "Use PanCode from a phone" with a one-time Tailscale sign-in QR code, and turning on phone access prints the code in an interactive terminal. If the terminal is too short, Settings says so instead of drawing a clipped code.
- First-start setup names a vLLM or Lemonade server on port 8000 by what it reports itself to be instead of "Generic OpenAI-compatible".
- Saved Tailscale computers can be probed on demand for model servers to save as connections without changing your chat route. Accepting a discovered server saves it under a new connection id when the proposed one is taken, and IPv6-only computers are probed at a valid address.
- An agent you route by name to an Antigravity connection, such as `coder`, now shows as routed in `pancode routes`, the route views and `pancode doctor`. A recipe Antigravity cannot run, such as `reviewer`, says why and to route it elsewhere, and an Antigravity connection set as the `agents` default says it cannot be one.
- `systemOne.engines.<name>.kind` selects the engine kind: `kind: llm` on a decide-capable connection uses the chat wire, steering triage sends its chat requests there, and a kind the runtime cannot serve reports it as unavailable. System One status reports a chat-engine route with no model as unavailable.
- Memory, titles, triage, the judge and steering resume as soon as a probe finds a connection they stopped on reachable again. They also accept a model the chat route accepts, such as an LM Studio model loaded under another name or a model alias listed only by dated snapshot, without a `model-not-in-catalog` warning.
- A project's `.pancode/model-catalog.d/` overlay applies only beside project settings you have trusted as they are now. An untrusted one is skipped with one notice that names `PANCODE_MODEL_CATALOG_DIRS` as the way to use it on purpose.
- At startup PanCode judges a stored credential the way a turn does: an entry with no type or of the wrong kind, or an API key variable on a connection that needs a sign-in, no longer passes the startup check only to fail on the first turn, and the stored copy of a key variable that setup writes for the web app counts when the variable is unset.
- A `!command` API key that fails on its first run is retried on the next lookup, and a good result refreshes after five minutes so short-lived tokens do not go stale.
- `PANCODE_INTEROP_HOME` also redirects where `/usage` reads the Claude Code, Codex CLI and Antigravity sign-ins, and the Copilot quota row finds a sign-in under `$XDG_CONFIG_HOME/github-copilot`.
- A `codex-cli`, `pi-cli` or `opencode-cli` connection set to a model other than its default no longer warns that the model is missing from its catalog, since those CLIs list no models.
- Default route planning no longer gives `side` an unavailable `main` model, the Ollama `cloud` naming rule no longer marks other local servers' models as hosted, and route rows show the data class of the model dispatch actually sends.
- `pancode doctor` matches Ollama model aliases (`qwen3` and `qwen3:latest`), Ollama probes read `/api/tags` once, and discovery keeps the model list when the residency answer is malformed.
- An unpriced local model on a pool `pancode configure` detected is no longer refused at the session spend ceiling, and connections bound to a detected funding pool resolve with live local evidence in route defaults and the scheduled-job spend ceiling.
- A declined, cancelled or failed Claude SDK or Copilot SDK install is no longer remembered for the session, so a later attempt asks again. A missing Claude SDK under `PANCODE_CLAUDE_SDK_DIR` keeps its own remedy instead of suggesting `pancode programs install claude-sdk`, and setup status names it.

### Workers

- A worker run that declared part of its task open and kept its changes reads `partial, changes kept` with the amber warning mark, in its own `partial=` count, across the delegation row, transcript card, `/views`, `/fleet`, the footer, the deck, `monitor`, `collect` and dispatch results, instead of the red `failed` a crashed run shows.
- A worker that finished everything its task asked for no longer settles as failed for listing checks the task forbade, and a partly done declaration whose every item is `out_of_scope` settles as done.
- A worker whose write roots name a file exactly can delete it: it records `limitation` with reason `remove` and the paths, and PanCode removes each admitted file when the run ends.
- `bash` takes `background: true` for a command that runs minutes: it returns at once as `sh-<n>`, keeps its sandbox and limits, and `monitor(mode="collect", batch_id="sh-<n>")` returns its exit code and output. A check moved to the background settles from its exit status, not as passed on hand-over.
- `monitor` mode `answer` pages a worker's whole sealed answer with an `offset`, naming the byte range, the total and the next call, and an answer is sealed up to 256 KiB instead of 8 KiB.
- Escape on a turn whose workers still wait for a writer set or a capacity slot cancels them at once and returns their reservation; detached workers that already started keep running. Cancelling a dispatch while its parallel workers start stops them, and a council round in which one member fails stops the others.
- A queued worker says which limit it waits for: the machine-wide total of 16 workers (which counts every session on the machine and the remote work it started), a full fleet host, or a local host that is short of CPU or memory.
- A dispatch of several workers starts its first ones as soon as slots free up instead of waiting for every slot, a run's time limit starts when it gets a slot, and a dispatch that times out waiting names the cap that applies: `fleet.concurrency`, or the host's `maxWorkers` in `fleet.hosts`.
- Repeating an identical dispatch is caught as a duplicate against its full arguments, also after route history changes, while a call on another route or scope goes ahead.
- Parallel dispatches with outside read roots accept `review: false`, and an outside Scout dispatched with `agent: "auto"` and `review: false` runs read-only again.
- `pancode fleet hosts install` and `setup` put the worker install under `workers/` in the host's own PanCode data directory (`PANCODE_DATA_DIR`, else `PANCODE_HOME/data`, else the platform data root), and cleanup and the running-worker lease follow it.
- `pancode fleet hosts discover`, Settings (**Find my machines**) and first-run setup list your own Tailscale computers and SSH config aliases together, leaving out other users' peers, tagged or shared peers and phones, and keep an SSH alias that matches a Tailscale machine so its user and port still apply. Windows machines are marked as unable to run workers, and Tailscale SSH browser confirmation prompts are reported during host setup.
- `fleet_transfer` passes `--` and `--protect-args` to `rsync` where it can, refuses paths with control characters or host paths starting with `-`, and refuses remote paths with spaces or shell characters when either side lacks `--protect-args`.
- Live edits that revise or rewire a writing fleet step by its ledger task id need plan approval or yolo, as edits by step id do.
- Token and call counts in the dispatch run table format like the worker card and the footer band.
- Host verification judges which worker a failed check implicates, and whether a test run found no tests, from the full command output instead of its redacted excerpt.
- Fleet host preflight removes credentials from the SSH error it shows and records.
- Workers dispatched from a subfolder receive path-scoped rules from an ancestor `PANCODE.md` whose globs match their paths.
- Claude SDK workers honour the extra read roots approved for a dispatch.

### Safety and sandbox

- On macOS, `safety.egress.<main|workers>.mode: proxied` sends sandboxed commands through PanCode's egress proxy on a per-launch loopback port with a per-launch password instead of the open network, `off` and `proxied` launches may reach only a short list of system services, and `/doctor` and the worker line no longer say the network is open. A Mac has one `localhost` for every program, so a `proxied` command can call the test server it started and every other local service, databases and Docker included; `off` closes it.
- PanCode looks for `.pancode/safety.yaml` from the session folder up to the repository root, like every other `.pancode` file, so one in a folder above the project, such as your home folder, no longer applies. Information-flow rules you approved hold for a session started in any folder that uses that file, and deleting a nested `safety.yaml` clears its rules once the folder loads an approved policy or none.
- A session option that lets a script run outside the sandbox no longer covers the same interpreter started with flags before the script, such as `node --require=./other.js ./script.js`, and the safety judge no longer shows that script as what runs.
- At the default autonomy level, a command run outside the sandbox that another rule asks about now asks under that rule, so a session option to run outside the sandbox does not answer it.
- Setting a value project settings cannot hold, such as raising autonomy with `pancode config set --scope project`, refuses before writing or trusting `.pancode/settings.local.yaml`.
- When `sudo` or a polkit-guarded command such as `systemctl restart` needs a password, the agent is told to ask you to run it yourself (Ctrl+Z, run it, `fg`) instead of faking a terminal, and a failed `!sudo` line says the same.
- With no bubblewrap, `pancode doctor` and the sandbox notices name the install command for your distribution, and on Ubuntu with AppArmor's user-namespace restriction they name the command that loads Ubuntu's shipped `bwrap-userns-restrict` profile (26.04) or writes one (24.04), instead of pointing at `pancode config inspect`.
- The sandbox's seccomp baseline refuses `socketcall(SYS_SOCKET)` in every `safety.sandboxUnixSockets` mode. An old static 32-bit binary that creates sockets only that way cannot open sockets in the sandbox.
- A sandboxed command that rewrites `commondir`, `config` or `config.worktree` in the git admin directory of another writable linked worktree is repaired when it exits, so your next git in that checkout does not read a config the command chose. `git worktree remove` and `prune` still work there.
- On a host where bubblewrap cannot isolate the network, `pancode doctor` and the first yolo notice say main-session shell commands are refused under `safety.egress.main.mode` `proxied` or `off` and that `open` runs them, and `pancode version --sandbox` reports `"main":"refused"`. A bubblewrap older than 0.3.2 is reported unavailable with the version to install.
- Safety checks read Git commands one way everywhere: a redirect after `git remote -v` no longer looks like a remote change, `git --attr-source <tree> reset --hard` is a reset, and `git add` inside `sh -c` is not a plain task commit. The git hook drift check also notices config that names a program for `git mergetool`, `git difftool`, `git send-email`, `git help`, `git web--browse` and git gui tools, and a hook file written after a judge approval still asks before the next git command runs outside the sandbox.
- `tar` is read correctly in every spelling: GNU flags bundled with `H` or `L`, old-style words such as `tar cLf`, and `tar xfC archive.tar dir`, which extracts into `dir`.
- Read-only commands such as `git show HEAD@{0}`, `rg "TODO$" src`, `git branch --list` and `git status && (git diff --stat)` count as reading, while `sed -i`, `find -delete`, `cat > file`, `git commit` and `git add` count as turn progress.
- Bash policy checks trusted project commands and the working-directory boundary before it asks about hidden shell content.
- `config inspect`, `config get` and `config set` show the upstream proxy with its credentials hidden, and `config inspect` shows connection auth header values as `[hidden]`. In `pancode configure --settings`, Enter keeps a proxy that carries credentials; enter `none` to clear it.
- `pancode configure --import` refuses a setup file that points a sign-in profile or an OAuth runtime at its own `url`, and a connection with its own `url` that needs a key must name its variable in `auth.apiKeyEnvVar`. It gets a credential slot of its own, so no stored login or key goes to an address the file chose.
- Remote MCP servers in the user `mcp.yaml` that declare `headers` or carry credentials in `url` make `mcp.yaml` a secret path.
- `verify(check="frontend")` blocks the network for its headless browser on every platform and, where bubblewrap can isolate the network, runs it in a read-only sandbox with no network.
- Code-step report excerpts and handoff outputs redact secrets as `<step>.log` does.
- `web_read` results pass through the instruction-shaped content screen, and a tool result carrying an information-flow label keeps its warning about instruction-shaped content.
- PanCode's own scratch files no longer go to the system temp directory: an `agy acp` peer's launch folders (`run/agy/` under the cache), extension run answers and `/campaign` scripted answers (`run-answers/` under state), the private tmux socket folder (`run/` under state, checked for owner and mode, and a bare `tmux` fails when it cannot be verified), browser screenshots and snapshots (owner-only, under the cache, removed when the browser closes), dev extension and share archive staging (cache), `fleet land` previews (`scratch/land-index/`), the verification slot lock (`verification-slot/`) and external editor drafts (`editor-drafts/`).
- The scratch folder the PDF and SQLite readers and a read-only run without a session use is this process's alone and is removed when it exits.
- PATH and bundled program lookup on POSIX checks execute access for the current user, and on hosts without `/bin/bash`, such as NixOS, the bash tool, `!` lines and `--verify` checks run the first `bash` on `PATH`. On Windows with no `VISUAL` or `EDITOR`, PanCode picks an editor only among the file types `PATHEXT` names.
- On Linux, a file written by the write, edit or artifact tool lands in the folder that was checked even when that folder is moved or replaced by a link during the write, and a folder that cannot be opened for reading no longer takes such a write. On other systems the write is refused when the folder changed.
- Tailscale names and labels are stripped of escapes, control bytes and bidi marks and capped at 128 characters, and Tailscale checks run with the allowlisted tool environment.
- `pancode campaign` copies secret fixture files (`.env`, private keys, credential files) empty even without an OS sandbox.

### Hub and extensions

- PanHub's Panmorphic rows move to their new releases: `plugin:autotldr` is renamed `plugin:pantldr` (0.4.0, whose budgeted output format changed), `plugin:pancite` is 0.5.0 (`get-citation` and `paper-metrics` no longer take `scholar_id`, so pass `identifier` as `scholar:<id>`, and only `SERPAPI_API_KEY` is read, not `SERP_API_KEY` or `SERPAPI_KEY`), and `plugin:keepindex`, `plugin:panwrite` and `extension:panwrite` are 1.4.0. A copy whose row left the hub says so in `pancode hub list`, `hub inspect`, `hub update`, `/hub` and `pancode doctor`, with the `pancode hub remove` command and, when the same source ships under a new name, the `pancode hub install` that replaces it.
- Extension packages declaring `runtime.config` load again, and extension commands always receive `ctx.options`.
- `pancode extensions init` from a subfolder scaffolds into the dev tree the session watches, dev extensions under `.pancode/dev/extensions` resolve through the project root, and a dev extension folder held by a session on another host or in another pid namespace stays held.
- Concurrent sessions no longer overwrite each other's writes in an extension's `ctx.store`, and `ifVersion` compare-and-set works across processes.
- A queued `on_compaction` command hook checks project hook trust right before it runs and leaves a skipped receipt when shutdown skips it. Observe-only hooks no longer freeze the terminal, and a timed-out hook's whole process group is killed.
- Installing or updating an extension or plugin no longer rolls back when `hub-receipts.json` is damaged: PanCode says once that it replaces the file, and the install goes through.
- `pancode hub` run from a project subfolder files shadowed project skills and prompts under `project`.
- Removed the `PANCODE_SKILL_MARKETPLACE_INDEX` override; `PANCODE_SKILL_CATALOG_DIR` applies only to the skill provenance pin check. A project MCP trust record from before entry-script binding gets the ordinary stale-declaration reason.
- Remote MCP HTTP servers that share a host under different paths no longer share a cached protocol era.
- Campaign, arena and research data live in the project root's `.pancode/data/<id>`, and `pancode research` takes over a stale run lock only when it is unchanged and removes the lock only while it still holds it.

### Command line

- The `beta` update channel is gone: `install.sh`, `install.ps1`, `pancode upgrade` and the update check follow `latest` only, `--channel`, `-Channel`, `PANCODE_CHANNEL` and `--version` accept `latest` or an exact version, and a release candidate is reached with `--version <version>`. npm carries `latest` only.
- The installer covers Linux x64 with glibc 2.28 or newer (WSL included), Apple Silicon Macs and Windows x64. Elsewhere it stops in one line and names the route that still works: `npm install -g @panstudio/pancode`. On a bare Linux server it names the missing piece and the install command for that distribution when curl or wget, CA certificates, tar, gzip or a SHA-256 tool is missing, instead of a generic network error.
- Install, upgrade and setup output no longer wraps at 20 columns on a terminal that reports zero columns, and prints plain text without box glyphs under a dumb terminal, `NO_COLOR` or a C locale.
- `pancode gui --tailnet` and phone setup say how to install Tailscale, start its service or sign in, and `pancode fleet hosts setup` names how to install the SSH client, create and copy a key, and put Node on a host.
- Removed `pancode version --worker-specs` and its `workerSpecs` field in `--json`, `pancode context replay` (the bench is now `scripts/evals/working-set-replay/run.ts` in a checkout), and `--protocol` on `pancode session attach --json`, which speaks attach protocol v2 only.
- Unknown flags, missing sessions, unknown models, unknown agent recipes and missing fleet runs name the command to run next. Twenty-four commands share one flag parser, so `--flag=value` works everywhere and an unknown flag gets a suggestion, and `pancode gui` exits 2 on invalid options.
- `pancode --help` lists `systemone`, `pancode fleet --help` lists `transfer`, `pancode fleet run` with no playbook prints the `--var k=v` usage line, and `pancode help --json` reports accurate effects and exit code 75 for `fleet wait` and `upgrade` and includes `gui --tailnet` and `gui background install --tailnet`.
- `pancode session` `--json` success documents are compact `version: 1` JSON, plain `pancode session list` hides sessions whose local owner process has exited, `pancode session start --request-id` keeps the receipt of a running session and sweeps receipts older than 24 hours, and `pancode session terminate --reason` accepts a reason that starts with `--`.
- `pancode run`: `-o <directory>` refuses with exit 2 and an `io` diagnostic, `--task-file` without `--trust-task-file` refuses envelopes that set `output.lastMessage`, `steerChannel` or attachments outside the run folder, `--steer-channel` is checked before boot in every output format, `--dry-run --output-format text` prints the plan, display-only template answers report `outcome: "displayed"`, `--review` checks a relative `--steer-channel` in the review worktree, and `--no-mcp run` refuses `/<server>:<prompt>` commands before boot.
- `pancode configure` opens on Guided setup when you already have a connection, keeps the setup summary or error on screen, says it is looking for models and agents during a first run, keeps answering keys in PowerShell and Windows Terminal after Esc, lists one way out in the numbered menus, and lists the computed default routes one per line after a save. When a Guided setup test fails, the key legend says Esc goes back.
- In a terminal without menus (`TERM=dumb`), first-start setup hides the API key as you type it and starts the chat with the connection you just saved, where it echoed the key and then said no connection was configured.
- When you have connections but no chat route, a chat-capable connection you add through Guided setup becomes your chat connection, so the bare `pancode` start goes on into the session. A chat route you turned off stays off, and the review says which happens.
- Reconnecting a connection in `pancode configure` signs in to the profile that connection reads, `pancode auth login` runs the same sign-in as `configure`, and sign-in advice suggests `pancode auth login <id>` for a saved connection or `pancode configure --settings` when the id is not a simple name.
- `pancode fleet verify` reports a fleet root whose owner died before it sealed as unavailable with reason `unsealed`, and `--exit-code` exits 1. `pancode fleet land`, `fleet events` and `fleet code-steps` remove terminal control sequences from worker-written text (`--json` is unchanged), and `pancode fleet decisions` sorts every recorded decision before taking the newest.
- `pancode fleet run --timeout` and `--tools-timeout` in `pancode connections --probe --tools` and `pancode doctor --deep` refuse a duration longer than about 596 hours with a usage error.
- `pancode fleet hosts` prints help and exits 2 only for a mistyped command; a failed step prints the error and exits 1. `pancode claims export --out` and `pancode archive export --out` to an unwritable path exit 1, and `pancode context reset` without a terminal and without `--yes` exits 2 and changes nothing, while declining exits 1.
- `pancode claims list --check <id>` lists no disputes, since disputes name no check, and with `--json` selects imported claims by check as the text listing does.
- `pancode memory list --approved-by operator` includes unstamped approved lessons, `pancode session export --format jsonl` writes to the project root's `.pancode/exports/`, `pancode playbook new --from` finds built-in playbooks, and `pancode telemetry verify` resolves session names and prefixes and exits 1 on a missing scope.
- `pancode telemetry consent --revoke` inside a subfolder covered by a parent workspace's consent names that workspace and exits 1.
- `pancode report` takes the Runtime field from the session connection's runtime, `pancode report forget` and outbox pruning remove `<id>.comment.md`, saved offline bundles age out after 30 days, and bundle summaries say that upload is turned off in this build and the file stays on this machine.
- `pancode usage --repo` attributes standalone runs evicted from the run ledger by the workspace in their retained run objects, and notes how many it could not attribute.
- `pancode verifiers` reads package scripts from the working folder as the verify tool does, and `pancode hub update --all` refuses a package reference beside it.
- `/archive import` writes only `PANCODE.md` at the project root and lists `AGENTS.md`, `CLAUDE.md`, `CODEX.md` and `GEMINI.md` as files to copy by hand. Share archive import accepts only the settings leaves export writes and lists every changed leaf even with `--force`, project agents and playbooks import into `.pancode/`, and export skips broken links without dropping the tree.
- `pancode doctor` and update checks on package-manager installs no longer create probe files inside the npm, pnpm or Bun prefix, and `pancode doctor` no longer fails its storage check when a running session renames a state file.
- `context init` from a subfolder writes `handbook-ledger.json` at the project root, `context init --accept` releases its lock when it fails and refuses handbook files or parent folders that resolve outside the project.
- The command guide documents `/voice`, uses `pancode hub` for extension commands, and drops removed migration and `memory prune` references.

### Fixed

- The first prompt in a new terminal session is sent to the model again; since 0.9.10 nothing answered until a second prompt.
- A native background update records its result before restarting the idle web app, so a successful install is no longer lost, and a restart error is kept in the update status file. A deferred update that cannot take its install lease records the failure and keeps the manual upgrade command.
- Saving settings through the full-settings path patches only the fields that changed instead of copying project or host values into your user settings.
- Path-scoped project rules with glob character classes work as ranges and exclusions (`[a-c]`, `[!x]`, `[^x]`) and apply to folders, also in find patterns without fd and packed source members.
- Removing a nested project settings file right after a save reloads, and a sent duplicate-issue comment no longer leaves its body file behind.
- A path starting with `~/` keeps its `..` parts when resolved through links, and a shell variable set to `~/` keeps its slash.
- Without ripgrep, grep with context lines no longer prints overlapping lines twice. Paging a stored result with `detail` no longer garbles a non-ASCII character, and cut extension output no longer ends in a broken character.
- grep and find respect `.gitignore` inside worker and compete worktrees, and a project inside a folder named like `build` or `dist` keeps those folders excluded.
- An `@` mention of a folder or an unreadable file stays in your message as typed, and the attachment note says why. An empty file attaches as an empty file.
- `web_fetch` errors no longer repeat their prefix, `web_read` errors name `web_read`, a failed summary request for an arXiv, GitHub or GitLab tree URL falls back to the page itself, and the default `User-Agent`, `Accept` and `Accept-Language` headers survive cross-origin redirects.
- Local times render when `TZ` is empty or not a zone name, such as `TZ=:/etc/localtime`.
- A scheduled `job` command starts the program by the path it was found at, so a virtualenv Python or a multi-call link runs as itself.
- Starting or applying a compete winner no longer deletes another active compete group, a winner whose merge was refused stays available for another `apply_winner`, and compete runs in another folder record their repository root so crash recovery keeps the judged winner. Gate decision records are pruned with their runs, while winners awaiting confirmation are kept.
- Opening a second session no longer marks another session's queued or ACP-delegated worker as stalled, and on Linux a reused pid is not taken for a live worker.
- A run's owner or grant record that cannot be written prints a dispatch diagnostic naming the file. A capacity slot that cannot be handed back is retried on the next heartbeat.
- When a fleet step with a declared write scope runs an untracked tool, the scope check no longer deletes or overwrites files no step recorded writing. Fleet root records under `fleet-runs/` are owner-only.
- Two LM Studio connections on different machines with the same default model name are no longer reported as LM Link peers.
- A dispatched worker on an API key connection whose key is rejected no longer records a failed OAuth refresh, and a per-connection `--api-key` is kept instead of a stored login.
- The Anthropic Max quota reading from response headers is no longer journaled twice, and live quota views keep each account's baseline, so they match stored history.
- Delegated ACP calls fail within a second when the peer exits while a child keeps its output open, `execute` calls judge array-shaped `command` inputs directly, and over ACP `/fleet share` with no run id picks only from this session's runs.
- A steer or follow-up typed while a run waits on its tools no longer turns off the prompt cache keepalive.
- `/views` reads the run ledger with the same reader as dispatch and `monitor`, and `/memory` reads retained spend only when its diagnostics row opens.
- Remote-lane sends queued while a turn prepares, a session resets or the bridge disconnects report a not-delivered notice instead of vanishing.
- Cancelling `/context recover` no longer holds back idle agent mail, and a failed memory store write no longer parks lesson capture and hygiene.
- Guardian-approved command lessons stay approved after many reminder-confirmed sessions, memory hygiene keeps unknown lines in `decisions.jsonl`, and records whose evidence uses a short source hash are set aside. A retried history-mining filing checks its quoted files again.
- Memory path checks follow dangling links and refuse link loops.
- Damaged lines near the end of a session ledger are reported once, with the right line number.
- Parallel `context` tool calls reserve their share up front and release it on error, `context(scope="review")` reads fresh quota readings other PanCode processes polled, and a proof check run against another checkout binds its read-only sandbox to that checkout.
- Telemetry pruning keeps a run while a session that cites it is alive, prunes telemetry of removed sessions under the normal budget, retries an interrupted daily sweep, and retries opening a session journal after a passing failure.
- Unused provider checkpoints under `provider-checkpoints/` are cleaned up even with long session records, and an interrupted cleanup runs again.
- Evicted and quarantined claims audit logs are capped at the newest 4 MiB per project, and the audit log trim keeps one contiguous tail.
- Reading a named pipe or another special file in the state folder fails at once instead of hanging, and a plugin install whose Git command fails to start reports the error instead of ending PanCode.
- Lock timeouts on state files name the holder's note with its pid and host.
- On Linux, quitting PanCode stops a process group a finished command left running only while a process that command started still holds it.
- Sessions on a `shared` or `s3` store refresh the project tag listing in the background, so tags made elsewhere show up.
- `code_nav mode=project` keeps reporting HEAD, branch and the first 24 status records when `git status` is larger than 64 KiB, wiki staleness checks skip hashing when `HEAD` moved and look at `skip-worktree` files, and session start no longer scans the whole tree for adopted agent context.
- Task worktree creation removes the worktree and branch it just made when the claim file cannot be written.
- Starting PanCode no longer stalls when the dev-extensions cache folder cannot be created.
- `fleet.permissions.escalation.timeoutMs` rejects values below 1 instead of clamping them.
- Bug reports filed by `/report` through `gh` with reproduction steps are no longer tagged `needs-repro`.
- The Arena overlay keeps match history in memory instead of reading every match on each frame.
- The web app's operation registry drops evicted keys, the Linux launcher leaves unrecorded pre-0.9.8 entries alone, a long session closed after many newer ones no longer returns a 404, and a session parked in approval-free mode no longer comes back in that mode.
- In the web app, multi-edit previews that hit the 400-row cap mark dropped edits, sidebar Rename and Delete disable when the server would refuse them, "Report a problem" with no project shows a notice, Research and Arena cancel buttons show errors, Traces caps loaded pages, Skills honours `?workspace=`, Metrics is searchable, a Hub plan refreshes Verifiers, `pancode gui --tailnet` survives a sign-in URL too long for a QR code, a remote host's General page no longer offers a phone code it cannot issue, a connection whose id contains a dot shows its data class read-only, and transcript downloads resolve `.pancode/exports` from the project root.
- The agent can draft another report once the earlier one is sent or forgotten, and names the waiting draft instead of writing a second.

## 0.9.10 - 2026-12-13

### On your phone and in the browser

- Install PanCode on your phone over HTTPS on Tailscale with `pancode gui background install --tailnet`. Only your own Tailscale account can reach it, and `pancode gui --no-open` prints each device's one-time sign-in link.
- Phone and browser sign-ins over Tailscale survive restarts for up to 7 days of silence. **Settings -> General -> Signed-in devices** lists every remembered device with a **Sign out** button.
- Narrow phone screens keep headers, approval marks, composer buttons and keyboard navigation usable.
- An idle browser window reloads by itself after an upgrade, and waits while a turn is running or you have unsent text or attachments.
- Saved screenshots and images now open right inside the session's Artifacts panel.
- Starting a session from your phone or the browser works when the service runs with a bare environment, and a failed start is reported in one short sentence. Ending the session also removes its private terminal host.
- A terminal, the browser and an ACP client can join and leave the same running session. Each one joins from a single snapshot, without repeated messages or decisions.

### Start screen, window and launchers

- Running and waiting sessions now appear at the top of the start screen, so you can jump straight back to active work.
- Choose in Settings whether a new PanCode window opens your home folder or your last project, opens maximized or restores its last size, and starts minimized when you sign in.
- In split panes, the mouse wheel scrolls the pane under your pointer, zoom-in works with shifted `=`, and focus stays where you put it across tab and split changes.
- The Windows Start Menu entry now opens the PanCode installation it was installed with. Opening folders from WSL or a Linux desktop launcher keeps your home folder and handles spaces in Windows paths.
- On first start, import the skills you use in one step. Each hook, server and instruction file needs your approval. If you have both Windows and WSL installs, choose once which one the Start Menu opens.
- The PanCode window (0.5.32-13) opens tabs on another machine over SSH. After a dropped connection it reconnects to the same remote session, and `pancode remote-tab` exits with code 4 once that session has ended.
- Added local SSH host-key and Tailscale peer verification and lane policy checks in preparation for upcoming remote tab controls.
- Before reconnecting an SSH tab, PanCode verifies that it’s still connecting to the same machine.

### Work that no longer gets lost

- Running `/compact` while a turn is still in progress is now refused instead of cutting running tools short.
- Unsent drafts stay intact when you decide how to send a queued message, switch to or leave a worker, or edit pasted text.
- Interrupted session renames recover on reopen, two sessions can no longer overwrite each other, and recent turns no longer disappear behind an older branch.
- A remote worker's finished answer survives a dropped or stalled SSH connection. A slow SSH start no longer cuts into the time the worker has to report back. If the parent and remote worker run incompatible builds, PanCode refuses the run and tells you which side to upgrade.

### Everyday use and privacy

- `/attach` now works before your first message, and `pancode --attach` opens an attach line right at launch so another terminal can join immediately.
- `/attach handover <link-id>` hands input control of a running session to another attached terminal without restarting it, and any pending question stays open for the new holder. `/attach reclaim` takes control back after the holder is lost. The browser cannot take control this way yet.
- Desktop notifications now tell you whether a turn finished, stopped or failed instead of always saying finished.
- The data-analytics pack now checks table grain directly on Excel workbooks without exporting a CSV first.
- `pancode analytics` adds an opt-in choice for usage counts. It starts off and sends nothing in this release.
- Use `/voice` to dictate into your draft without sending it. Save corrections and phrase expansions with `/voice words`. `/voice models` picks the speech model, and `/voice phone` shows the status and logs of a PanVoice phone line when you run one.
- On a cold start, routes that name an agent PanCode has not registered yet are checked again once agents register, and each notice names the settings file the route came from.
- Remote dispatch over SSH passes `--` before the host, so a host name is never read as an `ssh` option.
- A running session keeps its main model when settings or project trust change underneath it.
- A worker waits as long as the provider's rate limit asks before it tries again, and the HTTP status decides whether an error is retried.
- Images returned by tools stay in the request for native Ollama models.

## 0.9.9-rc.2 - 2026-12-11

### Removed and renamed

- The pane host is gone, so these settings keys are removed: `interface.panes.layout`, `interface.panes.inEditorTerminal`, `interface.panes.workers.ratio`, `interface.panes.board.ratio`, `interface.panes.files.enabled`, `interface.panes.files.mode`, `interface.panes.files.profile`, `interface.panes.files.followCwd` and `interface.panes.files.ratio`. `turnControl.hooks` is removed too, and finished detached batches are always collected before an answer.
- Scoped `routes` tables and named `routeSets` replace `presets` and all per-role routing keys, so these keys are removed: `presets`, `chat.connection`, `chat.model`, `chat.thinkingLevel`, `fleet.default`, `fleet.defaultHost`, `fleet.adaptiveRouting`, `systemOne.use`, `context.semantic.connection`, `context.semantic.model`, `context.memory.connection`, `context.memory.model`, `context.memory.thinkingLevel`, `context.compaction.model`, `safety.judge.connection`, `safety.judge.model`, `chat.steering.triage.connection`, `chat.steering.triage.model`, `chat.steering.triage.thinkingLevel` and `safety.review.connection`. After `pancode doctor --fix` removes them, run `pancode routes plan --apply` to route your configured connections into `routes`.
- Unknown keys in `settings.yaml` are reported as validation errors and never rewritten automatically: the terminal, `pancode run`, `pancode acp` and `pancode doctor` exit 1 naming each unknown key, and the installers refuse to activate until fixed. `pancode doctor --fix` removes unknown keys (and renames unambiguous typo suggestions) in user `settings.yaml` and project `.pancode/settings.yaml`, asking first in a terminal or requiring `--yes` without one (a project settings rename or effective change requires re-trusting with `/trust`).
- Bare `pancode` no longer opens a private herdr pane host. It starts in the terminal it was started in, with no panes notices and no `PanCode workspace ended with exit code` line.
- `/panes` and the model's `panes` tool are removed, along with the shell, logs and command panes and the `/panes peer` handoffs to other agents.
- The workers dock, the board dock, `pancode board view`, `fleet view --watch`, `pancode extensions view --watch` and the `w` watch-in-pane key are removed. `Alt+2` and `Alt+4` open the Agents and Board panels inside PanCode in every terminal.
- The files pane is removed, along with `/files`, its subcommands, `Alt+E` in the terminal and its Yazi profile. To look at a file, type `@`, select the file and press `Right`.
- `pancode panes install`, `pancode programs install herdr` and `pancode programs install yazi` are removed. The installers no longer download herdr, `pancode upgrade` no longer refreshes it, and `pancode uninstall` no longer stops pane hosts. `asciinema` is the only optional program left.
- `pancode doctor` no longer prints the `external tool herdr`, `external tool yazi`, `files pane profile` or `panes` rows, and `--fix` no longer writes a Yazi profile.
- Extension panes (`services: { pane: true }`, `ctx.pane` and the `pane_changed` observation) and the `music` extension with `/music` are removed.
- Opening a session over SSH no longer takes over the same session in a local terminal, and `Ctrl+B` then `q` no longer detaches. Several sessions are separate terminals or tabs of a PanCode window.
- Inside a pane of your own herdr, PanCode still reports its state and session to that herdr and releases the pane on a clean quit.
- `/view` is now `/views`, with no alias.
- `←` on an empty composer no longer opens Fleet Runs. `↓`, `Alt+2` and `/fleet` open the Agents panel.
- `Alt+W` (`Ctrl+G` then `w`) now opens the Workers panel like `Alt+2`, and `Alt+K` (`Ctrl+G` then `k`) shows or hides the context board; the docks they toggled are gone. `Alt+4` opens Board.
- The desktop app's `/files` alias is removed. `Alt+E` in its composer still starts an `@` file mention.
- The maintainer-only `pancode dev` commands are removed: `dev components`, `dev evolve` and `dev flywheel`.
- `/preset`, `pancode --preset` and `pancode run --preset` are replaced by `/routes`, `pancode routes`, `pancode --routes <set>`, `pancode run --routes <set>` and `--route <role=target>`. `pancode configure --set-orchestrator` is removed; assign routes with `pancode routes set` or `pancode routes plan --apply`.
- `fleet.adaptiveRouting` is removed in favor of `order: measured` in `routes`.
- A project rule's `excludes:` frontmatter field is no longer read. It never excluded anything from context.
- PanCode no longer writes 14 process journal kinds that nothing read, including `process.booted`, `domain.loaded` and the `hub.*` lifecycle records. Hub receipts in `hub-receipts.json` remain, and an ordinary launch writes no process journal.
- `pancode extensions install`, `pancode extensions enable`, `pancode extensions disable` and `pancode extensions remove` are removed with no aliases. Use `pancode hub install`, `pancode hub enable`, `pancode hub disable` and `pancode hub remove` instead (with `extension:<id>` or a package path).
- `pancode extensions list` is removed with no alias; use `pancode hub list --kind extension [--user|--project] [--all] [--json]`. `pancode extensions` keeps only author and operator commands: `init`, `discover`, `validate`, `test`, `run` and `services`.
- `pancode hub skills [--all]` is removed with no alias and folded into `pancode hub inventory [--all]` (a human skill admission table by default; `--json` prints the bounded, body-free v1 skill inventory document).
- `pancode hub pin` is removed with no alias and folded into `pancode hub drift [kind:name|name] [--user|--project] [--json]`, which prints expected and observed digests and recorded sources, exits 1 on drift, and never accepts edited bytes.
- `pancode hub reload` is removed with no alias. Inside a running session, use `/reload hub` (or `/reload` or `/reload extensions` for extensions).
- `pancode hub list` now lists installed copies only (including copies whose catalog row disappeared) and never fetches the remote index. Browse or search the catalog with `pancode hub search [query]` (no query lists all).
- `--kind` on `pancode hub search` and `pancode hub list` now accepts only installable kinds (`skill`, `plugin`, `extension`), not component kinds (`agent`, `prompt`, `playbook`), and `pancode hub search` no longer accepts `--all`. Find packages providing a component or MCP server with `pancode hub search --provides skill|agent|prompt|playbook|mcp`, and list discovered runtime components with `pancode hub components --kind skill|agent|prompt|playbook`.
- Singular `/hub` tab selectors (`/hub skill`, `/hub plugin`, `/hub extension`, `/hub agent`, `/hub prompt`, `/hub playbook`) are removed with no aliases; use the plural selectors (`/hub skills`, `/hub plugins`, `/hub extensions`, `/hub agents`, `/hub prompts`, `/hub playbooks`). The six category tabs in `/hub` and seven flat tabs in the desktop app's Hub page are replaced by **Browse** and **Installed**.
- `skill:coding-standards` is renamed to `skill:ts-standards`, with no alias. `skill:credentials`, `skill:experiment-protocol`, `skill:scientific-debugging` and `skill:scientific-modernization` are retired from the catalog (along with `skill:product-intent`, merged into `skill:prd`, and `skill:workflow-capture`, merged into `skill:skill-authoring`, all with no aliases).

### PanCode's own window

- PanCode ships its own terminal window (`0.5.32-8`) on native Linux x64 (glibc 2.28 or later), WSL x64, macOS and native Windows x64, using one product name ("PanCode", or "the PanCode window" when distinguishing it from another terminal) across window chrome, installers, CLI, TUI and user guides. Each PanCode build resolves only the exact window version it ships. The Start Menu, the app menu and `~/Applications/PanCode.app` open PanCode in it, booting straight into a Panos session in your home folder with no pre-boot Home list and no home-folder confirmation prompt. New tabs opened with the tab bar's `+` start independent home sessions, tabs opened for a project folder or a resumed session open directly in that target, and `/restart` keeps the home session.
- In a PanCode window, an unset `interface.mode` runs `fullscreen`, and an unset `interface.frameRate` follows the refresh rate of the monitor the window is on, also after the window moves to another monitor. Settings marks these values `PanCode window · not set in any file`.
- Several sessions are tabs of one PanCode window. The tab strip stays visible even with a single tab so new-tab controls stay reachable, and window and tab titles show the active thread or session name.
- The PanCode window (`0.5.32-8`) keeps an explicit ten-action per-OS shortcut allowlist (copy, paste including `Ctrl+V` and `Shift+Insert` on Windows and WSL, new tab, close tab closing the tab, next and previous tab, font size up, down and reset, and fullscreen with `F11` on Linux and Windows or `Ctrl+Cmd+F` on macOS) and unbinds all other terminal defaults (including `Alt+Enter` on every OS, `Ctrl+Backspace` on Windows and WSL, and `Cmd+Q`, `Cmd+H`, `Cmd+Option+H`, `Cmd+D` and `Cmd+Shift+D` on macOS) so those keys reach PanCode, while Quit, Hide, Hide Others, Split Right and Split Down stay clickable in the macOS menus. On Linux and macOS the control socket lives at `<runtime dir>/pancode/control-<hash>.sock` inside a private user-owned runtime directory (falling back to `<config-dir>/control.sock`), and native control-channel errors name `The PanCode window`. It adds split panes, control channel v2 with tabs, panes, tags, live events and a WSL relay, per-pane launch environment variables, OSC 7 working-directory reporting (including WSL paths), full argument quoting on Windows, and live title updates for background split panes.
- On X11, the PanCode window requires `libxkbcommon-x11.so.0` and `libxcb-xkb.so.1` at runtime alongside `libxkbcommon.so.0`.
- The window opens maximized on first launch and remembers its size and position.
- If PanCode exits with an error, the window stays open and shows how it ended until you press a key or close it.
- The window bundles its own font, so every glyph PanCode draws appears without installing fonts. Its light and dark palettes follow the system appearance.
- The window, its taskbar or Dock entry, its dialogs and its notifications carry PanCode's name and icon. Notifications appear as native Windows, macOS and Linux notifications.
- On Windows and WSL, `Ctrl+V` and `Shift+Insert` paste alongside `Ctrl+Shift+V` (so dictation tools that send `Ctrl+V` reach PanCode), while `Ctrl+Backspace` and `Alt+Enter` pass through to PanCode. On Linux and macOS, `Ctrl+V` still goes to PanCode.
- On native Windows and WSL, when the notification-area tray icon is active and a tab still has a live process running, closing a PanCode window hides it to the notification area and keeps its sessions running. The notification-area icon shows it again, and its menu offers Open PanCode, New tab and Quit PanCode (which ends those sessions). A window with no live process closes as usual, and on Linux and macOS closing the window closes its sessions.
- Under WSL, signing in to Windows starts PanCode hidden in the notification area, so the first Start Menu click finds Panos already open at home.
- A running session never restarts by itself after an upgrade, and `/restart` moves it to the newly installed version while keeping a PanCode window home session intact. A plain terminal waiting on the pre-boot Home screen moves to a newly installed version when you focus it.

### Launchers, Start Menu and Jump List

- Linux: the `PanCode` app menu entry opens a PanCode window. Without one, it opens PanCode in your terminal emulator (`$TERMINAL`, then `xdg-terminal-exec`, `x-terminal-emulator` and other common terminals), and with no terminal found it says so in a desktop notification.
- Linux: the entry's right-click actions are `New PanCode window`, `Open a folder…` (with `zenity` or `kdialog`) and up to five recent project folders.
- macOS: `~/Applications/PanCode.app` opens a PanCode window, or Terminal.app running PanCode without one.
- WSL: the Windows Start Menu `PanCode` entry opens the PanCode window this build ships, running PanCode in your distribution, or PanCode in a console window when that window is not installed.
- Native Windows: the Start Menu `PanCode` entry opens the PanCode window this build ships. When a WSL2 distribution has PanCode installed, the window runs that PanCode, and otherwise native PanCode. Without that window, the entry opens PanCode in a console window.
- Windows and WSL: the Start Menu entry and the pinned taskbar icon have a Jump List with `New PanCode window`, `Open a folder…` and up to five recent project folders.
- A recent folder that no longer exists opens PanCode in your home folder, and PanCode says so.
- On Windows and WSL, `pancode doctor` has a `Start Menu launcher` row naming the entry's target, whether it opens a PanCode window, and the Jump List's entries. It warns when the target is gone or the files are incomplete or changed. `pancode doctor --fix` rewrites an entry that is missing, incomplete or stale, and leaves files you edited in place.

### Install, upgrade and uninstall

- `install.sh` and `install.ps1` set up a PanCode window on native Linux x64 with glibc 2.28 or later, on auto-detected WSL x64 (on the Windows side, selected before any Linux libc check), on macOS arm64 and x64, and on native Windows x64. Windows ARM64, WSL ARM64, and native Linux ARM64, older-glibc or musl hosts (as well as npm, pnpm and Bun installs) run PanCode in your own terminal, and the installer prints `PanCode will open in your terminal`.
- Native Windows and WSL 2 with the native PanCode window are supported as equal Windows paths: native Windows needs no administrator rights, runs tools with Windows paths (picking the first eligible `bash.exe` on `PATH`, skipping WSL stubs, then Git for Windows' standard locations), and runs without a local OS sandbox (local native workers are refused by default); WSL 2 runs PanCode, `/bin/bash`, your Linux toolchain and the bubblewrap OS sandbox in Linux while keeping the native PanCode window on WSL x64.
- The window's archive is checked against the release's `SHA256SUMS` before anything changes. A failed download or check stops the install with `nothing was installed`. An archive that cannot be unpacked still completes the install, which says `PanCode will open in your terminal` and names the command to rerun.
- An install with `--bundle` (`-Bundle`) sets up the PanCode window from the matching archive beside the bundle, verified by `SHA256SUMS` or its `.sha256` file, with no network call. A bundle without a window archive installs PanCode alone.
- Releases publish the PanCode window for Linux x64, Windows x64, macOS arm64 and macOS x64 beside the PanCode archives, listed in `SHA256SUMS`.
- Release candidates (`-rc.N`) publish as the default release everywhere alongside stable releases: on npm under both `latest` and `beta`, as the Latest GitHub release, and on both `channel/latest` and `channel/beta`.
- The installers' start prompt asks `Start PanCode now?` with `1) PanCode (default)` and `2) Later` (removing the separate browser start choice while still setting up the background service and printing `Web view: pancode gui (or /web inside a session)`). Choosing 1 opens the PanCode window when a desktop session and window launcher are present, and otherwise starts PanCode in the installing terminal.
- `pancode upgrade` on an installer install sets up the new release's PanCode window, refreshes a stale WSL Start Menu entry, and refreshes an owned standalone Linux desktop launcher across upgrade and rollback (and `pancode gui launcher install` refreshes an existing entry owned by the same native installation).
- After any upgrade path (installer, npm or pnpm in place, a rebuilt checkout, or an automatic update), an idle background desktop app waits for any in-flight install lock, serializes concurrent restarts behind a lock (using a transient `systemd-run --user --scope` on Linux under systemd so restarting the service does not stop the helper mid-restart), and restarts on the new version.
- Under WSL, `pancode uninstall` removes the Windows copy of the PanCode window that this distribution placed and leaves one another distribution owns. Without Windows interop it says to delete `%LOCALAPPDATA%\PanCode` from Windows.
- On native Windows, when an open PanCode window still holds its files, `pancode uninstall` says data is removed once the command and any open PanCode window exit, and finishes the removal then.
- On native Windows, install and uninstall summaries print full Windows paths instead of shortening them with `~`.
- `install.sh` and `pancode uninstall` use `PanCode window` and `Window folder report` wording (with the `# >>> pancode: window folder report >>>` shell prompt-hook block) instead of internal terminal names in install notices, uninstall summaries and WSL warnings.
- `install.ps1` captures the PanCode window archive name before checking its SHA-256 digest so native Windows installs verify and unpack the window archive cleanly.
- On native Windows, `install.ps1` moves the staged version directory atomically with retries on transient handle locks instead of failing or leaving a partial destination directory.

### Desktop app

- `/web` (interactive terminal only) and the thread header's **Open on the web** control open this session in the local web view, reusing a running web service or starting a private one that ends with this PanCode; **Open on the web** is shown only where a browser can open, while `/web` prints the plain address and `pancode gui --no-open --path /sessions/<id>` for a fresh signed-in link where none can. Session renames also refresh live in the thread header.
- `pancode gui --listen <ip>` and `pancode gui background install --listen <ip>` also serve the app on one non-loopback IP address of this machine, so a browser on another machine can open it. Host names, `0.0.0.0` and `::` are refused. The launch prints a second link, `From another machine: <link>`, which works once within 10 minutes so it can be carried to the other machine. A loopback launch link still expires after 60 seconds.
- With `--listen`, the app answers only to `127.0.0.1`, the listen address and the machine's own host name, each with its port. Any other `Host` gets 421. The network address serves plain HTTP, so use it only on a private network such as a tailnet.
- `pancode gui background status` reports `configuredListen` and `network`. When a foreground `--listen` app is already running for this home, `pancode gui` prints fresh links for it instead of starting another server.
- A browser stays signed in for 7 days while the server runs, so a laptop that slept or a locked phone comes back without a new link. An expired remembered sign-in shows the reconnect prompt instead of reconnecting forever.
- The reconnect prompt's `Launch link` field also accepts a bare `#ticket=` fragment and spends it at the page's own address. A full link must still name this page's exact address and port.
- The machine switcher opens a host's running app for that host's home and installation. When none runs, it starts a private app on the host that exits on disconnect or after 10 idle minutes.
- A host chosen in the machine switcher shows its pages under `/m/<id>/`, and a window opened from a host's page opens on that host.
- The Hosts page separates `Open its PanCode` from `Workers for this project`, which says whether the host is ready for this project or why not.
- `Review` beside an unsent draft in General settings opens the `Report a problem` dialog on that saved draft. An agent's draft opens there too, and `Send report` sends it once you have reviewed its masked text.
- Every control's accessible name contains its visible label.
- Editing a route in the desktop app compares against the snapshot opened for editing and shows a conflict alert (`Reload latest` or `Save anyway`) if the route changed while the form was open, instead of silently overwriting it.
- During a cold start, the desktop app's `WorkerHost` holds one cold-arriving foreground request per co-booting read lane until sibling lanes listen, so the first lane does not drain the startup batch sequentially; once any lane is ready, new requests run immediately.

### Terminal pages and panels

- PanCode has five panels: Chat, Agents, Tasks, Board and Views. `Alt+1` to `Alt+5` switch between them, as does `Ctrl+G` then `1` to `5`, and the open panel's own key returns to Chat. The `?` card shows the five as one row.
- With an empty composer, `↓` opens Agents and `→` opens Tasks.
- Agents, Board, Tasks, Views, Settings and the interview share one set of keys. Up and Down move between items, `Tab` and `Shift+Tab` move between sibling sections, `Enter` or `Right` goes one layer in, `Left` or `Backspace` goes one layer out, `PgUp` and `PgDn` page, and `Esc` backs out one layer and then closes the page.
- Where no text has focus, `k` and `j` also move, `Ctrl+U` and `Ctrl+D` page, `Home` and `End` (or `g` and `G`) jump to the first or last row, `/` focuses the filter and `Space` toggles. In Settings and in the `/views` list, typing filters, so letters such as `j`, `k`, `g` and `G` go into the filter.
- `/` in the Agents or Board panel stays on the panel instead of starting a slash command.
- `/views` opens as a full-height page. Its list holds the filter, so typing filters it, `Tab` and `Shift+Tab` change the category, and `Enter` focuses the preview. In the preview, `Left`, `Backspace` or `/` return to the list.
- In Settings, `Enter` or `Right` opens a section's controls, `Left` or `Backspace` goes back, `Tab` moves to the next section, and any character but Space and `*` starts the filter.
- In an interview, `Tab` and `Shift+Tab` move between the questions of a round instead of `Left` and `Right`, and `j` and `k` move between options.
- In fullscreen, every page and rail menu springs open and closed between the composer's rails, and moving between pages carries the rails from where they are.
- Panels can be left while a tool call waits for approval.
- On first launch in an interactive terminal (when not resuming, picking a session, holding YOLO confirmation or restarting), PanCode shows a skippable guided tour once: up to six steps (four base steps, plus the side-rail step when the rail is eligible and the **Projects and tabs** step only when the PanCode window control channel is active), ending with an option to send `"Show me around PanCode"`. In ASCII or screen-reader mode it prints a plain-text notice or overview instead, and `/tour` replays the tour on demand.

### Agents panel

- `/fleet`, `Alt+2` (`Ctrl+G` then `2`) and `↓` on an empty composer open the Agents panel. It groups workers and collectives under Needs input, Running and Completed.
- `Enter` or `Right` on a run opens its detail, and again opens the run's live feed on the full panel. The feed retries by itself and follows a retry or the next step of the same fleet run. `t` expands the task, and `Left`, `Backspace` or `Esc` go back.
- `Space` opens a steer field under the selected run, so you can steer or reply without leaving the panel. `m` still prefills `@<runId>` in the composer, and `x` pressed twice still cancels.
- `r` marks every failure the panel lists as read, so the Fleet band stops counting them.
- A failed attempt stays red until a retry of the same work succeeds, and reads muted after that. A resumed session keeps the retries you asked for.

### Board panel

- The Board panel runs inside PanCode in every terminal and shows the Data, Chart and Experiment views. `/board` and `Alt+4` toggle it.
- `/board <view>` opens a view by id or title, and `/board hide` and `/board close` return to Chat.
- In the Board panel, `Tab`/`Shift+Tab` and `]`/`[` cycle views, `1` to `9` jump to a view, `r` runs the view again and `Esc` closes the panel.
- An approval or question that arrives while the Board panel is open closes the panel so the card can show.
- Views reload together after a turn that may have changed files or stored new board facts. Views you are not looking at are marked stale until you open them.
- A Board opened before the session's first message records that turn's datasets and figures.
- The Chart view names a figure's path once, under the picture, instead of also in its heading and placeholder.
- Images in a view draw with Kitty graphics where the terminal supports them, and as half-block cells otherwise.

### Home screen and side rail

- Opening the PanCode window from your launcher boots straight into a Panos session in your home folder, with no pre-boot Home list and no home-folder confirmation prompt. `/restart` preserves that home session.
- Plain terminals launched in your home folder or a system folder are unchanged: they open on the pre-boot Home screen listing up to six recent projects, the two newest sessions of each of the first three, and the actions Open a folder, New project and Start here. `interface.home: off` skips that pre-boot Home screen and keeps the startup folder question, and when an upgrade activates a new build the pre-boot Home screen relaunches onto it when its window regains focus.
- In a fullscreen PanCode window, the side rail starts expanded (on `HOME` in a home-folder session and `THREADS` in a project session) and switches between `home | threads | folders` (`Tab`, `Shift+Tab`, `h`, `t`, `f`, or clicking a header tab). `Alt+H` (`Ctrl+G` then `h`) or clicking its edge collapses and expands it, and `←` on an empty composer focuses it (expanding it first if collapsed).
- `HOME` lists Recent projects (or discovered Projects when none are recorded), Resume a session and Start (Open a folder, New project and Start here). Selecting a project or session opens it in a new tab, and an open tab for that session is focused instead of opening a duplicate. With the rail focused, digits `1` to `9` quick-open entries in `HOME`.
- All three rail views (`home`, `threads` and `folders`) support mouse click, hover, scroll wheel and right-click row menus (also `m`, Menu, `Shift+F10` or `→` while focused). In `HOME`, project and session row menus offer Open in new tab (when tab control is active), Open here and Copy path.
- `FOLDERS` browses your home folder and `interface.linkedFolders` (also offered in the Windows Start Menu Jump List), showing git branches on repository roots and keeping dot-folders behind `.`. Its menu starts a thread in a folder, attaches a folder to the current thread, creates a project, links or unlinks a root, and moves an unused project to Trash after confirmation.
- `THREADS` lists every open goal thread and an `agents` section showing your session's creator and created child sessions, running dispatched workers, and other live sessions on this machine with live heartbeat states (`!`, `○ idle`, `◐`), plus right-click actions to message, focus or open a tab, or close owned sessions.
- A goal owns every session that advances it, so it survives forks, Continue in new session, restarts and changes of folder. Goals are ordered Needs you, Active, Parked, with Settled and Archived folded below, and filtered to the current folder unless you choose All folders. A goal's menu renames, parks, settles, archives, restores or continues it in a new session, moves one session to another goal, and links a fleet plan, a local branch, or a GitHub PR or issue as evidence: a completed plan, a merged PR or a branch its target contains settles the goal, and a PR awaiting review marks it Needs you. Archiving deletes nothing. `/resume` lists the same goals and expands one to pick an exact session. Panos can list its goal with `tasks(scope="thread")` and propose settling it, which only your confirmation persists.
- Each goal thread opens or focuses its own tab, shows a thread header with its goal, config chip, folders and labeled `#<id>` session chips, layers per-thread config (routes and autonomy) above `.pancode/settings.local.yaml`, and adds its attached folders as sandbox writable roots for its sessions and local workers (a folderless goal starts in an owner-only scratch directory).
- Outside a window control channel, window-only tab actions (**Open in new tab** in `HOME`, **New thread** in `FOLDERS`, and **Focus tab**, **Open tab** and **Close** on `agents` rows) and the onboarding tour's **Projects and tabs** step are hidden instead of shown disabled or with fallback hints, `Alt+H` is omitted from `/help` outside the PanCode window, and the WSL `PanCode window control` doctor row appears only when a control channel is active.
- On a terminal that draws Kitty graphics, the pre-boot Home screen shows the Panos mark as an image above the wordmark.

### Composer and @ file references

- `@` ranks files by name: an exact name or stem first, then a name prefix, then a word inside the name, then deeper matches. Shallower tracked files and folders with recent changes rank higher.
- A bare `@` offers recent and changed files first, and a folder prefix limits the search to that folder.
- With a file row selected in the `@` list, `Right` opens a read-only viewer of the file above the draft, and `Right` on a folder row opens the folder. Up and Down move the list and the viewer follows, `PgUp` and `PgDn` page the viewer, and `Left` closes it.
- The viewer reads at most 512 KiB of a file, shows a binary file as one line, and lists a folder's entries.
- `Alt+C` (`Ctrl+G` then `c`) copies the command on a `bash`, `verify` or `run_script` approval card to the clipboard, with secrets redacted. It does not answer the card.
- `Alt+W` (`Ctrl+G` then `w`) opens Workers beside `Alt+2`. An approval whose answer outlasts the call (shell egress for an origin, session code consent, an MCP skill version, a browser grant) opens a review on `Enter` or the desktop app's `Alt+A`, and only `y` or the review's confirm button allows it. `Alt+P` is gone: a card's offered session scope is granted from its `Ctrl+G` `p` row. Raising autonomy to YOLO from `Ctrl+G` `y` asks first, and lowering stays immediate. A bare macOS Option character such as `µ` types text instead of running a shortcut, and `interface.optionAsAlt` (`auto`, `both` or `left`) picks which Option key the PanCode window and the desktop app read as Alt. The desktop app follows your `interface.keybindings` overrides for shared actions, and campaign and research forms list Launch this form in the actions menu. Both rails can hold the keyboard: `Ctrl+G` lists **Focus left rail** and **Focus context board**, `↑`/`↓`/`Enter` work their rows, and `Esc` returns to the composer without hiding them. An empty composer's footer shows `↓ workers  → tasks  ← rail` for the destinations available.

### Footer, details deck and status line

- The details deck (`Alt+U`) is a stack of labeled rows about the live harness instead of the Route, Work and Context cards. It shows unresolved worker failures, compaction with the tokens it will free, active workers with their slots, background memory and judge calls, the running tool with its sandbox and judge verdict, and the streaming reply's time to first token and token counts.
- The deck also has budget, loop, YOLO and task rows, the last turn, and the session's tool counts with time spent in tools. Detailed adds a trace row with session tokens and cost against the ceiling.
- On a terminal smaller than 44 columns or 20 rows, `Alt+U` shows a one-line note saying how much room the deck needs.
- After `/resume` or a branch switch, the deck's session row counts the whole session's tool calls and errors. The exit summary counts only this visit's.
- When `routes.title` resolves to a route, PanCode names each session in 4 to 7 words from your prompts and active tasks, keeping title generation ahead of history mining. The name shows in the footer, the deck header, the terminal tab title, `/resume`, ACP clients and the desktop app. A name you set with `/rename` always wins. Title calls are journaled under their own `title` side surface and stay exempt from the automatic memory side-share cap.
- Transcript verbs are colored by category, and the falling-blocks context well and settled tool-row checks stay aligned with `/context`.
- From 80 columns, the idle footer shows the session name on its second row and ends that row with the PanCode wordmark. Operator tasks waiting in this project lead its right side as `Inbox N`.
- The status line names a running tool by what it does, such as `running shell`, `reading files` or `searching code`. The full command stays in the transcript and `/views`.
- While a tool call's arguments arrive, the status line and the call's row read `receiving arguments`, then `arguments ready`.
- The Fleet band and the footer's worker rows show only this session's workers.
- A worker failure that was never retried, from before your last clean turn, folds into a quiet `N earlier failures` cue. The Agents panel still lists it.
- Context occupancy past the window reads above 100% without stretching the meter past full, and the deck shows the autocompact trigger from the context ledger.

### Tool calls and transcript

- In Compact, a run of clean reads and searches folds into one summary row. In Standard, up to six of them are listed under one header with their figures aligned to the right edge. In Detailed, each keeps its own row.
- Standard shows six rows of `bash` output instead of three, and a successful `bash` preview no longer repeats the command.
- A successful call approved under YOLO shows its auto-approval line only in Detailed or when you open the call. Failed calls, and YOLO chains that left steps unrun, still show it.
- A call that waited a second or more for approval or hooks shows that time next to its duration, as in `(4s approval, 2s hooks)`.
- PanCode waits for `after_tool` and `turn_end` user hooks in declaration order after synchronous rules, without freezing the terminal while a command runs. If you press Esc during a turn-end hook, its reminders and continuation requests are discarded.
- A safety judge verdict appears only on the tool call it reviewed.
- An answered interview round closes at once instead of waiting for the model's next round.
- In fullscreen, a transcript you scrolled up stays put when the layout shrinks or you steer mid-stream.
- In `/tree`, undo while editing a label no longer brings back another turn's label or empties the label you opened.

### Timing

- The turn receipt adds time to first token, time in tools and admission wait when they were measured.
- `/usage` shows a time row for the session and for each model, split into first token, model, tools, network, harness and admission wait.
- The exit summary adds time waiting on you, time in tools and admission wait, and Detailed also shows harness time. The deck's last-turn row shows time waiting on you.
- Worker cards show how long a run queued once the wait reaches one second. An expanded card adds end-to-end time, routing time and how long host checks ran.
- `/loop status` shows how long the last run took.
- Dates and times in `/usage`, the activity view, extension and memory views, notices and exported transcripts follow your `TZ`.
- Each health window names its longest wait on git, such as `git add` and how long it took, in `pancode telemetry health` and the health view.

### Arena, campaigns and research

- `/arena` runs one prompt on 2 to 4 models side by side in the terminal, as columns or a grid. Contenders stay anonymous until you vote, then each one's model, duration, tokens and cost are shown, and Elo standings build from your votes. Its subcommands are `new`, `run`, `show`, `vote`, `list` and `standings`, and matches are shared with `pancode arena` under `.pancode/data/arena/`.
- `/campaign` runs a roster of models on one task or inspects a past campaign: a matrix of entries with an inspector, a baseline and candidate compared side by side (`p` pins, `c` compares), a list of campaigns (`l`) and a new-campaign composer (`n`). Its subcommands are `new`, `run`, `show` and `list`, and `run` refuses an `--out` folder that exists and is not empty.
- `/research` shows a hill-climb campaign's metric over its runs with each run marked kept or rejected, a timeline of iterations with an inspector, and a resampling audit that regrades the results (`g`). With `extension:research` installed it starts, resumes and stops campaigns. Its subcommands are `new`, `start`, `status`, `show`, `report`, `resume` and `list`.
- `/arena`, `/campaign` and `/research` runs inherit the session's live autonomy and tool ceilings.
- An extension's run request takes `routeSet`, passed to the child `pancode run` as `--routes <set>` with only the credentials of the connections that route set names. The `campaign` extension takes `--routes <set>` and a per-entry `routeSet` in its roster.

### Operator tasks

- `pancode tasks block <uN> <reason>` marks an operator task blocked with a reason, and `pancode tasks unblock <uN>` clears it. When the agent blocks a board row linked to an operator task, the operator task becomes blocked with the row's reason. `pancode tasks list`, `/tasks`, the ACP board and the desktop app's board show the reason.
- `pancode tasks edit <uN>` changes an open, handed, picked or blocked task. Positional text or `--title` sets the title, `--note` and `--clear-note` set or clear the note, and `--expect`, `--verify` and `--clear-acceptance` change the acceptance.
- `pancode tasks reorder <uN>` moves a task with `--before <uM>`, `--after <uM>`, `--top` or `--bottom`.
- `pancode tasks add --note <text>` stores a note with the new task.
- `pancode tasks hand <uN> --session <id>` hands a task to one session, and `hand` also accepts a task that is already handed or picked. Handing a picked task again removes its board link.
- `pancode tasks list` hides done and dropped tasks, and `--all` shows them.
- `/tasks` takes the same verbs: `edit`, `reorder`, `block`, `unblock`, `hand --session` and `add --note`. They also work over ACP.
- A task handed with `--session` from another terminal starts a turn in that session, or waits as a follow-up while a turn runs. An open `/tasks` page refreshes as the inbox changes.
- When the agent marks a board row linked to an operator task done, its done note stays on the operator task as the agent's claim. `pancode tasks list`, `/tasks`, the ACP board and the desktop app's board show it.
- `/tasks` puts live work first in each section: started rows, then rows waiting on their dispatched runs (`waiting on N <agent> runs`), then blocked, then pending. Each row keeps its state word in view and shows one line of its latest note.
- In `/tasks`, operator tasks list open, handed, picked and blocked tasks in your order. Done and dropped tasks fold into one row that `Enter` opens, newest first.
- A done board row with no check behind it reads `done` instead of `not checked`.
- Starting a task on the agent board no longer returns the other active rows to pending. The footer, the details deck and the turn-end watchdog name the row started last.
- The turn-end watchdog's verifier and `/oracle` runs no longer attach to the board row the agent is working.
- Sessions and `pancode tasks` commands run from a subdirectory or a linked git worktree share the main checkout's `.pancode/user-tasks.json`. Submodules and nested clones keep their own inbox.

### Routes and route sets

- Scoped `routes` tables (`call`, `session`, `thread`, `project.local`, `project`, `user`, `default`) and named `routeSets` replace `presets`, `chat.connection`, `chat.model`, `chat.thinkingLevel`, `fleet.default`, `fleet.defaultHost`, `fleet.adaptiveRouting`, `systemOne.use` and `context.semantic.connection`/`.model`.
- `pancode routes` (`set`, `clear`, `use`, `plan [--apply]`, `--why <role>`), `/routes` in the terminal, ACP route get/set methods and editable routes in the desktop app share one route table across `main`, side roles (`memory`, `compaction`, `judge`, `triage`, `title`, `vision`, `decide`, `embed`, `comms`) and agents (`agents`, `agents.fast`, `agents.balanced`, `agents.deep` or individual agent ids), with ordered fallback chains (`listed` or `measured`), host placement and shadowed-write warnings when a narrower scope overrides a write.
- `pancode --routes <set>`, `pancode run --routes <set>` and `--route <role=target>` override routes for one launch. `/model` writes at session, thread, project-local or user scope and marks session-only overrides in the footer; session route pins end when a new session starts.
- Side roles walk their fallback chain on route failures: blocking roles (`compaction`, `judge`) fall back to `main` once with a notice, background roles (`memory`, `triage`, `title`, `comms`) stop instead of taking `main`'s slot, and `embed` and `decide` answer only to their own route names.
- Side roles can send calls to unloaded models on `pancode-managed` connections and stop or fall back when a load fails. `pancode doctor` checks the resolved route table and model residency (reporting unrouted `main` or other roles and pointing to `pancode routes plan --apply`), and LiteLLM LM Studio aliases read residency from the LM Studio server behind the gateway without forwarding the gateway credential.
- `pancode routes` and `pancode routes --why` refresh live provider catalogs before printing the route table (falling back to cached or static statuses if a probe times out), and print full target and source columns without 80-column truncation when stdout is piped or redirected. `pancode routes set` warns on an unknown role or agent id and suggests the closest known name when one exists.
- `pancode routes plan` and route inventory resolution apply model-profile capability hints and exclude embedding and rerank models from chat roles, including on gateways whose runtime defaults declare chat support or whose model names omit `embed` or `rerank`.
- `routes.vision` and the vision sidecar work on OpenAI-compatible gateways and servers (`llamacpp`, `litellm`, `openai-compat`, `lmstudio`, `vllm`, `sglang` and `lemonade`) instead of `llamacpp` alone, using each runtime's structured-output dialect and checking model-profile and per-model probe vision metadata. The `vision` tool stays registered with live route availability, so setting or clearing `routes.vision` takes effect in a running session without restarting.
- The turn-end watchdog (`safety.review`) dispatches its verifier on the verifier's resolved route.

### Reasoning and thinking control

- On OpenAI-compatible routes, PanCode sends a thinking control only in a form that reaches the backend. It reads a LiteLLM route's reasoning metadata (`supported_reasoning_efforts`, `default_reasoning_effort`, `reasoning_off_reachable`, `allowed_openai_params`) and leaves out a control the route would ignore or has rejected.
- A requested thinking level that a route does not list runs at the nearest level it does list.
- The Qwen4 profile (`Qwen/Qwen4-35B-A3B`) uses its native thinking levels (`off`, `low`, `high` and `xhigh`), carries 1M native context and vision capability metadata, and maps `medium` up to `high` instead of down to `low` on model families that offer `low` and `high` without `medium`.
- Side calls forced to thinking `off` (including `routes.comms` replies and side questions) apply the route's probed thinking-control capabilities and strip stray `reasoning` options so `off` reaches the backend the same way as main turns.
- When route metadata or a cached probe shows that thinking `off` does not stop reasoning on a route, `off` is no longer offered for it and PanCode says once per session and model that thinking is always on.
- A LiteLLM route whose output limit equals its context window, or that publishes `output_limit_source: shared-context-ceiling`, no longer has that value applied as its per-request output limit.
- On a reasoning model, side questions, drafts, judge verdicts and System One calls made with thinking off keep room in their output cap for reasoning, unless `off` is verified to stop reasoning on that route.
- `pancode doctor --deep` adds a `reasoning <connection>` row for each OpenAI-compatible connection. Paired `max_tokens: 1` probes report whether `off` is supported, unattainable or unknown, which control turns it off, and which reasoning field the route uses. The result is cached for 24 hours and chat requests on that route use it.
- When a reasoning model spends its whole output cap thinking and stops with no answer, PanCode retries once: one thinking level lower where the route controls effort, otherwise with a higher output cap when the model limit and window allow, otherwise with a reminder to act or answer. The notice says which retry it chose. A reply holding only a stray thinking tag or a short dangling label counts as no answer.
- A worker's `worker_output_cap_exhausted` detail says `reasoning exhausted output cap before answering` when the round spent its cap thinking.
- The slow-inference warning on local runtimes counts the output and reasoning tokens the provider reports. Estimated counts are marked `~` and `est. tok/s`, and a cancelled turn shows no warning.

### Providers and runtimes

- The Copilot SDK component is `@microsoft/copilot-sdk` 2.0.8 (was `@github/copilot-sdk` 1.0.26).
- The Claude Agent SDK component moves to 0.3.337, which bundles Claude Code 2.1.337.
- PanCode runs on `pi-ai` and `pi-tui` 1.9.0, and omits custom `fetch` on Pi's Amazon Bedrock adapter so Bedrock runtime plugins continue working.
- Read-only requests and read-only shadow recipes (`scout`, `beta-scout`, `oracle`, `researcher`, `provenance`, `world-knowledge`) can run on an Antigravity (`agy acp`) peer under `pancode-policy` or `deny-all` governance: PanCode denies every write and command `agy` asks for and immediately stops the run if `agy` leaves `default` mode.
- `pancode telemetry quota` and quota views read Antigravity plan limits from `agy usage --json` (`agy` 1.5.22 or later).
- Mid-turn Antigravity authentication expiry and `pancode doctor` report the profile's exact `agy acp ... --login` command and whether its sign-in file is present.
- PanCode sends its real version when identifying itself to every ACP peer.
- When PanCode reseeds a Copilot conversation from the transcript, it sends the history as read-only records, in a form the model cannot imitate as tool calls.
- A Copilot turn builds each step's message digest as events arrive instead of keeping the prompt and a dated copy of it, so long Copilot sessions hold less memory.
- The stream-stall watchdog counts Copilot's streamed response bytes as progress. After consecutive stream-stall timeouts, PanCode makes one identical retry and then stops, and the notice names the route and thinking level and suggests `/model` or `/thinking`.
- Near the end of the context window, Codex turns over WebSocket send only the new input instead of the whole conversation.
- A second Anthropic or Codex browser sign-in on the same callback port no longer fails with `State mismatch.`.
- Connections to an HTTPS proxy stay on HTTP/1.1, and a connection to an unreachable proxy gives up after 5 seconds.
- `NO_PROXY` follows undici 8's matching. `example.com` and `.example.com` cover the domain itself, `*.example.com` covers only its subdomains, IPv6 entries match bare or bracketed, and a trailing dot is ignored.

### Prompt cache, compaction and context

- Live host readiness and resource observations reach the model in the turn reminder. The system prompt keeps only host configuration, so a host check no longer changes the cached system prompt.
- On `llamacpp`, `lmstudio`, `ollama`, `vllm`, `sglang` and `lemonade`, a response that reports cached tokens without a cache-write count records zero cache writes, so its fresh input and cache reads count as measured.
- When the compaction route cannot fit a summary in its window, PanCode retries the summary once on the chat route if that route's window is larger. The live rail names the fallback route. A Copilot or content-filter refusal does not fall back.
- On OpenRouter, main turns on Claude models (`anthropic/*`) ask for the 1-hour prompt cache, as `anthropic` and `anthropic-max` do, so a pause of up to an hour between turns no longer rewrites the whole prompt. A 1-hour cache write costs twice the input price. Workers and side calls keep the 5-minute cache.
- On `openai-codex`, the cache keepalive that runs while a turn waits on its tools goes over HTTP and leaves the session's WebSocket alone. The next request continues the turn's own response as a delta, where it used to resend the whole request or, after a keepalive reply that finished, continue from the keepalive's reply. A keepalive that gets its reply also keeps the socket open past its 5-minute idle close.
- On an OpenAI-compatible server that refuses a named tool choice, such as LM Studio or llama.cpp, the round an unattended turn spends declaring with `finish` keeps the full tool list under `tool_choice: "required"` so it reads the cached prefix instead of prefilling the whole transcript again. If the model answers that round with another tool, the next round offers only `finish`.
- `/context board` toggles the context board beside the fullscreen transcript. It draws the context window as a well that fills from the floor as each model call lands, coloured in `/context`'s categories, solid where the provider served the tokens from cache and hatched where the call prefilled them, with a pin at each cache breakpoint the request carried and a marker at the compaction trigger. A cache break hatches everything above it and names its cause when known, and a compaction clears the rows it removed. `Alt+K` (`Ctrl+G` then `k`) toggles it too, and `call.settled` records a main call's cache breakpoints as `cacheMarks`.

### Project rules and handbooks

- The full project handbook preload limit rises from 220 lines to 36,000 units (with a 200,000-unit guard-rail) so concise handbooks load whole.

- A path-scoped project rule (a `.pancode/rules/**/*.md` file with `paths:`) reaches the session when a successful `read`, `edit` or `write` touches a matching workspace file, once per session. A short rule arrives inline under `# Project rules for files in working context`, and a longer one as a line naming the rule file to read.
- Workers receive the path-scoped rules and handbook sections that did not fit their prompt, the same way, when they touch a matching file. The run's context provenance records them.
- A project rule with malformed frontmatter is skipped. Startup reports it as `Project rules: <problem>`, and `/reload prompts` lists it.
- `pancode config inspect` lists the user handbook `PANCODE.md` from the PanCode config directory with its preload coverage, and `/reload prompts` reloads it.
- A citation of a definition line that `code_nav` showed is grounded instead of flagged.

### Panos and built-in agents

- Panos's identity prompt gains a Method section. Before investigating, Panos works out what decision the answer feeds, counts evidence by independence, and names the strongest alternative cause before naming a cause.
- Panos's Voice is rewritten around one reader and locked. A reply opens with its point as a claim you could dispute, names the file, number or command each claim rests on, and makes one recommendation with the strongest argument against it. A handbook, profile, skill or request can add preferences such as language or format, but cannot replace the Voice.
- The Extensions and sharing guide explains how to layer style on Panos's voice: the user handbook for standing preferences, and skills for switchable styles.
- The harness prompt tells the model that `[middleware:*]` lines and `<system-reminder>` blocks come from PanCode itself and are not prompt injections.
- On an unambiguous bare sign-off or acknowledgement with no task (such as `thanks`, `ok cool` or `bye`), PanCode locks tools so `finish` and other tools do not run and prompts a brief direct reply, while ambiguous go-aheads (`ok`, `yes`, `sounds good`) keep full tools. Qwen4 models also receive a model note to speak directly without preamble or calling `finish` on greetings and sign-offs.
- Seven built-in recipes gain a rule that belongs to their job. `architect` states when its recommendation would be wrong, `coder` finds out why odd-looking code exists before changing it, `debugger` rules out the strongest competing cause, `documenter` opens with what the reader can do, `researcher` and `world-knowledge` count sources that trace to one origin once, and `tester` adds a passing control case beside a regression test.

### Steering

- Messages you queue while Panos works reach the model as one framed message in delivery order. Each entry carries its `#id`, its age and `steer` or `later`, and withdrawn or replaced entries are marked. The transcript shows each message as its own row with its `#n` badge.
- With an empty draft, `Alt+S` sends the leading queued messages together as one framed prompt.
- A next-slot message wakes a running `monitor` wait or collect, or a detachable attached `dispatch`, without cancelling background workers.

### Attach, comms, paging and voice

- Attach protocol v2 (`pancode session attach --json --protocol 2`; interactive attach and `/attach` follow the terminal across session changes) adds `:ask` (`/btw` side question with thinking off), `:brief` (spoken status summary without a model call), `:interrupt`, `:reply` for forwarded `ask_user` rounds with replay, `run.completed`, `run.failed` and `job.changed` events, and `attachAvailable` on session listings.
- A comms manager (`routes.comms` side role) answers `talk` and `talk.cancel` over attach v2 beside the main turn, streaming spoken clauses (`talk.delta` and `talk.done`) before tool calls finish, handling barge-in and single-flight replies, and steering the main loop without blocking it.
- The `page_operator` tool (registered only in terminal sessions with attach open for `approver` or `pair`) sends bounded operator pages over attach v2 with acknowledgement, replay on reconnect and a session ledger note.
- Panos uses concise voice-register framing when replying to voice attach origins.
- Messages and steers sent over an attach `pair` line count as operator-authored, so approval cards show over the pair line and the safety judge reads them as the operator's words; non-pair attach roles are refused from messaging the session.
- Attach tracks published transcript blocks by stable ledger identity rather than array position, so each block is published once without duplicating or skipping blocks across refreshes, tool-chain expansions, compaction or branch switches.
- Tap or hold `Ctrl+Space` in the terminal composer to dictate through the optional `transcribe.cpp` engine and streaming English model; transcripts land in the draft for review and are never sent automatically.

### Cross-session agent mail and window control

- Cross-session agent mail and the `agents` tool let a main session list related sessions, send messages, assign tasks with `dependsOn` gates and deadlines, and receive status receipts, strictly enforced to one-hop parent/child reach (never keystrokes or approval cards; refuses non-owned or operator-started targets with the reason).
- Mail-started sessions take their title from the task or message subject, and a task deadline stops only the timed-out task while returning sibling tasks from that turn to the mailbox.
- The `terminal` tool (direct on the terminal UI coordinator, behind the gateway in headless and ACP runs, matching `decide`) lists, opens, focuses, retitles, resizes, closes and types into tabs and split panes by name in the PanCode window, asking operator confirmation past 8 open surfaces or for unowned surfaces and running sandbox-escape checks for command panes.
- `terminal(action="open", kind="pancode-view")` checks the target session id, platform and live attach socket up front, refusing immediately when the target session has no attach socket open (naming `/attach observe`, `/attach approve` or `/attach pair`) or on Windows instead of opening a failing pane.

### Memory

- `pancode memory forget` removes records, schedules expiry (`--after`), or distills records (`--into`) with a 30-day undo window (`--purge` erases immediately); `pancode memory undo` reverses the newest undoable operator decision, and `pancode memory log` prints the append-only decisions journal.
- `pancode memory consolidate [--distill]` runs model-free hygiene (merging equal claims, demoting dead lessons, expiring stale undecided notes and dropping evidence-free automatic notes) and optionally queues operator-reviewed distillation proposals.
- Idle upkeep runs one unified lesson step, store hygiene and distillation without contending for model slots, skips sessions held open by another process, and caps history review bursts.

### PanHub

- PanHub drops `pack` as a user-facing category and organizes its three installable package kinds (`skill`, `plugin`, `extension`) across six primary browse domains: `developer-tools` (Developer tools), `planning-and-teamwork` (Planning, teamwork and learning), `science-and-data` (Science and data), `documents-and-knowledge` (Documents and knowledge), `papers-and-writing` (Papers, citations and writing) and `communications` (Communications).
- Every official catalog row carries an editorial `lineage` badge separate from review `tier` and byte origin: `native` (Native), `curated` (Curated by Panmorphic, naming upstream, immutable revision, licence and adaptation), `synthesized` (Synthesized by Panmorphic, with Panmorphic's contribution and any credited upstreams) or `community` (Community, naming an independent publisher and repository). Operator and private indexes cannot confer official badges, `core` trust or automatic MCP trust.
- External catalog rows require an enrolled publisher and SSH signing key, with commit-signature verification at pin and review time. One strict validator across pinning, checks, review, publish preflight and client refresh refuses duplicate install names (except an explicitly linked same-publisher plugin and serving extension such as `plugin:panwrite` and `extension:panwrite`), duplicate remote row declarations across publishers or files during PR review, duplicate content digests, duplicate canonical upstream repositories and subdirectories, unresolved or cyclic requirements, dropped revocation tombstones, version reuse with changed bytes, and indexes over 4 MiB.
- `pancode hub refresh` and remote index reads reject the whole candidate on any catalog validation error with a bounded summary naming the problem count, the first problem and the refusal record path holding the full diagnostic list; commits serialize under a state-file lock and stage verified generations beside the active copy so a failed refresh leaves the prior verified index and revocations intact. Revocations are rechecked before write at install time, and automatic `core` MCP trust for bundled plugins applies only to `node ${PLUGIN_ROOT}/<file>` launches strictly inside the hashed plugin tree, withholding automatic trust from download launchers such as `uvx` or `npx`.
- `pancode hub` is the single package manager for skills, plugins and extensions. `pancode hub search [query]` browses or searches the full catalog with `--kind skill|plugin|extension`, `--domain <domain>`, `--lineage native|curated|synthesized|community` and `--provides skill|agent|prompt|playbook|mcp` (skipping remote auto-refresh when `--user`, `--project` or `--from <index.yaml>` is set), while `pancode hub list` lists installed copies only (`--all` includes shadowed copies) and never fetches.
- Install receipts record the catalog `index` (`bundled`, `remote` or `operator`) on `origin` (and a receipt missing it or other required provenance fields is refused as invalid) so `pancode hub list` and `pancode hub inspect` separate byte origin and catalog location. `pancode hub inspect` shows domain, lineage, partner, review facts, MCP server members and capability envelopes offline, verifies local source directories against their catalog pins, and binds official badges and partner notes to installed copies only when receipt origin, publisher and digest match without drift. `pancode hub inventory [--all]` prints the workspace skill admission table (`--json` keeps the bounded v1 document and emits `{ok: false, error}` JSON on runtime failures), and `pancode hub drift [kind:name|name]` checks installed digests and sources and exits 1 on drift.
- `/hub` opens on a domain-first **Browse** tab and a separate **Installed** tab (`b` or `Left`/`Right` switches views; `d` filters domain, `f` cycles kind or component filter, `l` filters provenance, `s` switches user or project scope, and `c` reviews or opens a paired optional extension such as `extension:panwrite`). Bare `/hub` and `/hub skills|plugins|extensions` open Browse; `/hub agents|prompts|playbooks` and bare `/skill` open Installed. Same-domain plugin and extension pairs such as PanWrite appear as one Browse entry while keeping the optional extension separately installable with its own digest and consent.
- The desktop app's Hub page uses the same **Browse** and **Installed** views: Browse groups packages by domain with Domain, Kind and Provenance filters, paired plugin and extension cards (keeping extension consent and install commands in the terminal) and 48-row pagination; Installed splits into `Packages`, `Skills`, `Agents`, `Prompts`, `Playbooks`, `Extensions` and `Verifiers`, filters installed packages by scope (`All installed`, `User scope`, `Project scope`, `Disabled or issues`) and kind, keeps delisted copies manageable, and displays official badges only on digest-verified copies.
- `skill:coding-standards` is renamed `skill:ts-standards` (0.5.1), `skill:find-skills` 0.4.3 clarifies indexed vs local install refs, separate plugin and extension install roots and `hub update --all` scope, external Panmorphic rows (`plugin:autotldr`, `plugin:keepindex`, `plugin:pancite`, `plugin:panwrite`, `extension:panwrite` and `plugin:zulipchat`) are repinned to signed commits with primary domains and `native` lineage (`plugin:autotldr` now tracks `panmorphic/pantldr`), and the PanHub, plugin, extension and command guides match the new taxonomy and `pancode hub` surface.
- All hub skills adopt the Agent Skills frontmatter contract (`pancode-*` fields under `metadata`, package version only in `plugin.json`, top-level `disable-model-invocation`), enforced by `pancode hub validate` and `pnpm run hub:check`.
- Bundled skills add `skill:code-review`, `skill:socratic-tutor` and `skill:team-lead`; `skill:product-intent` merges into `skill:prd` and `skill:workflow-capture` merges into `skill:skill-authoring`.
- `skill:panvoice` (`pancode hub install skill:panvoice`) joins the Communications domain, covering PanVoice daemon setup over Tailscale, opening `/attach pair` for phone access, and which approval action classes a spoken yes may answer.
- `skill:deep-research` runs structured research: decision framing, pass criteria set before the evidence, source vetting, competing explanations and switching values.
- `skill:report-writing` structures reports, briefs, memos, visual summaries and slide decks around one reader.
- `skill:arxiv-literature` 0.6.7 routes open research to `skill:deep-research` and write-ups to `skill:report-writing`.
- `plugin:data-analytics` 0.2.2 moves to plotly 7.2, streamlit 1.68, kaleido 1.5.2 and `excel-mcp-server` 2.3.9.
- When a package installs but a program it needs fails to download, the install reports the package as installed with the program pending and names the `pancode hub enable` command that retries it.
- `skill:herdr-contained` reaches your Herdr session from a sandboxed PanCode session, where `herdr` otherwise fails with `Operation not permitted`. The agent puts each set of `herdr` commands in a script file that runs unsandboxed only after you approve it on the operator card.
- The contributor skills `pancode-dev` and `pancode-test` ship with the package and load with `/skill pancode-dev` or `/skill pancode-test`. Inside PanCode's own repository, a main session's first turn loads both unless skills are off.

### Dispatch and fleet

- Built-in recipes add shadow agents `beta-scout` and `implementer` (18 built-in recipes total) with compact mutation replies.
- A task prompt stating it writes nothing is classified as read-shaped, and a denied rule-raised ask names the rule rather than only the action class.
- Commits a dispatched worker or an authoring fleet step wrote carry a `PanCode-Agent: <agent>` trailer when `integrations.git.commitAttribution` is on. A `PanCode-Agent:` line already in the message is replaced.
- A dispatch `model` that ends in a thinking level, such as `gpt-5:high`, runs that model at that level. A `thinkingLevel` that conflicts with the suffix is refused.
- A reviewer or verifier that rejects its subject reads `review verdict: fail` or `verifier verdict: fail` in the dispatch and `monitor` trust line.
- A worker that ran out of context says `ran out of context` first in its outcome, then lists the files it changed.
- `coder` reports only checks run against its final tree, plus optional `baseline: true` red runs from before the change. A check that failed mid-run and passes on the final tree no longer settles `assurance_compromised`.
- `/run` says a run is queued for a worker slot only while it still waits for one, not while its worker boots.
- When a dispatch plan rolls back, a queued worker that never started settles as canceled instead of failed.
- An external ACP agent with `projectContext: "bounded"` gets the project handbook projected for its role and working paths, capped at 6,000 characters, with rules about PanCode's own tools and recipes left out.
- `/poll` reports a partial round as `N of M members answered` and names the failed and skipped seats, as `/council` does.
- A worker's settle commit, a task landing, task worktree pruning and the sandbox secret scan no longer freeze the terminal while git runs.
- A dispatch from a new PanCode process no longer re-verifies every past run's journal before ranking routes: each verified run's route history entry is kept in a disposable `route-history.json` cache file, and one request's admission reads the history once.
- A task worktree checks out with parallel workers wherever it is placed, and its index is refreshed once before landing reads it.
- A batch whose intent declares `read_roots: ["."]` no longer refuses a member that narrows its reads to one file.
- A worktree merge is no longer withheld when a worker's `declaredChecks` says no check applies, such as `None` or `No project check applies to a plain text file`. An entry asking the host to run a check still withholds it.

### Headless runs

- A `pancode run` that YOLO stops reports the cause in `run_end` instead of `run_failed`: `autonomous_cap` at exit 4, `judge_streak` at exit 3 and `exploration_stalled` at exit 1.
- Each run in `run_end.dispatch.runs[]` and `run_end.dispatch.superseded[]` carries `route` (`connectionId`, `wireModelId`, `runtimeId`) and, when dispatch fell back from the route it asked for, `routeWarning`.
- `pancode run` prints a provider failure as one stderr line. Ctrl-C prints only the signal notice, and the JSON output keeps the cause.

### ACP

- A loop or scheduled job's notices (a matched condition, a pause, the end of the job) reach ACP clients as `session_info_update` notices marked `_meta["pancode/notice"]`, without subscribing to `job.changed`.
- A prompt that a YOLO cap stops ends with stop reason `max_turn_requests`. Send a new message to continue.
- Opening or switching to a long session over ACP replays it at the pace the client reads, instead of closing the connection with `ACP output buffer exceeded byte limit`.
- `finish` tool calls report structured call targets (`state`, `summary`, `remaining`, `unverified` and scrubbed `limitations`) with the action verb `declaring` for ACP clients, approval cards and transcript views.

### Sessions

- `pancode session inspect <id> [--json]` shows one open session: its id or name, state, owner, route, heartbeat and what it is doing, including any approval or question card waiting on you with its tool, reason, target and options. `<id>` can be an id, a unique prefix or a session name.
- `pancode session list` has an `ACTIVITY` column showing `working`, `idle`, or what the session waits on, such as `awaiting-approval:bash`.
- The `waitingOn` object in a `--session-file` record also carries the card's `kind`, `requestId`, `actionClass`, `origin`, `reason`, `target` and `options`.
- Sessions no longer write or read `tree.json`; PanCode builds the turn tree from `current.jsonl`.
- A long-lived PanCode process that goes idle for 30 seconds releases its grown young-generation heap once.
- Resuming a session whose previous process died without a clean close no longer exits with code 143 on the first heartbeat.
- When the agent drafts a report in an attended terminal session, the masked review opens once the turn ends, and keys typed during the turn do not act on it. If the review cannot open, a notice points at `/report send <id>`.
- Appending to a long session no longer stats and rereads its ledger on every entry, and resuming one reads it once.
- The `/resume` picker, Home, `pancode session history` and ACP's session list keep what they read from each transcript in a disposable file per project under the cache root, so listings parse only transcripts that changed, `/resume <id>` reads only the target session's transcript, and `/tree` and the fork picker skip redundant ledger reads.
- A crash while a session is being created no longer leaves a session that the picker lists and `/resume` refuses. A name an ACP client gives to another session is now matched by `/resume <name>`, so two sessions sharing a name are refused as ambiguous.
- Settling a model call checks its token economics against a compiled schema.
- A turn under a spend limit waits for its call records to be written, not for the disk to confirm them, before it is admitted. The live telemetry view and budget checks may then be one batch of records ahead of the disk. Releasing a turn's telemetry joins the same bound. A crash of PanCode itself loses none of those records, and a power loss loses at most that one batch. Headless runs still wait for the disk before their final usage and economy.
- A power loss can no longer drop a session's, run's or process's telemetry directory after its records were reported durable: each new directory is synced into its parent, and closing PanCode seals its process telemetry with fewer disk syncs while still completing the seal only after prior records are on disk.
- State-file locks track active tokens under a per-process-instance nonce so if releasing a lock fails transiently (such as a read-only state directory), the same live process can recover its own unreleased lock once permissions return without reclaiming active locks or another live process's lock.

### Safety

- `safety.limits.autonomousToolCalls` is a soft cap. It does not count `finish`, a parallel batch that already started finishes before the pause, and a turn that already finished completes normally before the next autonomous run starts paused.
- Once a YOLO cap is reached, automatic provider retries and context rollovers stop too, so nothing sends another request until you continue.
- A user `before_tool` command hook runs without freezing the terminal. If it times out, fails to launch or is refused by the sandbox, the tool call is blocked.
- A lone `&` and subshells count as shell operators everywhere. Without a sandbox, `rm src/a.ts & ./evil.sh` asks for approval instead of running as a recoverable delete.
- At default autonomy, an execute-class MCP tool served over HTTP and an execute-class MCP resource tool ask before running, as stdio MCP execute tools do.
- A file tool's target that is swapped for a symlink between admission and the write is always refused.
- When a command is too complex for the credential floor to rule out a read of PanCode's credential store, the refusal says so and suggests splitting the work.
- A sandboxed worker cannot write the workspace's `dist/` directory unless its `write_roots` name `dist/`.
- A scheduled command job is checked again at each launch, for its command and each condition command, against the current sandbox, unattended mode and safety rules. Approving the job does not approve the command it runs.
- On Linux, the `bash` idle watchdog (`safety.limits.bashIdleTimeoutMs`) treats a silent command whose process tree used under 1% of one CPU core as idle, so a hung test run is stopped.
- With `safety.sandboxUnixSockets: block`, the default, a contained command that fails because it was refused a Unix socket gets a hint naming the refused socket and the `unsandboxed: true` rerun, instead of advice about writable roots.
- On Linux, a desktop app directory installed with `pancode gui background install --directory` outside the state directory is hidden from contained commands, as the default location is, so they cannot read its launch token.
- A PanCode started from another PanCode's shell removes from `PATH` only the git shim directories PanCode wrote, on Windows too. `bash` checks sourced names against the same `PATH` the command runs with.
- Mutating `pancode routes` commands (`set`, `clear`, `unset`, `use`, `plan --apply`) are classified as home or project settings mutations by the safety guard.
- Safety judge audit records attribute verdicts to the connection and model that actually answered when `routes.judge` falls back along its chain.

### Terminal motion and rendering

- The PanCode mark is the facet triad `◥▼◤` (`[V]` in ASCII mode) in the session header, the home screen, the exit summary, the deck and the status line. In truecolor the activity mark animates across the three facets in step with the shimmer.
- `interface.frameRate` sets the target frame rate for terminal updates, an integer from 1 to 1000 with default `60`, and applies at once. Streaming, scrolling and all motion run on this one clock, and Terminal.app stays at 10 updates a second.
- Color motion and the approval and interview countdown bar update on every frame.
- `pancode doctor` in a PanCode window, and `/doctor` in a session, show a `terminal` row with the effective `interface.mode` and `interface.frameRate` and where each came from. In a session it adds the live render rate, the peak and the frames dropped, and in a PanCode window the monitor's refresh rate.
- Under GNU screen, PanCode uses the 256-color palette even when `COLORTERM=truecolor` is inherited, unless `TERM` ends in `-direct`. Inside tmux, truecolor is kept.
- Long turns with many tool calls render and scroll much faster in fullscreen. The footer's branch updates as soon as you switch branches or return to the window instead of on a 5-second poll.
- Overrunning frames yield to timers and I/O instead of starving the event loop, the Agents panel and footer no longer recompute dispatch board projections on every frame, and cold footer hints probe durable fleet-plan history asynchronously off the render turn.
- Scrolling large `HOME`, `THREADS` and `FOLDERS` lists in the side rail formats only visible rows, moving through large `/tasks` lists reformats only the selected row (updating dates cleanly across midnight), and typing or resizing in `/resume` defers synchronous path resolution and refreshes local session owners off the paint path while keeping newest-first goal resume order.
- The startup sandbox check no longer runs on the input thread, quitting inside your own herdr pane releases the pane while shutdown runs, and a first `pancode doctor` on a fresh home skips measuring an install root it does not report.
- The desktop notification for a waiting approval or question reads `waiting for you` instead of `approval needed`.

### Security

- `@hono/node-server` is pinned to 2.1.11 for GHSA-8wcc-wqxr-28qp and GHSA-qhm2-7mpr-ghjp.
- `@modelcontextprotocol/sdk` is pinned to 1.32.2 for GHSA-46jr-4wx8-v453, GHSA-22jm-h49p-29qw, GHSA-rvq5-wwqv-78pq and GHSA-6prh-2h8m-c8cw.
- `cross-spawn` is pinned to 7.1.2, which runs batch files found on `PATH` again.
- `undici` moves to 8.14.1, which closes the advisories that affected 7.30.2. Model connections stay on HTTP/1.1.

## 0.9.8 - 2026-12-05

### Presets

- A preset maps role slots to routes. Each named preset under `presets` sets any of the slots `chat`, `architect`, `critical`, `workers`, `harness`, `memory`, `compaction`, `judge`, `triage` and `vision` to a `connection[/model][:thinking]` route, and `presets.use` names the active preset.
- A slot the active preset leaves unset uses its own setting: `chat.*` for chat and `fleet.default` for workers. Memory, compaction, judge and triage use `context.memory`, `context.compaction.model`, `safety.judge` and `chat.steering.triage`, and take the chat route when that setting is empty too. An unset `architect`, `critical` or `harness` slot takes the workers route.
- The vision tool needs a route in the active preset's `vision` slot.
- Each built-in agent dispatches on a slot: `oracle` and `debugger` on `critical`, `architect` on `architect`, `scout`, `provenance`, `researcher`, `world-knowledge`, `context-bootstrap` and `wiki-repair` on `harness`, and every other agent on `workers`. A preset's `agents` map pins an agent to another slot.
- `/preset` lists the presets and marks the active one, and `/preset <name>` switches the running session to it. The `presets.use` row in Settings saves the choice.
- `/preset` works over ACP, where it switches the client's session and leaves `settings.yaml` as saved.
- `pancode --preset <name>` and `pancode run --preset <name>` route one launch by that preset without saving it. An unknown name is refused with the defined names.
- With a preset active, a chat, memory or worker route you save is written to that preset's slot.
- `configure_pancode` edits one preset slot at a time, as `presets.<name>.<slot>`.
- Onboarding writes one preset named for the primary connection and makes it active.
- Removing a connection also clears every preset slot that names it.
- A `dispatch` that names a `slot` the active preset leaves unset is refused instead of falling back to another route.
- The Switch models with presets tutorial shows how to set up API, subscription, local and hybrid presets.

### Removed and renamed

- Remote fleet nodes are called hosts everywhere: in settings, the CLI, tools, the terminal, the desktop app and ACP.
- `fleet.nodes` is now `fleet.hosts`, and `fleet.defaultNode` is now `fleet.defaultHost`. The fields of each host entry are unchanged.
- `pancode fleet nodes` is now `pancode fleet hosts`, with the same verbs: `setup`, `add`, `discover`, `install`, `programs install`, `list`, `remove` and `test`. `pancode fleet hosts list --json` prints `hosts`, and `pancode fleet status` names each run's host.
- `dispatch` takes `host` instead of `node` on the call, on each task, and in `review` and `judge`. Dispatch and `monitor` results report `host=`.
- The desktop app's Nodes page is Hosts, and ACP dispatch plans, fleet steps, ledger authors and agent attribution carry `host` and `hostKind`.
- `pancode doctor --fix` renames `fleet.nodes` and `fleet.defaultNode` in place. When the new key already exists, it leaves both values alone and says to edit the file. Until then the old keys are reported as unknown.
- A project settings file that `pancode doctor --fix` changed must be trusted again with `/trust`.
- `fleet.profiles` and `fleet.agentProfiles` are removed. Put routes in a preset's slots and pin agents with its `agents` map.
- Per-profile host pins are removed. `fleet.defaultHost` still picks the default host.
- The `pancode connections profile` verbs are removed: `profile`, `profile bind`, `profile bindings`, `profile list` and `profile remove`.
- `pancode configure` no longer takes `--agent-profile`, `--agent-profile-model` or `--bind-agent`.
- `pancode run --agent`, `/run` and `/work` take `--slot <slot>` instead of `--agent-profile`.
- A dispatch task takes `slot` instead of `workerProfile`, and a playbook step takes `slot` instead of `profile`.
- The `interface.demo` setting and the `--demo` and `--no-demo` flags are removed. Ask `Show me around PanCode` for a guided look, and use `interface.outputDetail: compact` to quiet tips and footer hints.
- The `pancode-tour` hub skill is removed. PanCode follows the shipped `docs/guide/show-me-around.md` guide instead.
- croc is removed from the optional programs and from `pancode doctor`. Use `pancode fleet transfer` to move data between hosts.
- Inside a pane of your own herdr, bare `pancode` no longer opens a nested pane host. It stays in that pane, as it does under tmux, zellij or screen.

### Hosts

- When bubblewrap is denied by AppArmor's user namespace restriction, `pancode doctor` and host preflight explain the restriction and show an AppArmor profile that allows it. A missing bubblewrap names the package to install.
- A failed host row in `pancode doctor` points at `pancode fleet hosts test <id> --record` or `pancode fleet hosts setup <id>`.
- A host checkout at another commit names both commits and states that the host must be at the local commit with a clean tree, instead of suggesting `git pull`.
- The `safety.scratchRoots` warning in `pancode doctor` tells a workspace that cannot be resolved apart from a root that contains the workspace, and names the fix for each.
- Settings lets you clear the standing worker host preference, `fleet.defaultHost`.
- The standing worker host setting says workers run here without a preference unless you choose another host when asked.
- The host removal card says to clear the standing preference if it names that host.
- Work on a host keeps running when the laptop sleeps or the link drops. A run reattaches when the client comes back, and a run that finished while the client was away is replayed from the host's record. A host run keeps going until its own deadline.
- Outside Windows, opening a session over SSH that is already open in a local terminal takes it over: the local terminal says so and exits, and the draft carries across. Ctrl+B then q detaches.
- `pancode fleet transfer <from> <to>` copies a file or directory between this machine and a host, or between two hosts, over rsync and SSH. A host-to-host copy runs on the source host and is refused, naming both hosts, when the source cannot reach the destination. Panos does the same with the `fleet_transfer` tool.
- Landing, discarding or cancelling a host run removes its task worktree on the host, and a run that brings nothing back releases it when it ends. An unreachable or removed host keeps the worktree, and the land result says so.
- Removing a host says which files stay on it and that running work finishes. The unreachable-host hint matches the failure, and a host that was never checked points at `pancode fleet hosts setup`.
- A new tutorial shows how to leave work running on a remote host overnight and collect it the next morning.

### Onboarding

- Ask `Show me around PanCode` and Panos follows the shipped show-me-around guide. The first-boot welcome suggests it, and the desktop app's starter prompt and Home card offer it.
- The first post-turn tip says tips retire as you learn, and no longer points at Compact.
- In `pancode configure`, a provider's sign-in notice and the Claude SDK and Copilot setup messages print as notes on the setup rail instead of as bare lines.

### Providers, prompt cache and compaction

- `chat.cacheKeepalive` is on by default. Copilot (`copilot-sdk`) routes send no keepalive refreshes.
- A keepalive refresh checks the session cost ceiling at the refresh's cold price.
- Keepalive refreshes appear under the `keepalive` role in `/usage` and `pancode telemetry cost`.
- `pancode telemetry cost` shows seat credits when no USD cost was measured.
- PanCode's own compaction summaries, the first attempt of a reseed after a fold, and memory's observe, reflect and history calls are sent to Copilot as non-billable requests. A summary of the live Copilot conversation fails rather than fall back, and the others fall back to a regular send when Copilot lacks the non-billable call or rejects it before admitting it.
- Idle Copilot conversations stay open across branch navigation in the same session instead of being reseeded.
- A leaf fork of a settled parent clones the parent's Copilot session and resumes its cached history instead of reseeding.
- A Copilot runtime that exits mid-answer is reported as a dropped stream with advice to resend, not as a provider error.
- Copilot tool calls show their names when the name arrives after the call started.
- Compaction summaries keep the facts a deliverable needs from tool results, recalled reads and earlier summaries, and a recalled code read survives a fold as its signatures.
- Automatic compaction arms its next summary from the committed checkpoint, so a running session and a resumed one decide alike.
- The local date reaches the model as a per-turn clock note instead of in the system prompt, so the prompt is not recompiled at midnight.
- The Claude Code and Claude SDK runtimes list `claude-sonnet-5-5`, `claude-opus-5-5` and `claude-haiku-5-5` beside the `sonnet`, `opus` and `haiku` aliases.
- Full-window model notes also apply to `claude-opus-5-5`.
- A packaged profile for `qwen4-35b-a3b` sends the thinking level as `reasoning_effort` `low`, `high` or `xhigh`, which that model's chat template accepts. `medium` runs as `high` and `max` as `xhigh`. Thinking off sends `reasoning_effort` `none` with `enable_thinking: false`, and no longer a top-level `off`, which the server refuses.

### Headless runs and checks

- `pancode run --exit-code` exits 1 with cause `incomplete` when a run that would exit 0 is assessed partly done or not done.
- Host `--verify` results settle the run's completion: passing checks clear `unvalidated_mutation`, and a failing check replaces it with `failed_check`.
- The `pancode run` usage line lists `--output <path>`, `--fail-on-verify` and `--exit-code`.
- `pancode mcp trust` names an unknown flag and lists the flags it accepts, and `pancode mcp test --call` no longer says refused twice.
- The settings-authority refusal names the one relocated-home command form it admits, and `pancode mcp trust` or `untrust` run from an agent shell says it is refused even in a relocated home.
- A declared check whose launcher is not found, or whose Node launcher misses a declared package, is reported as not run instead of failed, and a worker may retry it after setup. Raw `bash` checks and host `--verify` stay strict.

### Dispatch and loops

- `--deny-tools` withholds a denied tool from workers instead of refusing recipes that only list it as optional.
- Denying `gateway` keeps it and gateway-only tools out of workers, and `--allow-tools` ceiling refusals still apply.
- A check named in the prompt is not attached when its command is piped, redirected or followed by `--`. Pipes in a Markdown table are still not read as pipes.
- Read-only shadow recipes such as `oracle` do not inherit checks named in the prompt.
- Worker citations into a multi-file `read` are grounded against the lines each file showed.
- Bare `/loop cancel` cancels the one running loop and asks for an id when several are running. The hint after creating a loop no longer repeats its id.
- When your prompt asks to repeat a command, the loop guard allows up to three identical attempts.
- The read-streak batching note yields to an instruction to make single calls.

### Safety

- Under the yolo floor, recursive reads that reach PanCode's credential store are refused: `grep -r`, `rg`, `tar`, `zip -r`, `cp -r`, `find -exec` and `find` piped to `xargs`, `cpio` or `parallel`, through symlinks too. `rg` on stdin and `tar --no-recursion` stay allowed.
- A bare wildcard such as `/**` in the body of a heredoc read by `python`, `node`, `ruby`, `perl` or `cat` is no longer read as a credential path.
- An unmatched apostrophe inside a heredoc body no longer hides the words after the heredoc from the credential floor.
- Single-quoted `$(...)`, `#` and `<<` no longer trip the raw-text floor rule, and a closed data heredoc read by an inert reader stays data.
- The `bash` result states the confinement the command ran under: sandboxed with its backend, unconfined, or on the host.
- Footer safety notices name the blocking rule.
- Settings refuses a project edit that would widen a limit in your user settings before saving or trusting the file.
- On key- and token-shaped assignments, an empty value or a whole-value sentinel such as `None`, `True`, `False` or `NULL` stays readable instead of masked.

### Security

- `dompurify` is pinned to 3.5.1 for GHSA-hrxw-jjj6-2g2j and GHSA-qm7q-q8h9-jg8q.
- `cross-spawn` is pinned to 7.1.1 for GHSA-w3gc-668g-rf8f.

### Panes, herdr, ACP and release bundles

- Inside a herdr pane, PanCode reports its state (working, blocked or idle) and its session to that herdr with the command that resumes it, and releases the pane on a clean quit.
- The ACP registry `agent.json` pins the npm package to the released version, and the release build refuses a mismatch.
- An install with `--bundle` (`-Bundle` on Windows) fetches nothing: neither the terminal pane host nor SDK components. It keeps a pane host already installed or reads a local `PANCODE_PROGRAMS_MIRROR` directory, and otherwise says panes were not set up and to run `pancode panes install` when online.
- After a bundle install, PanCode names each missing SDK component, the connections that need it, and the command to run when online. `--include-claude-sdk` (`-IncludeClaudeSdk`) is refused with a bundle before anything changes.
- Release archives carry a `pancode` launcher at their root (`pancode.cmd` on Windows), so an unpacked archive runs without the installer.
- An ACP `turn_failed` for a turn that failed before the model call carries the failure's `stage` and `errorClass` in its error data.
- Eligible installer-managed copies install updates silently in the background from the terminal or desktop app without interrupting the current session. The next launch uses the new version.
- A version pin stops automatic update checks.
- An unpinned installer-managed copy with background updates off still points you to `/upgrade` to review and install an update.
- `pancode upgrade --rollback` leaves background updates on if they were on and skips the replaced version.
- A version pin follows the restored version on rollback.
- `pancode upgrade --rollback --dry-run` says what will happen to the pin or to background updates without changing the install.
- On the first interactive launch after an upgrade, PanCode removes unknown keys from your `settings.yaml` if that leaves it valid, and saves an exact copy as `settings.yaml.<previous-version>.bak` or a numbered variant.
- The first interactive launch after an upgrade can restore an SDK component needed by the saved route, except for bundle installs or when `PANCODE_AUTO_UPDATE=0`.
- The upgrade notice names both versions and points to the matching section of `CHANGELOG.md`. If PanCode repaired your settings, it names the removed keys and the backup file.

### Terminal and desktop app

- The footer says window beside the pre-turn context figure, says compacts soon as the context nears its autocompact trigger, and names the default autonomy level.
- A footer alert cut under 80 columns keeps its Alt+U more key.
- The YOLO activation card, the help reference and the `safety.unattendedAfterMs` description say that an unanswered question closes with no answer and no option picked.
- An empty Chart or Data view on the board no longer says recording waits for the board to open.
- The details deck names the autonomy level, says new in as the turn receipt does, shows YOLO meters whole or not at all, and shows the cached share at both tiers.
- The turn receipt says new in for the uncached input of a cached turn, and follows the seal when the seal lowers a declared done.
- A resumed or forked session's receipt still says partly done or not done where the seal lowered a declared done, as the live receipt did.
- The completion row reads declared done.
- `/context` says no estimate yet before the first request and names the room left in the window.
- `/views` opens on the newest tool call, marks a failed call in its list, previews a running call as running, and drops the requesting model from list titles.
- A resumed session that opens past a compaction says earlier turns were summarized, and a resumed council replays as the card it was.
- Empty states offer only the keys that do something, and an empty sessions list says there are no sessions instead of blaming a filter.
- The exit summary leaves out the autonomy and work rows for a visit that ran nothing.
- A silent command says no output on its row and points at no fuller output, and a failed command states its exit once.
- A batch read row says how many files it read, and a `git -C` into the workspace drops the flag from its row.
- An answered question's row names it by the card's header, and a waiting question's row leaves the question to its card.
- A call you denied ends "you denied it". A judge-blocked call keeps its command and shows the judge's reason and rule.
- An edit preview folds unchanged lines between its changes, and a list of flat records reads one row per record.
- A run of task-board calls of one action folds to one row outside Detailed.
- The status line names a running command without its workspace `cd`, says preparing once while a prompt is handed over, and holds the steer hint steady across tool steps.
- The model picker names an unprobed route's health, and its focused row keeps the table's column stops.
- The Fleet board says ended for a run that finished, run detail labels its connection and model as route, a failed worker's headline drops the obligation id, and a live dispatch card keeps the nested run row for every worker.
- The fleet approval card states a shared task once, and a council member's gist drops raw heading and bold marks.
- The loop band says +1 loop for one more loop and starts on the footer's margin, and a scheduled loop row keeps `/loop status` whole.
- In ASCII mode, facts join with the one separator glyph.
- `/settings` opens on Everyday settings with your pins, recent changes and suggested settings.
- Settings sections put common choices first. More options opens the rest, and search still finds settings that have a row.
- Settings offers recommended values where available and still lets you type a custom value or model ID.
- The Settings review card distinguishes trying a change for this session, saving it for this project and saving it as your default.
- While you filter Settings, the matching row stays marked, also when you start typing from the section list. A Space preview stays hidden until the filter closes.
- Activity moves out of the footer to a row above the composer, led by the PanCode mark while work is running.
- YOLO appears on the upper rail instead of tinting the composer, also while an interview is open.
- A narrow approval dock shortens its title before dropping the waiting cue.
- The details deck keeps the YOLO sandbox disclosure visible on narrow terminals.
- Long streamed replies and tool calls render more smoothly.
- Scrolling and resizing redraw less of the transcript, including when a panel is open.
- Background session journal flushes no longer block terminal drawing.

### Terminal pages and cards

- An interview, `/tasks` and `/fleet` open as full-height pages between the composer's rails. The last lines of the conversation stay in view above the page.
- Closing a page leaves the terminal's scrollback where it was, and a Kitty image just above a page stays whole.
- An interview's countdown sits just above its key rail and holds its place as you move between questions.
- On a wide terminal with room for them, Tasks shows the agent board, your tasks, task history and artifacts as cards, and wraps long titles instead of cutting them. Empty sections show as cards that say what fills them.
- On the same terminals, Fleet Runs shows the run list and the selected run as cards, side by side when the terminal is wide enough. An empty Fleet Runs page says how to start a run and how to read one.
- `←` on an empty composer opens Fleet Runs in every session. `Alt+W` still opens the workers dock when panes are active.
- The details deck's Route, Work and Context cards grow with the terminal. The Context card keeps room for its fill word, so the columns hold still when it appears.
- The Context card's meter takes the room its reading leaves, so the window size is no longer cut short at 80 columns.
- When a long model name fills the Route card's first row, the connection moves to the second.
- YOLO without an OS sandbox reads no sandbox on the Route card at every width.
- Card titles stay neutral while PanCode is idle and take each card's color during a turn.

### Terminal color

- PanCode reads a terminal background reported as `#rrggbb`, and a `COLORFGBG` background from 16 to 255. An incomplete or malformed background reply is ignored.
- On a background PanCode cannot detect, text takes the terminal's own foreground, bright or dim, and borders, rails and meters take the terminal's own colors. Panels paint no background there, and the selected row is underlined.
- A color lightened or darkened for contrast keeps its hue and more of its color.
- Panel and selection backgrounds stay light or dark enough for text to read on them.
- A panel title or key hint cut to fit keeps its text colors, and position counts and the `↓ latest` marker are painted as text.
- In 16 colors or on an unknown background, the PanCode mark keeps its tile, drawn in inverse.

### Terminal motion

- While work runs, the phrase that names its state shimmers from green to azure at a steady weight. The clock and the cancel hint stay still. A preparing handoff, a side question and a context operation's title shimmer the same way.
- In truecolor the PanCode mark holds still beside the shimmer. Below truecolor it pulses as before.
- Context meters fill in eighths of a cell, and their free part is a thin line.
- The countdown on approval cards and interviews drains in half cells, five times a second, and turns red in its last 10 seconds.
- A newly settled turn receipt's mark eases from PanCode green into its outcome color.
- The composer's rails cross-fade when they change color, and one light pass runs along them when an approval or question arrives.
- When PanCode starts on its launchpad, one light sweep crosses the wordmark, once per launch.
- In fullscreen, interview, Tasks and Fleet Runs pages spring open and closed. A key typed while a page closes ends the motion at once.
- Motion turns off under `PANCODE_REDUCE_MOTION=1`, `NO_COLOR`, screen-reader mode, ASCII mode and over SSH. Color motion also needs truecolor and a known background, and the shimmer stays off in CI.

## 0.9.7 - 2026-12-03

### Compete, envelopes and scored selection

- `dispatch` takes `select` with a declared `check`, a numeric `metric` and a `direction` of `min` or `max`. The host measures each verified compete candidate with that check and picks the best score, and an exact tie goes to the judge.
- A compete candidate can be a team of 1 to 4 members with `team`. `candidates` times `team` is at most 8, and a team larger than 1 needs `select`.
- Each team member works in its own worktree, and `apply_winner` takes a member branch as `pancode/compete/<group>/<slot>.<member>`.
- `envelope` gives a parallel batch or a compete dispatch one shared `deadline_ms`, `tokens` and `runs` allowance. Retries count against `runs` and carry their token spend forward.
- An `envelope.runs` smaller than the task count is refused at admission, and ACP agents are refused in an enveloped collective.
- A worktree parallel batch with `select` scores each member's submission. A member posts `submit` through the `ledger` tool to snapshot its worktree mid-run for host scoring, and the board shows the batch's best submission so far.
- Scores are measured in a clean sandboxed checkout that keeps the baseline's check files, test configs and scripts, so a candidate cannot change the scorer it is measured by.
- Two members that each run in their own worktree no longer raise claim overlap warnings.
- Workers read the board a second time before they report or submit, and reconcile their result with any new peer finding.
- `dispatch` takes `discard` with run ids, task branches or compete groups. One Discard card asks the operator once and removes their worktrees and branches on the host, without a sandbox escape.
- A discard refuses a kept worktree that left its branch, and names the command that removes a stale compete archive ref.
- The approval card names the compete candidates and the judge separately.
- `--allow-tools` admits compete, worktree landing and worktree-isolated playbooks when it allows dispatch and delegated writes.

### Dispatch and playbooks

- `dispatch(playbook=..., intent=...)` applies the call's `read_roots`, `write_roots` and `relevant_paths` to every step. A playbook call that also names `expected_outputs` or `verification` is refused instead of dropping them.
- A playbook intent that names no path keeps each step's inferred scope, and a resumed playbook keeps the run's intent.
- A worktree-isolated playbook starts beside a running plan. Only a second plan in the same checkout is refused.
- A playbook's worktree steps borrow the checkout's dependencies, such as `node_modules` and `.venv`, and steps that share a worktree wait for one fill.
- The commit that keeps a worktree playbook's work is titled with the first builder's `commitMessage`, else its summary, else its task, and keeps that title through repairs.
- `monitor` `wait` and `status` on a playbook step's run id answer for that step, not for the fleet root.
- A check step that rejected the change is no longer counted as succeeded in the fleet end summary.
- A playbook's read-only verifier can pass options such as `--test-timeout=120000` to its checks, so `build-verify-review-fix` reaches review.
- A checker or reviewer run that succeeds and conforms is never shown as failed, in the run result or in the Fleet band.
- A builder that fails with its changes kept names the continuation dispatch in its handback. A continuation runs only in a worktree that still holds those changes.
- A task that does not write drops an inherited `apply` in every batch mode.
- Task text that forbids a path, such as "Never write /tmp", no longer refuses the dispatch, and a negation exempts only the path it governs.
- One approval card covers every outside read root of a dispatch call and shows every root before you answer. A refusal explains how to retry.
- A Scout that names outside directories in `intent.read_roots` keeps the workspace and reads them beside it. Only `cwd` moves a Scout.
- Scout orients and cites. Requests to judge a defect or a change go to `debugger` or `reviewer`, and a refused repair is not sent back to Scout for checking.
- A worker whose sandbox refuses an operator-only package check raises a card in the main session. It runs the check once on the host against the worker's tree and records the verdict on the run.
- A package check that was refused in the worker and never run on the host is listed on the Land card.
- Land commits made in an interactive session keep the operator as author and add PanCode trailers.
- A run reports as changed only the paths it wrote or its write roots cover, even in a shared checkout.
- A check that ran before a later edit is reported as stale after the edit, and a coder can no longer pass off an unrun check by calling it a necessity check.
- `git add`, `git commit` and other index or history commands no longer make passing checks stale when no hook or clean filter can run.
- Every structured result contract gets a 32 KiB allowance. Claude SDK and CLI workers get the same in-worker repair of a malformed result as native workers.
- A repaired CLI run reports the tokens and cost of all its reruns, not only the last.
- Panos's prompts say when a single call with `review: true`, a playbook or compete covers a build that someone else should check.
- A batch waits for a shared cached prefix only when that prefix is at least 20,000 tokens.
- Sister-handbook notices are not shown on read-only dispatches.
- `review-fix` cycle 1 with no earlier step, such as a review of uncommitted checkout work, settles against its decider alone.
- Validation grounding accepts a read-only reviewer's inspection prose, such as slash pairs like `read/write`, a singular "regression test" criterion and `necessity: <path> <hunk or symbol>` lines. A check that was claimed and never run stays ungrounded.
- An obligation retry keeps the run's configured agent profile, and alternate-route fallback never picks a connection bound to a side role such as compaction, memory, the safety judge or System One.
- An absolute path named in prohibition prose is exempt from `scope_path_absolute` across wider gaps, punctuation, quotes, backticks, path lists and key-value forms, and the clause scan runs in linear time.
- The compact `dispatch` schema makes `task` optional, so a `playbook`, `list` or `tasks` call omits it.
- A `debugger` or other verification-class task that states read-only diagnosis or declares no writes, and asks for no checks, worktree or store tags, runs read-only, so parallel read-only debuggers no longer meet `writer_set_conflict`.
- The built-in `review-fix` and `build-verify-review-fix` playbooks, the `reviewer` and `verifier` recipes, the harness and docs-routing prompts and the `pancode-dev` skill describe 0.9.7 behavior.

### Detach, collect and the task board

- `monitor`, `steer` and `tasks` carry their schemas on the coordinator surface, and Panos is taught when to detach, keep working and collect.
- `monitor` `collect` waits for its batch by default instead of returning every 30 seconds.
- A detached batch that settles mid-turn is named at the next tool boundary, with the collect call to make.
- A collect fits its runs to the batch cap and leaves each cut run a pointer to its answer. The auto-collected block hands a batch's results over whole.
- A run's answer is shown whole up to 1.5 times the budget its worker was told, and a dispatch or collect result no longer repeats each run's task and report in its agent ledger section.
- A headless reply over a detached batch that is still running keeps the turn going once to wait for it, so the batch's results reach the output.
- The open task board is restated in one line at every turn start, and on a tool result after 20 calls without a board change.
- In `/tasks`, `x` removes an agent board row, `J` and `K` move a pending row past its pending neighbour, and `i` inserts a step after it.
- The agent hears of each operator board edit on its next turn or tool result, and an operator's step survives the agent's next plan.
- `tasks` `add` with an `id` inserts rows after that task, and an `add` before any plan opens a board titled Tasks.
- A run that starts while a task is active is recorded on that row with its agent and outcome, in the `tasks` output, the board digest and `/tasks`.
- A row with a run in flight stays active, and every run of one dispatch call links to that call's row.
- No open-tasks reminder follows a turn that declared completion.

### Fleet nodes and remote workers

- A worker on an SSH node keeps running when the link drops. It spools its output on the node, and PanCode reattaches to it and reads the spool.
- A remote worker that cannot be reattached is stopped, and its spool is removed. Unattached spools expire.
- SSH links send keepalives, a lost link is reported as a node channel failure, and time the host spent suspended no longer counts toward a worker's heartbeat stall.
- The dispatch card shows the planned fleet node. Tool output reports the node a run ran on, attested by its machine id, with any reroute, and node health is journaled.
- A busy host no longer fails workers whose output did not drain within 2000 ms.
- A `copilot-sdk` connection admits 16 concurrent requests by default instead of 4, and `fleet.concurrency: auto` allows up to 16 local workers instead of 8, still bounded by host memory and any cgroup limit.

### Safety and sandbox

- Unconfined yolo runs commands unsandboxed whatever `safety.sandbox` says, and `pancode doctor`, the welcome screen and ACP mode text say so. `safety.sandbox` applies to `default`, contained yolo and dispatched workers.
- The credential floor follows symlinks, globs, brace expansion, `/proc` cwd and root paths, `CDPATH`, `env -C` and `cd` into PanCode's config directory. Reading options of `du` and `wc` are refused there.
- A trust grant reached through `eval`, an alias, a brace-expanded word or a written script is refused.
- Writes to executable targets through `write`, `edit`, redirects, pipes or heredocs are scanned for trust grants.
- A yolo floor refusal quotes the span that matched. Printing PanCode's variables and a literal `export` no longer trip the floor, and an exported `TMPDIR` is honoured.
- Floor checks normalize Windows and UNC paths.
- A policy evaluation that throws fails closed, and very large globs and brace expansions are bounded.
- `pancode config import` asks as a change to home settings.
- The yolo autonomy token cap counts prompt growth and the weighted carried prefix, so cache misses no longer count the whole prefix.
- After a mutating tool call fails, later mutating calls in the same response are held, dispatch and unclassified MCP calls included. MCP resource reads, steer cancels, pure checks and refusals that changed nothing are not held and do not hold.
- The same hold covers Claude SDK workers, across their built-in tools and PanCode's bridged tools.
- Shell writes to a named target may use read-only substitutions.
- On Linux, sandboxed commands die with the process that started them.
- The host's Corepack cache is readable inside the sandbox through `COREPACK_HOME` on launches without network.
- A secret scan reads each repository's linked worktrees once, and a root nested in another root walks its own untracked directories.
- A parallel search no longer starves the worker's heartbeat while it scans for secrets.
- A sandboxed worker no longer secret-scans every other worktree of its repository before it starts. Unrelated sibling worktrees and the enclosing checkout are hidden whole, and only the worker's own trees and the roots it was granted are scanned, so a slow or large sibling no longer refuses the spawn.
- A confined read-only verifier can run declared project checks such as test runners. Browser, reproduce and build checks stay excluded, and browser checks are refused inside sandboxed workers.
- `verify` no longer passes the host environment through a shared virtualenv.
- An extension install checks every symlink step by step to stay inside the package before it reads the manifest or copies a file.

### Turns, TUI, ACP and the desktop app

- A bare `finish` records its declaration and asks for the reply as text instead of being refused. The next text-only reply ends the turn with that declaration.
- A `finish` that declares the work partly done or not done shows as a Partly done or Not done receipt, live, on replay and headless.
- A turn the yolo autonomy cap pauses reads "Paused at YOLO cap", live and on replay.
- A turn stopped by its call budget is reported as a budget stop, not a loop-guard stop, over ACP too.
- `/new` and `/resume` clear the previous session's interactive state, and the Fleet band no longer shows an earlier session's failures.
- `/new` closes and creates sessions off the event loop, and a failed `/new` restores your unsent text.
- Deleting a fork's parent no longer refuses as possibly open, and a parent another writer still owns is not deleted.
- Each fleet plan keeps its own footer notices, so parallel plans no longer replace each other's.
- The dispatch card states sequential chaining and stop-on-failure, with the same headline in the terminal, over ACP and in the desktop app.
- Approval cards show an escape's session scope and a git hooks warning on judge-approved worker grants on their face, repaint on live key rebinds and fit small docks. Enter is held while the verdict is hidden.
- A council card warns when its members share one model route, and hub `/trust` notes show.
- The Fleet band's elapsed time has room for 6 characters.
- Over ACP, closing, forking or handing off a session resets its state, and each session sees only its own events.
- In the desktop app, the pane section jump belongs to its session and clears when the view closes.

### Command panes

- `panes` opens a sandboxed command pane with `command` and `name`. It runs under `bash`'s policy and OS sandbox with the network origins already granted, and other origins are denied without a prompt.
- `wait` on a command pane waits on the host for a `match` substring or a `regex` in its output, and `read` returns its recent output with secrets masked.
- An exited command pane reports its exit code and last output in `list`, `wait` and `read`.
- A command pane stops when it is closed.
- Over SSH, a hang-up detaches PanCode's pane host instead of ending it, and a later SSH session rejoins it.

### Context, code_nav and compaction

- `code_nav` answers `path`, `outline`, `deps`, `entries` and `project` from lazy fast paths. Its index is built in a worker and checks readability only on matched paths.
- File edits update the code map's dependency edges incrementally.
- Compaction that fails on the model's context window folds oversized spans in window-sized chunks, then evicts without a summary instead of retrying, and pauses auto-compaction.
- `pancode doctor` warns about compaction window failures and reads per-model context windows.
- When the history span does not fit the compaction model's window, compaction summarizes the longest oldest prefix that fits in one call and keeps the rest. It prefers a clean turn start, splits an oversized first turn only when it must, and never splits an open tool batch.
- A routine steer or a cancel before delivery no longer blocks a later `self_compact`. A refusal names the handoff and its recovery command, and tool-only continuations keep their handoff.
- A remembered procedural failure is retired once the same operation succeeds later.
- Parallel reads past the end of a file count once for the loop guard. A `monitor` or `ledger` read polled 5 seconds or more after an identical answer starts afresh.
- A skill load or a multi-command read chain does not extend the single-read streak, and reads under a loaded skill do not count as a survey area.
- The scout note arrives as a host note and names `dispatch`.
- A plan-close card is armed only by a request for a plan.

### Tools

- `edit` names the first `oldText` line it could not find and the closest line in the file, and gives line numbers for a duplicate `oldText`.
- `edit` asks for validation only after an edit inside the workspace.
- `read` refuses a `limit` or `tail` below 1 in one line.
- `bash` no longer reports a pipe its reader closed early (exit 141) as a failed command.
- `git` returns the part that fits when its output exceeds `max_output_bytes`.
- A `gateway` chain needs ids only on the steps that `after` or `$from` refer to. A Gemini route no longer sends null chain step args, and a nulled nested field gets a hint.
- `decide` names the size it was sent when a field exceeds its cap.
- `verify` timeout errors name `timeout_ms` and the elapsed limit.

## 0.9.6 - 2026-12-02

### Antigravity in the fleet

- Antigravity (`agy`) is a first-class fleet connection, in the same fleet pickers as Copilot, Claude and Codex.
- Its models come live from the signed-in `agy`, read from the `model` option of its `session/new` and cached per connection.
- Workers run on it through `agy acp`, so `agy` keeps its own loop and tools under PanCode's mediator. PanCode never reads its credentials or streams a model round through it.
- Only workspace-edit workers run on it. The role map binds tester, coder, documenter, wiki-writer and git-master, and other workspace-edit recipes such as wiki-repair can be bound by hand. Verification, artifact-write and orchestration recipes are refused before `agy` starts.
- A role that `fleet.agentProfiles` binds to an Antigravity connection runs there with the profile's model. A role bound in two places is refused, naming both bindings.
- The connection is never the fleet default and never runs on a fleet node. Chat, memory and cycle-set pickers do not offer it, and you add `agy` with Add a connection.
- Panos chat on Antigravity is not available yet; it comes in a later release.
- An owner-bound check replaces the attended-only gate. Each profile directory and sign-in file must resolve, through symlinks, to entries this OS user owns and no one else can write. An entry that does not resolve is refused. The check reads metadata only and has been verified on Linux.
- The stock recipe honours `ANTIGRAVITY_HOME`, and `pancode doctor` reports the connection without launching `agy`.

### How a turn ends

- Every turn ends with a reply the operator can read; one line is enough. After tool work, the model calls `finish` in the same response as that reply. A text-only reply skips `finish`.
- `finish` without a reply in the same user turn is refused every time, on every surface. The loop guard bounds a model that keeps calling it, so it cannot loop through the turn's budget.
- A `finish` refused for having no reply shows in the transcript as an ordinary failed row.
- A turn that ends with no reply is red, never Done: "no answer" in the TUI, a failed exit headless, and a failed turn in the desktop app and over ACP. Its cause names a `finish` without a reply when that is what happened.
- A turn that ran tools and wrote nothing is asked for its reply, which can be as short as "Done.", before it ends red. A turn that already replied is not asked again.
- Text that only announces a tool call written out as text does not count as a reply. That includes trailing Anthropic `<invoke>` and `<function_calls>` text.
- Over ACP a no-answer turn returns the stop reason `refusal`, so other ACP clients do not treat it as complete. Its cause travels in the turn's metadata, and a reopened session replays it the same way.
- Writing an artifact (plan, review or report) no longer ends the turn. The model writes it, then closes with a short reply. A worker that writes several artifacts hands every one of them back.
- A Copilot conversation that ended on `finish` is saved, so the next process continues it without sending the whole transcript again.
- A resumed or retried session answers a tool call that PanCode stopped in the middle of. The model reads that the call may have partly run and to check its effects before running it again, and gets one notice per interrupted turn.
- A stalled stream that ignores its abort is cut at most 5 seconds later.
- A steer you queue while a tool runs waits for that call to finish and is read at the next model step. It no longer ends a running call after 10 seconds. Esc still cancels the running call.
- The model is warned once when 5 or fewer calls are left of a turn's soft tool-call budget. A turn the budget stops reads "Stopped at call budget", never Done.
- Closing replies state what is done or left, without next-step announcements.

### Approvals and questions

- Every decision is one card in the dock: tool permissions, `ask_user` questions, rewind, fleet runs and handoff review.
- A permission card opens with its risk (○ low, ◐ medium, ● high), the exact command one step per row, and the agent's reason. Its bottom edge drains with the answer window and shows digits in the last 30 seconds.
- The stop button names what Alt+X ends. On a worker card with no main turn, Alt+X only denies.
- The terms view holds Enter until the whole command has been on screen. Main and worker cards carry the whole redacted command.
- Typing or pasting under an open card writes a steer to the agent that asked. Enter sends it and never answers the card, and Esc returns to the card.
- A card that opens over a non-empty composer opens with the composer focused. A slash command typed there runs after you answer the card.
- Any key holds a permission card open. A call whose card never opened keeps its deny countdown, and a window that runs inside a worker cannot be held.
- A permission card keeps the indentation and blank lines of a heredoc.
- When several decisions wait, the rail shows a chip for each.
- `p` in `/decisions` pins the calls allowed this session in the footer, for this process only.
- Fleet run approval keeps isolation and budget beside its buttons, and says so when the terminal is too short to dispatch.
- An `ask_user` question nobody answers closes as "timed out, no answer". It never picks an option or widens scope.
- A typed Enter cannot pick an answer as an `ask_user` question opens, and a question still on screen closes when another tool starts.
- `operator_only` questions run as their own rounds after an interview closes.
- A later `ask_user` question still reaches the operator or the `--answers` file after an interview closes itself mid-turn. A standalone question is kept in its own interview transcript.
- A malformed `ask_user` call is refused in one line that names the field.
- The footer tells work that needs approval or input from work that is running, queued or waiting.

### Panes

- Panes run only inside the pane host PanCode opens. `--with-panes`, `pancode panes theme`, `panes install --if-missing`, the `interface.panes.notifications` setting and pane-host toasts are gone.
- `pancode panes install` downloads nothing when the pinned host is present, unless `--force`. Its `--json` carries `ok`, `version`, `skipped`, `pruned`, `failureKind` and `message`, and the installers print its result.
- The `panes` tool names panes and tabs, never host ids. It opens, focuses, renames, resizes, zooms, parks, wakes, arranges, closes, shows, hands off, sends, waits and reads.
- It opens the files, workers, board, logs and shell views beside, below, in a tab or in the background, and arranges them as columns, rows, a grid, main-left or main-top.
- A model's `focus` and `zoom` always ask the operator, at yolo too. They are denied when nobody is there, and the safety judge cannot clear them.
- PanCode keeps at least 60 columns: a pane that would take more is capped, stacked or refused.
- `/panes close` takes a pane or tab name. Closing a tab leaves panes PanCode does not own.
- `pancode --version` no longer credits herdr, and its `--json` drops the `herdr` field.
- Managed peer panes send no desktop notifications.

### Workers and fleet

- A native worker resends a transient provider failure in place, under the `chat.retry` settings. It keeps its confirmed tool results, sits out a wait the provider states, and ends that wait at once when the run is cancelled or stopped.
- In an attended session, a task worktree that would merge on its own waits for a Land card. Contained yolo still merges.
- Sequential and pipeline worktree stages build on the previous stage's commit, stop at a failure, keep the branch and land once.
- A partial branch commits as `partial: ...` and is squashed without that prefix when it lands. Worktree commits use the worker's `commitMessage`.
- Finished worktree edits are committed on the kept branch even when grading fails.
- Reading outside the workspace needs one approval per root per run. The card shows the roots for every task, and worker prompts name the approved ones.
- A council member can name an agent, a connection or both, and a refused council names the seat and what it lacks. The synthesis and each member's `/views` link show in the transcript.
- The council card quotes the `/council` task. Council seats skip host verification and read "answered, not verified".
- The compete judge sees changed files, deleted files and removed tests, and `apply` is refused with `mode=compete` in favour of `apply_winner`. A winner whose host checks did not pass, or whose work lies outside its write roots, is refused.
- When no compete candidate wins, the candidate diffs and recovery refs are reported, without secret-bearing files. The `apply_winner` card shows the branch, destination, mode and subject.
- `fleet land --discard` works on a compete group and archives its candidates under `refs/pancode/compete`. Merged, clean task worktrees and compete checkpoints that are merged or older than 14 days are pruned at startup and when a task lands.
- A task that forbids writes is also refused for an added seat whose output is a written artifact. Read-only seats are exempt.
- MCP tools a task names that its worker's recipe lacks are named before it runs.
- A verifier stopped by the environment or the network is reported as not run. It counts neither as a code failure nor as green.
- Read-only and council runs record which paths they read.
- A dispatch result reports the approvals the operator gave. The dispatch card shows the estimate and the hard stop.
- `/oracle` no longer refuses a session whose context mentions slash commands or absolute paths, and a single-segment slash word such as `/reload` is not read as a path.
- A fleet playbook's `budgetUsd` stops the run with exit code 4 once settled steps reach it. Steps in flight may overshoot.
- A fleet result that cannot be saved is reported as `result_not_saved` by monitor, list, wait and stop. A fleet resume verifies sealed records and reruns from the first step it cannot verify.
- The dispatch board groups a resumed session's runs under the current session.
- A `thinking` level PanCode maps to another is reported once per session, and an implicit `off` is not reported.
- Council seats that declare no writes, and architect seats with `intent.write_roots: []`, run read-only and answer inline without a write or artifact grant.
- A pipeline stage that ends with partial changes hands them to the next tester, verifier or reviewer stage instead of stopping the pipeline.
- A run whose worker has answered while the host still verifies it no longer shows as dead.
- Checks a worker was refused show as not run in the reviewer's evidence. The dispatch result counts the package checks that need the main session.
- Reviewers without declared write roots run read-only, also in a parallel batch, and a writer conflict names the role of each worker.
- A coder added to a collective with no declared write roots stays a writer, and the result shows its admission notices.
- The coder is told to report finished work as done, not partial, when the only gap is a test or wider check nobody asked for.

### Sessions and rewind

- Resuming warns when the kept model was rejected before or is missing from the catalog, and names the configured chat model.
- A snapshot is taken before a task branch lands. Rewinding to it resets HEAD when you are still on the branch it landed onto.
- Each turn that changes files gets its own rewind point. After `/rewind` the model gets one note with the snapshot and the files it restored.
- The rewind list counts gitignored files apart.
- `/export` covers the whole active branch, including turns before a compaction. A capped HTML export keeps the first prompt and the newest turns and says what it left out.
- `session remove` deletes the session's memory bank. Its telemetry stays until retention removes it.
- `PanCode-Decision` commit trailers carry only decisions recorded since the previous commit.
- The managed git hook, run outside PanCode, runs the repository's own hook instead of warning and skipping it. It still warns when its PanCode environment is set but invalid.
- Compaction keeps one line for each decision, commit and file the session authored, and keeps separate findings apart.

### ACP and headless runs

- `available_commands_update` and `_pancode/commands/list` share one list, with MCP prompts, and it is sent again when prompts change.
- An operator command sent with attachments is refused with `-32602`.
- Opening a session reports `permissions`: which tool kinds ask and whether workspace writes run unasked.
- `_meta` `pancode/optIns` echoes each accepted opt-in, or the reason it was refused.
- A tool call's kind follows its action class and is updated before its permission request. `turn_failed` carries a safe reason when the turn failed before the model ran.
- `run --answers` matches a question's header and text. `run_end` lists `scriptedAnswers` with the matched rules, and unused rules are named there and on stderr.
- A run refused before the request is sent is no longer reported as `provider_error`.
- A refused call that a later read or extension tool recovers is not counted as unresolved.

### Hub

- The hub index is signed. PanCode ships the hub's root public key and the signing certificate, and refuses a remote index whose signature does not verify.
- KeepIndex joins the hub as a community plugin, pinned to its 1.3.0 release.
- PanCite is pinned to 0.4.0, and panwrite 1.2.0 replaces the wtfp rows. The literature pack names PanCite's MCP skills, prompts and resources.
- A skill the hub offers during a turn is installed only after the operator approves it. An unanswered or timed-out question never installs or declines a skill.
- `/skill` opens the hub on project scope when a folder's packs are all project scope.
- `hub install ./plugin --project` says when a missing workspace trust is the reason a requirement is inactive.
- A remote index that returns 404 says the bundled index is in use, unless a verified index is kept. A local-path install and a list that is scoped or uses `--from` skip the remote refresh.
- `hub list` shows the installed copy's version and says when the bundled copy is newer. Startup says so once when a loaded pack is behind.
- A project-scope install says that it waits for `/trust`.
- A failed install save rolls back.
- Removing a project's last pack also removes its empty install state, compiled handbook and generated `.gitignore`. `.pancode/.gitignore` no longer allowlists installed plugins and extensions.
- `extension:research` 0.1.8 reports each gate's exit code and test tally and does not count interrupted iterations against the limit. It marks kept results "noise not measured" when the A/A check is inconclusive, refuses a `--scope` that lies wholly inside protected paths, and deletes its unused branch when nothing was kept.
- `extension:campaign` 0.1.7 fails an entry that declares `not_done` or whose probe fails or finds no records. It reports which `--answers` rules matched and the question that ended an unscripted entry.
- `extension:arena` 0.1.1 tells voters to show the contenders' real diffs and gives the saved diff's path after the vote. `extension:music` 0.1.1 plays in PanCode's pane host.
- An armed skill is released when its package is removed, disabled or untrusted.

### Trust, extensions and MCP

- Trust and `pancode uninstall` are operator-only. `config trust`, `mcp trust` and `uninstall` are refused from a shell an agent started.
- The trust review includes package manifests, `mcp.json` and `SKILL.md`. It names files it left out because they are symlinked or over 64 KiB.
- An unchanged approved package stays trusted when another is installed, and a partly refused trust says which part failed. `/trust` also lists untrusted MCP servers.
- A retired extension's hooks fail closed until `/trust` and `/reload`. `ask_user` and `finish` still work.
- `/reload` says that tool schemas stay fixed until `/new` or `/restart`.
- `extensions list --json` has a `trust` field, and an extension's write roots are created when first needed.
- `/mcp trust` takes `--network`, `--allow <host:port>`, `--surface` and `--hash`. Trusting or untrusting a server refreshes the live gateway at once.
- `/reload` refreshes the catalogs of trusted MCP servers that were added or changed, for at most 10 seconds each, and reports problems. An MCP skill card names the skill and its digest.
- A plugin MCP server that another one shadows is a warning. The gateway says so when nested arguments arrive as null.
- `/trust` works after `/restart`.
- An extension's `test` and `validate` cards say that they run package code.
- Extension commands that read (such as `pancode arena show`) run inside an agent sandbox, where `.pancode/` is read-only. Commands that write still refuse.
- An invalid `.pancode/mcp.yaml` write is refused before its card.

### Safety and sandbox

- A project script counts as a check only when its name says so and nothing in its name writes: `fix`, `format`, `gen`, `update`, `write`, `record`, `snapshot`, `bless`, `accept`, `build`, `clean`, `seed` and `migrate`, with or without `auto` or `re`, are never checks. A `run_script` call with environment variables is judged as the command it runs.
- Mount points the bubblewrap sandbox creates for absent startup paths, and the placeholders it creates for absent git config files, are tracked per process, host and PID namespace, so a shared home on NFS or inside Apptainer never removes another launch's mount. A damaged record is moved aside and nothing is removed because of it.
- An egress approval card can no longer appear after its turn has ended. Closing a turn records its unanswered egress asks.
- Standalone `pancode hub` state verbs and `archive import` run outside the sandbox after one confirmation. A chained hub command stays in the sandbox.
- Git aliases set on the command line, through `GIT_CONFIG_*`, `--config-env` or a nested `sh -c` are inspected, and nesting deeper than three levels is blocked. At default autonomy an unknown git subcommand takes a snapshot first.
- A git command that changes the stash asks, and the safety judge cannot clear it.
- Cards say when a `pkill` or `killall` matches by pattern and when a sandbox escape starts a background or long-running process.
- The safety judge no longer reads script and `package.json` excerpts that information-flow rules bar.
- A worker's sandboxed `cd` outside the workspace no longer asks on its own.
- Egress cards show the tool and command, and one card lists all of a preset's origins. Each origin is admitted on its own, and answers last until the session ends or restarts.
- An egress refusal tells an operator's no from a timeout and from policy.
- On Linux, when `TMPDIR` names a writable directory other than `/tmp`, sandboxed main-session commands see it as `/tmp`. Protections on host paths under `/tmp` stay in place whenever the sandbox shows the host `/tmp`, and a stray host `/tmp/.git` leaves no mount point in your `TMPDIR`.
- `ALL_PROXY` in the sandbox is an HTTP proxy instead of SOCKS. bun's package cache, and every package cache in a read-only sandbox, go to writable scratch, and under bubblewrap workers and host verification get a private `~/.cache`.
- Task worktrees inside the repository are writable and share dependencies, and sibling worktrees are read-only.
- A nested `pancode` in a sandboxed agent shell keeps its state and cache under `TMPDIR`, and a child shell's `pancode` is the running build.
- Cancel ends a bash command's whole process tree on Linux, including detached children. A command that only leaves a detached wrapper behind no longer holds the turn.
- Secrets are masked in more shapes: `aws configure set` credentials, quoted CLI passwords, more provider keys, quoted `Authorization` headers and command substitutions. Shell references in a quoted header, and usage and timing figures, are no longer masked.
- Backticks and `$(...)` in a quoted heredoc fed on its own to `python`, `python3`, `node`, `cat` or `tee` no longer trip the safety floor.
- `git worktree remove` and `prune` work in the sandbox for linked worktrees in scratch, inside the workspace or with a deleted checkout.

### Settings, install and the desktop app

- An unknown settings key still stops startup, and the error now names the file and line and suggests the closest valid key. `pancode doctor --fix` renames a near miss in place and removes the rest. A rename in trusted project settings needs `/trust` again.
- `config import` shows the settings that loosen safety above the diff, so they are read before they are applied.
- `configure_pancode` shows the changes it made and offers to roll them back.
- The home-downgrade machinery is gone, including `PANCODE_ALLOW_OLDER`. Doctor and rollback describe a lower home version plainly.
- `install.ps1` works on Windows PowerShell 5.1.
- The desktop app repairs an invalid Windows launcher record after checking the shortcut's target, and resolves its background state folder through symlinks.
- A crafted SVG can no longer stall the desktop app's board view.
- An `@`-referenced image over 20 MB names the limit and its size.
- `config export` names the machine-bound keys it left out, in its header, output and JSON. The `config import` preview shows current values only for keys your settings file sets, so a default reads as an addition.
- `copilot-sdk` connections default to the `long_context` tier when the model lists it. `contextTier: default` opts out.
- Doctor never suggests removing another install.
- The usage tabs show recorded Copilot premium requests. A partial API equivalent names the unpriced models and their share.
- The workspace picker reloads layered settings for the folder you pick.
- The desktop app's lifecycle log records the idle-exit time and why it stopped.
- `pancode programs install` reports a tool root it cannot write as an install failure.
- `/model` and `/run --model` completion no longer suggests the retired `claude-sonnet-4-5` on a Claude Code or Claude Agent SDK connection that has no live or cached model list.

### Keyboard and terminals

- PanCode detects the terminal or multiplexer it runs in and adapts its shortcuts: a leader key where the host takes Alt, layout and macOS Option aliases, and hints on the quick-help card. `pancode doctor` reports the key host and includes a tmux extended-keys hint.
- `interface.keybindings` is in Settings and reloads live. The new keyboard and terminals guide covers each host.
- Alt+U shows notices in full. Startup warnings and `/trust` notices also go to the transcript.
- A prompt submitted during startup and rejected stays editable, with a notice.

### Tools and data

- The `context` tool is attached directly to the main agent, and the `data` tool is reached through the gateway; the guides say so.
- Parquet decimals inside structs, lists and maps keep their exact value. Reading `.xlsx` tables allocates less per cell.
- Rate-limit waits use the runtime that answered, so a stated retry time is read from the right place.
- The codewiki resolves Python absolute imports against `src/` and `from` imports of submodules.
- `/context init` writes config rules that name each file exactly, and the handbook header says which workers read it.
- The board records figures and datasets that tools name, without opening the dock first.
- `read` warns when a whole-file read takes more than 75% of the turn's remaining budget or half of the context window.
- `run_script` writes its logs without blocking PanCode, and a script that outpaces the disk is paused, so memory stays bounded. A failed log write stops the script and is reported as a failure, not a cancel.

### CI and release

- CI builds the npm package once and shards the tests across parallel runners behind the `ci (22)` and `ci (24)` checks. The browser smoke runs in three viewport slices, the GUI unit tests run on Node 24 only, and the slowest test files start first.

### Dependencies

- react-router 8.5.3, minimatch 11.0.10, `ws` 8.23.0 and `cross-spawn` 7.1.0, which close the advisories against the earlier versions.
- `@earendil-works/pi-agent-core` is gone: PanCode runs every agent on its own loop, and pi-ai and pi-tui stay at 1.7.0. Doctor's engine check and the desktop System page no longer read it, and the version report drops its pi-agent-core field.

## 0.9.5 - 2026-11-30

### Data tool and data analytics

- The `data` tool answers counts and totals on CSV, TSV, `.xlsx` and Parquet tables exactly, so they need no script. It streams the file, so a large table stays in bounded memory.
- `op: "stats"` profiles every column, or the ones `columns` names. A profile gives present values, empty cells, missing-value markers such as `NA`, `N/A`, `#N/A`, `NaN`, `null`, `None` and `-` counted apart, distinct values, the top 5 values, `min`, `max`, `mean`, `sum` and population `std` for numbers, and earliest and latest for dates. Past 100,000 distinct values in a column, or 4,000,000 across one call, the distinct count is an estimate, marked as one.
- `where` filters rows for `stats` and `select`. Its operators are `eq`, `ne`, `in`, `lt`, `lte`, `gt`, `gte`, `is_null`, `starts_with` and `contains`; a bare value means `eq`, and only `is_null` matches an empty cell. `starts_with` and `contains` test the cell text as written.
- `op: "stats"` with `aggregates` (`count`, `count:col`, `count_distinct:col`, `sum:col`, `mean:col`, `min:col`, `max:col`, where `col` may be a product `A*B`) and `group_by` returns one row per group, up to 100,000 groups, plus a `total` over every matching row so the groups reconcile. `order_by` sorts the groups (default `-count`), and a group whose sort value is null comes last. Without `group_by` it returns the `total` alone, so `aggregates: ["count"]` is an exact filtered count.
- A filtered `select` returns matching rows a page at a time. When it stops at its `limit`, `rowsMatched` is `null` and the result points to a `stats` count.
- Sums, means and standard deviations are exact decimals, Parquet `DECIMAL` columns included. Numbers compare and group by value, so `17850.0` equals `17850`, while `00123` stays text. In a column that also holds text, values group as text, so an id such as `15E02` is not read as 1500; `sum`, `mean` and the bounds `lt`, `lte`, `gt` and `gte` still read the numbers.
- ISO 8601 text is a date. A day/month column such as `12/1/2010` is a date only when some value settles which field is the day. Otherwise `stats` reports it ambiguous, and `where` or `min`/`max` on it is refused with both readings shown until you pass `date_format`, such as `"D/M/YYYY"` or one format per column.
- `.xlsx` workbooks are a new `data` format. `table` or `sheet` names the sheet, the first by default. `inspect` keeps Excel date serials as stored, while `stats` and `select` turn date cells into ISO dates and say so in `view.converted`. Elapsed-time formats such as `[h]:mm` read as durations ordered by length, error cells count as missing with a note, and empty rows are skipped anywhere in a sheet.
- On Parquet, `stats` now gives the table profile above instead of `argmin`, `argmax` and a row window. `TIME` columns read as times, nested columns are skipped with a note and refused when you name one, and `max_bytes` bounds a scan even inside one row group.
- With `header: "auto"`, a first row of only numbers is read as data, and the result says so.
- `plugin:data-analytics` 0.2.0 merges its skills into nine: `analysis-project`, `grain-check`, `pandas-descriptive`, `excel`, `charts`, `streamlit-app`, `tableau`, `modelling` and `customer-analytics`. `analysis-project` checks a project folder read-only with `check_workspace.py`, `charts` draws Plotly charts with `plotly_chart.py`, `streamlit-app` tests a dashboard headless with `verify_app.py`, and `tableau` reads GBP exports.
- The pack has four agents: `data-analyst`, `dashboard-builder`, `dashboard-reviewer` and `data-quality`. Its skills and agents look at data with the `data` tool before writing Python, and the pack declares the `pypi` egress preset.

### Onboarding, models and workers

- First-run setup finds installed vendor CLIs that are already signed in: `copilot`, `claude`, `codex` and Antigravity's `agy`. It only reads what is on disk, never starts a sign-in, never runs `agy`, and honours `PANCODE_INTEROP_HOME`.
- A found `copilot` or `claude` login is offered even before its SDK component is installed. One confirmation, `Install and connect` or `Not now`, installs `copilot-sdk` or `claude-sdk` and connects. A found `codex` becomes a `codex-cli` worker connection. A found `agy` is offered only as the ACP delegation peer `antigravity` in `integrations.externalAgents.entries`, never as a chat or fleet route.
- In the desktop app's setup wizard, GitHub Copilot sign-in names `copilot login` (or `gh auth login`) and offers `Check again` without cancelling setup.
- After you add a Claude, Codex or Copilot subscription connection (`anthropic-max`, `claude-sdk`, `claude-code`, `openai-codex`, `codex-cli`, `copilot-sdk`), setup proposes a model for each of seven roles: Panos chat, critical verdicts, harness mechanics, proactive memory, portable compaction, workers and architect. It prefers the models the CLI or SDK reports, falls back inside the same model family, and offers another connected subscription only as an optional suggestion.
- The role proposal is one settings diff, previewed through `configure_pancode` in the terminal and the desktop app. `Apply role assignments` saves it in one batch to `chat`, `fleet.default`, `fleet.profiles`, `fleet.agentProfiles`, `context.memory` and `context.compaction.model`, and sets `context.compaction.provider: off` when it was `native`. `Skip for now` keeps the saved default model only.
- A first run offers a checklist of skills, agents and other resources found in other coding agents' folders, to import into your user scope. Adopted skills and agents stay text-only, and the source folders are never changed.
- After setup in your home directory or a system folder, PanCode offers a project folder it found under your home, a path you type, a new folder, the current folder anyway, or exit.
- New bundled `skill:pancode-tour` gives a read-only, hands-on tour of your workspace. Ask `Take a 2-minute tour with Panos`; the first-boot TUI welcome dashboard and the desktop app's Home page and chat starters suggest it. It replaces the separate demo guidance in attended prompts.
- Post-turn tips (`interface.demo`) now also appear in attended ACP and desktop app sessions as `session_info_update` notices, without the TUI-only key tips. YOLO tips follow `safety.yoloConfinement` and mention the `configure_pancode` approval card.
- `claude-code` and `codex-cli` connections in user settings take write-capable worker tasks by default. Set `trustedUnmediated: false` on the connection to opt out. `opencode-cli`, `pi-cli` and other unmediated runtimes still need `trustedUnmediated: true`, and a connection declared in project settings never gets this trust.
- `pancode connections`, `pancode configure` and `pancode doctor` show whether each unmediated CLI connection's write workers are trusted.
- Antigravity's user folder is `~/.gemini/antigravity-cli`, or `ANTIGRAVITY_HOME`. `pancode interop adopt` and `pancode configure --section workspace` find resources on disk even when the host's CLI is not installed, and started from home they no longer list user items again as project items. `pancode interop adopt --help` lists the `hook` and `instructions` kinds.

### Settings and cost limits

- `pancode config export [--name <name>] [--description <text>] [--out <file>] [--json]` writes your portable user settings as YAML. It never exports connections, credentials, paths, proxies, nodes, trust grants or acceptance records.
- `pancode config import <file-or-preset> [--json]` reads an exported file or one of three bundled presets, `minimal`, `everyday` and `fleet`, from `hub/settings/`. It validates the file, shows a diff against your user settings, and writes `settings.yaml` only after you approve. It has no `--yes`, and without an attended terminal it writes nothing, at `default` and `yolo` alike.
- `configure_pancode` takes a batch of up to 25 changes, `changes: [{path, value}, ...]`, approved on one card and saved together. `action: "rollback"` restores a change logged in `<state>/settings-changes.jsonl` after you approve; `changeId` picks one, else the latest. `safety.judge.connection`, `safety.judge.model` and `context.compaction.*` are now eligible paths.
- `safety.limits.sessionCostUsd` and `context.memory.sideShare` now apply only to pay-per-token routes. Subscription routes (`anthropic-max`, `claude-code`, `claude-sdk`, `openai-codex`, `codex-cli`, `copilot-sdk`, or a connection bound to an OAuth or recurring-fee funding pool) and local or free routes have no spend ceiling. That holds for compaction overrides, zero-rate connections and queued runs too.
- On a subscription route, a rate-limit or quota window is waited out and retried, honouring the reset time the provider gives. Content filters and disk or storage quota errors still fail at once.
- `chat.cacheKeepalive` now defaults to `false`.
- `fleet.default.node` is removed; placement never read it. A `settings.yaml` that still sets it fails validation as an unknown key until you delete the key. Use `fleet.defaultNode` or `fleet.profiles.<name>.node`.
- The connection and model pickers in `pancode configure` save the entry you chose. A list that hid some models could save a different one.

### Safety

- Settings confirmations ask the operator at `default` and at `yolo`, unconfined yolo included: `configure_pancode` apply and rollback, `fleet-routing-settings`, `project-settings-confirm`, `hub-confirm` and MCP skill approval. Unanswered, they are denied, and a dispatched worker is always denied.
- `project-settings-confirm` covers `.pancode/settings.yaml`, `settings.local.yaml`, `mcp.yaml`, `hooks.yaml` and `hooks.local.yaml`.
- Settings cards, and every card at `yolo`, never wait forever. With `safety.unattendedAfterMs: 0` they wait the 300-second default and are then denied. After any card goes unanswered, later cards wait at most 30 seconds until you press a key or answer one.
- Writes to the user `mcp.yaml`, `hooks.yaml` and `PANCODE.md` in `<configDir>` are blocked like writes to `settings.yaml` and workspace trust records.
- The model's shell calls are blocked from more PanCode commands: `pancode interop adopt --yes` or `-y` without `--dry-run`, `pancode fleet nodes add|remove|setup|install|programs` and `test --record`, `pancode verifiers` changes with `--yes` or `-y`, `pancode doctor --fix`, `pancode programs install|remove|reset-profile`, `pancode upgrade` without `--dry-run`, and `pancode semantic qualify` and `inbox add|remove`.
- The `settings-authority` rule also catches these commands after leading global flags or a moved `--scope` flag, and relocating `PANCODE_*` variables no longer exempts a project-scoped change.
- `pancode run --answers <file>` stays headless. `configure_pancode` only previews, `restart_session` is not offered, and each permission ask is denied.

### Install and uninstall

- Interactive `install.sh` and `install.ps1` runs now put PanCode on `PATH` by default. `install.sh` appends a line marked `# added by pancode install.sh` to your shell startup file; `install.ps1` adds the bin folder to the user `PATH` and the current PowerShell session. Pass `--no-modify-path` (`-NoModifyPath`) or `PANCODE_MODIFY_PATH=0` to skip it.
- Non-interactive installs (CI, background updates, no terminal) leave `PATH` alone unless you pass `--modify-path` (`-ModifyPath`) or `PANCODE_MODIFY_PATH=1`. `install.ps1` no longer accepts `-AddToPath`. A `PATH` entry with a trailing slash now counts as present.
- On an interactive desktop session, both installers set up the desktop app's background service and launcher. `--gui` (`-Gui`) or `PANCODE_INSTALL_GUI=1` sets it up without a desktop session, and `--no-gui` (`-NoGui`) or `PANCODE_INSTALL_GUI=0` skips it.
- Both installers then ask `How would you like to start PanCode?` with `1) Graphical app (default)`, `2) Terminal` and `3) Later`. `--yes`/`-y` (`-Yes`) or `--no-gui` (`-NoGui`) skips the question.
- The installers never pass `--handover`. An app another installation runs is left alone, and the installer names `gui background install --handover`. An existing service counts as ready only when its `server.json` points into this install's `versions/`, and under WSL the Windows Start Menu is named only when its shortcut was made.
- `pancode uninstall` removes the `PATH` block whether it names the bin folder directly or through a symlink, edits a symlinked startup file once, and checks both `~/.config/fish/config.fish` and `$XDG_CONFIG_HOME/fish/config.fish`. It removes the Windows user `PATH` entry with or without a trailing slash. It keeps `PATH` as it is while another program uses the bin folder or after a removal failed.
- `pancode upgrade --rollback` to an older version no longer records an accepted downgrade in `home.json`. The older version asks before opening a home the newer one used, and headless runs and ACP need `PANCODE_ALLOW_OLDER=1`.
- An install no longer removes the `pankit` launcher a 0.9.1 install left.

### Desktop app

- On macOS, `pancode gui background install` and `pancode gui launcher install` create `~/Applications/PanCode.app`, or `<prefix>/PanCode.app` with `--prefix`. Its `Contents/MacOS/PanCode` opens PanCode through the stable launcher, and PanCode tracks `Contents/Info.plist`, `Contents/Resources/PanCode.icns` and that file by SHA-256 in `<state>/gui/background/macos-app.json`. The LaunchAgent names the app, `dev.pancode.PanCode`, in `AssociatedBundleIdentifiers`.
- On macOS, `pancode gui` and `pancode gui background open` open a window without browser chrome in Google Chrome, Microsoft Edge or Chromium from `/Applications` or `~/Applications`, and fall back to the default browser.
- On native Windows, `pancode gui background install` adds a Start Menu `PanCode.lnk` with its icon under `%LOCALAPPDATA%\pancode\gui\`.
- `pancode gui background install` checks for a clashing launcher before it changes the service. `restart` waits until the Windows logon task or the macOS LaunchAgent has stopped before it starts again.
- On native Windows, `pancode upgrade` now moves the background logon task to the new version. Before, the task kept its old command line and `pancode gui background status` refused it as another program's service.
- On native Windows, stopping, restarting or uninstalling the background app also ends the app's own processes. Before, one could outlive the stopped logon task and keep the installation's `node.exe` locked, so `pancode uninstall` left files behind.
- `pancode uninstall` and `pancode reset --state` or `--all` remove the background service and its launcher on Linux, macOS and Windows. On macOS, `reset --state` removes an owned `~/Applications/PanCode.app` and stops if the app is foreign or modified.
- Version pruning, `pancode uninstall --inactive` and a new `GUI orphan` warning in `pancode doctor` check desktop files on all three platforms: `<state>/gui/background/*.{json,service,plist}`, Linux systemd units and `.desktop` entries, macOS `~/Library/LaunchAgents/dev.pancode.gui.*.plist` and `~/Applications/PanCode.app/Contents/MacOS/PanCode`, and Windows `PanCode.lnk` and `%LOCALAPPDATA%\pancode\gui`.

### Hub, egress and skills

- Clean installs no longer install specialist packs, and `hub/defaults.yaml` is empty. `extension:music`, `extension:arena`, `extension:research` and `extension:campaign` stay bundled and install through `/hub` or `pancode hub install`.
- Packs an earlier release installed by default stay installed, and `pancode upgrade --post-install` no longer installs or updates them.
- In an attended session where `pancode_hub` is reachable, the prompt's `# Catalogs` lists bundled packs you have not installed. Panos proposes one only when a task clearly benefits and never installs on its own.
- A plugin or skill manifest can ask for built-in egress presets (`npm`, `pypi`, `github`, `crates`, `go`) in `extensions["dev.pancode"].egressPresets`, and `pancode hub inspect` shows them.
- A user-scope `install`, `update`, `enable`, `disable` or `remove` shows the presets it would add or remove with their exact origins, and changes `safety.egress.main.presets` only when you approve: `[y/N]` in the CLI, `Enter` or `k` in the TUI review. Unattended runs, `hub update --all` and project-scope packs never change user settings, and workers' egress is never touched.
- Disabling or removing a pack removes a preset it added only when no other enabled user pack declares it and you had not set it yourself.
- A refused shell connection to a host in a built-in preset names that preset, any installed pack that declares it, and where to grant it: `Settings -> Safety -> Sandbox`, `pancode configure --settings` or user `settings.yaml`.
- Skill offers match more of what you type. Words of 5 or more letters match across English endings and one-letter typos, a typo-only match ranks below an exact one, and skills are filtered for relevance before the top 5 are picked.
- The skill reminder now reads `[Skills] Matching workflows for this task. Respect tool and task restrictions.` Catalog purposes run to 140 characters, up from 80, and the prompt asks the model to load a matching skill before it starts the task.

### ACP

- `pancode acp` answers the first session request (`session/new`, `session/load`, `session/resume` or `session/list`) before it loads the dispatch engine, so a client connects sooner. Later requests wait in order until the engine is ready.
- A `session/cancel` during that wait cancels the held prompt with `{stopReason: "cancelled"}`, and closing the transport ends the startup cleanly. If the engine fails to load, requests fail with `dispatch_engine_failed` or `incomplete_installation`.

## 0.9.4 - 2026-11-30

### Notebooks and Python

- `edit` changes Jupyter notebooks cell by cell. On an `.ipynb` file its `oldText` matches cell sources, and a new `cells` argument replaces, inserts or deletes cells by number or cell id; one of `edits` and `cells` is required. The result is valid nbformat 4: new cells get ids, a changed code cell loses its outputs and execution count, and the file keeps its other bytes, indentation, BOM and line endings. `read` headings name each cell's id.
- The approval card, the live diff, the safety judge and hooks see notebook edits as cell changes. A Claude Code hook receives `NotebookEdit` for a cell operation, and a Codex hook sees the cell sources as added lines of its patch.
- A turn that runs every file it changed after its last edit, and gets exit 0 from each run, counts those runs as its check. A here-document fed to a program such as `python - <<PY` is read as that program's input, so a file its body only mentions does not count as run; one fed to a shell (`bash <<EOF`) is still read as commands. Running a notebook with `jupyter nbconvert --execute`, `jupyter execute` or `papermill`, also through `python -m` or `uv run`, runs the notebooks it names. A partial run still names the files that ran and leaves the change unverified.
- In a Python project, the main session's workspace facts and a worker's `# Workspace` message name how to run Python there: `uv run` for a uv project (`pyproject.toml` and `uv.lock`), else the project's `.venv` interpreter, found in the working directory or its project root. The model no longer starts with a bare `python3` that lacks the project's packages.
- An `edit` whose `oldText` holds the heading `read` shows above a notebook cell is refused with the `cells` call that would do it, `read` says cell numbers count from 1 and the id is the safer handle, and the result names every cell the edit touched.
- A finished notebook edit in the TUI shows its diff, not the raw `cells` argument; a failed one still shows the arguments.
- `code_nav` `outline`, `deps` and `dependents` on a notebook point to `read`, since the code map does not index notebooks.
- `run_script` with `python` or `python3` runs the workspace's `.venv` interpreter before the one on `PATH`, so a uv or venv project's packages import without `uv run`.
- The `data` tool classifies a column value as a date only when it is a real calendar date, so `2024-02-30` reads as text, and checks the time and offset of a timestamp the same way.
- The `data` tool reads CSV and JSON files in steps that hand control back between them, so reading a large file no longer holds up the terminal.
- Inside the main-session sandbox, Jupyter, IPython and matplotlib get their own directories in the sandbox cache (`JUPYTER_CONFIG_DIR`, `IPYTHONDIR`, `MPLCONFIGDIR`), so a contained `jupyter nbconvert --execute` no longer exits 1 trying to create `~/.jupyter`, and matplotlib keeps its font cache between runs.

### Sessions and the CLI

- `/export --prompts [path]` and `pancode session prompts [<session>] [--out <path>] [--all-projects] [--json]` write only your prompts as Markdown, numbered P1, P2 and on across sessions, each with its local time, the model that answered and the files its turn changed. Without a session, `pancode session prompts` takes every session of this directory, oldest first. The default file is `.pancode/exports/<session>-<date>-prompts.md`, or `prompts-<date>.md` for several sessions.
- Outside a Git repository, a session started in a subfolder of a folder that holds `.pancode/` or `PANCODE.md` uses that folder's settings, safety policy, plugins and handbooks. The walk stops below the home directory, stays inside the user profile on Windows, and on Linux and macOS passes over a marked folder another user owns or can write. `pancode doctor --verbose` shows a `project root` row and the TUI launchpad a `project` line when the root is not the working directory.
- The project trust card says `This project has its own PanCode configuration.`, so a configured folder outside Git is no longer called a repository.
- The notice for untrusted project plugins names `/trust` in a session as well as `pancode config trust plugins` in a shell.
- `chat.replyLanguage` sets the language of the main session's prose replies as a BCP 47 tag such as `de`, `en` or `pt-BR`. The attended and headless prompts name it, such as `German (de)`, and keep code, commands, file names, column names, identifiers and quoted output as written. A change applies from the next turn of the same session; unset, the reply follows the language you write in. Workers are not told. It is Reply language in `/settings` under Chat and display.
- `pancode gui --token-stdin` exits on SIGTERM instead of staying alive on its open stdin.
- `verify` in a workspace with no declared or derived check shows `no checks declared` in the TUI and `No checks declared` in the desktop app, instead of a failure.
- While `fleet.permissions.mode` is `deny`, the TUI footer's tips and Capabilities list stop suggesting `/run`, `/loop` and `/tasks`.
- A `/rewind` preview or restore that fails no longer leaves rewind stuck on its preview.
- Code highlighting in the desktop app tries a grammar again after it failed to load, instead of leaving code plain until the page reloads.

### Install and upgrade

- An install, `pancode upgrade` and `pancode upgrade --post-install` restore the `copilot-sdk` and `claude-sdk` components that configured connections use, also when PanCode is already current. A download that fails, or a `PANCODE_CLAUDE_SDK_DIR` prefix that lacks the SDK, warns with the command to run and leaves the install in place. `--include-claude-sdk` still provisions the Claude Agent SDK before any connection uses it.
- A bare `pancode` whose chat route needs a component that is missing or broken exits 2 with the connection, the component and `pancode programs install <component>`, keeps the saved route and uses no other connection. A start without a terminal prints the same sentence on stderr. The `chat` and `connection <id>` rows of `pancode doctor` report it, and the installer's next steps name every configured connection whose component is missing.
- `pancode doctor`, `doctor --json` and `pancode auth status` report a broken `copilot-sdk` component with the reinstall command instead of exiting 1 on it.
- `pancode programs install` replaces a broken `browser`, `copilot-sdk` or `claude-sdk` component in your own component folder instead of failing on it.

### Security

- Through the desktop app's machine switcher, `/api/auth/launch-ticket` is refused with 404 like the other credential routes, so a window can no longer mint a launch ticket on another machine through this machine's node proxy.
- The desktop app's file previews, board pictures and launcher files, the TUI's tool screenshots, browser screenshots and board fact files are opened without following a symbolic link or waiting on a FIFO, and are read only up to their size limit. `vision` and `@file` references check that the file they opened is a regular file within its limit, so a file swapped for a FIFO cannot hang them.
- `read` on a zip or tar archive replaces terminal control bytes in entry names and checks a zip's central directory against the file's bounds.
- An image whose WebP or TIFF metadata is malformed no longer hangs the image reader.

### Models and providers

- A provider's daily, monthly or credit limit stops the turn at once. OpenRouter's `free-models-per-day`, a Gemini free-tier daily quota, `insufficient_quota`, exhausted credits and similar answers are no longer retried and never switch to another connection, in a session, `pancode run` or a dispatched worker. PanCode says the route's quota is used up, when it resets if the provider says so, and that you can keep working locally or pick another route with `/model`. A per-minute rate limit is still retried.
- An OpenRouter error relayed from the provider behind it shows that provider's name and message, redacted and clipped, instead of OpenRouter's generic `Provider returned error`.

### Data analytics packs

- New first-party pack `plugin:data-analytics` for tabular data analysis in Python, English only and without a dataset: thirteen skills (starting an analysis project, grain checks, descriptive pandas, honest charts, Tableau reconciliation and calculations, machine-learning baselines, customer clustering, a rerunnable project notebook, time-series forecasts, cohort retention, Pareto and RFM, and choosing between SQL, a workbook and pandas) with tested helper scripts, the DuckDB and Excel MCP servers started through `uvx`, the agents `data-analyst`, `chart-reviewer` and `data-quality` (the last two read-only). Its `analysis-project` skill copies a pinned uv project (pandas, scikit-learn, statsmodels, matplotlib, openpyxl and Jupyter), a `PANCODE.md` with the working rule and an empty `data/` into a folder you name, running `uv sync` only when you say so.
- `grain_report.py` writes a dataset fact for the board (rows, columns with types and null counts, the grain it tested and its duplicate keys), and the `ml-baseline` skill ends an evaluation by writing an experiment fact (model, target, features, split, metric, baseline and leakage notes). `read_tableau_export.py` takes a repeatable `--total-label` for grand-total rows a workbook renamed.

### The board

- A board dock beside the session shows analysis views. `Alt+K` or `/board` shows or parks it, two quick taps or `/board close` close it, `/board <view>` opens it on one view, and `interface.panes.layout: board` opens it at boot. It shares the right-hand column with the workers dock, so `Alt+W` and `Alt+K` swap them. In the pane, `Tab` cycles views, `1` to `9` jump, `Enter` opens a row one level down and `Left` goes back, `r` runs the view again and `q` parks it. The shown view runs again after a turn that may have changed files. `interface.panes.board.ratio` sets its share of the width.
- The board has three views: Data lists the datasets the session touched with their shape and grain and opens to their columns, Chart shows the newest figure and lists the others, and Experiment lists the project's model runs against their baselines, marking the best per target and metric among runs without leakage flags and failing a run that does not beat its baseline or carries leakage flags.
- `/board <view>` also takes a view's title, in any case.
- A table row in a board view can open one level down, as a status row can.
- The board's core views refresh as soon as PanCode has stored a turn's facts, so they show the turn that just ended. A dataset a script builds from quoted parts, such as `ROOT / "data" / "orders.csv"`, counts as touched, and so does a workbook or data file an MCP call names through its server's declared path arguments, such as the Excel server's `read_range`.
- The board pane draws image sections as pictures: Kitty graphics where the terminal around it draws them, half-block cells otherwise, with the path as the caption.
- The desktop app shows the board as the Board drill-in of a task: the same views as tabs, rows that open, tables, pictures with a full-size view, and the first 50 rows of a dataset under its Data entry. The figures a turn produced appear under its answer. Views refresh when the session's board facts change or after a turn that may have changed files.
- `/views board` lists every board view, previews it with the same layout, and lists each row that opens below the opened view, so every level stays reachable without panes.
- Once a session's board has opened, PanCode records the figures a turn produced (an image and the script that made it, or a notebook's image output by cell), the datasets it read, wrote or queried, with rows, columns, types and null counts for CSV, TSV and `.xlsx` files (the first sheet; date cells stay Excel serial numbers), and the last DuckDB query, in `board-facts.json` beside the transcript. It records names and counts, never cell values, and a fork copies it; figures a dispatched worker wrote count too. Analysis scripts add dataset and experiment facts as `pancode.board.fact/v1` files in the folder `PANCODE_BOARD_FACTS` names, which PanCode sets for the commands its main session runs, keeps per project in its state directory and leaves writable in the main session's sandbox.

### Editor terminals and VS Code

- A bare `pancode` in the integrated terminal of VS Code and its family, JetBrains IDEs or Zed runs the plain terminal interface with no pane host. `/views` keeps the board's views reachable, the pane keys and commands say why panes are off, and `interface.panes.inEditorTerminal: true` opens the pane host there from the next start. `pancode doctor` names the editor in its `panes mode` row.
- In VS Code's terminal with `terminal.integrated.enableImages` on and the WebGL renderer, PanCode draws images in tool results and `/views` previews. With images off, an image-bearing card shows one line naming the setting.
- In a VS Code family terminal, `o` in `/views` opens the selected artifact's file in the running editor window (`code`, `code-insiders`, `cursor`, `windsurf` or `codium` with `--reuse-window`), and only on that key press. With neither `VISUAL` nor `EDITOR` set, external edits such as `Alt+G` use that editor's command with `--wait --reuse-window` before `nano` or `vi`.

### Workers

- A custom agent whose optional tools name ones a worker never has, such as `vision`, `ask_user` or `dispatch`, starts as a worker; those tools leave its envelope instead of failing its tool-surface check.
- Under bubblewrap a worker's tool caches (`XDG_CACHE_HOME`, `UV_CACHE_DIR`, `PIP_CACHE_DIR`, `npm_config_cache`, `MPLCONFIGDIR`, `JUPYTER_CONFIG_DIR`, `IPYTHONDIR`) point into its private `/tmp`, so `uv run python`, Jupyter and matplotlib work inside a worker sandbox instead of failing on the read-only `~/.cache`.

### Skills, hub and MCP

- Skill triggers and marketplace offers match regardless of accents and of a word-final sigma, so `résumé` and `resume` match the same trigger.
- `pancode hub install` installs every pack the named pack requires (`extensions["dev.pancode"].requires`) first, in the same scope, after the same pin and digest checks, and name the pack that required each (`; required by plugin:x`, and Required by in the TUI review and the desktop app's plan). A requirement no index holds, a cycle or a pin mismatch refuses the whole install before anything is written. The install record keeps `requiredBy`, and the project trust card and `pancode config trust plugins` show it. `--with-requirements` and the desktop app's re-plan button are gone. `pnpm hub:check` refuses a requirement the index does not hold, and the site catalog shows a pack's requirements.
- `pancode hub components` and `hub list` queries typed without accents or in capitals match accented triggers.
- A catalog install records its catalog reference, not the directory it resolved to, so a project's plugin state holds no path of the machine that installed it.
- `${WORKSPACE_ROOT}`, the session's project root, expands in a plugin `mcp.json` server's `args`, `env` values and `cwd`, beside `${PLUGIN_ROOT}` and `${PLUGIN_DATA}`. The marketplace `.mcp.json` writes it as `.`.
- New first-party pack `plugin:ts-simplify`: the `ts-simplify` skill for behavior-preserving TypeScript and JavaScript simplification (dead code, single-use abstractions, duplicate helpers and needless indirection go; features, exact types and speed stay) and the `ts-simplifier` worker agent, which applies it one checked step at a time and reports the candidates it declined.
- `pnpm hub:pin` refuses a pack that holds a directory with no file under it, because Git does not carry it and a clean clone would not match the pin.

### Windows

- Commands run by `bash`, `run_script` and other tool launches get `PYTHONUTF8=1` unless `PYTHONUTF8` or `PYTHONIOENCODING` is set, so Python prints non-ASCII text instead of failing on the ANSI code page.
- Program lookup honors `PATHEXT` and skips the Microsoft Store `python*.exe` redirects under `WindowsApps`; other App Execution Aliases there, such as `winget.exe`, still resolve. `run_script` and `pancode doctor` resolve `python3` to `python.exe` or the Python Launcher (`py -3`) when no real `python3` is on `PATH`.
- The external editor opens a file whose path holds spaces whole, without Node's shell-argument deprecation warning, so `Alt+G` and Edit settings file work on Windows paths such as `C:\Users\First Last\...`.
- The installer's next step reads `cd <your project>; pancode`, which Windows PowerShell 5.1 accepts.
- A cold launch whose first pane-host ping timed out while plugins and skills were still loading, as happens on NTFS, pings once more before running without panes.
- The desktop launcher's icon file is named after its content hash, so the Start Menu and Explorer show a new icon after an update; a reinstall deletes the old file.
- `install.ps1` no longer ends the console host of the shell that ran it, which made the next command in that window fail after `irm https://pancode.dev/install.ps1 | iex`.

## 0.9.3 - 2026-11-29

PanCode 0.9.3 fixes a Linux sandbox failure in 0.9.2, makes `pancode doctor --fix` say what it repaired, and moves the signed hub index to pancode.dev. A stable release now also moves the npm `beta` tag.

### Sandbox and safety

- On Linux, a sandboxed command no longer fails with `Can't remount readonly` when a path PanCode hides from it is deleted between the secret scan and the launch. A hidden path that no longer exists has nothing left to hide, so the launch skips it; a path that still exists is hidden exactly as before.
- The secret scan reads shallow directories before deep ones and skips directories that are already masked, so one large tree under `/tmp` no longer uses up its budget.
- `pancode doctor` reports a secret-scan limit reached only inside a scratch root (`/tmp`, `/var/tmp`, `safety.scratchRoots`) as information instead of a warning. A limit reached in the workspace, or the mask limit, still warns.

### Headless runs and the CLI

- `pancode doctor --fix` marks each row it repaired and ends with one line: how many rows it repaired, or that it changed nothing and which local state it can repair. The rows it cannot repair keep the command that fixes each one. `--json` findings carry `repaired: true`.

### Prompts and MCP

- Inside a double-quoted prompt-template argument, `\\` now reads as one backslash, as `\"` already read as a quote. Single-quoted arguments keep backslashes as written, so `'\\server\share'` stays a UNC path, and `"C:\dir\file"` keeps its backslashes.
- An MCP argument completion that ends in a backslash or holds a quote is quoted so it arrives as one value; before, a trailing backslash could split it into extra named arguments.
- A remote MCP server's cached catalog is tied to the identity and save time of its stored header credentials, never to their values; the cache misses once after the upgrade.

### Context

- Project metadata read from a README strips nested HTML comments and markup completely before it enters the prompt.
- The stub that replaces an evicted tool result escapes backslashes as well as quotes in its preview, so a preview ending in a backslash no longer runs past its quoted field.

### Hub, extensions and the store

- The `hpc` plugin 0.5.1 parses `darshan-parser --version` output in linear time; a malformed version line could stall 0.5.0.
- `integrations.hub.index` defaults to `https://pancode.dev/hub-index/`, and the GitHub release URL is gone. No signed index is published there until hub signing is turned on.

### Releases

- A stable release moves npm's `beta` dist-tag to the same version as `latest`, so `npm install -g @panstudio/pancode@beta` installs the newest release of either kind.
- Releases are published by PanCode's GitHub App, the same identity that signs PanCode's commit attribution.

## 0.9.2 - 2026-11-29

PanCode 0.9.2 changes what a model endpoint is called, turns fleet work into one shared record, and moves four commands out of the core into first-party packs. A configured endpoint is now a connection on every surface. Workers talk to each other, plans can be edited while they run, and the main agent can start a playbook. MCP servers can be remote and ask you for input. On Linux, sandboxed commands reach the network only through PanCode. PanKit is removed. Nothing reads the 0.9.1 spellings, so read Upgrading from 0.9.1 before your first run.

### Highlights

- **Connections.** PanCode calls a configured model endpoint a connection everywhere: `connections:` and `chat.connection` in `settings.yaml`, `pancode connections` and `--connection` on the command line, every `--json` output and headless result, playbooks, ACP and the desktop app.
- **Collectives.** Every dependency plan, batch, detached batch, compete, council, review gate and playbook run is now a collective in the session's agent ledger. A collective records the task graph, which agent held each seat and on which model, how every attempt ended, the verdicts, the directives and the workers' board. `/fleet collectives` (or `c` in Fleet Runs) shows them in the terminal. `pancode fleet view <ledgerId> --collective` prints or follows them from any shell. The desktop app's Fleet page and Agents graph list them read only, and ACP clients read them through `_pancode/collectives/*`.
- **Workers that talk, plans that change while they run.** A worker sends a message to another seat or to `main` with the `ledger` tool. The recipient gets it at its next turn boundary as a `<peer-data>` block labelled as peer data, and a message never starts a turn. Workers can propose new tasks, and the main agent admits or refuses each one. While a dependency plan or detached batch runs, the main agent can add tasks with `dispatch(collective=...)` and revise, rewire or cancel tasks with `steer`. Edits never widen a started task's sandbox, and edits that add writing work ask for your approval.
- **Playbooks the model can start.** `dispatch(playbook={name, vars})` starts a playbook behind the same fleet run card `/fleet run` shows, with each step's connection and model on it. One launcher per session serves the terminal, the main agent and ACP, so every surface sees every run. The builtin library grows from 4 to 16 playbooks, including `tdd`, whose first step must hand on a test PanCode itself saw fail, and `debug-fix`.
- **Remote MCP servers, and MCP beyond tools.** An MCP server can be a `url`, reached over Streamable HTTP, with header credentials or an OAuth 2.1 sign-in (`pancode mcp add <id> --url <url>`, `pancode mcp login <id>`). A trusted server's resources (`@<id>:<uri>`), prompts (`/<id>:<prompt>`), questions (MCP elicitation, in the terminal and the desktop app), events (`mcp_event` jobs) and skills reach you. `/reload mcp` swaps changed servers in a running session.
- **Shell network goes through PanCode (Linux).** A sandboxed command reaches the network only through a per-launch egress proxy. Hosts you list are reached without asking, and any other host asks you once for the session. Workers get no network unless `safety.egress.workers` grants it. `safety.homeReads.main: listed` hides your home from sandboxed commands, and `safety.workerIsolation: process` runs a local native worker in bubblewrap with no network and no provider credential.
- **Commands as packs.** `pancode campaign`, `pancode research`, `pancode arena` and the music pane now ship as the first-party packs `extension:campaign`, `extension:research`, `extension:arena` and `extension:music`. Installers give them once, and you update or remove them like any other pack. Any installed extension can now declare its own `pancode <verb>`, and extension API 2 gains host services for headless runs, worktrees, checks, claims, pinned programs, a dock pane and global keys.
- **One store across hosts.** The store can live in a folder several hosts mount (`store.backend: shared`, Linux) or in an S3-compatible bucket (`store.backend: s3`, key saved with `pancode store login`). Every change goes through one change log guarded by leases.

### Upgrading from 0.9.1

PanCode reads no 0.9.1 spelling and converts nothing. Before your first run:

- **Rename `targets` to `connections` in settings.** Rename `targets:` to `connections:` and every route key that named one to `connection`: `chat.connection`, `chat.steering.triage.connection`, `fleet.default.connection`, `fleet.profiles.<name>.connection`, each roster member's `connection`, `context.memory.connection`, `context.semantic.connection`, `systemOne.engines.<name>.connection`, `safety.judge.connection` and `safety.review.connection`. Also rename `safety.liveCheckTargets` to `safety.liveCheckConnections`. Until you do, `settings.yaml` (user or project) fails validation with `targets: unknown key`. A lab setup file for `pancode configure --import` lists `connections:` too. Then run `pancode doctor`. If `pancode upgrade` stopped at its post-install step on these settings, run `pancode upgrade --post-install` again so the default packs install.
- **Rename the other settings keys.** `integrations.runtimePlugins` is `integrations.providerPackages`, `turnControl.workflows` is `turnControl.hooks`, and `integrations.projectResources.trustProjectImports` is `integrations.hub.trustProjectImports`. PanCode's own timeouts are in milliseconds: `safety.unattendedAfterMs` (was `unattendedAfterSeconds`), `safety.limits.workerResponseTimeoutMs` (was `workerResponseSeconds`) and `safety.limits.bashIdleTimeoutMs` (was `bashIdleSeconds`); convert the values. `safety.sandboxNetwork` and `integrations.music` are removed.
- **Rename information-flow rules.** In `.pancode/safety.yaml`, `informationFlow.targets` is `informationFlow.connections`, and a `target:<id>` recipient is `connection:<id>`. A file you approved under 0.9.1 with the old key, and the information-flow snapshot 0.9.1 approved with it, fail closed: PanCode refuses the request to the model and every tool the information-flow policy governs, and the reason names the file and says to edit it, re-approve with `pancode config trust safety`, and restart. Rename both, approve the new file, and start a new session.
- **Approve your projects again.** Workspace trust records are read and written as version 2 only, so most projects you trusted under 0.9.1 report their settings, safety, hooks, extensions, plugins or handbook as untrusted until you approve them again with `pancode config trust <surface>`.
- **Run `pancode doctor --fix` before dispatching to SSH nodes.** This build reads only fleet-preflight records it wrote itself and discards the rest. Until `pancode doctor --fix` checks each node again, dispatch to an SSH node is refused with `node '<id>' has not passed the fleet preflight`.
- **Reinstall extensions that had a model assigned.** A 0.9.1 install record that holds a model assignment is refused (`services.model needs connection, model, endpoint and assignedAt`), and the extension does not load. Run `pancode doctor --fix`, reinstall the extension (`pancode hub install extension:<id>` for a hub pack, `pancode extensions install <path>` for a local one), then `pancode extensions services <id> --model <connection>/<model>`.
- **Collect detached work before you upgrade.** Runs dispatched under 0.9.1 are not listed by `pancode fleet status` and `pancode fleet view <runId>` does not find them. `pancode fleet list` and `pancode fleet view <fleetRootId>` still show a 0.9.1 playbook run, but its step runs cannot be opened. 0.9.1 detached batches and worker boards cannot be collected. `assignments.json`, `batches.json` and `agent-ledgers.json` in the state directory are no longer read; delete them when you are done.
- **Some sessions do not reopen.** A 0.9.1 session that switched model or connection partway through, or that holds a context-eviction anchor, cannot be opened. `/resume`, `pancode session history`, the desktop app's session list and ACP (under `_meta["pancode/unreadableSessions"]`) list it as unreadable with its path and reason, and opening it refuses with `session ledger contains an unreadable entry` and the command that removes it. Remove it with `pancode session remove <id>`, and start a new session for that work.
- **Workspace snapshots from 0.9.1 are not listed.** `/rewind` does not list snapshots taken by 0.9.1. Their refs stay under `refs/pancode/snapshots/` in each repository, and their trees can hold untracked files. Remove them in each repository with `git for-each-ref --format="delete %(refname)" refs/pancode/snapshots | git update-ref --stdin` before your first 0.9.2 session there, since the command also removes snapshots 0.9.2 takes.
- **Usage before the upgrade is left out.** Call records written by earlier builds no longer match the call schema, so `pancode usage` and cost reports skip them and count them as coverage gaps.
- **Research and arena data move.** Research campaigns live in `.pancode/data/research/<id>/` and arena matches in `.pancode/data/arena/`. To keep a 0.9.1 campaign, move `.pancode/research/<id>` into `.pancode/data/research/`. A science-data catalog file moves from the old PanKit path to `$XDG_CONFIG_HOME/science-data/catalog.json` (or `~/.config/science-data/catalog.json`).
- **A 0.9.1 desktop app that is running or crashed blocks the next start.** Stop the 0.9.1 app (`pancode gui background stop`) before upgrading. Otherwise `pancode gui` refuses to start, names the state file it cannot read and the processes recorded in it, and says what to stop and which file to delete before starting again.
- **Old desktop links.** The setup link for one connection is `/setup?connection=<id>`; an old `/setup?target=<id>` link opens setup in add mode. `/settings/targets`, `/toolchain` and `/machines` bookmarks open the not-found page.
- **Model caches are rebuilt.** Cached model lists and connection checks move to `provider-connection-models` and `provider-connection-checks` in the cache directory, so PanCode probes each connection again. The old `provider-target-*` directories can be deleted.

### Breaking changes

- **Connections on every surface.** `pancode targets` is `pancode connections` (same subcommands), `--target` is `--connection` on `pancode`, `pancode run`, `pancode models`, `context init`, `context wiki` and `semantic configure`, and `connections use --fleet-target` is `--fleet-connection`. `pancode auth login|logout|status` take a connection id. JSON output uses the new names: `connections --json` prints `{ "connections": [...] }`, `models --json` and `playbook graph --json` rows carry `connectionId`, `fleet view <run> --json` carries `connection`, and the `run_end` envelope, the `stream-json` session frame and the `--dry-run` plan carry `route.connection` (`schemaVersion` stays 3). A playbook step pins its route with `connection:`; a step with `target:` fails validation. `dispatch` refuses a `target` field as an unknown field. The `monitor` status line reads `connection=`.
- **ACP.** The session config option is `connection`, session rows carry `connection` under `_meta["pancode/session"]`, the methods are `_pancode/connections/list` and `_pancode/connections/probe`, and the capability is `_meta["pancode/connections"]`. `pancode/memory-capture` and `pancode/run-result` are now `pancode/memoryCapture` and `pancode/runResult`.
- **Desktop app.** Connections are served at `/settings/connections` and `/api/connections`, `/api/workspaces/{id}/connections` and `/api/sessions/{id}/connections`. Programs are at `/programs` and `/api/programs`, and nodes at `/nodes`.
- **PanKit is removed.** The `pankit` command, its seven built-in MCP servers, the `builtin` MCP scope, the `server` pack kind, the `pankit` plugin in the Claude Code marketplace, `/hub servers` and the desktop app's Servers collection are gone. The hub has three pack kinds, `plugin`, `skill` and `extension`; agents, prompts and playbooks are components a plugin carries. The node, module, Spack and Darshan tools now come with the `hpc` plugin as its MCP server `hpc` (`mcp_hpc__<tool>`), and the dataset catalog with the `science-data` plugin as its server `catalog`. The `scidata` and `store` MCP servers are removed; use the built-in `data` and `store` tools. Recipes and tool limits that named the old servers' capabilities need the new names. Installing or upgrading to 0.9.2 removes the `pankit` launcher a 0.9.1 install left, and a rollback to 0.9.1 does not restore it.
- **Commands and the music pane move into packs.** `pancode campaign`, `pancode research` and `pancode arena` keep their subcommands, flags and exit codes, but run from `extension:campaign`, `extension:research` and `extension:arena`. When a pack is missing, disabled or failed to load, its verb exits 2 and names the fix (for example `pancode hub install extension:campaign`), and with `--json` prints a `pack-absent` error. The music pane ships as `extension:music`: `/music` and `Alt+A` work as before, `/music agent on|off` replaces `integrations.music.agentControl`, `/music station` remembers the station, and the model's tool is `extension_music__music`. Campaign roster entries name a `connection`.
- **Playbooks load only version 5.** A playbook at version 1 to 4 fails with `playbook <path>: version must be 5`; change its `version:` line. Write boundaries are opt-in per playbook: once any step, or either half of a loop, declares `writes`, or the playbook has a gate or plan step, every writing step must declare `writes`, and a step without it is refused by name. A playbook that declares none runs without a write-allowlist check, and its `readonly` steps stay read-only. The builtin playbooks declare none.
- **`.pancode/verifiers.yaml` loads only version 2.** A version 1 catalog fails with `.pancode/verifiers.yaml: version must be 2`. Change its `version:` line; a check without `kind` is still a `command` check.
- **Extension runtime API 1 is removed.** A manifest that declares `runtime.api: 1` stays listed and inactive with `runtime.api 1 is no longer supported; declare runtime.api: 2`.
- **Renamed commands and flags.** `pancode tools` is `pancode programs` (and `fleet nodes tools install` is `fleet nodes programs install`, `PANCODE_TOOLCHAIN_MIRROR` is `PANCODE_PROGRAMS_MIRROR`). `pancode share` is `pancode archive`. `pancode extensions init` takes `--out` instead of `--dir`. `pancode store ls|rm|rm-tag` are `list|remove|remove-tag`, `pancode session rm` is `remove`, and `pancode tasks drop` and `/tasks drop` are `remove`. `pancode telemetry consent` takes `--project` instead of `--workspace`. `pancode fleet events` and `pancode fleet view` no longer accept `-f`; use `--follow`.
- **Durations.** Every time flag takes a duration such as `500ms`, `30s`, `5m` or `1h`; a bare number keeps the flag's old unit. Flags ending in `-ms` are gone: `pancode verifiers` takes `--timeout` and `--budget`, and a bare number on either is seconds.
- **Stop and cancel.** `pancode fleet stop <fleetRootId>` stops a playbook run and leaves it resumable with `fleet run --resume`; `pancode fleet cancel` takes worker run ids only and exits 2 for a fleet root, naming `fleet stop`. A fleet result's stop reason reads `stopped`. Loops and jobs have no `stop`: `/loop cancel <id>` lets the current run finish and starts no new one, `--now` also aborts it, and the `job` tool takes `action: "cancel"` with an optional `now: true`.
- **No route exits 2.** `pancode run` with no saved connection and no `--connection` exits 2 under every output format, naming `pancode configure`.
- **Antigravity print mode is removed.** The `antigravity-code` runtime and the Antigravity quota reading are gone. Antigravity works through ACP delegation (`agy acp`) and the pane handoff; remove any connection whose `runtime` is `antigravity-code`.
- **Sandbox escapes need a reason and you.** `unsandboxed: true` on `bash`, `run_script`, `verify` and harness extension tools needs `unsandboxed_reason`, one sentence on what the sandbox blocked, shown on the card as `agent says`. Only you approve an escape, on its card or for the session; the safety judge, your messages and an `ask_user` answer no longer do. Where no card can be shown, the escape is refused.
- **Native workers need a sandbox.** A native worker on a host with no usable OS sandbox (Windows, WSL1, Linux without working bubblewrap, or such an SSH node) is refused at admission. `safety.sandboxUnconfinedLocalWorkers: true`, or `allowUnsandboxed: true` on a `fleet.nodes` entry, in your user settings lets those workers run unconfined, and the worker says so. A project cannot set `allowUnsandboxed`.
- **Startup files are read-only to sandboxed commands.** Editor, agent and git startup files (`.vscode`, `.idea`, `.cursor`, `.zed`, `.devcontainer`, `.husky`, `.claude`, `.codex`, `.gemini`, `.envrc`, `.mcp.json`, `.gitmodules`, `.gitconfig`, `.ripgreprc`, and shell profiles when your home is writable) stay read-only in every writable root, present or not. A typed `write`, `edit` or `artifact` to one goes to your approval card; headless runs and workers are refused.

### Terminal

- When PanCode runs directly in a terminal tab, it reports `working`, `blocked` (on an approval) or `idle` there through OSC 7501, labelled with the session name, after asking the terminal whether it supports it. It stays silent under herdr, tmux, screen or Zellij, over SSH, and in the full-screen fleet and extension viewers. `PANCODE_PROGRAM_STATUS=1` reports without asking and `0` turns it off.
- A resumed session whose working directory is gone offers **Fork here** beside Continue here: it copies the session into this directory and leaves the original unchanged. Continue here runs the session in this terminal's directory for the rest of the process, and the footer, `/resume` list, forks and workspace facts follow it. `/resume <id>` and `pancode --resume <id>` reach such a session by its exact id.
- `/reload [settings|hub|extensions|prompts|mcp|all]` runs in the terminal, over ACP and from a `pancode run --steer-channel` line, with the same report everywhere. Settings, hub and prompts reload at once, and changed settings take effect from the next turn. An extensions or MCP reload requested during a turn waits for the turn to settle.
- Session facts (settings that need a restart, changed git hooks, an extension that failed to load, a failed middleware hook, a reload that waited) reach every surface as notices: the terminal's footer or transcript, ACP `session_info_update` with `_meta["pancode/notice"]`, and `[pancode:notice] <level>: <text>` on a headless run's stderr.
- Branch summaries, and compaction summaries opened in `/views`, draw their Mermaid blocks as diagrams.
- On Linux and macOS an external `SIGTSTP` suspends PanCode the way `Ctrl+Z` does, and `fg` restores the terminal.
- The `/model` picker shows a model's display name beside its id when the name says more.
- The sign-in dialog copies its URL on `Ctrl+X`, and for a device-code sign-in `Enter` opens the browser, copies the code, or both, as its hint row says. Closing the Connect dialog cancels the sign-in and releases its callback port, so another sign-in can start straight away.
- Session picker search matches each field on its own, so characters scattered across an id no longer match, and a hit in the session name ranks first.
- `PgUp` and `PgDn` in overlays follow your `tui.select.pageUp` and `tui.select.pageDown` keybindings.
- Rows of a code block still streaming in the fullscreen interface carry copy marks. The exit summary puts `pancode --resume <id>` on a line of its own. `Alt+S` with an autocomplete menu open applies the suggestion instead of interrupting.
- `/export` HTML keeps `http` and `https` OSC 8 links from tool output as links.
- `PANCODE_CLIPBOARD_OSC52=1` also sends every copy as OSC 52. On Linux, `wl-copy` receives copies as `text/plain`.

### Desktop (alpha)

- The desktop app uses the terminal's words: Programs, Nodes, Connections, sessions instead of tasks, projects instead of workspaces, and Cancel for a running turn.
- The autonomy menu offers **Save as default** when the session's mode differs from your default. Saving YOLO as the default asks a second press, as switching to YOLO does, and says new sessions start in YOLO until you save Default again.
- The session Timeline opens with **Why it stopped** in words and lists provider calls by disposition. Usage adds a cost breakdown by model, connection, role or turn. The Fleet page lists run journals and a read-only Collectives section, and Settings, General has Support & problem reports.
- The Research page follows a campaign's progress, and the Research and Arena pages name the command that fixes a missing, disabled or failed pack.
- The app redacts as the engine does: session names and previews lose URL credentials, settings inspection hides secret-named keys and credential shapes, and file previews withhold what the agent's `read` refuses.
- `pancode gui` never opens a browser in an SSH session, even with `--open`, and prints the URL. On native Windows and WSL2 it opens the PanCode desktop app instead of a browser tab. `BROWSER` replaces only the tab fallback.

### ACP

- `pancode acp` advertises Streamable HTTP MCP servers and accepts `type: "http"` servers in `session/new`; `type: "sse"` is refused. A client that opts in with `pancode/elicitation` receives MCP input requests through `_pancode/elicitation/request`.
- `_pancode/collectives/snapshot`, `deltas` and `follow` serve collectives, with `_pancode/collectives/updated` notices. The desktop app reads the operator view; other clients read a view without board contents, directives, grants or evidence.
- `_pancode/fleet/run` starts a playbook through the session's launcher. The client approves the plan by sending the `planHash` that `_pancode/fleet/preview` returned, and a plan that changed since the preview is refused. When the model starts a playbook with `dispatch(playbook)`, the permission ask carries the fleet run card under `_meta["pancode/fleet"]`.
- `_pancode/connections/list` reports `contextWindow: null` when nothing measured the window. A model listing that arrives after `session/new` and adds models sends one `config_option_update`. Commands are announced again after every `/reload`.
- Antigravity (`agy acp`) delegations turn off agy's self-update, sign in with `oauth-personal` when agy offers it, read quota exhaustion as the usage limit, and settle a Google account verification request as `acp_account_verification_required` with its verification URL.

### Headless runs and the CLI

- `--no-mcp` starts an interactive session, `pancode run` or `pancode acp` with no MCP servers, for its workers too.
- `--allow-tools`, `--delegate-tools` and `--deny-tools` accept `*` globs (`--deny-tools 'mcp_radius__*'`) on `pancode run`, interactive sessions and `pancode acp`, and in a template's `allowed-tools` and `delegated-tools`. A glob also covers an MCP tool that registers after the session starts.
- `pancode version --sandbox` prints this host's sandbox as one JSON line, and `pancode doctor` adds `OS sandbox`, `resource limits`, `home reads`, `host launchers` and `store backend` rows.
- Help, usage and `pancode help --json` name only the verbs and flags each command accepts, for example `pancode session remove`, `pancode models [<search>]`, `pancode fleet nodes programs install`, `pancode fleet view --collective` and `pancode store login|logout|reclaim`.
- `pancode telemetry insights` no longer prints a `facets not recorded` note.
- Running `pancode` from a deleted working directory prints one line and exits 1. PanCode flushes stdout before it exits, so piped output is not cut short.

### Fleet and dispatch

- `dispatch` with `tasks` that name `id` and `depends_on` runs as one dependency plan that asks for approval once; each task starts after its dependencies succeed and receives their handoffs. `dispatch` refuses a field it does not know and dispatches nothing.
- `dispatch(playbook=...)` with `preview: true` returns the fleet run card without starting anything, and `detach: true` runs it in the background. A playbook that changed since you approved its card is refused. `monitor`, `pancode fleet wait` and `pancode fleet stop` reach a run whichever surface started it.
- The approval card, the run card and `pancode playbook graph` show each agent step's resolved connection and model, or why it could not be resolved. `/fleet run <playbook> <task words>` fills the playbook's `{{task}}`.
- New builtin playbooks: `build-test-review`, `build-verify`, `build-verify-review-fix`, `debug-fix`, `docs-review`, `plan-build`, `plan-build-review`, `review-fix`, `scout-build-review`, `tdd`, `test-fix` and `tests-add`. The builtin `reviewer` fails a hunk the task did not ask for (`necessity: <path> <hunk header>`), and `build-review` now checks with `reviewer`.
- A loop's agent check takes `instructions`. An agent step can declare `expect: red`: it passes only when PanCode saw a check fail on its tree.
- Every `steer` guide sent to a seated worker is recorded as a directive, without its text. Proposals still undecided when a collective closes lapse. Claude SDK workers get the `ledger` tool.
- Compete, council and review-gate results say `isolation: unenforced` when members shared the workspace without an OS sandbox, and a council that lost members closes `partial`.
- `integrations.externalAgents.entries[].roles` routes agent roles to an ACP peer. Delegation to consumer Antigravity is refused outside attended sessions (headless runs, `fleet run`, workers, jobs).
- `pancode fleet run --resume` resumes a run that was stopped before it changed anything, keeping its idle task worktree. `pancode fleet status` lists a run whose owner was killed as `orphaned`, and a fleet root whose owner died closes `failed` (`pancode fleet wait` reports `owner_gone`).
- Each running fleet step holds its own capacity slot, so a step is no longer stopped with `capacity lost` when a sibling settles.
- Deleting a session removes its agent ledgers, except those a surviving fork still reads.
- The watchdog review names changed paths relative to the workspace, and the transcript says when dispatch refused the review.

### Sandbox and safety

The OS sandbox backends are unchanged: bubblewrap on Linux (WSL2 included) and `sandbox-exec` on macOS, whose profile is not verified on a real macOS build. Windows and WSL1 have no backend. Most of what follows needs bubblewrap on Linux, as each item says.

- **Seccomp baseline (Linux).** Every bubblewrap launch refuses `ptrace`, reading or writing another process's memory, `io_uring`, vsock sockets and namespace creation. Where the baseline cannot load the sandbox is partial: `auto` still runs and says what is missing, and `required` treats it as no sandbox. On WSL2 contained commands can no longer start Windows programs.
- **Egress proxy (Linux).** `safety.egress.main.mode` (default `proxied`) and `safety.egress.workers.mode` (default `off`) set what network sandboxed commands get; `open` restores the unmonitored network. Under `proxied`, hosts in `allow` (`host:port`) and `presets` (`npm`, `pypi`, `github`, `crates`, `go`) are reached without asking. Any other host asks you once on a card that grants it for the session; headless runs, contained YOLO and workers are refused. The proxy refuses names that resolve to private, loopback or metadata addresses unless you grant the address. `safety.egress.upstreamProxy` chains through your own proxy and is shown redacted everywhere. Each command's result names the origins it reached and the ones refused. `allow`, `presets` and `upstreamProxy` are read only from user settings. The setup helper ships for Linux x64 and arm64. On macOS `proxied` runs as `open`.
- **`safety.homeReads` (Linux; macOS rules unverified).** `listed` hides your home (and on WSL2 the Windows drives) from sandboxed commands and shows back read only the workspace, PanCode's own files, `safety.homeReads.roots` and named toolchains (`nvm`, `pyenv`, `rustup`, `cargo`, `go`, `uv`). Sandboxes also hide PanCode's credential store at its default location when `PANCODE_CONFIG_DIR` or `PANCODE_HOME` relocates the config.
- **Resource ceilings (Linux with a systemd user manager).** `safety.resources.main` and `.workers` take `memoryMiB`, `tasks` and `cpuPercent`; a set ceiling runs each command in its own `systemd-run --user --scope` unit, and a ceiling the host cannot enforce refuses the command (exit 126). A project may only set or lower a ceiling.
- **Process-isolated workers (Linux).** `safety.workerIsolation: process` (user settings only) runs a local native worker inside bubblewrap with no network and no provider credential; its model calls go through a route on this host, and its `web_fetch` reaches only public addresses. Launches that cannot work this way are refused with the reason.
- **Native workers on SSH nodes** run their commands in the node's own sandbox, and `pancode fleet nodes test <id>` prints which one.
- **Opt-in confinement.** `safety.confine` runs the integrations you list (`hooks`, `git`, `jobs`, `mcp:<id>`, `extension:<id>`) in the OS sandbox, and `pancode mcp trust <id> --allow <host:port>` lets a confined server reach only those origins. Every sandbox-decided launch, host launchers included, records how it ran in the tool result and the session journal.
- PanCode's own git operations (worktrees, checkout, merge, commit, fetch, push) run no repository hook. After you approve a typed write into a hooks directory such as `.husky`, the next `git commit` does not ask again.
- A `for` loop over literal words, globs or one read-only `find`, whose body only reads, is recognized as read-only. The model cannot write `.pancode/playbooks/commands.yaml`.
- On Windows, stopping a `bash`, `run_script` or `verify` command ends its whole process tree, and `Ctrl+Break` shuts PanCode down and restores the terminal. The `bash` tool finds Git Bash outside the standard locations through `git var GIT_SHELL_PATH`. On macOS, stopping a command freezes its process group first, so a child forked mid-kill cannot escape.

### MCP

- PanCode's MCP client speaks `2026-07-28` and `2025-11-25`, for local and remote servers. A structured result that does not match the tool's `outputSchema` is withheld and reported. Running calls show the server's progress, and a server's `instructions` are shown, labelled as its own words, in `find`, `describe`, `pancode mcp test` and `pancode mcp list`.
- **Remote servers.** A declaration may name `url` (https, or http on loopback). `headers` maps a header to a stored credential key, and `pancode mcp login <id>` stores each value bound to the url's origin. A server that answers with a Bearer challenge signs in with OAuth 2.1 in your browser. PanCode identifies itself with its client metadata document at `https://pancode.dev/oauth/client.json` where the authorization server accepts one, else registers dynamically; an `oauth` block sets `issuer`, `clientId`, `scopes`, `redirectPort`, `authServerMetadataUrl` and `clientRegistration`. New commands: `pancode mcp add`, `remove`, `login` and `logout`, and `/mcp login|logout <id>`. `pancode mcp remove` also removes the server's trust record. `pancode mcp list --refresh` and `/mcp` mark each server `connected`, `failed` or `needs-auth` with the command to run; a session or worker never starts a sign-in itself.
- **Resources and prompts.** `@<id>:<uri>` in the composer, ACP or `pancode run` puts a resource in the turn, and the model reads resources through `mcp_<id>__:list_resources` and `:read_resource`. A server's prompts run as `/<id>:<prompt>`.
- **Elicitation.** A server can ask for input during a call, by form or by link, in the terminal and the desktop app. A form that asks for a password, token or key is declined without asking, a link shows its full URL and domain and opens only on your consent, and headless runs and workers never offer elicitation.
- **Events and skills.** A `job` with `runner: "mcp_event"` waits on a server's MCP Events and wakes the main turn when one arrives. Skills a server serves join the skill catalog as `<id>:<name>` once you approve that exact version (`pancode mcp trust <id> --skill <name>`).
- **Files (experimental).** A server offering the MCP files extension can take files from a call (a host path or `store:<tag>:<blob>`, judged as a read) and return files, saved under the session's `mcp-files/` directory.
- `/reload mcp` re-reads the declarations and swaps only what changed, between calls. `enabled: false` turns a server off without deleting it, and a project can switch one of your servers off for that project. A catalog past its `ttlMs` is kept and labelled stale.
- A plugin's `mcp.json` expands `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` (a writable directory kept across updates), can pass named `envVars` from PanCode's environment, and runs `node` on the Node that runs PanCode. A plugin from PanCode's own index at tier `core`, still matching its pin, runs its servers without `pancode mcp trust`.
- `pancode/sdk/mcp-server` serves `2026-07-28` without a handshake beside `initialize`, which now also serves `2025-11-25`. `defineTool` takes `title`, `output` and `openWorld`, `defineServer` takes `instructions`, and a tool can report `progress`.

### Hub, extensions and the store

- `pancode upgrade --post-install` installs the default packs (`extension:music`, `extension:arena`, `extension:research`, `extension:campaign`) once, only when each matches the reviewed digest and capabilities, and prints how to remove it. A default pack you remove stays removed, and a later update that asks for more leaves your copy and names `pancode hub update <ref>`. Updating a disabled extension keeps it disabled.
- `pancode hub update` ends with the pack's changelog since the version it replaced.
- An installed extension can declare top-level verbs: `pancode <verb> [arguments]` runs its command headlessly, passes every argument through, and opens path flags the command declares for that invocation only. Built-in command names always win, and a verb two extensions declare runs from neither.
- Extension API 2 adds host services, each granted only when declared and approved: `ctx.runs` (headless runs, and other extensions' commands), `ctx.worktrees`, `ctx.verify`, `ctx.claims`, long commands with `ctx.progress`, pinned programs (`runtime.binaries`, never a program from `PATH`), a dock pane (`ctx.pane`), global `alt+<letter>` keys, bare `/<alias>` commands and a project data directory. `/extensions` shows each key an extension holds and why a declared key was refused. Extension status shows on the footer's second row.
- An unhandled promise rejection in a running extension no longer stops it; PanCode reports it once as a diagnostic.
- `pancode campaign run --grader <dir>` grades each entry by hidden checks, `--arm <label>` records the configuration a campaign ran under, and each entry records what the context engine did. Fixture copies hold secret files as empty files.
- **Store backends.** `store.backend: shared` with `store.shared.root` keeps the store in a folder several hosts mount (Linux only, on a local file system or NFS with `lookupcache=positive` or `none`). `store.backend: s3` with `store.s3.endpoint`, `bucket`, `accessKeyId` and optional `region`, `prefix` and `pathStyle` keeps it in an S3-compatible bucket. `pancode store login` checks and saves the bucket's secret key, and `pancode store logout` removes it. Locks on these backends are leases any host can take over once they stop being renewed, and `pancode store locks` shows them `live` or `dead`. `pancode store reclaim` deletes bytes no project names any more.

### Models and providers

- PanCode runs on Pi 1.7.0. Each reply records the thinking effort the provider was sent, and on Codex, Responses and Anthropic models that support it, a thinking-level change mid-conversation keeps the cached prompt.
- On OpenAI Responses and Codex routes, PanCode sets each turn's output cap from `chat.maxOutputTokens` and the room left in the window, and refuses a request that cannot fit before it is sent; a context overflow found this way gets a forced fit and one retry.
- An OpenRouter connection with a key lists only the chat models that key may use, with the key's own windows, limits and prices, for sessions and workers alike. Other model types stay listed without the key's limits or prices.
- Model listings read the served context window from `max_model_len` and a bare `context_length`.
- Worker rounds and side calls stop a stream that goes quiet after `chat.retry.streamStallMs`, as the main turn does. A tool call whose arguments keep streaming past a complete JSON value is stopped without running.
- PanCode warns when a provider drops earlier reasoning from a request, and keeps the provider's own stop reason (`stop.detail` in `pancode telemetry calls --json`).
- Qwen Token Plan connections read per-plan keys (`QWEN_TOKEN_PLAN_TEAM_API_KEY` and the rest) first. Ollama no longer receives another model's thinking blocks. A content-filter refusal is final.

### Tools, context and memory

- Part of every observation pool is held back for reading the workspace's source and test files, and a limited note says so. In headless runs, a refusal from a pool that refills at the next batch is never escalated.
- `find` patterns with a `/` and `grep` `glob` filters match relative to the search path.
- `read` of an image on a model without image input keeps the image in the session and sends it once you switch to a vision model.
- A truncation notice says why the full output could not be saved. A `bash` timeout whose shell had already exited says so.
- When the latest tool batch alone is too large for the room the window leaves, an overflow cuts that batch before it pays for a summary, on every window; the cut lines stay readable by offset and limit. A clipped `read` result names the lines it cut and says nothing was refused.
- On small windows, automatic compaction triggers before the next request would stop fitting, and a summary leaves the room the provider's output clamp keeps. A failed overflow summary counts toward the automatic compaction pause. Summaries no longer include the assistant's thinking.
- Prompt template and MCP prompt arguments keep apostrophes and unclosed quotes.

### Install and release

- A `credentials.yaml` that is a symlink is locked and written at the real file. Replacing a connection's stored key overwrites its own entry.
- Messages that named a nonexistent command now name `pancode configure`, and the installer's hint reads `pancode auth login <connection>`.
- A release no longer rebuilds: the publish job takes the `release` artifact of the green push run for the same commit, checks it against `SHA256SUMS`, and publishes those files. Build provenance covers every release asset, `SHA256SUMS` included (`gh attestation verify <file> --repo PanStudio/pancode`).

## 0.9.1 - 2026-11-26

PanCode 0.9.1 is the first release published by PanStudio, as `@panstudio/pancode`. It gives PanCode one identity on every surface, rebuilds pancode.dev around what the harness does, lists PanKit's servers in PanHub, and fixes what testing 0.9.0 found in installing, upgrading, authentication and the desktop app.

### Highlights

- **A new mark.** The facet mark, a stone of four facets whose channel is the for-all sign ∀, replaces the P tile on the website, in the desktop app and its icons, and on the sign-in page. In the terminal the three-cell tile carries ∀ (`[V]` in ASCII) and the welcome wordmark draws the A of PAN as the sign. The brand green moves to teal, and success takes a leaf green so it never reads as the brand. The sign-in page, session export and transcript use the same palette. On the website and in the desktop app the dark theme moves from true black to graphite and the light theme from warm paper to cream, and code and terminal surfaces follow the theme.
- **A new website.** pancode.dev opens on "The model is a choice. The harness is what you keep." and shows PanCode in three steps: install, connect a model or an agent you already use, give it work. Five numbered sections follow, one for each thing PanCode holds around an agent: routing work across models and agents, checking "done" against what ran, working inside limits you set, handing bounded tasks to a graded fleet, and keeping what long tasks need. Each shows a recorded session, and a section on cost says who may use PanCode free. Tutorials sit in eight groups that follow those five, the tutorial, pack and research listings lead with a short featured set, articles share one reading rhythm, and the research page opens with the thesis "The harness is a systems problem.", poses an open question for each subsystem and says how to run an experiment, change the system, evaluate it for a team or work with Panmorphic. PanCode is presented as one platform: the PanStore, PanKit and extension API pages are gone. pancode.dev now counts visits with Google Analytics. It sets analytics cookies only after you choose Accept in its banner; until then it sends cookieless pings, and the privacy page (pancode.dev/privacy.html) says what it records and how to change your choice.
- **PanKit servers in PanHub.** PanHub has a seventh kind, `server`, for the seven PanKit servers PanCode carries (`node`, `modules`, `darshan`, `spack`, `scidata`, `catalog`, `store`). Each is a core row of the bundled index, and its pack under `hub/packs/servers/` holds the server's shipped policy. `pancode hub list --kind server` shows them as `built in`, `pancode hub inspect server:<id>` lists each tool with its action class and the environment variables the server passes through, `install` and `update` answer that the server is built in and write nothing, and `enable`, `disable` and `remove` exit 1. In the terminal, `/hub servers` opens PanHub's Servers tab, and the desktop app's Hub page lists them in a Servers collection. pancode.dev/hub.html shows them in a Servers group, each with the `npx -y -p @panstudio/pancode pankit serve <id>` command that starts it for another MCP host.

### Added

- The Claude Code marketplace gains `pankit`: `claude plugin install pankit@pancode` gives Claude Code six PanKit servers (all but `store`), each started as `npx -y -p @panstudio/pancode pankit serve <id>`.

### Changed

- PanCode is published by PanStudio. The repository is github.com/PanStudio/pancode and the npm package is `@panstudio/pancode` (`npm install -g @panstudio/pancode`). The installers download from the new repository's releases, `pancode report` files issues there, PanHub's default index URL points there, and the Claude Code marketplace is added with `claude plugin marketplace add PanStudio/pancode`.
- The five community packs PanHub listed under the publisher `akougkas` (the `autotldr`, `cite-nexus`, `wtfp` and `zulipchat` plugins and the `wtfp` extension) are now published by `panstudio`, from the same source commits. A copy installed under 0.9.0 keeps its publisher, and `pancode hub list` marks it `installed from akougkas`; `pancode hub install` and `pancode hub update` refuse that pack with `hub_publisher_collision` until `pancode hub remove` deletes the old copy.
- The `panstore` command is removed; the project store's commands are `pancode store <command>`. `pancode store where` now ends with the `pankit serve store` line that serves the project's store over MCP from any directory, and `PANSTORE_PROJECT_ID` is gone: a project's `store.projectId` keys its store.
- The SDK is documented as PanCode's extension API, unstable until PanCode defines it; its `pancode/sdk/<subpath>` imports are unchanged.
- Token counts read one way everywhere in the terminal (13.0k, 142k, 5.0M), compaction lines included.
- An approval card states what a command reaches only when PanCode established it from the command's steps and typed paths, and the allow-once button names the workspace only then. An effect PanCode could not read says to read the command.
- The autonomy modes an ACP client or the desktop app lists describe themselves in plain words built from this host's sandbox and safety check.

### Fixes

- Installing: a second install leaves another installation's desktop app where it is and prints the command that moves it; a failed install removes the root it created; `install.sh` and `install.ps1` say a version is not published when the release server says so; reinstalling the same bundle reuses its version directory.
- Upgrading: after a native upgrade or a rollback, the desktop app's background service restarts on the active version instead of refusing with "belongs to another installation"; under `--no-gui` the upgrade names `pancode gui background restart --if-idle` for this installation's app; a package-manager install already on the channel's version is reported as current; pnpm 11+ global installs are recognised; hand-run commands on the beta channel name the version it resolves to, not a missing `beta` dist-tag.
- `pancode doctor` names `pancode auth login <target>` for a connection with no stored credential, keeps the trust review command on an untrusted project row, and leaves `credentials.yaml` to the first saved key.
- A project settings file that redeclares a target your user settings give a credential, an API key or a sign-in, no longer makes PanCode send a placeholder key: PanCode refuses the turn before any request and names the file, and `pancode doctor` says the same. A project `targets` list that replaces yours is reported at start and in doctor, and a 401 from a target whose runtime sends no credential points to `/model`.
- Headless runs count each call a `--max-tool-calls` cap refuses as refused, and a review's failing verdict counts as a finished run.
- `pancode hub install --dry-run` of a pack missing its requirements says the install would be refused and names `--with-requirements`.
- `write` and `edit` say "Nothing was published" once when a publish fails.
- Redaction no longer hides values named by `author` or `authority`: `?author=Austen`, `GIT_AUTHOR_NAME=Jane` and an `author` argument keep their values on an approval card, while `auth`, `authorization` and `oauth` names still mask theirs.
- The compaction card counts the same conversation messages as its notice, and a reopened session no longer shows a thinking-level line for each compaction that left the level unchanged.
- Desktop app: a steer or follow-up appears at its place in the turn; live refusals read as refused; the session approval for a sandbox escape is offered; a turn's token line leaves the coverage gap to its breakdown, and tools that share a phrase share one tally; an interview question's markdown renders on the review page; a desktop entry clash names the command that clears it; setup and queue wording, focus rings and layout fixes; the new-task page fits a 713 px window.

## 0.9.0 - 2026-11-26

PanCode 0.9.0 is the first release under the PanCode name: one npm package, `@akougkas/pancode`, that carries the harness and its family (PanHub, PanKit, PanStore and PanSDK). Panos, the orchestrator agent, works with you in the terminal, in the desktop app (alpha) or over ACP, and dispatches bounded workers whose results it checks before trusting them. Headless runs gain one versioned result, typed exit causes and per-run limits, so a script or another agent can depend on PanCode the way a person does. This release starts fresh: it reads no home, settings file or command spelling from earlier releases. See Breaking changes before you upgrade.

### Highlights

- **One package, three commands.** The installer (or `npm install -g @akougkas/pancode`) puts `pancode`, `panstore` and `pankit` on your `PATH`. PanSDK ships inside the same package as `pancode/sdk/extension`, `pack`, `testing`, `tool` and `mcp-server`.
- **PanHub.** `pancode hub`, `/hub` and `Alt+L` browse, install, pin and remove packs (plugins, extensions, skills, agents, prompts and playbooks) from the index bundled in the package, which records each pack's digest, publisher, tier and licence. Installs record their publisher, and revoked digests stop loading. Signed remote refresh of the index is planned: the verification code ships, but this build has no root key, so `hub refresh` refuses with `no-root-key` and `hub status` reads `root key: none in this build`.
- **PanKit.** Seven MCP servers for HPC and scientific work (node facts, environment modules, Spack, Darshan, scientific data, a data catalog and the project store) run as PanCode's `builtin` MCP scope, and `pankit serve <id>` offers each one to any other MCP host.
- **PanStore.** The project store keeps files as blobs in named tags outside the working tree, with provenance for each put. It gains several roots with frozen tag placement (`store.roots`, `store.placement`), a stable `store.projectId`, locks, reflink puts and the standalone `panstore` command.
- **One result for headless runs.** `pancode run --output-format json` prints one `run_end` envelope (`schemaVersion: 3`) with the answer, exit code, outcome, typed `causes[]`, timings, checks and usage. `stream-json` ends with the same envelope, and `pancode schema run-result` prints its JSON Schema.
- **Runs that state how they ended.** The `finish` tool declares `done`, `partly_done` or `not_done` with limitations. PanCode seals the claim beside its own assessment, lowers a `done` that left unvalidated changes or a failing check, and `run --exit-code` turns anything short of done into exit 1.
- **Limits and previews per run.** `--max-requests`, `--max-tool-calls`, `--max-cost-usd`, `--timeout 15m`, `--sandbox required`, `--require-priced`, `--deny-tools` and `--on-permission fail` bound one run; `--dry-run` prints the route, tools, sandbox and limits without calling a model; `--output-schema` makes the answer one host-validated JSON object.
- **Dispatch by job, graded by role.** Each job goes to the agent whose job it is (`scout`, `reviewer`, `verifier`, `debugger`, `tester`, `coder`, `documenter`), every role owes a kind of evidence, and reviewers judge an evidence packet of the builder's diff and checks.
- **Fleet runs off your checkout.** A playbook step with scope `worktree` runs in a kept task worktree, and `pancode fleet land` previews and lands the result, or with `--discard` removes it.
- **Cost that says who pays.** A `funding` block declares who pays for each target. Every call keeps the provider's charge, your extra cost, seat credits, local energy and the public API price as separate facts, and an amount nothing measured reads `not measured`, never zero.
- **MCP surfaces you approved.** A project or plugin MCP server needs a second approval of the exact tools it serves (`pancode mcp trust <id> --surface`); a changed surface blocks its calls until you approve it again.
- **More ways in.** A `browser` tool in the same sandbox as `bash`, a second terminal on a running session (`/attach observe|approve|pair`, `pancode session attach <id>`), the Antigravity CLI as an ACP delegation target, and `pancode interop adopt` for the hooks, MCP servers and instructions you set up for Claude Code or Codex.

### Breaking changes

- **One npm package.** Only `@akougkas/pancode` is published. `@pancode/kit`, `@pancode/store`, `@pancode/sdk` and `@pancode/scidata` are private workspace packages bundled into it. Extensions import `pancode/sdk/extension` and `pancode/sdk/testing`; there is no `pancode/extensions` export.
- **No compatibility readers for older homes.** PanCode 0.9.0 has no migration steps, retired-key tables or legacy readers. Configuration, data, state and cache directories written by earlier releases are not read or converted. A version 1 `settings.yaml` or credentials file fails validation, a key outside the current schema is reported as unknown, and `pancode doctor --fix` never renames or removes it. Set up again with `pancode configure`; a new home's `settings.yaml` is a short scaffold that sets no keys.
- **License.** PanCode is source-available under the PanCode License 1.0: free for individuals, small organizations, and noncommercial research and teaching; larger organizations need a commercial license. PanSDK stays Apache-2.0. Read [LICENSE](LICENSE) for the terms.
- **Release channels.** Channels are `latest` and `beta`. `--channel dev` and `pancode upgrade --skip-migrations` are gone.

Changed behaviour:

- `pancode run` reads stdin only when `-` is passed: `run -` takes the task from stdin and `run "<task>" -` appends it as a `<stdin>` block. With neither a task nor `-` it exits 2 `empty_task`. The printed answer is every reply of the final user turn, joined; stdout, `-o` and `result.text` agree.
- `playbook validate` and `playbook graph` exit 2 for an invalid playbook. `fleet verify` and `pancode tasks` print text unless `--json`.
- Command hooks receive their event as one JSON object on stdin, and exit code 2 blocks: at `before_tool` it refuses the call, at `turn_start` the turn.
- `fleet.adaptiveRouting.roles` and `agentRoles` name the roles `explorer`, `seat`, `checker`, `reviewer` and `judge` (and `builder` in `agentRoles`).
- Every dispatched worker run has a wall clock, `fleet.limits.runTimeoutMs` (default 30 minutes, queue time included). At 85% the run hands back; at the limit it seals `timed_out`.
- Reviewing earlier sessions for memory is off unless `context.memory.surfaces.history: on`; observation memory is `context.memory.surfaces.observe`.
- `pancode context index` writes `.pancode/codemap.json`, and playbooks live in `.pancode/playbooks/`.
- A turn on a cloud or subscription target is refused when the live model list lacks the requested model (`model_unavailable`) or another model answered (`served_model_mismatch`).
- An unknown or peer-incompatible agent profile refuses the dispatch instead of falling back to another target.

### Terminal

- A new look: the Pan/Code palette and wordmark, a `>P_` mark, and yolo mode painting its own composer rails. `PANCODE_ASCII=1`, `TERM=dumb` and `TERM=unknown` draw all chrome, diagram line art and the turn receipt in ASCII.
- `pancode --resume [<id|prefix>]` reopens a session (bare opens the picker) and `--continue` opens the project's latest. `pancode --target <id> --model <ref>` opens a session on another chat route without changing `settings.yaml`.
- `/views` opens on Diffs & checks. A cut transcript card says how to see the rest.
- `/help` finds commands by alias, and `/help <plugin>` lists a plugin's prompts beside its extension commands.
- Turn receipts split fresh and cached input and state cache writes. The exit summary covers the whole visit and names the parts nothing measured.
- `/context` shows the autocompact threshold and output reserve, including after `/compact`. `/usage` names the quota window that binds first.
- Approval cards take the dock width. A verify card prints the argv and the command its policy resolved, and a pure sandbox-escape card offers `Alt+P` to approve that exact escape for the session.
- A lowered completion claim reads `declared done, assessed partly done: ...` and names the tasks still open.
- The Fleet band lists live workers first, and a resumed session lists its helper runs.
- Browser screenshots draw inline on Kitty and iTerm2 graphics terminals.

### Desktop (alpha)

- `pancode gui` opens in dark by default; light and system stay under Settings, General.
- A first run can choose Explore without a model, which opens every page that needs no connection. PanHub, Machines, Usage, Connections and Models work with no workspace open.
- The background service runs as a systemd user unit, a launchd agent on macOS or a logon task on Windows.
- The slash palette lists PanCode commands, prompt templates and extension commands. A typed `/name` the open session cannot serve is never sent.
- Approval cards name what a dispatch plan starts in the terminal's words and state their deadline.
- The Usage page shows the 30-day `usage report` with its Economics section. Resumed turns keep their usage, and unmeasured figures read `not measured`.
- The Evidence page names the check that decided a compromised run.
- A copilot-sdk or claude-sdk target missing its component names it and the `pancode tools install <id>` that adds it.
- Layouts fit 390 px phone screens, and unknown addresses get a not-found page with a link home.

### ACP

- `pancode acp` follows the current ACP schema: PanCode's own data (models, thinking levels, notices, fork parents) rides under `_meta`, model selection is `_pancode/session/set_model`, and `session/new` requires `mcpServers`.
- `session/resume` and `session/load` replay a session, compaction included, and `session/resume` sends `usage_update`.
- `$/cancel_request` is honoured: a prompt ends with stop reason `cancelled`, other requests answer `-32800`. One session runs per process; a second opener gets `-32010 session_limit`.
- `usage_update` carries `cost` only for a measured personal charge. `_meta["pancode/usage"]` is compact unless the client asks for the full form with `clientCapabilities._meta["pancode/usage"] = {version: 1}`.
- `_pancode/commands/list` returns the catalog, the loaded prompt templates and the extension commands. Extension commands run in the extension runtime, not as model turns, over ACP and `pancode run`.
- Delegations to external ACP agents report their usage and model, settle typed causes (`acp_auth_required`, `acp_model_unavailable`, `acp_transport_error`, `usage_limit_reached`) and can continue in the peer's session (`run --agent <id> --continue <runId>`).

### Headless runs and the CLI

- `pancode run` JSON usage is compact by default (facts and economy displays per scope); `--full-usage` writes the full fold. `run_end` carries the main agent's tools and safety and counts dispatched workers' usage.
- A text run ends with one stderr line: `pancode run: session <id> · <outcome> · <N> requests · <in>/<out> tokens · <cost>`.
- `--output <path>` names a file the run must write (else exit 1 `missing_output`), `-o` writes the final answer, `--task-file` carries a whole task envelope, and `--fail-on-verify` fails on any red check.
- Typed exits: 3 `permission_required`; 4 `max_requests`, `max_tool_calls` or `max_cost_usd`; 2 for usage errors, `schema_unsupported` and `session_live`; 1 with a cause such as `context_overflow` or `verify_failed`.
- `pancode schema <name>` prints `run-result`, `run-events`, `task`, `help` and `fleet-result`. `help --json` prints the command manifest and `--help --all` every path, `dev` and `systemone` included.
- Unknown subcommands and flag typos suggest the closest name. An ambiguous session prefix lists the matches.
- `pancode session history|show|export|fork|compact|rm`, `run --resume` with `--fork`, and `pancode config get|set|unset` work from the shell.
- `pancode doctor` lists only rows that need attention (`--verbose` for all), exits 1 when a configured chat route cannot run (a home with no route yet exits 0 and names `pancode configure`), and warns when another `pancode` comes first on `PATH`.
- `pancode usage` with no subcommand prints the report.
- `pancode extensions services <id> --model <target>/<model>` gives an extension that declares the model service its model.

### Fleet and dispatch

- `fleet run <playbook> "<task>"` fills the playbook's `{{task}}`. `fleet run` takes `--output-format`, `--cwd`, `--timeout`, `--max-cost-usd` and `--detach`, with `fleet wait`, `fleet cancel`, `fleet list` and `fleet admission status|drain|open`. A drained gate refuses `fleet run` before it creates anything.
- Builtin playbooks `build-review` and `seat-stretch`; `pancode playbook new <name> --from <builtin>` copies one.
- `pancode fleet land --discard` previews removing a kept run's branch, worktree and claim, and `--discard --yes` removes them. A failed review loop prints each failed check inline.
- A reviewer that finds issues settles `done` with `review found N issues` and records one finding per failed check. A check name such as `test coverage` reports what the reviewer read and claims no run.
- A worker whose own report or final tree shows a failing check reads `failed validation: <checks>`. A run whose evidence is missing is retried once on another model.
- `compete` runs host checks on every candidate before judging. A plan wider than a concurrency limit runs in waves.
- `fleet status` shows running code steps and cached tokens; batch headers count cancelled runs apart from failed ones.
- SSH dispatch carries store grants (project id, roots, tag paths) that the node verifies before it runs.

### Safety

- New settings: `safety.liveCheckTargets`, `safety.sandboxCacheMaxGiB` (default 4), `safety.limits.bashIdleSeconds` (default off) and `safety.validationWrappers`.
- MCP tool calls are judged on their declared path arguments like file access, and a path may name a PanStore blob as `store:<tag>:<blob>`. `pancode mcp trust <builtin id> --network` lets one shipped PanKit server reach the network in workers.
- Deleting the workspace's `.git` is a hard block, and `rm-rf-root` matches only root, top-level and home deletions. Operator-only changes (trust, settings, PanCode's own state) go to the operator.
- An `ask_user` answer approves a sandbox escape only when its question names leaving the sandbox.
- Redaction covers more credentials (`DB_PASS`, `PGPASS`, `*_PASSPHRASE`, `MYSQL_PWD`, `AccountKey`, `Authorization: ApiKey`) and any value assigned to a secret-looking variable name in command output.
- Shell command classification reads hex dumps, checksums and `file` as inspection, treats print-only text and quoted heredocs as data, and does not count `$TMPDIR` redirects as changes. A project check script run by its interpreter counts as validation.
- A blocked-tool finding names each blocked tool and the rule that refused it.

### Memory and context

- `memory_note` records a note bound to evidence: a command that succeeded or a file that was read. `context.memory.surfaces.lessons` and `.delivery` set who writes lessons and how they arrive.
- `context.memory.sideShare` (default `0.15`) caps automatic memory spend. `pancode memory consolidate` merges and demotes with no model call.
- `pancode memory list` and `/memory` name lessons the checkout withholds, and `memory prune --stale` says why it keeps one.
- A stated memory keeps every labelled, bulleted or numbered item after it.
- Compaction prices context at the route's measured characters per token, keeps the session when a fold would save nothing, and enters long code reads as signatures. Small windows scale their reserve and refuse a window below the request floor.
- `/fork` carries a compaction written on the fork message.

### Usage and cost

- `/usage`, the exit summary, `telemetry cost`, `usage report` and the desktop Usage page show the economy per call: extra cost, provider charge, seat credits, energy and API equivalent. Partial sums name the calls they cover.
- Seat routes such as GitHub Copilot show measured credits as the cost. `$0.00 local` is for local-native targets only; other free amounts read `$0.00 free` or `$0.00 free (mixed)`.
- Usage windows count a project's task worktree runs under the project and add a safety judge line. `telemetry surfaces` lists what each side surface cost.
- Retried worker runs count toward the turn that dispatched them.

### PanHub, PanKit, PanStore, PanSDK

- **PanHub.** `hub list` and `hub search` print a table that fits the terminal. Core and verified packs install trusted, listed packs install as foreign, and an install refuses an id another publisher holds. `integrations.hub.index` names the base URL for the planned signed index refresh; this build never reads it. The hpc and science-data packs use the PanKit servers, and every bundled skill declares the requests it serves.
- **PanKit.** `pankit serve|list|doctor|manifest|catalog`; `pankit catalog --example` prints a valid catalog file. `pancode doctor` reports each builtin server and the paths it launches.
- **PanStore.** `panstore --root <dir>` runs the store without the harness. New: `store locks` and `store locks break`, `store put --link`, `store usage` and `store verify --record-unrecorded`.
- **PanSDK.** `defineTool`, `defineServer` and `serveStdio` build MCP servers with no runtime dependencies. Extensions that declare model or store services get `ctx.complete` and `ctx.blobs`. `pancode extensions init|validate|test` scaffold and check an extension.
- **Data.** The `data` tool and PanKit's scidata server read Zarr v2 and v3 stores and inspect ADIOS2 BP4 and BP5 directories.

### Install and upgrade

- Install with the installer (`curl -fsSL https://pancode.dev/install.sh | sh`) or `npm install -g @akougkas/pancode`. The installer downloads one bundle for your platform from the GitHub release, verifies its SHA-256 against the release's `SHA256SUMS` and unpacks it. A bundle holds PanCode, the Node.js it runs on and the dependency tree the release was tested with, so nothing is resolved from a package registry at install time.
- The installer writes a launcher for every packaged command, so `panstore` and `pankit` are on `PATH`, and uninstall removes them.
- After a package-manager update, run `pancode upgrade --post-install`, then `pancode doctor`. `pancode upgrade --rollback` switches back to the previous installed version.
- `pancode doctor --fix` drops plugin or extension install records this build does not accept.
- `pancode tools install browser` adds the browser runtime, and a `browser` verifier kind gates a page on console errors, failed requests or accessibility checks.
- The documentation and pancode.dev describe current behaviour only, with guides for PanHub, PanKit, PanStore and PanSDK and a PanHub catalog page built from the bundled index.
