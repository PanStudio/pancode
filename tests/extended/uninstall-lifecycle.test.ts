// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { guiOrphanFindings } from "../../src/cli/doctor-installation.js";
import { installRootFinding } from "../../src/cli/doctor-state-size.js";
import { runGuiCommand } from "../../src/cli/gui.js";
import { runResetCommand } from "../../src/cli/reset.js";
import { runUninstallCommand } from "../../src/cli/uninstall.js";
import { resolvePackageRoot } from "../../src/core/package-root.js";
import { inactiveInstallerRecord, inspectInstallation } from "../../src/domains/install/install-method.js";
import { installRootHolders, installRootServiceFiles } from "../../src/domains/install/install-plan.js";
import { createLifecycleHome, type LifecycleHome, runInHome, writeLiveSession } from "../harness/lifecycle-home.js";

const home = () => createLifecycleHome("pancode-test-uninstall-");

const readdirSafe = (dir: string): string => {
	try {
		return readdirSync(dir, { recursive: true }).join(", ");
	} catch {
		return "(absent)";
	}
};

/** The launcher path uninstall resolves, from PANCODE_BIN_DIR. */
const launcherPath = (temp: LifecycleHome): string => join(temp.binDir, "pancode");

function writeInactiveInstall(temp: LifecycleHome, version: string, launcher = launcherPath(temp)) {
	const root = join(temp.root, ".local", "share", "pancode-install");
	const current = join(root, "versions", version);
	const node = join(current, "bin", "node");
	mkdirSync(dirname(node), { recursive: true });
	writeFileSync(
		join(root, "install.json"),
		JSON.stringify({ schema: 3, kind: "pancode-installer", current, node, launcher }),
		"utf8",
	);
	return { root, current, node };
}

/**
 * Runs `fn` as a source-checkout launch from a fake checkout under the home. The real entry is the
 * test runner, so the worktree's dist/ decided the method: an unbuilt worktree read as "unknown".
 */
async function asSourceCheckout<T>(temp: LifecycleHome, fn: () => Promise<T>): Promise<T> {
	const checkout = join(temp.root, "checkout");
	mkdirSync(join(checkout, "dist", "cli"), { recursive: true });
	mkdirSync(join(checkout, "src", "cli"), { recursive: true });
	writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "@panstudio/pancode" }), "utf8");
	writeFileSync(join(checkout, "src", "cli", "index.ts"), "", "utf8");
	writeFileSync(join(checkout, "dist", "cli", "index.js"), "", "utf8");
	const saved = process.argv[1];
	process.argv[1] = join(checkout, "dist", "cli", "index.js");
	try {
		return await fn();
	} finally {
		if (saved === undefined) process.argv.splice(1, 1);
		else process.argv[1] = saved;
	}
}

