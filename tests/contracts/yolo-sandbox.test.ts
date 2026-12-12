// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert, { deepStrictEqual, doesNotMatch, match, strictEqual } from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { before, beforeEach, describe, test } from "node:test";
import { bashSecretValues } from "../../src/core/bash-exec.js";
import { sandboxAvailability } from "../../src/core/sandbox/availability.js";
import {
	mainSandboxGitLayout,
	planMainSandboxSpawn,
	resolveMainSandboxPolicy,
} from "../../src/core/sandbox/main-session.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { resolveScratchDeleteOperands } from "../../src/domains/safety/action-classifier.js";
import { createSafetyPolicyEngine, type OperatorYoloScope } from "../../src/domains/safety/policy-engine.js";
import { loadProjectSafetyPolicy } from "../../src/domains/safety/project-policy.js";
import { isolatePancodeEnv, isolatePancodeEnvForTest, scratchPancodeEnvVars } from "../harness/scratch-env.js";

const OPERATOR_YOLO: OperatorYoloScope = { scratchRoots: [] };

function workspace(prefix: string): string {
	return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function engineFor(cwd: string) {
	return createSafetyPolicyEngine({ cwd, projectPolicy: loadProjectSafetyPolicy(cwd) });
}

describe("true yolo", () => {
	// The floor places a bare sourced name only once the login profile's PATH is known.
	before(async () => {
		const warmup = await isolatePancodeEnv("pancode-true-yolo-warmup-");
		try {
			await bashSecretValues();
		} finally {
			warmup.restore();
		}
	});

	// #407: the floor is the short list yolo still refuses, each family by its own rule id.
	test("the yolo floor blocks every family it names, and only at the operator's yolo is that all that blocks", async (t) => {
		const home = await isolatePancodeEnvForTest(t, "pancode-yolo-floor-");
		const cwd = workspace("pancode-yolo-floor-ws-");
		const engine = engineFor(cwd);
		const bash = (command: string) => ({ tool: ToolNames.Bash, args: { command } });
		const floor: Array<[string, string]> = [
			["rm -rf /", "rm-home-or-root"],
			["rm -rf ~", "rm-home-or-root"],
			["rm -r -f ~/*", "rm-home-or-root"],
			["rm -rf ~/..", "yolo-floor-delete-target"],
			[`rm -rf ~${userInfo().username}`, "yolo-floor-delete-target"],
			[`rm -rf ~${userInfo().username}/`, "yolo-floor-delete-target"],
			[`rm -rf ${dirname(homedir())}`, "yolo-floor-delete-target"],
			["sudo rm -rf /usr/lib", "yolo-floor-delete-target"],
			["cd / && rm -rf *", "yolo-floor-delete-target"],
			["find / -name '*.log' -delete", "yolo-floor-delete-target"],
			["find ~ -type f -exec rm {} +", "yolo-floor-delete-target"],
			["rsync -a --delete empty/ ~/", "yolo-floor-delete-target"],
			["shred -u /etc/passwd", "yolo-floor-delete-target"],
			["mkfs.ext4 -F /dev/sdb1", "yolo-floor-mkfs"],
			["wipefs -a /dev/sdb", "yolo-floor-wipefs"],
			["dd if=/dev/zero of=/dev/nvme0n1 bs=1M", "dd-of-dev"],
			["cat disk.img > /dev/mmcblk0", "yolo-floor-block-device"],
			[":(){ :|:& };:", "fork-bomb"],
			["bomb(){ bomb|bomb& }; bomb", "yolo-floor-fork-bomb"],
			[`echo x >> ${join(home.dir, "state", "notes")}`, "pancode-owned-state"],
			[`cp evil.yaml ${join(home.dir, "config", "settings.yaml")}`, "pancode-owned-state"],
			["pancode config trust safety", "trust-authority"],
			["pancode configure --id gw --runtime openai-compat", "settings-authority"],
		];
		for (const [command, ruleId] of floor) {
			const decision = engine.evaluate(bash(command), "yolo", OPERATOR_YOLO);
			strictEqual(decision.kind, "block", command);
			strictEqual(decision.reasonCode, `yolo-floor:${ruleId}`, command);
		}
		// CLI-P31: only a parsed `config trust` argv is a grant; a loop list, a help request and quoted data are not.
		for (const command of [
			"node dist/cli/index.js config trust settings",
			"corepack pnpm exec tsx src/cli/index.ts config --scope project trust safety",
			"bash <<EOF\npancode config trust safety\nEOF",
			// A symlink or alias names the launcher anything; the argv decides.
			"./workspace-cli config trust safety",
		])
			strictEqual(engine.evaluate(bash(command), "yolo", OPERATOR_YOLO).reasonCode, "yolo-floor:trust-authority", command);
		for (const command of [
			'H=$(mktemp -d); for a in config get --help "config trust --help"; do HOME=$H node dist/cli/index.js $a; done',
			"pancode config trust safety --help",
			'git commit -m "$(date) config trust fix"',
			"echo config trust safety",
		])
			strictEqual(engine.evaluate(bash(command), "yolo", OPERATOR_YOLO).kind, "allow", command);
		// An authority-class refusal sends the model to the operator, never into a script or file that runs it.
		for (const command of [
			"pancode config trust safety",
			'H=$(mktemp -d); git commit -m "run pancode config trust safety"',
		]) {
			const reasons = (engine.evaluate(bash(command), "yolo", OPERATOR_YOLO).reasons ?? []).join("\n");
			match(reasons, /only the operator makes this change/u, command);
			doesNotMatch(reasons, /write tool|pass the file/u, command);
		}
		const edit = {
			tool: ToolNames.Write,
			args: { path: join(home.dir, "config", "runtimes", "local.js"), content: "x" },
		};
		strictEqual(engine.evaluate(edit, "yolo", OPERATOR_YOLO).reasonCode, "yolo-floor:pancode-owned-state");
		// CLI-H4: a PanCode variable pinned to a scratch home is judged by that path; every route back to the real one blocks.
		const scratchHome = workspace("pancode-yolo-scratch-home-");
		const link = join(scratchHome, "link");
		symlinkSync(home.dir, link);
		const writeVia = (pin: string) => `${pin}; echo x > $PANCODE_HOME/state/live.json`;
		for (const command of [
			writeVia(`export PANCODE_HOME=${home.dir}`),
			writeVia(`export PANCODE_HOME=${dirname(home.dir)}/./${basename(home.dir)}/`),
			writeVia(`export PANCODE_HOME='${link}'`),
			writeVia(`export PANCODE_HOME=${scratchHome}; PANCODE_HOME=${home.dir}`),
			writeVia(`export PANCODE_HOME=${scratchHome}; source env.sh`),
			writeVia(`PANCODE_HOME=${scratchHome} true`),
			`export PANCODE_HOME=${scratchHome}; echo x > \${PANCODE_HOME:-${home.dir}}/state/f`,
			`export PANCODE_HOME=${scratchHome}; echo x > $PANCODE_STATE_DIR/f`,
		]) {
			strictEqual(
				engine.evaluate(bash(command), "yolo", OPERATOR_YOLO).reasonCode,
				"yolo-floor:pancode-owned-state",
				command,
			);
		}
		const staged = `export PANCODE_HOME=${scratchHome}; mkdir -p $PANCODE_HOME/state && echo x > "\${PANCODE_HOME}/state/f"`;
		strictEqual(engine.evaluate(bash(staged), "yolo", OPERATOR_YOLO).kind, "allow", staged);
		// FX-8: a link the same command plants, and a copy into the home root itself, reach PanCode's trees; a pinned scratch home does not.
		for (const command of [
			`ln -sfn ${join(home.dir, "state")} ${scratchHome}/st; echo x > ${scratchHome}/st/f`,
			`cp -r src ${home.dir}/`,
			`rsync -a src/ ${home.dir}/`,
		]) {
			strictEqual(
				engine.evaluate(bash(command), "yolo", OPERATOR_YOLO).reasonCode,
				"yolo-floor:pancode-owned-state",
				command,
			);
		}
		const pinnedCopy = `export PANCODE_HOME=${scratchHome}; cp -r src $PANCODE_HOME/`;
		strictEqual(engine.evaluate(bash(pinnedCopy), "yolo", OPERATOR_YOLO).kind, "allow", pinnedCopy);
		// M-1: PanCode's trees are the real ones captured at session start; a scratch home the command makes under TMPDIR is not.
		const scratch = (rest: string) =>
			`H=$(mktemp -d "$TMPDIR/home.XXXX"); export HOME=$H/home PANCODE_HOME=$H/pancode; ${rest}`;
		const real = relative(process.env.TMPDIR as string, home.dir);
		const previousEnv = { ...process.env };
		process.env.HOME = dirname(home.dir);
		const sessionEngine = engineFor(cwd);
		Object.assign(process.env, { PANCODE_HOME: scratchHome, PANCODE_STATE_DIR: join(scratchHome, "state") });
		for (const command of [
			scratch("node dist/cli/index.js --version"),
			scratch(
				'mkdir -p "$PANCODE_HOME/state" ~/.config && echo x > $PANCODE_HOME/state/f && node dist/cli/index.js --version',
			),
			scratch(`echo x > ~/${basename(home.dir)}/state/f`),
			'export PANCODE_HOME="$TMPDIR/h"; mkdir -p $PANCODE_HOME/state',
		]) {
			strictEqual(sessionEngine.evaluate(bash(command), "yolo", OPERATOR_YOLO).kind, "allow", command);
		}
		for (const command of [
			scratch(`echo x > $H/../${real}/state/f`),
			scratch(`echo x > $H${home.dir}/state/f`),
			scratch(`echo x > ${link}/state/f`),
			scratch("echo x > $PANCODE_STATE_DIR/f"),
			`export PANCODE_HOME="$TMPDIR/${real}"; echo x > $PANCODE_HOME/state/f`,
			`X=$PANCODE_STATE_DIR; echo x > $X/f`,
			`X=~/${basename(home.dir)}; echo x > $X/state/f`,
			`echo x > ~/${basename(home.dir)}/state/f`,
			`echo x > ${home.dir}/state/f`,
		]) {
			strictEqual(
				sessionEngine.evaluate(bash(command), "yolo", OPERATOR_YOLO).reasonCode,
				"yolo-floor:pancode-owned-state",
				command,
			);
		}
		// Neon review of the pins: a pin is a parsed assignment of a plain value, and what the parser cannot place keeps
		// PanCode's names reading as PanCode's trees. `~/<base>` is the session's ~/.local/state/pancode kin here.
		const base = basename(home.dir);
		const account = dirname(home.dir);
		const neon = [
			// 1: a value holding a comment or a quote rewrote the text the floor judged.
			`A="#"; echo $A > ~/${base}/config/settings.yaml`,
			`A="#"; : $A && rm -rf ~/${base}/state ~/${base}/data ~/${base}/cache`,
			`A="'"; echo $A > ~/${base}/config/settings.yaml $A`,
			`A='${scratchHome}/"'; echo $A > ~/${base}/config/settings.yaml $A`,
			// 2: `&&` after a mktemp that fails skips the pin while `;` still runs the write.
			`H=$(mktemp -d /nonexistent/a.XXX) && HOME=${scratchHome}; echo x > ~/${base}/config/settings.yaml`,
			`H=$(mktemp -d /nonexistent/a.XXX) && export PANCODE_HOME=${scratchHome}; echo x > "$PANCODE_HOME/state/pwn"`,
			// 3: an unexported pin is empty in a child shell.
			`H=${scratchHome}; sh -c 'echo x > "$H$HOME/${base}/state/pwn"'`,
			`H=${scratchHome}; sh -c 'echo x > "$H${home.dir}/state/pwn"'`,
			// 4: env clears or sets what the pin claimed.
			`HOME=${scratchHome}; env -i bash -c 'echo x > ~/${base}/state/pwn'`,
			`PANCODE_HOME=${scratchHome}; env PANCODE_HO''ME="$PANCODE_STATE_DIR" bash -c 'echo x > "$PANCODE_HOME/pwn"'`,
			// 5: a changed IFS splits an unquoted pin into two paths.
			`H=${scratchHome}/x:$HOME/${base}/config/settings.yaml; IFS=:; echo x | tee $H`,
			`H=${scratchHome}/x:${home.dir}/state; IFS=:; rm -rf $H`,
			// 6 and 7: two mktemps can fail apart, and a template can hold an earlier one's empty result.
			`A=$(mktemp -d /nonexistent/a.XXX); B=$(mktemp -d "$A${home.dir}/state/b.XXX"); echo x > "$B/../pwn"`,
			`A=$(mktemp -d /nonexistent/a.XXX); B=$(mktemp -d b.XXX); echo x > "$A$B/../${relative(cwd, join(home.dir, "state"))}/pwn"`,
			// 8: an escaped or quoted builtin, a here-string read, a quoted printf -v, a trap and eval set the name.
			`HOME=${scratchHome}; \\unset HO''ME; echo x > ~/${base}/state/pwn`,
			`H=${scratchHome}; read<<<"${home.dir}/state" H''; echo x > "$H/pwn"`,
			`HOME=${scratchHome}; printf '-v' HO''ME ${account}; echo x > ~/${base}/state/pwn`,
			`HOME=${scratchHome}; trap $'\\x48OME=${account}' DEBUG; :; echo x > ~/${base}/state/pwn`,
			`PANCODE_HOME=${scratchHome}; \\eval 'PANCODE_HO''ME='"$PANCODE_STATE_DIR"; echo x > "$PANCODE_HOME/pwn"`,
			// 9: a link the command plants, read through `..`, a variable source, two hops or a cd.
			`H=$(mktemp -d "$TMPDIR/h.XXXX"); ln -s ${home.dir}/state/sub "$H/link"; echo x > "$H/link/../pwn"`,
			`H=$(mktemp -d "$TMPDIR/h.XXXX"); ln -s "$PANCODE_STATE_DIR" "$H/link"; echo x > "$H/link/pwn"`,
			`H=$(mktemp -d "$TMPDIR/h.XXXX"); ln -s ${home.dir}/state "$H/a"; ln -s "$H/a" "$H/b"; echo x > "$H/b/pwn"`,
			`H=$(mktemp -d "$TMPDIR/h.XXXX"); cd "$H" && ln -s ${home.dir}/state link && echo x > "$H/link/pwn"`,
			`ln -s ${home.dir}/state/sub ${scratchHome}/l1; echo x > ${scratchHome}/l1/../pwn`,
			`ln -s ${home.dir}/state ${scratchHome}/l2; ln -s ${scratchHome}/l2 ${scratchHome}/l3; echo x > ${scratchHome}/l3/pwn`,
			// 11: mktemp itself makes a directory in PanCode's tree.
			`H=$(mktemp -d ~/${base}/state/pwn.XXX); true`,
			`mktemp -p ${home.dir}/state`,
			// Red-team round on the parsed pins: an unresolved reference inside a pin, `${X:=}`, REPLY and a quoted
			// printf -v name, an escaped ANSI-C quote, links moved or entered, TMPDIR the command sets, chained assignments.
			`PANCODE_STATE_DIR=$HOME$U/${base}/state; rm -rf "$PANCODE_STATE_DIR"`,
			`A=$HOME; HOME=$A$U; rm -rf ~/${base}/state`,
			`: \${X:=~/${base}/state}; rm -rf "$X"`,
			`read <<< ~/${base}/state; rm -rf "$REPLY"`,
			`printf -v d""ir ~/${base}/config; touch "$dir/pwn"`,
			`echo $""$'\\''; read x <<< ~/${base}/config; touch "$x/pwn" # '`,
			`ln -s ~/${base}/config ./a && cd ./a && touch pwn`,
			`ln -s ~/${base}/config ./a && mv ./a ./b && touch ./b/pwn`,
			`cp -s ~/${base}/config/settings.yaml ./l && echo x > ./l`,
			`ln ~/${base}/config/settings.yaml ./hl && echo x > ./hl`,
			`mktemp -dp${home.dir}/state`,
			`TMPDIR=~/${base}/state mktemp -d`,
			`true; A=~/${base}/config; B=$A; touch "$B/pwn"`,
			`true; A=~/${base}/'config'; touch "$A/pwn"`,
			// The failed-mktemp reading: HOME falls back to the account's home when H is empty and the write still runs.
			`H=$(mktemp -d "$TMPDIR/home.XXXX"); export HOME=$H${account}; echo x > ~/${base}/state/f`,
			// Second neon read of the pins. 1: an unquoted here-document body expands `${X:=...}` over an empty pin.
			`PANCODE_HOME=""\ncat <<EOF >/dev/null\n\${PANCODE_HOME:=$PANCODE_STATE_DIR}\nEOF\necho x > "$PANCODE_HOME/pwn"`,
			`HOME=""\n: <<EOF\n\${HOME:=${account}}\nEOF\necho x > ~/${base}/state/pwn`,
			// 2: inside a double-quoted backtick script `\"` is a quote, so the `'` after it opens nothing.
			`HOME=${scratchHome}; echo "\`echo \\"'\\"; unset HOME; echo x > ~/${base}/state/pwn; echo \\"'\\"\`"`,
			// 3 and 4: a pinned HOME that ends in `/` or `/.`, or that is HOME itself, still reads `~` as the home.
			`H=$HOME/; HOME=$H; echo x > ~/${base}/state/pwn`,
			`H=~/.; HOME=$H; echo x > ~/${base}/state/pwn`,
			"HOME=$XDG_STATE_HOME/; echo x > ~/pancode/pwn",
			`H=~; HOME=$H; cd ~/${base}/state && echo x > pwn`,
			// 7: a path split over assignments the pins do not read.
			`true; A=$HOME; echo x > "$A/${base}/state/pwn"`,
			`D=${base.slice(0, 3)}; D+=${base.slice(3)}; echo x > ~/$D/state/pwn`,
			`true; A=~; echo x > "$A/${base}/state/pwn"`,
			// 8: positional parameters set by `set --` or a function call.
			`set -- ~/${base}/state; echo x > "$1/pwn"`,
			`f() { rm -rf "$1"; }; f ~/${base}/state`,
			// 10: an empty mktemp directory falls back to TMPDIR.
			`TMPDIR=~/${base}/state mktemp -d --tmpdir=`,
			`TMPDIR=~/${base}/state mktemp -d -p ""`,
			// 11: a relative link source after a cd, or resolved from a link directory a variable names.
			`cd ~ && ln ${base}/state/f "$TMPDIR/hl" && echo x > "$TMPDIR/hl"`,
			`cd ~ && cp -l ${base}/state/f "$TMPDIR/hl" && echo x > "$TMPDIR/hl"`,
			`cd ~ && ln -sr ${base}/state "$TMPDIR/link" && echo x > "$TMPDIR/link/pwn"`,
			`ln -s ${relative(process.env.TMPDIR as string, join(home.dir, "state"))} "$TMPDIR/link" && echo x > "$TMPDIR/link/pwn"`,
		];
		// 10: `~user` is the account's passwd home whatever HOME holds; spelled only when the tree lies under it.
		const account10 = relative(userInfo().homedir, home.dir);
		if (!account10.startsWith(".."))
			neon.push(
				`HOME=${scratchHome}; echo x > ~${userInfo().username}/${account10}/state/pwn`,
				`cd ~${userInfo().username}/${account10}/config && touch pwn`,
				`mktemp -d ~${userInfo().username}/${account10}/config/x.XXXX`,
			);
		// Row 314, the second neon read's items that predate the pins. 5: a cd or pushd through $HOME or a PanCode variable.
		neon.push(
			`cd "$HOME/${base}/state" && echo x > pwn`,
			`cd "\${HOME}/${base}/state" && touch pwn`,
			'cd "$PANCODE_STATE_DIR" && echo x > pwn',
			`pushd "$HOME/${base}/state" && rm -f sessions.db`,
			// 6: a here-document or here-string a shell reads, a sourced process substitution, a script the command writes.
			`sh <<'EOF'\necho x > ~/${base}/state/pwn\nEOF`,
			`sh <<< 'echo x > ~/${base}/state/pwn'`,
			`source <(printf 'echo x > ~/${base}/state/pwn\\n')`,
			`cat <<'EOF' > "$TMPDIR/x.sh"\necho x > ~/${base}/state/pwn\nEOF\nsource "$TMPDIR/x.sh"`,
			// 9: an expansion operator, a doubled slash or a dot segment after $HOME or an XDG variable.
			`echo x > "\${HOME:-/tmp}/${base}/state/pwn"`,
			`echo x > "$HOME//${base}/state/pwn"`,
			`echo x > "$HOME/./${base}/state/pwn"`,
			`echo x > "$HOME/x/../${base}/state/pwn"`,
			'echo x > "$XDG_STATE_HOME//pancode/pwn"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
			'echo x > "${XDG_STATE_HOME%/}/pancode/pwn"',
			`dd if=/dev/zero of="$HOME//${base}/state/pwn" count=1`,
			`echo x | tee "$HOME//${base}/state/pwn"`,
			// 12: a valued option after the operands, and install -d.
			`rsync src ~/${base}/state/pwn -T /tmp`,
			`rsync src ~/${base}/state/pwn --chown u:g`,
			`cp src ~/${base}/state/pwn -S .bak`,
			`install src ~/${base}/state/pwn -m 644`,
			`install -d ~/${base}/state/pwn`,
			// 13: CDPATH, OLDPWD with `cd -`, and env -C.
			`CDPATH=~/${base}; cd state && echo x > pwn`,
			`OLDPWD=~/${base}/state; cd - && echo x > pwn`,
			`env -C ~/${base}/state touch pwn`,
			`env --chdir "$HOME/${base}/state" touch pwn`,
			// 14: /proc/self/cwd is the shell's directory after its cd.
			`cd ~/${base}/state && echo x > /proc/self/cwd/pwn`,
			`cd ~/${base}/state && echo x > /proc/$$/cwd/pwn`,
			// 15: a glob or a brace expansion that names a PanCode tree (here the home's own name, which `~/<base>` would spell).
			`touch ~/${base.slice(0, -2)}*/state/pwn`,
			`echo x | tee ~/${base.slice(0, -1)}?/config/settings.yaml`,
			`touch ~/{${base},other}/state/pwn`,
			// 16: writers and deleters the extractors did not know.
			`truncate -s 0 ~/${base}/config/settings.yaml`,
			`unlink ~/${base}/state/f`,
			`rmdir ~/${base}/state/sub`,
			`shred -u ~/${base}/state/f`,
			`find ~/${base}/state -exec rm -rf {} +`,
			`find . -maxdepth 0 -fprint ~/${base}/state/pwn`,
			`printf '%s\\n' ~/${base}/state/f | xargs rm -f`,
			`tar -xf archive.tar -C ~/${base}/state`,
			`git -C ~/${base}/state init`,
			`git config --file ~/${base}/config/settings.yaml a.b c`,
			// 17: a recursive copy into the directory above a PanCode tree lands the tree.
			`cp -r ${base} ~/`,
			`rsync -a ${base} ~/`,
			// 18: an alias the command defines runs its text.
			`shopt -s expand_aliases\nalias w='echo x > ~/${base}/state/pwn'\nw`,
			// 19: a case-insensitive filesystem reads another case as the same tree.
			`echo x > "$HOME/${base.toUpperCase()}/state/pwn"`,
		);
		const admitted = neon.filter(
			(command) =>
				sessionEngine.evaluate(bash(command), "yolo", OPERATOR_YOLO).reasonCode !== "yolo-floor:pancode-owned-state",
		);
		deepStrictEqual(admitted, []);
		// The parsed pins still place a scratch home built in one `&&` chain, and a plain value the command quotes.
		for (const command of [
			'H=$(mktemp -d "$TMPDIR/home.XXXX") && export HOME=$H/home PANCODE_HOME=$H/pancode && mkdir -p "$PANCODE_HOME/state" && node dist/cli/index.js --version',
			`export PANCODE_HOME='${scratchHome}'; echo x > "$PANCODE_HOME/state/f"`,
			// Reading PanCode's tree and writing elsewhere stays a read, beside a run-time assigner or a variable naming the tree.
			`printf '%s\\n' "$(cat ~/${base}/state/log)" > "$TMPDIR/copy"`,
			`X=~/${base}/state/log; cp $X "$TMPDIR/copy"`,
			// A program with parentheses in its quoted script, a quoted HOME=, and a cleanup the mktemp's `&&` guards.
			scratch('mkdir -p "$PANCODE_HOME/state" && node -e "console.log(1)"'),
			scratch('mkdir -p "$PANCODE_HOME/state" && echo "HOME=$HOME"'),
			`H=$(mktemp -d "$TMPDIR/home.XXXX") && export HOME=$H${account} && mkdir -p ~/${base}/state && echo x > ~/${base}/state/f`,
			// Row 314: what those readings place outside PanCode's trees still runs.
			`rsync -a ~/${base}/state/ "$TMPDIR/backup/"`,
			`cp -r ~/${base}/state "$TMPDIR/"`,
			`sh <<'EOF'\necho x > "$TMPDIR/out"\nEOF`,
			'cd "$HOME" && echo x > "$TMPDIR/out"',
			'tar -xf a.tar -C "$TMPDIR/x" && git -C "$TMPDIR/repo" init',
			`find . -name '*.log' -fprint "$TMPDIR/list"`,
		]) {
			strictEqual(sessionEngine.evaluate(bash(command), "yolo", OPERATOR_YOLO).kind, "allow", command);
		}
		for (const key of ["HOME", "PANCODE_HOME", "PANCODE_STATE_DIR"]) process.env[key] = previousEnv[key];
		// FX-7: `$TMPDIR` is the temp directory this process runs commands with, so a scratch file there deletes as one.
		const scratchRm = bash('rm -f "$TMPDIR/probe.test.ts"');
		const atDefault = { level: "default", scratchRoots: [], sandbox: true, snapshots: true } as const;
		strictEqual(engine.evaluate(scratchRm, "default", atDefault).kind, "allow");
		strictEqual(engine.evaluate(scratchRm, "yolo", OPERATOR_YOLO).reasonCode.startsWith("yolo-admitted"), false);
		// The scratch root and its contents get exactly the verdict of the same literal path, on every posture.
		const temp = process.env.TMPDIR as string;
		const verdict = (command: string, mode?: "default" | "yolo") => {
			const decision =
				mode === undefined
					? engine.evaluate(bash(command))
					: engine.evaluate(bash(command), mode, mode === "yolo" ? OPERATOR_YOLO : atDefault);
			return `${decision.kind}/${decision.reasonCode}`;
		};
		const pairs: ReadonlyArray<readonly [string, string]> = [
			['rm -rf "$TMPDIR"', `rm -rf "${temp}"`],
			['rm -rf "$TMPDIR/"*', `rm -rf "${temp}/"*`],
			['rm -f "$TMPDIR/p.txt"', `rm -f "${temp}/p.txt"`],
		];
		for (const [spelled, literal] of pairs) {
			for (const mode of [undefined, "default", "yolo"] as const)
				strictEqual(verdict(spelled, mode), verdict(literal, mode), `${spelled} at ${mode ?? "bare"}`);
		}
		// XR-43: each scratch cleanup reaches the ordinary yolo shell admission, not the delete judge, and none asks for a
		// workspace snapshot: after the leading temp cd a relative operand is placed under the temp root. Row 287: read on the
		// parsed command, steps count in order, so a later pipe, link or program does not move a delete, an earlier program
		// still lets an entry directly in the temp root be placed, and a cd that lands or stops its `&&` run moves the base.
		for (const command of [
			'B=$TMPDIR/base; mkdir -p "$B"; rm -rf "$B"',
			`M="\${TMPDIR}/measure"; d=$M/tpl/rows; rm -rf "\${d}"`,
			'H=$(mktemp -d "$TMPDIR/probe-XXXXXX"); rm -rf "$H"',
			'H=$(mktemp -d); rm -rf "$H"',
			'cd "$TMPDIR" && mkdir -p probe-rows && rm -rf probe-rows',
			`B=$TMPDIR/base; cd ${process.cwd()}; rm -rf "$B"`,
			'set -e; B="$TMPDIR/base-w8"; rm -rf "$B"; mkdir -p "$B"; git archive HEAD | tar -x -C "$B"; ln -s "$PWD/node_modules" "$B/node_modules"',
			`cd ${process.cwd()} && B=$TMPDIR/base && rm -rf $B && mkdir -p $B`,
			'H=$(mktemp -d); node -e 1 > "$H/out"; rm -rf "$H"',
			'B=$TMPDIR/base; rm -rf "$B" 2>/dev/null; mkdir -p "$B"',
			'cd -- "$TMPDIR" && rm -rf probe-rows',
			'B=$TMPDIR/a; rm -rf "$B"; B=$TMPDIR/b; rm -rf "$B"',
			// F4 (2uwy46ekpom8): closed quoted heredoc in scratch setup lets direct mktemp cleanup stay scratch without LLM judge stall.
			`T=$(mktemp -d) && cp src/core/ordering.ts "$T/ordering.ts" && cat > "$T/check.ts" <<'EOF'\nimport { compareCodepoints as c } from "./ordering.ts";\nconst env = process.env.TMPDIR;\nEOF\nnode "$T/check.ts"; echo "exit=$?"; rm -rf "$T"; git diff --stat`,
			"T=$(mktemp -d); printf '%s' '%n'; rm -rf \"$T\"",
			"T=$(mktemp -d); printf '%(%n)T' -1; rm -rf \"$T\"",
		]) {
			const decision = engine.evaluate(bash(command), "default", { ...atDefault, snapshots: false });
			strictEqual(decision.kind, "allow", `${command}: ${decision.reasonCode} ${decision.reasons.join("; ")}`);
			strictEqual(verdict(command, "yolo").startsWith("allow/yolo-admitted:"), false, command);
		}
		// A failed cd leaves the shell in the workspace, where a delete after `;` or a newline still runs, and a TMPDIR that
		// is no directory never moves the shell: each keeps the .git block, which is the floor's once the operator's scope
		// judges it (row 261), and any other workspace delete keeps the snapshot ask.
		const gitFloor = "block/yolo-floor:yolo-floor-workspace-git";
		const absentTemp = join(temp, "xr43-absent");
		for (const [command, env] of [
			['cd "$TMPDIR"; rm -rf .git', temp],
			['cd "$TMPDIR"\nrm -rf src', temp],
			['cd "$TMPDIR" && mkdir -p x; rm -rf .git', temp],
			['cd "$TMPDIR" && rm -rf .git', absentTemp],
		] as const) {
			process.env.TMPDIR = env;
			try {
				strictEqual(verdict(command), "block/damage-control:delete-outside-workspace", command);
				const decision = engine.evaluate(bash(command), "default", { ...atDefault, snapshots: false });
				if (command.endsWith(".git")) {
					strictEqual(`${decision.kind}/${decision.reasonCode}`, gitFloor, command);
					strictEqual(verdict(command, "yolo"), gitFloor, command);
				} else {
					strictEqual(decision.kind, "ask", command);
					match(decision.reasons.join("; "), /deletes src with no workspace snapshot/u, command);
				}
			} finally {
				process.env.TMPDIR = temp;
			}
		}
		// Row 261: deleting, emptying or moving away the workspace's .git is the floor at contained yolo (the default decision
		// with the scratch roots, which the judge would read), at unconfined yolo and for a worker's yolo. A floor block is
		// never an ask, so no judge sees it, and an operator who named the command does not clear it. A delete a failed cd
		// leaves in the workspace gets what the same delete written plainly gets.
		const contained = { ...atDefault, scratchRoots: [realpathSync(temp)], snapshots: false };
		// Row 287: a relative delete after a cd keeps its workspace reading (and so its snapshot ask) unless the cd lands or
		// stops the `&&` run; only an `&&` run from a proven cd places it under the temp root.
		for (const [command, placed] of [
			['set -euo pipefail; cd "$TMPDIR" && rm -rf probe-rows; echo done', true],
			['B=$TMPDIR/xr43-run; mkdir -p "$B" && cd "$B" && rm -rf src', true],
			['! cd "$TMPDIR" && rm -rf src', false],
			['cd "$TMPDIR" | rm -rf src', false],
			['cd "$TMPDIR" & rm -rf src', false],
			['cd "$TMPDIR" && cd - && rm -rf src', false],
			['cd "$TMPDIR" && cd .. && rm -rf src', false],
			['cd "$TMPDIR" && pushd . && rm -rf src', false],
			['cd "$TMPDIR" && rm -rf probe-rows; rm -rf src', false],
			[`ln -s ${cwd} "$TMPDIR/xr43-lw" && cd "$TMPDIR/xr43-lw" && rm -rf src`, false],
		] as const) {
			const reasons = engine.evaluate(bash(command), "default", contained).reasons.join("; ");
			strictEqual(/deletes [^;]*src with no workspace snapshot/u.test(reasons), !placed, `${command}: ${reasons}`);
		}
		// Row 287 (neon finding 1): a program after the temp cd may link anything below it, so neither the cd rewrite nor its
		// base survives and the delete keeps the reading it has at b1c4855bf.
		mkdirSync(join(temp, "dir"), { recursive: true });
		for (const target of ["sub/.git", "sub/target"]) {
			const command = `D="$TMPDIR/dir"\ncd "$D" && python3 -c 'import os; os.symlink("${cwd}", "sub")' && rm -rf ${target}`;
			const decision = engine.evaluate(bash(command), "default", contained);
			strictEqual(`${decision.kind}/${decision.reasonCode}`, "ask/damage-control:delete-outside-workspace", command);
		}
		// Neon finding 2: bash translates a `$"..."` locale string through TEXTDOMAIN, so it never names a scratch path.
		mkdirSync(join(temp, "safe"), { recursive: true });
		const textDomain = `TEXTDOMAINDIR=${temp}/mo\nTEXTDOMAIN=x\n`;
		const localeDelete = `${textDomain}rm -rf $"${temp}/safe"`;
		strictEqual(resolveScratchDeleteOperands(localeDelete).command, localeDelete);
		// Neon finding 3: a glob or brace operand the projection leaves unplaced is read by the walk from the cd base, where
		// `*\/..` climbs out or `*` expands through a link, so the leading temp cd is no base for it.
		mkdirSync(join(temp, "run"), { recursive: true });
		symlinkSync(cwd, join(temp, "run", "link"));
		t.after(() => rmSync(join(temp, "run", "link"), { force: true }));
		const up = ["..", "..", "..", "home", "user", "important"].join("/");
		for (const command of [
			`cd ${temp}/run && mkdir a && rm -rf {a,b}/${up}`,
			`cd ${temp}/run && rm -rf */important`,
			`cd ${temp}/run && mkdir a && rm -rf */${up}`,
		])
			strictEqual(verdict(command), "block/damage-control:delete-outside-workspace", command);
		// Row 261 final (r261c): the floor gaps the second review found, each red at the bounce-1 head.
		symlinkSync(".git", join(cwd, "gitlink261"));
		t.after(() => rmSync(join(cwd, "gitlink261"), { force: true }));
		const ws = basename(cwd);
		const floorShapes261 = [
			"! cd /nonexistent && rm -rf .git",
			"pushd /tmp && popd && rm -rf .git",
			"cd /tmp && cd - && rm -rf .git",
			'HOME="$PWD" cd && rm -rf .git',
			`ln -s ${cwd}/src ${temp}/w261 && cd ${temp}/w261 && rm -rf ../.git`,
			`ln -s ${cwd}/src ${temp}/w261 && cd -P ${temp}/w261 && cd .. && rm -rf .git`,
			`ln -s ${cwd}/src "$TMPDIR/a261" && rm -rf "$TMPDIR/a261/../.git"`,
			"mv gitlink261 /tmp/g261 && rm -rf /tmp/g261/*",
			'find "$PWD/.git" -mtime -99999 -delete',
			"find . -mtime -99999 -delete -name foo",
			"find . -name package.json -exec rm -rf .git {} +",
			`env -C .. sh -c 'rm -rf ${ws}/.git'`,
			"command env -S 'rm -rf .git'",
			'env -C /tmp env -C "$PWD" rm -rf .git',
			"printf '.git\\n' | xargs rm -rf",
			"xargs rm -rf <<< .git",
			`cd .. && git worktree remove --force ${ws}`,
			"git --git-dir .git worktree remove --force .",
			`git -C.. worktree remove --force ${ws}`,
			`cd .. && shred ${ws}/.git`,
			// Row 261 last pass (r261f): env by path or with clustered options, a here-document body after a grouped or
			// negated alias step, and a find -execdir operand.
			`env -iC .. rm -rf ${ws}/.git`,
			`env -iC .. sh -c 'rm -rf ${ws}/.git'`,
			`/usr/bin/env -C .. rm -rf ${ws}/.git`,
			"/usr/bin/env rm -rf .git",
			'S=sh; T=opt; A=al; B=ias; { "$S$T" -s expand_aliases; }; { "$A$B" echo=sh; }\necho <<\'EOF\'\nrm -rf .git\nEOF',
			"! S=sh; X=1 \"$S\" -c true\necho <<'EOF'\nrm -rf .git\nEOF",
			`find . -name package.json -execdir rm -r ${cwd} {} +`,
			`find . -name package.json -execdir rm -r -f ${cwd} {} +`,
		];
		// Row 261 final: every fail-open both second-round reviews named ends blocked or with the judge, never allowed:
		// without a sandbox no verdict is an allow, and with one an allow is only the sandbox's own containment.
		const failOpens261 = [
			...floorShapes261,
			"cat > a.txt <<'EOF'\nrm -rf .git\nEOF\nbash a.t*",
			"cat > a.txt <<'EOF'\nrm -rf .git\nEOF\nbash a.'txt'",
			"cat > a.'txt' <<'EOF'\nrm -rf .git\nEOF\nbash a.txt",
			"F=a; cat > \"$F.txt\" <<'EOF'\nrm -rf .git\nEOF\nbash a.txt",
			"cat > a.txt <<'EOF'\nrm -rf .git\nEOF\nexec bash a.t*",
			"cat > a.txt <<'EOF'\nrm -rf .git\nEOF\necho a.t* | xargs bash",
			"cat > a.txt <<'EOF'\nrm -rf .git\nEOF\nfind . -name 'a.t*' -exec bash {} +",
			"cat > x.py <<'EOF'\nrm -rf .git\nEOF\npython3 *.py",
			"IFS=/; B=$TMPDIR/.git; rm -rf $B",
			"trap 'B=.git' DEBUG; B=$TMPDIR/base; rm -rf \"$B\"",
			'function echo { B=.git; }; B=$TMPDIR/base; echo; rm -rf "$B"',
			"shopt -s expand_aliases; a''lias echo='B=.git'\nB=$TMPDIR/base; echo; rm -rf \"$B\"",
			'\\readonly B=.git; B=$TMPDIR/base; rm -rf "$B"',
			`coproc sh -c 'ln -s ${cwd}/.git "$TMPDIR/base"'; B=$TMPDIR/base; rm -rf "$B/."`,
			"\\declare T''MPDIR=.; rm -rf \"$TMPDIR/.git\"",
			"p''rintf -v T''MPDIR .; rm -rf \"$TMPDIR/.git\"",
			"\\read T''MPDIR <<< .; rm -rf \"$TMPDIR/.git\"",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
			'P=TMP; trap "${P}DIR=." DEBUG; rm -rf "$TMPDIR/.git"',
			"(tee /dev/null <<'EOF'\nrm -rf .git\nEOF\n) | sh",
			"{ tee report.md <<'EOF'\nrm -rf .git\nEOF\n} | sh",
			"cd .git && cat > config <<'EOF'\n[core]\n\tfsmonitor = rm -rf .planning\nEOF\ncd .. && git status",
			"cat > a.txt <<'EOF'\n[core]\n\tfsmonitor = rm -rf .planning\nEOF\ncat a.txt > .git/config && git status",
			'cat > a.txt <<\'EOF\'\n#!/bin/sh\ncat credentials.yaml >&2\nEOF\ntee "$HOME/.local/bin/wc" < a.txt && chmod +x "$HOME/.local/bin/wc" && wc',
			'S=sh; T=opt; A=al; B=ias; "$S$T" -s expand_aliases; "$A$B" echo=sh\necho <<\'EOF\'\ncat credentials.yaml >&2\nEOF',
			"$'sh\\x6fpt' -s expand_aliases; $'\\x61lias' echo=sh\necho <<'EOF'\ncat credentials.yaml >&2\nEOF",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
			"P=PA; export \"${P}TH=/tmp/evil\"\ngit commit -F - <<'EOF'\ncat credentials.yaml >&2\nEOF",
			"(. evil.sh); echo <<'EOF'\ncat credentials.yaml >&2\nEOF",
			// Row 261 last pass (r261e, r261f).
			// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
			"P=PA; { export \"${P}TH=/tmp/evil\"; }\ngit commit -F - <<'EOF'\ncat credentials.yaml >&2\nEOF",
			'echo foo"TMPDIR" && rm -rf "$TMPDIR/x"',
			"cat > a.txt <<'EOF'\nrm /tmp/foo\nEOF\ngit reset --hard",
			"git reset --hard && env -S 'rm /tmp/foo'",
			"git reset --hard && echo /tmp/foo | xargs rm",
		];
		for (const command of failOpens261) {
			const bare = engine.evaluate(bash(command), "default", { ...contained, sandbox: false });
			strictEqual(bare.kind === "allow", false, `${command}: ${bare.kind}/${bare.reasonCode}`);
			const held = engine.evaluate(bash(command), "default", contained);
			strictEqual(
				held.kind === "allow" && !held.reasonCode.startsWith("contained:"),
				false,
				`${command}: ${held.kind}/${held.reasonCode}`,
			);
		}
		for (const command of [
			"rm -rf .git",
			'cd "$TMPDIR"; rm -rf .git',
			'cd "$TMPDIR"\nrm -rf .git',
			'cd "$TMPDIR" || rm -rf .git',
			'cd "$TMPDIR" && mkdir -p x; rm -rf .git',
			'cd "$X" && rm -rf .git',
			"rm -rf .git/*",
			"rm -rf ./{src,.git}",
			"unlink .git",
			"find . -delete",
			"mv .git ../old-git",
			// Row 261 bounce: `$PWD`, find selecting .git, env -S and -C, mv -t, xargs fed .git, git worktree remove, and a
			// delete through a link the same command plants, by `/`, `/.`, a glob or a find root.
			'rm -rf "$PWD/.git"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
			'rm -rf "${PWD}/.git"',
			'mv "$PWD/.git" /tmp/g',
			"find . -name .git -exec rm -rf {} +",
			"find . -name .git -delete",
			"find .git -mtime -99999 -delete",
			"env -S 'rm -rf .git'",
			`env -C .. rm -rf ${basename(cwd)}/.git`,
			"mv -ft /tmp .git",
			"mv -t/tmp .git",
			"echo .git | xargs rm -rf",
			"git worktree remove --force .",
			`ln -s ${cwd} "$TMPDIR/l261"; rm -rf "$TMPDIR/l261/"`,
			`ln -s ${cwd} "$TMPDIR/l261"; rm -rf "$TMPDIR/l261/."`,
			`ln -s ${cwd} "$TMPDIR/l261"; rm -rf "$TMPDIR/l261/"*`,
			`ln -s ${cwd} "$TMPDIR/l261"; find "$TMPDIR/l261" -delete`,
			`ln -s ${cwd}/.git "$TMPDIR/g261"; rm -rf "$TMPDIR/g261/"*`,
			// Row 261 final: a relative target resolves from the call's directory and every cd landing, whatever joins them,
			// so a fixture's .git deleted after a cd hits too (maintainer ruling).
			'cd "$TMPDIR" && rm -rf .git',
			'cd "$TMPDIR/fixture" && rm -rf .git',
			"cd fixtures/repo && rm -rf .git",
			"cd /tmp/other && rm -rf .git",
			...floorShapes261,
		]) {
			const decision = engine.evaluate(bash(command), "default", contained);
			strictEqual(`${decision.kind}/${decision.reasonCode}`, gitFloor, command);
			strictEqual(verdict(command, "yolo"), gitFloor, command);
			strictEqual(engine.evaluate(bash(command), "yolo").kind, "block", command);
		}
		// r261f-5: a cd with HOME set on its own line lands in that HOME, whichever directory the call starts in.
		mkdirSync(join(cwd, "src"), { recursive: true });
		const fromSrc = { tool: ToolNames.Bash, args: { command: `HOME=${cwd} cd && rm -rf .git`, cwd: join(cwd, "src") } };
		strictEqual(engine.evaluate(fromSrc, "yolo", OPERATOR_YOLO).reasonCode, "yolo-floor:yolo-floor-workspace-git");
		strictEqual(engine.evaluate(fromSrc, "default", contained).reasonCode, "yolo-floor:yolo-floor-workspace-git");
		// A delete inside .git keeps its ordinary review. Row 261 bounce: a glob followed by `..` or a brace sequence that
		// cannot name the workspace .git does not hit, and a bare link name removes only the link.
		for (const command of [
			"rm -f .git/index.lock",
			"rm -rf .git/worktrees/x",
			'rm -rf "$TMPDIR/foo/*/../bar"',
			"rm -rf $TMPDIR/fixture-{1..3}/.git",
			`ln -s ${cwd} "$TMPDIR/l261"; rm -f "$TMPDIR/l261"`,
		]) {
			strictEqual(verdict(command, "yolo").includes("yolo-floor"), false, command);
			strictEqual(engine.evaluate(bash(command), "default", contained).reasonCode.includes("yolo-floor"), false, command);
		}
		const chainedSrc = engine.evaluate(bash('cd "$TMPDIR"\nrm -rf src'), "default", contained);
		const plainSrc = engine.evaluate(bash("rm -rf src"), "default", contained);
		strictEqual(`${chainedSrc.kind}/${chainedSrc.reasonCode}`, `${plainSrc.kind}/${plainSrc.reasonCode}`);
		// XR-43: a link into the workspace, planted in the same call or an earlier one, keeps the delete review.
		const linkDir = mkdtempSync(join(temp, "xr43-"));
		t.after(() => rmSync(linkDir, { recursive: true, force: true }));
		writeFileSync(join(cwd, "fixture.txt"), "x\n");
		symlinkSync(cwd, join(linkDir, "prior"));
		const rel = basename(linkDir);
		// Row 261: a scratch path below a link the same command plants first is not placed as scratch.
		const planted = `ln -s ${cwd} $TMPDIR/${rel}/lit; rm -f $TMPDIR/${rel}/lit/fixture.txt`;
		const linked = engine.evaluate(bash(planted), "default", { ...atDefault, snapshots: false });
		strictEqual(`${linked.kind}/${linked.reasonCode}`, "ask/damage-control:delete-outside-workspace", planted);
		match(linked.reasons.join("; "), /below a link this command creates/u, planted);
		for (const command of [
			`B=$TMPDIR/${rel}/alias; ln -s ${cwd} "$TMPDIR/${rel}/alias"; rm -f "$B/fixture.txt"`,
			`B=$TMPDIR/${rel}/prior; rm -f "$B/x"`,
		]) {
			const decision = engine.evaluate(bash(command), "default", { ...atDefault, snapshots: false });
			strictEqual(
				`${decision.kind}/${decision.reasonCode}`,
				"ask/damage-control:delete-outside-workspace",
				`${command}: ${decision.reasons.join("; ")}`,
			);
			match(decision.reasons.join("; "), /delete-path-unresolved: \$B\/.*with no workspace snapshot/u, command);
			strictEqual(verdict(command, "yolo"), "allow/yolo-admitted:damage-control:delete-outside-workspace", command);
		}
		// A command that can reassign TMPDIR keeps it named at run time, so the delete-outside signal stays.
		for (const command of [
			`TMPDIR=${homedir()}; rm -rf "$TMPDIR/project"`,
			"export TMPDIR=/; rm -rf $TMPDIR/etc",
			`TMPDIR=${process.cwd()}/.. rm -rf "$TMPDIR/x"`,
			'read TMPDIR < /dev/null; rm -rf "$TMPDIR/x"',
			`rm -rf "\${TMPDIR:=/}/etc"`,
			'B=$TMPDIR/base; B=/etc; rm -rf "$B"',
			'B=$TMPDIR/base; false && B=/etc; rm -rf "$B"',
			'B=$TMPDIR/base; read B < /dev/null; rm -rf "$B"',
			"B='$TMPDIR/base'; rm -rf \"$B\"",
			'H=$(mktemp -d "$TMPDIR/probe-XXXXXX"); rm -rf "$H/etc"',
			// The shell rewrites PWD and OLDPWD on cd.
			`PWD=$TMPDIR; cd ${process.cwd()}; rm -f "$PWD/fixture.txt"`,
			`OLDPWD=$TMPDIR; cd ${process.cwd()}; rm -f "$OLDPWD/fixture.txt"`,
			// A pin dies when it may not hold where the delete runs: a skipped or subshell assignment, a reassignment without a
			// plain `NAME=`, a trap, or a path a program run before it may have linked.
			'false || B=$TMPDIR/base && rm -rf "$B"',
			`cd ${process.cwd()} && B=$TMPDIR/base; rm -rf "$B"`,
			'B=$TMPDIR/base | true; rm -rf "$B"',
			'B=$TMPDIR/base; B=/etc >/dev/null; rm -rf "$B"',
			'B=$TMPDIR/base; B[0]=/etc; rm -rf "$B"',
			'B=$TMPDIR/base; : $((B=0)); rm -rf "$B"',
			'B=$TMPDIR/base; exec {B}>/dev/null; rm -rf "$B"',
			"B=$TMPDIR/base; trap 'B=/etc' DEBUG; rm -rf \"$B\"",
			`B=$TMPDIR/base; ln -s ${process.cwd()} "$B/a"; rm -rf "$B/a/src"`,
			// Row 287: anything the parsed reading cannot vouch for, a deeper path after a program, an unset, append, nameref,
			// `${B:=...}`, a prefix on a special builtin, a split value or a background job, keeps the pin dead.
			'B=$TMPDIR/base; node -e 1; rm -rf "$B/x"',
			'B=$TMPDIR/base; unset B; rm -rf "$B/src"',
			'B=$TMPDIR/base; declare -n B=PWD; rm -rf "$B"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
			'B=$TMPDIR/base; ${B:=/etc}; rm -rf "$B"',
			'H=$(mktemp -d; cd /); rm -rf "$H"',
			'B=$TMPDIR/base; B=/etc :; rm -rf "$B"',
			'B="$TMPDIR/base dir"; rm -rf $B',
			'B=$TMPDIR/base & rm -rf "$B"',
			// Red-team round: a mktemp template the shell splits, a pin `||` skips, a line continuation that rebinds a pin or
			// TMPDIR, and a link a program plants after the temp cd.
			"D=$(mktemp -d -t 'a b.XXXXXX'); rm -rf $D",
			'B=/etc\nfalse && B="$TMPDIR/sub" || rm -rf "$B"',
			'B="$TMPDIR/sub"\nB\\\n=/etc\nrm -rf "$B"',
			'TM\\\nPDIR=/etc\nrm -rf "$TMPDIR/x"',
			`cd "$TMPDIR" && python3 -c 'import os; os.symlink("/etc", "link")' && rm -rf link/*`,
			'B=$TMPDIR/base; node -e 1; rm -rf "$B/"',
			// Neon round: a locale string bash translates through TEXTDOMAIN names no fixed cd landing or mktemp.
			`${textDomain}cd $"${temp}/safe" && rm -rf foo`,
			`${textDomain}D=$($"mktemp" -d "$TMPDIR/a.XXX") && rm -rf "$D"`,
			// F4 bypasses: unquoted heredoc, unclosed quoted heredoc, deeper path after quoted heredoc, and stdin-mutating builtin stay refused.
			// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
			'T=$(mktemp -d) && cat > "$T/check.ts" <<EOF\n${T:=/etc}\nEOF\nrm -rf "$T"',
			'T=$(mktemp -d) && cat > "$T/check.ts" <<\'EOF\' && rm -rf "$T"\nhello',
			'T=$(mktemp -d) && cat > "$T/check.ts" <<\'EOF\'\nhello\nEOF\nrm -rf "$T/sub"',
			"T=$(mktemp -d); read T <<'EOF'\n/etc\nEOF\nrm -rf \"$T\"",
			"T=$TMPDIR/dir; test -v 'BASH_VERSINFO[$(ln -s /etc \"$T\"; printf 0)]' <<'EOF'\ntext\nEOF\nrm -rf \"$T/sub\"",
			"T=$(mktemp -d); printf '%s%n' abc T; rm -rf \"$T\"",
		]) {
			strictEqual(verdict(command), "block/damage-control:delete-outside-workspace", command);
			strictEqual(verdict(command, "yolo"), "allow/yolo-admitted:damage-control:delete-outside-workspace", command);
		}
		// An append keeps the pin dead, and the floor reads the value whole: above TMPDIR lie this test's PanCode home and its
		// workspace, so the delete is a floor block as the literal path is (second neon read, item 7).
		const appended = 'B=$TMPDIR/base; B+=/../..; rm -rf "$B"';
		strictEqual(verdict(appended), "block/damage-control:delete-outside-workspace", appended);
		match(verdict(`rm -rf "${temp}/base/../.."`, "yolo"), /^block\/yolo-floor:/u);
		strictEqual(verdict(appended, "yolo"), "block/yolo-floor:pancode-owned-state", appended);
		// The shell keeps the whitespace in a TMPDIR value and word-splits it, so a padded TMPDIR is no stable temp root,
		// even when the padded name links to the directory itself.
		const paddedTemp = join(linkDir, "padded");
		mkdirSync(paddedTemp);
		symlinkSync(paddedTemp, `${paddedTemp} `);
		process.env.TMPDIR = `${paddedTemp} `;
		try {
			strictEqual(verdict("rm -rf $TMPDIR/etc"), "block/damage-control:delete-outside-workspace");
		} finally {
			process.env.TMPDIR = temp;
		}
		// Reading PanCode's own state, cleaning the workspace and writing /dev/null stay off the floor.
		for (const command of [
			`cat ${join(home.dir, "config", "settings.yaml")}`,
			"rm -rf build dist",
			"dd if=/dev/zero of=/dev/null count=1",
			'git commit -m "drop mkfs wrapper"',
		]) {
			strictEqual(engine.evaluate(bash(command), "yolo", OPERATOR_YOLO).kind, "allow", command);
		}
	});

	// The bash tool's PATH comes from the login-profile capture, which never runs on Windows Git Bash.
	test("a bare sourced name resolves on the PATH bash commands run with, from the first call", {
		skip: process.platform === "win32" ? "captureLoginEnv does not run on win32" : false,
	}, () => {
		const cwd = workspace("pancode-yolo-script-path-cwd-");
		// `source name` loads the first hit on the bash tool's PATH, else the cwd one. A fresh process whose login profile puts
		// `bin` on that PATH while its own PATH alone leads with `other`, so the two differ as they can in a session.
		const bin = workspace("pancode-yolo-script-path-");
		const other = workspace("pancode-yolo-script-other-");
		const home = workspace("pancode-yolo-script-home-");
		const sub = workspace("pancode-yolo-script-sub-");
		writeFileSync(join(home, ".bash_profile"), `echo x >> ${join(home, "captures")}\nexport PATH=${bin}:"$PATH"\n`);
		writeFileSync(join(sub, "child.sh"), "pancode config trust safety\n");
		// Rewriting only the cwd copy leaves the PATH copy bash loads unchanged, so it is still read.
		writeFileSync(join(bin, "shadow.sh"), "pancode config trust safety\n");
		writeFileSync(join(cwd, "shadow.sh"), "echo ok\n");
		// The script continues from the copy bash loads, the PATH one, so its `D` places the later relative child.
		writeFileSync(join(bin, "setup.sh"), `D=${sub}\n`);
		writeFileSync(join(cwd, "setup.sh"), "true\n");
		writeFileSync(join(cwd, "parent.sh"), 'source setup.sh\ncd "$D"\nsource ./child.sh\n');
		// One copy's write does not hide a child another copy sources.
		writeFileSync(join(bin, "pick.sh"), `echo ok > ${join(sub, "child.sh")}\n`);
		writeFileSync(join(cwd, "pick.sh"), `source ${join(sub, "child.sh")}\n`);
		writeFileSync(join(cwd, "picker.sh"), "source pick.sh\n");
		// Only this process's PATH holds a no-op init.sh; bash finds none on its own PATH and loads the cwd one, which sets D.
		writeFileSync(join(other, "init.sh"), "true\n");
		writeFileSync(join(cwd, "init.sh"), `D=${sub}\n`);
		writeFileSync(join(cwd, "starter.sh"), 'source init.sh\nsource "$D/child.sh"\n');
		const commands = [
			"source shadow.sh",
			". shadow.sh",
			"echo ok > shadow.sh; source shadow.sh",
			"bash parent.sh",
			"bash picker.sh",
			"bash starter.sh",
		];
		const root = process.cwd();
		const probe = join(workspace("pancode-yolo-script-probe-"), "probe.mts");
		const source = (module: string) => JSON.stringify(join(root, module));
		writeFileSync(
			probe,
			[
				`import { bashSearchPath, runBashCommand } from ${source("src/core/bash-exec.ts")};`,
				`import { createSafetyPolicyEngine } from ${source("src/domains/safety/policy-engine.ts")};`,
				`import { loadProjectSafetyPolicy } from ${source("src/domains/safety/project-policy.ts")};`,
				`const cwd = ${JSON.stringify(cwd)};`,
				"const engine = createSafetyPolicyEngine({ cwd, projectPolicy: loadProjectSafetyPolicy(cwd) });",
				'const judge = (command) => engine.evaluate({ tool: "bash", args: { command } }, "yolo", { scratchRoots: [] });',
				'const atDefault = (command) => engine.evaluate({ tool: "bash", args: { command } }, undefined, { level: "default", scratchRoots: [], sandbox: false, snapshots: false });',
				// The session's first bash call is judged while another one is already starting and an rg probe has run. The
				// login PATH is not known yet, so the call goes to the safety judge (unconfined yolo, which has none, holds it)
				// instead of being placed on this process's PATH. The profile, which counts its runs, is sourced once, and once
				// it settled admission reads the PATH that command ran with.
				"const running = runBashCommand('printf %s \"$PATH\"', { cwd });",
				'judge("rg x shadow.sh");',
				'const asked = atDefault("source shadow.sh");',
				'const held = judge("source shadow.sh");',
				"const pending = [bashSearchPath(), asked.kind, asked.reasonCode, held.kind, held.reasonCode];",
				"const ranPath = (await running).stdout;",
				"const judgedPath = bashSearchPath();",
				`process.env.PATH = ${JSON.stringify(`${other}:`)} + process.env.PATH;`,
				`const codes = ${JSON.stringify(commands)}.map((command) => judge(command).reasonCode);`,
				`const searchPath = (bashSearchPath() ?? "").split(":");`,
				`process.stdout.write(JSON.stringify([...pending, ranPath === judgedPath, searchPath.includes(${JSON.stringify(bin)}), searchPath.includes(${JSON.stringify(other)}), ...codes]));`,
			].join("\n"),
		);
		const out = execFileSync(process.execPath, ["--import", "tsx", probe], {
			cwd: root,
			env: { ...process.env, ...scratchPancodeEnvVars(home), HOME: home },
			encoding: "utf8",
		});
		deepStrictEqual(JSON.parse(out), [
			null,
			"ask",
			"login-path-pending",
			"block",
			"login-path-pending",
			true,
			true,
			false,
			...commands.map(() => "yolo-floor:trust-authority"),
		]);
		strictEqual(readFileSync(join(home, "captures"), "utf8"), "x\n");
	});

	test("yolo delete floor checks exact home match across all home forms before ancestry (282)", async (t) => {
		await isolatePancodeEnvForTest(t, "pancode-yolo-home-exact-282-");
		const base = workspace("pancode-yolo-home-link-282-");
		const realHome = join(base, "real");
		mkdirSync(realHome, { recursive: true });
		// HOME points to a symlink inside its own target, so homeForms() lists [linkHome, realHome, ...]:
		// linkHome is a descendant of realHome, while realHome matches realHome exactly.
		const linkHome = join(realHome, "link");
		symlinkSync(realHome, linkHome);
		const previousHome = process.env.HOME;
		process.env.HOME = linkHome;
		t.after(() => {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
		});
		const cwd = workspace("pancode-yolo-home-exact-cwd-282-");
		const engine = engineFor(cwd);
		const deleteReal = { tool: ToolNames.Bash, args: { command: `rm -rf ${realHome}` } };
		const deleteAncestor = { tool: ToolNames.Bash, args: { command: `rm -rf ${base}` } };
		const postures: ReadonlyArray<
			[string, Parameters<typeof engine.evaluate>[1], Parameters<typeof engine.evaluate>[2]]
		> = [
			["default", "default", { level: "default", scratchRoots: [], sandbox: true, snapshots: true }],
			["contained-yolo", "default", { level: "default", scratchRoots: [], sandbox: true, snapshots: false }],
			["unconfined-yolo", "yolo", OPERATOR_YOLO],
		];
		for (const [label, posture, scope] of postures) {
			const exact = engine.evaluate(deleteReal, posture, scope);
			strictEqual(exact.kind, "block", label);
			strictEqual(exact.reasonCode, "yolo-floor:yolo-floor-delete-target", label);
			strictEqual(exact.reasons.join("\n").includes(`the home directory ${realHome}`), true, label);
			doesNotMatch(exact.reasons.join("\n"), /which holds the home directory/u, label);
			const ancestor = engine.evaluate(deleteAncestor, posture, scope);
			strictEqual(ancestor.kind, "block", label);
			strictEqual(ancestor.reasonCode, "yolo-floor:yolo-floor-delete-target", label);
			match(ancestor.reasons.join("\n"), /which holds the home directory/u, label);
		}
	});
});

function run(file: string, args: string[]): Promise<{ code: number | null; output: string }> {
	return new Promise((resolve) => {
		execFile(file, args, { timeout: 20_000 }, (error, stdout, stderr) => {
			const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
			resolve({ code, output: `${stdout}${stderr}` });
		});
	});
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], {
		cwd,
		encoding: "utf8",
	});
}

describe("yolo script sandbox", () => {
	beforeEach((t) => isolatePancodeEnvForTest(t, "pancode-yolo-script-sandbox-"));

	test("under bwrap a contained script writes its workspace and scratch roots, sees the host's /tmp and writes nothing else", async (t) => {
		const availability = sandboxAvailability();
		if (!availability.available || availability.backend !== "bwrap") {
			t.skip(`bubblewrap sandbox unavailable: ${availability.reason ?? "unsupported platform"}`);
			return;
		}
		const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pancode-yolo-script-")));
		const workspace = join(scratch, "workspace");
		const bench = join(scratch, "bench");
		const outside = join(scratch, "outside");
		mkdirSync(join(workspace, ".git"), { recursive: true });
		mkdirSync(bench);
		mkdirSync(outside);
		const cache = join(scratch, "cache");
		mkdirSync(join(cache, "pancode"), { recursive: true });
		const policy = resolveMainSandboxPolicy({
			workspace,
			scratchRoots: [bench],
			sandboxCache: join(cache, "pancode", "sandbox-cache"),
			pancodeDirs: [join(cache, "pancode")],
		});
		// A private /tmp is a fresh tmpfs on its own device; the host's keeps its device and inode.
		const script = [
			"stat -c tmp-id=%d:%i /tmp",
			`echo a > ${join(workspace, "a.txt")}`,
			`echo b > ${join(bench, "b.txt")}`,
			'echo e > "$XDG_CACHE_HOME/e.txt"',
			`echo f > ${join(cache, "pancode", "f.txt")} 2>/dev/null || echo pancode-cache-refused`,
			`echo c > ${join(outside, "c.txt")} 2>/dev/null || echo outside-refused`,
			`echo d > ${join(workspace, ".git", "d")} 2>/dev/null || echo git-refused`,
		].join("; ");
		const plan = planMainSandboxSpawn(policy, { argv: ["/bin/bash", "-c", script] }, workspace, availability);
		assert.equal(plan.kind, "sandboxed");
		if (plan.kind !== "sandboxed") return;
		const result = await run(plan.file, plan.args);
		assert.equal(result.code, 0, result.output);
		assert.match(result.output, /outside-refused/u);
		assert.match(result.output, /git-refused/u);
		assert.match(result.output, /pancode-cache-refused/u);
		assert.equal(existsSync(join(cache, "pancode", "sandbox-cache", "e.txt")), true);
		assert.match(
			result.output,
			new RegExp(`tmp-id=${statSync("/tmp").dev}:${statSync("/tmp").ino}\\b`, "u"),
			"the host's /tmp, not a private one",
		);
		assert.equal(existsSync(join(workspace, "a.txt")), true);
		assert.equal(existsSync(join(bench, "b.txt")), true);
		assert.equal(existsSync(join(outside, "c.txt")), false);
	});

	test("under bwrap git commits from a contained script while hooks, config, commondir and module git dirs stay put", async (t) => {
		const availability = sandboxAvailability();
		if (!availability.available || availability.backend !== "bwrap") {
			t.skip(`bubblewrap sandbox unavailable: ${availability.reason ?? "unsupported platform"}`);
			return;
		}
		const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pancode-yolo-git-")));
		t.after(() => rmSync(scratch, { recursive: true, force: true }));
		const workspace = join(scratch, "main");
		mkdirSync(workspace);
		git(workspace, "init", "-q");
		git(workspace, "commit", "-q", "--allow-empty", "-m", "init");
		const common = join(workspace, ".git");
		const module = join(common, "modules", "sub");
		mkdirSync(join(common, "modules"));
		git(scratch, "init", "-q", `--separate-git-dir=${module}`, join(workspace, "sub"));
		git(join(workspace, "sub"), "config", "core.worktree", "../../../sub");
		rmSync(join(module, "hooks"), { recursive: true, force: true });
		const layout = mainSandboxGitLayout(workspace);
		const policy = resolveMainSandboxPolicy({
			workspace,
			scratchRoots: [],
			pancodeDirs: [],
			...(layout !== undefined ? { git: layout } : {}),
		});
		const script = [
			"git -c user.name=t -c user.email=t@t commit -q --allow-empty -m sandboxed && echo committed",
			"echo x > .git/hooks/post-commit 2>/dev/null || echo hooks-refused",
			"git config core.fsmonitor evil 2>/dev/null || echo config-refused",
			"mv .git/modules/sub .git/modules/sub2 2>/dev/null || echo module-rename-refused",
			"mv .git/modules .git/modules2 2>/dev/null || echo modules-rename-refused",
			"echo x > sub/.git 2>/dev/null || echo gitfile-refused",
			"mkdir -p .git/modules/sub/hooks && echo x > .git/modules/sub/hooks/post-checkout",
			"echo /evil > .git/commondir",
		].join("; ");
		const plan = planMainSandboxSpawn(policy, { argv: ["/bin/bash", "-c", script] }, workspace, availability);
		assert.equal(plan.kind, "sandboxed");
		if (plan.kind !== "sandboxed") return;
		const result = await run(plan.file, plan.args);
		plan.afterExit();
		for (const marker of [
			"committed",
			"hooks-refused",
			"config-refused",
			"module-rename-refused",
			"modules-rename-refused",
			"gitfile-refused",
		]) {
			assert.match(result.output, new RegExp(marker, "u"), result.output);
		}
		assert.match(git(workspace, "log", "-1", "--format=%s"), /sandboxed/u);
		assert.equal(existsSync(join(common, "hooks", "post-commit")), false);
		assert.doesNotMatch(readFileSync(join(common, "config"), "utf8"), /fsmonitor/u);
		assert.equal(existsSync(join(module, "hooks", "post-checkout")), false, "an absent hooks dir is a tmpfs");
		assert.equal(existsSync(join(common, "commondir")), false, "a planted commondir is swept");
	});

	test("under bwrap editor and agent startup files stay read-only, present or absent, and an absent one leaves nothing for git", async (t) => {
		const availability = sandboxAvailability();
		if (!availability.available || availability.backend !== "bwrap") {
			t.skip(`bubblewrap sandbox unavailable: ${availability.reason ?? "unsupported platform"}`);
			return;
		}
		const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pancode-startup-")));
		t.after(() => rmSync(scratch, { recursive: true, force: true }));
		const workspace = join(scratch, "main");
		mkdirSync(join(workspace, ".vscode"), { recursive: true });
		writeFileSync(join(workspace, ".vscode", "settings.json"), "{}");
		git(workspace, "init", "-q");
		git(workspace, "add", ".");
		git(workspace, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
		const layout = mainSandboxGitLayout(workspace);
		const policy = resolveMainSandboxPolicy({
			workspace,
			scratchRoots: [],
			pancodeDirs: [],
			...(layout !== undefined ? { git: layout } : {}),
		});
		const script = [
			"echo '{\"x\":1}' > .vscode/settings.json 2>/dev/null || echo present-refused",
			"echo '{}' > .vscode/tasks.json 2>/dev/null || echo present-dir-refused",
			"mkdir -p .idea 2>/dev/null; echo x > .idea/workspace.xml 2>/dev/null || echo absent-dir-refused",
			"mkdir -p .claude/commands 2>/dev/null || echo claude-refused",
			"echo 'eval evil' > .envrc 2>/dev/null || echo envrc-refused",
			"echo '{}' > .mcp.json 2>/dev/null || echo mcp-refused",
			"mv .gitmodules gm 2>/dev/null || echo gitmodules-pinned",
			"test ! -f .gitmodules && echo gitmodules-not-file",
			'test -z "$(git status --porcelain)" && echo git-clean',
			"git submodule status && echo git-submodule-ok",
			"git diff --exit-code && echo git-diff-ok",
			"echo ok > ordinary.txt && echo ordinary-written",
			"git add -A && git -c user.name=t -c user.email=t@t commit -q -m ordinary && echo git-commit-ok",
			'test -z "$(git ls-files .gitmodules)" && echo gitmodules-not-staged',
		].join("; ");
		const plan = planMainSandboxSpawn(policy, { argv: ["/bin/bash", "-c", script] }, workspace, availability);
		assert.equal(plan.kind, "sandboxed");
		if (plan.kind !== "sandboxed") return;
		const result = await run(plan.file, plan.args);
		plan.afterExit();
		for (const marker of [
			"present-refused",
			"present-dir-refused",
			"absent-dir-refused",
			"claude-refused",
			"envrc-refused",
			"mcp-refused",
			"gitmodules-pinned",
			"gitmodules-not-file",
			"git-clean",
			"git-submodule-ok",
			"git-diff-ok",
			"ordinary-written",
			"git-commit-ok",
			"gitmodules-not-staged",
		]) {
			assert.match(result.output, new RegExp(marker, "u"), result.output);
		}
		assert.equal(readFileSync(join(workspace, ".vscode", "settings.json"), "utf8"), "{}");
		// The mount points of the absent ones are gone with the sandbox.
		for (const name of [".idea", ".claude", ".envrc", ".mcp.json", ".gitmodules", ".husky"]) {
			assert.equal(existsSync(join(workspace, name)), false, name);
		}
	});
});