describe("contracts/uninstall-lifecycle", () => {
	it("stops for an open session on any install method, even with --yes", async () => {
		const temp = home();
		try {
			writeLiveSession(temp, { host: "other-node", pid: 4242 });
			const { code, stdout } = await runInHome(temp, () => runUninstallCommand(["--yes"]));
			strictEqual(code, 1);
			match(stdout, /20261102-open-session \(tui, pid 4242 on other-node, \/work\/project\)/u);
			ok(existsSync(join(temp.configDir, "settings.yaml")));
			ok(existsSync(join(temp.stateDir, "home.json")));
		} finally {
			temp.cleanup();
		}
	});

	// A checkout that has not been built has no application bundle, so there is no launcher to install;
	// tests/extended/uninstall-without-gui.test.ts covers that case.
	it("previews and removes the packaged web desktop entry before deleting state", {
		skip:
			process.platform !== "linux"
				? "the desktop launcher is Linux-only"
				: !existsSync(join(resolvePackageRoot(), "dist/gui/server.js")) &&
					"the graphical application has not been built in this checkout",
	}, async () => {
		const temp = home();
		try {
			const prefix = join(temp.root, ".local/share");
			const entry = join(prefix, "applications/dev.pancode.PanCode.desktop");
			strictEqual((await runInHome(temp, () => runGuiCommand(["launcher", "install", "--prefix", prefix]))).code, 0);
			const preview = await runInHome(temp, () => runUninstallCommand(["--dry-run"]));
			strictEqual(preview.code, 0);
			match(preview.stdout, /Desktop launcher/);
			ok(existsSync(entry));
			const real = await runInHome(temp, () => runUninstallCommand(["--yes", "--keep-config", "--keep-data"]));
			strictEqual(real.code, 0);
			ok(!existsSync(entry));
			ok(!existsSync(`${entry}.owner.json`));
			ok(!existsSync(temp.stateDir));
			ok(existsSync(temp.configDir));
			ok(existsSync(temp.dataDir));
		} finally {
			temp.cleanup();
		}
	});

	it("inventories the four roots with sizes, and lists no child of a root it deletes whole", async () => {
		const temp = home();
		try {
			const { code, stdout } = await runInHome(temp, () => runUninstallCommand(["--dry-run"]));
			strictEqual(code, 0);

			match(stdout, /Installation method: /u);
			match(stdout, /The following will be removed:/u);
			match(stdout, /✓ Data: .*\(11 B\)/u, "sizes come from the disk, not from a constant");
			match(stdout, /✓ Cache: .*\(10 B\)/u);
			match(stdout, /✓ Config: /u);
			match(stdout, /✓ State: /u);

			// `state/audit` and `state/sessions` live inside the State row. Listing
			// them again double-counted the bytes and promised per-child results
			// that one recursive delete never produces.
			ok(!/^\s+[✓–] Logs:/mu.test(stdout), `logs must not be a row of its own:\n${stdout}`);
			ok(!/^\s+[✓–] Sessions:/mu.test(stdout), `sessions must not be a row of its own:\n${stdout}`);

			match(stdout, /Dry run: no changes made/u);
			ok(!/Removed /u.test(stdout), `a dry run reports no completed work:\n${stdout}`);

			ok(existsSync(join(temp.configDir, "settings.yaml")));
			ok(existsSync(join(temp.dataDir, "records.json")));
			ok(existsSync(join(temp.stateDir, "home.json")));
		} finally {
			temp.cleanup();
		}
	});

	it("marks a shell startup file that mentions pancode as kept, never as removed", async () => {
		const temp = home();
		try {
			writeFileSync(join(temp.root, ".bashrc"), 'export PATH="$HOME/.local/bin:$PATH" # pancode\n', "utf8");
			const { stdout } = await runInHome(temp, () => runUninstallCommand(["--dry-run"]));

			// Uninstall never edits a login file, so a ✓ beside one claimed work it
			// does not do. The row is informational.
			match(stdout, /– Shell config: .*\.bashrc.*edit it by hand/u);
			ok(!/✓ Shell/u.test(stdout), `a shell row must never be marked for removal:\n${stdout}`);

			ok(readFileSync(join(temp.root, ".bashrc"), "utf8").includes("pancode"), "reported, not rewritten");
		} finally {
			temp.cleanup();
		}
	});

	it("omits the shell row entirely when no startup file mentions pancode", async () => {
		const temp = home();
		try {
			const { stdout } = await runInHome(temp, () => runUninstallCommand(["--dry-run"]));
			ok(!/Shell config/u.test(stdout), `nothing found means nothing listed:\n${stdout}`);
		} finally {
			temp.cleanup();
		}
	});

	it("honors --keep-config and --keep-data on the listing and on disk", async () => {
		const temp = home();
		try {
			const { code, stdout } = await runInHome(temp, () => runUninstallCommand(["--yes", "--keep-config", "--keep-data"]));
			strictEqual(code, 0);

			match(stdout, /– Config: .*\(kept by --keep-config\)/u);
			match(stdout, /– Data: .*\(kept by --keep-data\)/u);
			match(stdout, /✓ Removed Cache/u);
			match(stdout, /✓ Removed State/u);
			ok(!/Removed Config|Removed Data/u.test(stdout), `kept roots owe no result line:\n${stdout}`);

			ok(existsSync(join(temp.configDir, "settings.yaml")));
			ok(existsSync(join(temp.dataDir, "records.json")));
			ok(!existsSync(join(temp.stateDir, "home.json")));
			ok(!existsSync(join(temp.cacheDir, "derived.bin")));
		} finally {
			temp.cleanup();
		}
	});

	it("keeps a launcher that points at another installation and says why", async () => {
		const temp = home();
		try {
			const foreign = join(temp.root, "other-install", "dist", "cli", "index.js");
			mkdirSync(join(temp.root, "other-install", "dist", "cli"), { recursive: true });
			writeFileSync(foreign, "// another pancode\n", "utf8");
			symlinkSync(foreign, launcherPath(temp));

			const { code, stdout } = await runInHome(temp, () => runUninstallCommand(["--yes"]));
			strictEqual(code, 0);

			// Uninstall unlinks only a symlink into *this* installation. The
			// previous code reported "Removed Binary launcher" from the request alone,
			// over a launcher the classifier had already decided to keep.
			ok(!/Removed launcher/u.test(stdout), `a foreign launcher is not removed:\n${stdout}`);
			match(stdout, /– Launcher: .*not this installation/u);
			ok(existsSync(launcherPath(temp)), "the foreign launcher is still on disk");
			strictEqual(lstatSync(launcherPath(temp)).isSymbolicLink(), true);
		} finally {
			temp.cleanup();
		}
	});

	it("removes this installation's launcher unless --keep-binary keeps it", async () => {
		const kept = home();
		const removed = home();
		try {
			const entry = join(resolvePackageRoot(), "dist", "cli", "index.js");
			for (const temp of [kept, removed]) symlinkSync(entry, launcherPath(temp));
			const keeping = await runInHome(kept, () => runUninstallCommand(["--yes", "--keep-binary"]));
			strictEqual(keeping.code, 0);
			match(keeping.stdout, /– Launcher: .*kept by --keep-binary/u);
			strictEqual(lstatSync(launcherPath(kept)).isSymbolicLink(), true);

			const removing = await runInHome(removed, () => runUninstallCommand(["--yes"]));
			strictEqual(removing.code, 0);
			match(removing.stdout, /Removed launcher/u);
			strictEqual(existsSync(launcherPath(removed)), false);
		} finally {
			kept.cleanup();
			removed.cleanup();
		}
	});

	it("does not recreate the managed git hooks in removed state when npm removes the package", async () => {
		const temp = home();
		const savedCwd = process.cwd();
		const savedPath = process.env.PATH;
		const savedEntry = process.argv[1];
		try {
			const packageRoot = join(temp.root, "npm", "lib", "node_modules", "@panstudio", "pancode");
			mkdirSync(join(packageRoot, "dist", "cli"), { recursive: true });
			writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "@panstudio/pancode" }), "utf8");
			writeFileSync(join(packageRoot, "dist", "cli", "index.js"), "", "utf8");
			const fakeBin = join(temp.root, "fake-bin");
			mkdirSync(fakeBin);
			// Stands in where no npm sits beside this Node: uninstall -g --prefix <prefix> <name>.
			writeFileSync(join(fakeBin, "npm"), '#!/bin/sh\nrm -rf "$4/lib/node_modules/$5"\n', { mode: 0o755 });
			const repo = join(temp.root, "repo");
			mkdirSync(repo);
			execFileSync("git", ["init", "-q", repo]);
			process.chdir(repo);
			process.env.PATH = `${fakeBin}:${savedPath ?? ""}`;
			process.argv[1] = join(packageRoot, "dist", "cli", "index.js");
			const { code, stdout } = await runInHome(temp, () => runUninstallCommand(["--yes"]));
			strictEqual(code, 0, stdout);
			match(stdout, /Removed the npm package/u);
			// npm exits 0 for a name it does not find, so the unscoped name once left the package installed.
			strictEqual(existsSync(packageRoot), false, "npm was asked for the scoped package");
			strictEqual(existsSync(temp.stateDir), false, `state came back: ${readdirSafe(temp.stateDir)}`);
		} finally {
			process.chdir(savedCwd);
			if (savedPath === undefined) delete process.env.PATH;
			else process.env.PATH = savedPath;
			if (savedEntry === undefined) process.argv.splice(1, 1);
			else process.argv[1] = savedEntry;
			temp.cleanup();
		}
	});

	it("removes an installer root this binary does not run from, unless --keep-binary keeps it", async () => {
		for (const keep of [true, false]) {
			const temp = home();
			try {
				const { root, current } = writeInactiveInstall(temp, "0.6.2");
				writeFileSync(join(root, "operator-note.txt"), "not ours\n", "utf8");
				const { code, stdout } = await runInHome(temp, () =>
					runUninstallCommand(keep ? ["--yes", "--keep-binary"] : ["--yes"]),
				);
				strictEqual(code, 0);
				if (keep) {
					match(stdout, /– Inactive install: .*kept by --keep-binary/u);
					ok(existsSync(current));
				} else {
					match(stdout, /✓ Inactive install: /u);
					match(stdout, /Removed the inactive install/u);
					ok(!existsSync(join(root, "versions")));
					ok(existsSync(join(root, "operator-note.txt")), "only what the installer created goes");
				}
			} finally {
				temp.cleanup();
			}
		}
	});

	it("removes only inactive installer roots and their own launcher with --inactive", async () => {
		const temp = home();
		try {
			const { root, current } = writeInactiveInstall(temp, "0.6.2");
			writeFileSync(join(root, "operator-note.txt"), "not ours\n", "utf8");
			writeFileSync(launcherPath(temp), `#!/bin/sh\n# pancode-installer launcher\nexec "${current}/bin/x"\n`, "utf8");
			strictEqual(
				(await runInHome(temp, () => runUninstallCommand(["--inactive", "--keep-data"]))).code,
				2,
				"--inactive already keeps the homes",
			);

			const holder = join(temp.stateDir, "launches");
			mkdirSync(holder, { recursive: true });
			writeFileSync(join(holder, "other.json"), JSON.stringify({ pid: 1, root: join(temp.root, "elsewhere") }), "utf8");
			const other = await runInHome(temp, () => runUninstallCommand(["--inactive", "--dry-run"]));
			strictEqual(other.code, 0, other.stdout);
			writeFileSync(join(holder, "1.json"), JSON.stringify({ pid: 1, root }), "utf8");
			const held = await runInHome(temp, () => runUninstallCommand(["--inactive", "--yes"]));
			strictEqual(held.code, 1, held.stdout);
			match(held.stdout, /pid 1 \(launched from it\) holds /u);
			ok(existsSync(current));
			rmSync(holder, { recursive: true });

			// A stopped graphical service still starts from the root, so --inactive refuses until it moves.
			const units = join(temp.root, ".config", "systemd", "user");
			mkdirSync(units, { recursive: true });
			const unit = join(units, "pancode-gui-0123456789ab.service");
			writeFileSync(unit, `[Service]\nExecStart="${join(current, "lib/node_modules/pancode/x.js")}"\n`);
			const background = join(temp.stateDir, "gui", "background");
			mkdirSync(background, { recursive: true });
			writeFileSync(join(background, "server.json"), JSON.stringify({ packageRoot: join(current, "lib") }));
			const stranded = await runInHome(temp, () => runUninstallCommand(["--inactive", "--yes"]));
			strictEqual(stranded.code, 1, stranded.stdout);
			match(stranded.stdout, /pancode-gui-0123456789ab\.service starts it from\s+there/u);
			match(stranded.stdout, /server\.json starts it from there/u);
			match(stranded.stdout, /pancode gui background install --handover/u);
			ok(existsSync(current));
			rmSync(unit);
			rmSync(background, { recursive: true });

			const preview = await runInHome(temp, () => runUninstallCommand(["--inactive", "--dry-run"]));
			strictEqual(preview.code, 0);
			match(preview.stdout, /Inactive install: /u);
			match(preview.stdout, /Its launcher: /u);
			ok(existsSync(current));

			const { code } = await runInHome(temp, () => runUninstallCommand(["--inactive", "--yes"]));
			strictEqual(code, 0);
			ok(!existsSync(join(root, "versions")));
			ok(!existsSync(join(root, "install.json")));
			ok(!existsSync(launcherPath(temp)));
			ok(existsSync(join(root, "operator-note.txt")), "only what the installer created goes");
			ok(existsSync(join(temp.configDir, "settings.yaml")));
			ok(existsSync(join(temp.stateDir, "home.json")));
			ok(existsSync(temp.dataDir));
		} finally {
			temp.cleanup();
		}
	});

	it("removes the native Windows launcher of an inactive root with its sidecar, retired .cmd and aside copies", async () => {
		const temp = home();
		try {
			const exe = join(temp.binDir, "pancode.exe");
			const { root } = writeInactiveInstall(temp, "0.7.1", exe);
			const owned = [
				exe,
				join(temp.binDir, "pancode.launch"),
				join(temp.binDir, "pancode.cmd"),
				join(temp.binDir, "pancode.exe.1234.old"),
			];
			writeFileSync(owned[0] as string, "MZ", "utf8");
			writeFileSync(owned[1] as string, `node\n"${root}/launchers/a.cjs" launch "${root}"\nutf8-console\n`, "utf8");
			writeFileSync(owned[2] as string, "@echo off\r\nrem # pancode-installer launcher\r\nexit /b 9009\r\n", "utf8");
			writeFileSync(owned[3] as string, "MZ", "utf8");

			const preview = await runInHome(temp, () => runUninstallCommand(["--inactive", "--dry-run"]));
			strictEqual(preview.code, 0, preview.stdout);
			match(preview.stdout, /Its launcher: .*pancode\.exe/u);

			const { code, stdout } = await runInHome(temp, () => runUninstallCommand(["--inactive", "--yes"]));
			strictEqual(code, 0, stdout);
			for (const file of owned) ok(!existsSync(file), file);
		} finally {
			temp.cleanup();
		}
	});

	it("keeps a .exe launcher whose sidecar names another install root", async () => {
		const temp = home();
		try {
			const exe = join(temp.binDir, "pancode.exe");
			const { root } = writeInactiveInstall(temp, "0.7.1", exe);
			writeFileSync(exe, "MZ", "utf8");
			writeFileSync(join(temp.binDir, "pancode.launch"), `node\n"x.cjs" launch "${root}-other"\n`, "utf8");
			const { code, stdout } = await runInHome(temp, () => runUninstallCommand(["--inactive", "--yes"]));
			strictEqual(code, 0, stdout);
			ok(existsSync(exe), "a launcher for another root stays");
		} finally {
			temp.cleanup();
		}
	});

	it("stops a private pane host, removes the marked PATH block, and closes with what was kept", {
		skip: process.platform === "win32" && "private hosts and install.sh PATH blocks are POSIX",
	}, async () => {
		for (const keepBinary of [false, true]) {
			const temp = home();
			const methods: string[] = [];
			const socketPath = join(temp.root, "h.sock");
			const server = createServer((socket) => {
				let pending = "";
				socket.on("data", (chunk) => {
					pending += chunk.toString();
					if (!pending.includes("\n")) return;
					const request = JSON.parse(pending.trim());
					methods.push(request.method);
					const result = request.method === "ping" ? { version: "fixture", protocol: 21 } : {};
					socket.end(`${JSON.stringify({ id: request.id, result })}\n`);
					if (request.method === "server.stop") server.close();
				});
			});
			try {
				await new Promise<void>((done) => server.listen(socketPath, done));
				mkdirSync(join(temp.stateDir, "mux", "abc"), { recursive: true });
				writeFileSync(join(temp.stateDir, "mux", "abc", "socket-path"), `${socketPath}\n`);
				const rc = join(temp.root, ".bashrc");
				const own = `alias c=pancode\n\n# added by pancode install.sh\nexport PATH="${temp.binDir}:$PATH"\n`;
				writeFileSync(rc, own);

				const preview = await runInHome(temp, () => runUninstallCommand(["--dry-run"]));
				match(preview.stdout, /Pane host: .*h\.sock/u);
				match(preview.stdout, keepBinary ? /PATH block: / : /✓ PATH block: ~\/\.bashrc/u);
				match(preview.stdout, /Shell config: ~\/\.bashrc .*lines 1;/u, "the operator's own line is only reported");
				strictEqual(readFileSync(rc, "utf8"), own);

				const real = await runInHome(temp, () => runUninstallCommand(keepBinary ? ["--yes", "--keep-binary"] : ["--yes"]));
				strictEqual(real.code, 0, real.stdout);
				ok(methods.includes("server.stop"), "the host is asked to stop before its binary goes");
				match(real.stdout, /Stopped the pane host at /u);
				strictEqual(readFileSync(rc, "utf8"), keepBinary ? own : "alias c=pancode\n");
				match(real.stdout, /Removed:\n(?:.*\n)*?.*Pane host: /u);
				match(real.stdout, /Kept, and why:\n(?:.*\n)*?.*Shell config: ~\/\.bashrc/u);
				if (keepBinary) match(real.stdout, /PATH block: ~\/\.bashrc \(kept with the launcher\)/u);
			} finally {
				if (server.listening) await new Promise<void>((done) => server.close(() => done()));
				temp.cleanup();
			}
		}
	});

	it("edits a symlinked startup file at its target and keeps every other byte and its mode", {
		skip: process.platform === "win32" && "install.sh PATH blocks are POSIX",
	}, async () => {
		const temp = home();
		try {
			const target = join(temp.root, "dotfiles", "bashrc");
			mkdirSync(join(temp.root, "dotfiles"));
			const before = Buffer.concat([
				Buffer.from("# caf"),
				Buffer.from([0xe9, 0xff, 0x0d]),
				Buffer.from(`\n\n# added by pancode install.sh\nexport PATH="${temp.binDir}:$PATH"\n`),
			]);
			writeFileSync(target, before, { mode: 0o640 });
			chmodSync(target, 0o640);
			const rc = join(temp.root, ".bashrc");
			symlinkSync(target, rc);
			// A symlinked ZDOTDIR pointing at HOME aliases ~/.zshrc and must be edited once.
			const zdotAlias = join(temp.root, "zdot-alias");
			symlinkSync(temp.root, zdotAlias);
			temp.env.ZDOTDIR = zdotAlias;
			writeFileSync(
				join(temp.root, ".zshrc"),
				`keep\n\n# added by pancode install.sh\nexport PATH="${temp.binDir}:$PATH"\n`,
			);

			const real = await runInHome(temp, () => runUninstallCommand(["--yes"]));
			strictEqual(real.code, 0, real.stdout);
			match(real.stdout, /Removed the PATH block from ~\/\.bashrc/u);
			ok(!real.stdout.includes("changed since the listing"), real.stdout);
			strictEqual(readFileSync(join(temp.root, ".zshrc"), "utf8"), "keep\n");
			ok(lstatSync(rc).isSymbolicLink(), "the link stays a link");
			deepStrictEqual(readFileSync(target), Buffer.concat([Buffer.from("# caf"), Buffer.from([0xe9, 0xff, 0x0d, 0x0a])]));
			strictEqual(statSync(target).mode & 0o777, 0o640);
			deepStrictEqual(readdirSync(join(temp.root, "dotfiles")), ["bashrc"], "no temporary file is left");
		} finally {
			temp.cleanup();
		}
	});

	it("keeps the PATH block while other programs share the launcher's directory", {
		skip: process.platform === "win32" && "install.sh PATH blocks are POSIX",
	}, async () => {
		const temp = home();
		try {
			mkdirSync(temp.binDir, { recursive: true });
			writeFileSync(join(temp.binDir, "pipx-tool"), "#!/bin/sh\n");
			const rc = join(temp.root, ".bashrc");
			const own = `\n# added by pancode install.sh\nexport PATH="${temp.binDir}:$PATH"\n`;
			writeFileSync(rc, own);

			const preview = await runInHome(temp, () => runUninstallCommand(["--dry-run"]));
			match(preview.stdout, /PATH block: ~\/\.bashrc \(other programs in .* rely on it\)/u);
			const real = await runInHome(temp, () => runUninstallCommand(["--yes"]));
			strictEqual(real.code, 0, real.stdout);
			strictEqual(readFileSync(rc, "utf8"), own);
			match(real.stdout, /Kept, and why:\n(?:.*\n)*?.*PATH block: ~\/\.bashrc \(other programs in .* rely on it\)/u);
		} finally {
			temp.cleanup();
		}
	});

	it("removes marked PATH blocks across zsh, ZDOTDIR, bash, fish and profile while reset keeps them", {
		skip: process.platform === "win32" && "install.sh PATH blocks are POSIX",
	}, async () => {
		const temp = home();
		try {
			temp.env.ZDOTDIR = join(temp.root, "zdot");
			temp.env.XDG_CONFIG_HOME = join(temp.root, "xdg-cfg");
			const posix = `\n# added by pancode install.sh\nexport PATH="${temp.binDir}:$PATH"\n`;
			const fish = `\n# added by pancode install.sh\nfish_add_path "${temp.binDir}"\n`;
			const rows: ReadonlyArray<[string, string, string]> = [
				[".bashrc", "keep-bash\n", posix],
				[".zshrc", "keep-zsh\n", posix],
				["zdot/.zshrc", "keep-zdot\n", posix],
				[".profile", "keep-profile\n", posix],
				[".config/fish/config.fish", "keep-fish-default\n", fish],
				["xdg-cfg/fish/config.fish", "keep-fish-xdg\n", fish],
			];
			const files = rows.map(([rel, head, block]): [string, string, string] => [join(temp.root, rel), head, block]);
			for (const [file, head, block] of files) {
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, `${head}${block}`, "utf8");
			}
			// Reset keeps PanCode installed, so it keeps every PATH block; full uninstall removes all of them.
			strictEqual((await runInHome(temp, () => runResetCommand(["--all", "--yes"]))).code, 0);
			for (const [file, head, block] of files) strictEqual(readFileSync(file, "utf8"), `${head}${block}`, file);
			strictEqual((await runInHome(temp, () => runUninstallCommand(["--yes"]))).code, 0);
			for (const [file, head] of files) strictEqual(readFileSync(file, "utf8"), head, file);
		} finally {
			temp.cleanup();
		}
	});

	it("keeps a launcher that is a real file rather than a symlink", async () => {
		const temp = home();
		try {
			writeFileSync(launcherPath(temp), "#!/bin/sh\n", "utf8");
			const { code, stdout } = await runInHome(temp, () => runUninstallCommand(["--yes"]));
			strictEqual(code, 0);
			match(stdout, /– Launcher: .*not a symlink/u);
			ok(existsSync(launcherPath(temp)));
		} finally {
			temp.cleanup();
		}
	});

	it("names the removal command only when a launcher is actually there", async () => {
		const withLauncher = home();
		const withoutLauncher = home();
		try {
			writeFileSync(launcherPath(withLauncher), "#!/bin/sh\n", "utf8");
			const present = await asSourceCheckout(withLauncher, () =>
				runInHome(withLauncher, () => runUninstallCommand(["--dry-run"])),
			);
			match(present.stdout, /(finish removing|remove) the launcher/u);

			// An absent launcher used to get the same "to finish removing the
			// binary, run: rm <path>" line, over a path the listing had just
			// reported as absent.
			const absent = await runInHome(withoutLauncher, () => runUninstallCommand(["--dry-run"]));
			match(absent.stdout, /– Launcher: .*\(absent\)/u);
			ok(!/the launcher/u.test(absent.stdout), `no launcher, no removal advice:\n${absent.stdout}`);
		} finally {
			withLauncher.cleanup();
			withoutLauncher.cleanup();
		}
	});

	it("prints the same launcher guidance on the dry run as on the real run", async () => {
		const preview = home();
		const real = home();
		try {
			writeFileSync(launcherPath(preview), "#!/bin/sh\n", "utf8");
			writeFileSync(launcherPath(real), "#!/bin/sh\n", "utf8");
			const previewed = await asSourceCheckout(preview, () =>
				runInHome(preview, () => runUninstallCommand(["--dry-run"])),
			);
			const executed = await asSourceCheckout(real, () => runInHome(real, () => runUninstallCommand(["--yes"])));

			// The old dry run appended a twenty-line "Binary removal guidance"
			// block that the real run never printed, so the preview was not the
			// run's own listing.
			const advice = /(finish removing|remove) the launcher/u;
			match(previewed.stdout, advice);
			match(executed.stdout, advice);
			ok(!/Binary removal guidance|npm prefix bin:|PATH lookup:/u.test(previewed.stdout));
		} finally {
			preview.cleanup();
			real.cleanup();
		}
	});

	it("refuses without a terminal and without --yes, on stderr alone", async () => {
		const temp = home();
		const savedIsTty = process.stdin.isTTY;
		process.stdin.isTTY = false;
		try {
			const { code, stdout } = await runInHome(temp, () => runUninstallCommand([]));
			strictEqual(code, 2);
			strictEqual(stdout, "", "a refusal must leave stdout clean for the caller parsing it");
			ok(existsSync(join(temp.configDir, "settings.yaml")), "nothing is removed on the refusal path");
		} finally {
			process.stdin.isTTY = savedIsTty;
			temp.cleanup();
		}
	});

	it("refuses overlapping ownership roots before previewing or deleting", async () => {
		const temp = home();
		try {
			temp.env.PANCODE_DATA_DIR = temp.configDir;
			const { code, stdout } = await runInHome(temp, () => runUninstallCommand(["--yes"]));
			strictEqual(code, 2);
			strictEqual(stdout, "");
			ok(existsSync(join(temp.configDir, "settings.yaml")));
			ok(existsSync(join(temp.stateDir, "home.json")));
		} finally {
			temp.cleanup();
		}
	});

	it("emits one JSON document naming every root with its status", async () => {
		const temp = home();
		try {
			const { code, stdout } = await runInHome(temp, () => runUninstallCommand(["--dry-run", "--json", "--keep-config"]));
			strictEqual(code, 0);

			const parsed = JSON.parse(stdout) as {
				command: string;
				method?: string;
				items: Array<{ label: string; path: string; status: string }>;
			};
			strictEqual(parsed.command, "uninstall");
			const byLabel = new Map(parsed.items.map((item) => [item.label, item]));
			strictEqual(byLabel.get("Config")?.status, "keep");
			strictEqual(byLabel.get("Config")?.path, temp.configDir);
			strictEqual(byLabel.get("Data")?.status, "remove");
			strictEqual(byLabel.get("State")?.path, temp.stateDir);
			strictEqual(byLabel.get("Launcher")?.status, "absent");
		} finally {
			temp.cleanup();
		}
	});

	it("treats the running installer root as active when a symlink leads to it", async () => {
		const temp = home();
		try {
			const real = join(temp.root, "real-share");
			const link = join(temp.root, "link-share");
			mkdirSync(real, { recursive: true });
			symlinkSync(real, link);
			// install.sh records the logical paths it was given; the running entry resolves to the real ones.
			const root = join(link, "pancode-install");
			const current = join(root, "versions", "0.6.2");
			const pkg = join(real, "pancode-install", "versions", "0.6.2", "lib", "node_modules", "pancode");
			mkdirSync(join(pkg, "dist", "cli"), { recursive: true });
			writeFileSync(join(pkg, "dist", "cli", "index.js"), "");
			writeFileSync(join(pkg, "package.json"), '{"name":"@panstudio/pancode","version":"0.6.2"}');
			writeFileSync(
				join(root, "install.json"),
				JSON.stringify({
					schema: 3,
					kind: "pancode-installer",
					current,
					node: join(current, "bin", "node"),
					launcher: launcherPath(temp),
				}),
			);
			const running = inspectInstallation(join(current, "lib", "node_modules", "pancode", "dist", "cli", "index.js"));
			strictEqual(running.kind, "installer");
			// Even a caller that missed the manifest never calls the root it runs from inactive.
			temp.env.PANCODE_INSTALL_DIR = root;
			const { installer: _installer, ...withoutManifest } = running;
			const missed = { ...withoutManifest, kind: "npm" as const };
			const { code, stdout } = await runInHome(temp, async () => {
				strictEqual(inactiveInstallerRecord(missed), null);
				strictEqual(installRootFinding(missed), null);
				return 0;
			});
			strictEqual(code, 0, stdout);
		} finally {
			temp.cleanup();
		}
	});

	it("finds a session recorded by the resolved path of a root named through a symlink", () => {
		const temp = home();
		try {
			const real = join(temp.root, "real-root");
			const link = join(temp.root, "link-root");
			mkdirSync(join(real, "versions", "0.6.2"), { recursive: true });
			symlinkSync(real, link);
			mkdirSync(join(temp.stateDir, "running-builds"), { recursive: true });
			writeFileSync(
				join(temp.stateDir, "running-builds", "4242.json"),
				JSON.stringify({ pid: 4242, host: "other-host", surface: "gui", root: join(real, "versions", "0.6.2") }),
			);
			ok(installRootHolders(link, temp.stateDir).some((holder) => holder.startsWith("pid 4242@other-host")));
		} finally {
			temp.cleanup();
		}
	});

	it("scans macOS LaunchAgents, PanCode.app and Windows Start Menu entries for inactive installs", () => {
		const temp = home();
		try {
			const root = join(temp.root, "install");
			const version = join(root, "versions", "0.9.5");
			mkdirSync(version, { recursive: true });
			const fakeHome = join(temp.root, "fake-home");
			const agents = join(fakeHome, "Library", "LaunchAgents");
			const appExec = join(fakeHome, "Applications", "PanCode.app", "Contents", "MacOS");
			const startMenu = join(fakeHome, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs");
			mkdirSync(agents, { recursive: true });
			mkdirSync(appExec, { recursive: true });
			mkdirSync(startMenu, { recursive: true });
			const plist = join(agents, "dev.pancode.gui.0123456789ab.plist");
			const macExec = join(appExec, "PanCode");
			const lnk = join(startMenu, "PanCode.lnk");
			writeFileSync(plist, `<plist><string>${version}/bin/node</string></plist>`);
			writeFileSync(macExec, `#!/bin/sh\nexec '${version}/bin/node'\n`);
			// Leading byte exercises odd-aligned UTF-16LE strings inside a Windows Shell Link (.lnk).
			writeFileSync(lnk, Buffer.concat([Buffer.from([0x4c]), Buffer.from(`${version}\\node.exe`, "utf16le")]));
			const env = {
				HOME: fakeHome,
				APPDATA: join(fakeHome, "AppData", "Roaming"),
				XDG_CONFIG_HOME: join(fakeHome, ".config"),
				XDG_DATA_HOME: join(fakeHome, ".local", "share"),
			};
			const found = installRootServiceFiles(root, temp.stateDir, env);
			ok(found.includes(plist), `LaunchAgent plist missing from ${found.join(", ")}`);
			ok(found.includes(macExec), `PanCode.app executable missing from ${found.join(", ")}`);
			ok(found.includes(lnk), `Windows Start Menu shortcut missing from ${found.join(", ")}`);
		} finally {
			temp.cleanup();
		}
	});

	it("doctor reports orphaned GUI artifacts across Linux, macOS and Windows", () => {
		const temp = home();
		try {
			const fakeHome = join(temp.root, "orphan-home");
			const env = {
				HOME: fakeHome,
				APPDATA: join(fakeHome, "AppData", "Roaming"),
				LOCALAPPDATA: join(fakeHome, "AppData", "Local"),
				XDG_CONFIG_HOME: join(fakeHome, ".config"),
				XDG_DATA_HOME: join(fakeHome, ".local", "share"),
			};
			// Clean home reports zero orphans on all three platforms.
			for (const platform of ["linux", "darwin", "win32"] as const)
				deepStrictEqual(guiOrphanFindings(temp.stateDir, env, platform), []);

			// Linux: orphaned systemd unit and orphaned desktop entry.
			const systemdDir = join(fakeHome, ".config", "systemd", "user");
			const appsDir = join(fakeHome, ".local", "share", "applications");
			mkdirSync(systemdDir, { recursive: true });
			mkdirSync(appsDir, { recursive: true });
			writeFileSync(
				join(systemdDir, "pancode-gui-0123456789ab.service"),
				'ExecStart="/missing" "--persistent" "/missing/server.json"\n',
			);
			writeFileSync(join(appsDir, "dev.pancode.PanCode.desktop"), "[Desktop Entry]\n");
			const linuxOrphans = guiOrphanFindings(temp.stateDir, env, "linux");
			strictEqual(linuxOrphans.length, 2);
			ok(linuxOrphans.some((row) => row.detail.includes("pancode-gui-0123456789ab.service")));
			ok(linuxOrphans.some((row) => row.detail.includes("desktop launcher")));

			// macOS: orphaned LaunchAgent plist and orphaned PanCode.app; live XML-escaped custom LaunchAgent is not flagged.
			const agentsDir = join(fakeHome, "Library", "LaunchAgents");
			const macApp = join(fakeHome, "Applications", "PanCode.app", "Contents");
			const ampBg = join(temp.root, "a & b", "background");
			mkdirSync(agentsDir, { recursive: true });
			mkdirSync(macApp, { recursive: true });
			mkdirSync(ampBg, { recursive: true });
			writeFileSync(join(ampBg, "owner.json"), "{}");
			writeFileSync(
				join(agentsDir, "dev.pancode.gui.0123456789ab.plist"),
				"<plist><string>/missing/server.json</string></plist>",
			);
			writeFileSync(
				join(agentsDir, "dev.pancode.gui.abcdef012345.plist"),
				`<plist><string>${ampBg.replaceAll("&", "&amp;")}/server.json</string></plist>`,
			);
			writeFileSync(join(macApp, "Info.plist"), "<plist><string>dev.pancode.PanCode</string></plist>");
			const macOrphans = guiOrphanFindings(temp.stateDir, env, "darwin");
			strictEqual(macOrphans.length, 2);
			ok(macOrphans.some((row) => row.detail.includes("dev.pancode.gui.0123456789ab.plist")));
			ok(macOrphans.some((row) => row.detail.includes("PanCode.app")));

			// Windows: orphaned Start Menu shortcut and LocalAppData helper folder (even if a stale windows.json lingers without owner.json).
			const programsDir = join(fakeHome, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs");
			const localGui = join(fakeHome, "AppData", "Local", "pancode", "gui", "0123456789abcdef");
			mkdirSync(join(temp.stateDir, "gui", "background"), { recursive: true });
			writeFileSync(join(temp.stateDir, "gui", "background", "windows.json"), "{}");
			mkdirSync(programsDir, { recursive: true });
			mkdirSync(localGui, { recursive: true });
			writeFileSync(join(programsDir, "PanCode.lnk"), "shortcut");
			const winOrphans = guiOrphanFindings(temp.stateDir, env, "win32");
			strictEqual(winOrphans.length, 2);
			ok(winOrphans.some((row) => row.detail.includes("PanCode.lnk")));
			ok(winOrphans.some((row) => row.detail.includes("Windows launcher files")));
		} finally {
			temp.cleanup();
		}
	});
});
