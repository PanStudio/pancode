// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, equal, match, ok } from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { sha256Hex } from "../../src/core/hash.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { resetXdgCache } from "../../src/core/xdg.js";
import { createOuterHerdrReporter } from "../../src/lib/herdr/outer-reporter.js";
import { installPinnedProgram, mirroredSources } from "../../src/lib/programs/install.js";
import { removeProgram, removeVersions } from "../../src/lib/programs/remove.js";
import type { PinnedProgram } from "../../src/lib/programs/types.js";

function scratchDir(t: TestContext, prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

describe("outer herdr reporter", () => {
	it("resends a full report on retry after an ambiguous send error even when the turn settles back to idle", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const calls: Array<{ state: string; seq: number; resumeArgv?: ReadonlyArray<string> }> = [];
		let dropWorking = true;
		const bus = createTelemetryHub();
		const rep = createOuterHerdrReporter({
			bus,
			coords: { socketPath: "/x/h.sock", paneId: "p1" },
			getSessionId: () => "s1",
			client: {
				paneReportAgent: async (r) => {
					calls.push({ state: r.state, seq: r.seq ?? 0, ...(r.resumeArgv ? { resumeArgv: r.resumeArgv } : {}) });
					if (r.state === "working" && dropWorking) {
						dropWorking = false;
						throw new Error("reply lost");
					}
				},
				paneReportAgentSession: async () => {},
				paneReleaseAgent: async (r) => {
					calls.push({ state: "release", seq: r.seq ?? 0 });
				},
				close: async () => {},
			},
		});
		t.after(() => rep.dispose());
		const settle = async (ms = 0) => {
			if (ms) t.mock.timers.tick(ms);
			for (let i = 0; i < 6; i += 1) await Promise.resolve();
		};
		const ev = { runId: "s1", prevPhase: "idle" as const, at: 0, elapsedFromStart: 0, watchdogTier: 0 as const };
		await settle();
		bus.emit("agent.status_changed", { ...ev, phase: "thinking" });
		await settle();
		bus.emit("agent.status_changed", { ...ev, phase: "idle" });
		for (const ms of [250, 749]) {
			await settle(ms);
			equal(calls.length, 2);
		}
		await settle(1);
		deepStrictEqual(
			calls.map((c) => c.state),
			["idle", "working", "idle"],
		);
		deepStrictEqual(calls[2]?.resumeArgv, ["pancode", "--resume", "s1"]);
		await rep.release();
		equal(calls[3]?.state, "release");
		ok(calls.every((c, i) => i === 0 || c.seq > (calls[i - 1]?.seq ?? 0)));
	});
});

describe("toolchain mirror", () => {
	it("maps a pinned URL onto a mirror directory, file URL or HTTP mirror, namespaced by tool and version", () => {
		const url = "https://github.com/herdrdev/herdr/releases/download/v0.9.5/herdr-linux-x86_64";
		deepStrictEqual(mirroredSources(url, "/srv/mirror", "herdr", "0.9.5"), [
			"/srv/mirror/herdr/0.9.5/herdr-linux-x86_64",
		]);
		deepStrictEqual(mirroredSources(url, "file:///srv/mirror", "herdr", "0.9.5"), [
			"/srv/mirror/herdr/0.9.5/herdr-linux-x86_64",
		]);
		deepStrictEqual(mirroredSources(url, "https://cache.example/herdr/", "herdr", "0.9.5"), [
			"https://cache.example/herdr/herdr/0.9.5/herdr-linux-x86_64",
		]);
		deepStrictEqual(
			mirroredSources("https://raw.githubusercontent.com/herdrdev/herdr/v0.9.5/LICENSE", "/srv/mirror", "herdr", "0.9.5"),
			["/srv/mirror/herdr/0.9.5/LICENSE"],
		);
	});

	it("installs tools whose same-named LICENSE files differ from one mirror and never reads a flat mirror", async (t) => {
		const scratch = scratchDir(t, "pancode-toolchain-mirror-");
		const fixture = (id: string, version: string, body?: string) => {
			const program = body ?? `#!/bin/sh\nprintf '${id} ${version}\\n'\n`;
			const license = `${id} license text`;
			return {
				program,
				license,
				entry: {
					id,
					version,
					summary: id,
					homepage: "https://fixture.invalid",
					license: "MIT",
					binaries: [id],
					primaryBinary: id,
					minimumVersion: version,
					versionArgs: ["--version"],
					downloads: {
						"linux-x64": {
							url: `https://fixture.invalid/${id}/releases/${id}-linux`,
							sha256: sha256Hex(program),
							archive: "raw" as const,
							binaryMembers: { [id]: "" },
							documentMembers: [],
						},
					},
					documents: [{ name: "LICENSE", url: `https://fixture.invalid/${id}/LICENSE`, sha256: sha256Hex(license) }],
				},
			};
		};
		const alpha = fixture("alpha", "1.0.0");
		const beta = fixture("beta", "2.0.0");
		const install = (entry: PinnedProgram, mirror: string, root: string, force = false) =>
			installPinnedProgram(entry, { root, platform: "linux-x64", mirror, force });

		const namespaced = join(scratch, "namespaced");
		for (const tool of [alpha, beta]) {
			const dir = join(namespaced, tool.entry.id, tool.entry.version);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, `${tool.entry.id}-linux`), tool.program);
			writeFileSync(join(dir, "LICENSE"), tool.license);
		}
		// A stale flat LICENSE from another tool must not shadow the namespaced copy.
		writeFileSync(join(namespaced, "LICENSE"), beta.license);
		for (const tool of [alpha, beta]) {
			const result = await install(tool.entry, namespaced, join(scratch, "tools-namespaced"));
			equal(result.ok, true, result.message);
			equal(readFileSync(join(result.dir, "LICENSE"), "utf8"), tool.license);
		}

		const flat = join(scratch, "flat");
		mkdirSync(flat, { recursive: true });
		writeFileSync(join(flat, "alpha-linux"), alpha.program);
		writeFileSync(join(flat, "LICENSE"), alpha.license);
		const refused = await install(alpha.entry, flat, join(scratch, "tools-flat"));
		equal(refused.ok, false);
		match(refused.message, /download failed/);
		equal(existsSync(refused.dir), false);

		// A pin bump prunes only real version directories holding its own regular receipt for that version.
		const trySymlink = (target: string, linkPath: string): boolean => {
			try {
				symlinkSync(target, linkPath);
				return true;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException | null)?.code;
				if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) return false;
				throw error;
			}
		};
		const ownedRoot = join(scratch, "tools-owned");
		const toolDir = join(ownedRoot, "alpha");
		const seed = (dir: string, receipt?: string) => {
			mkdirSync(dir, { recursive: true });
			if (receipt !== undefined) writeFileSync(join(dir, "pancode-install.json"), receipt);
		};
		seed(join(toolDir, "0.8.0"), JSON.stringify({ id: "alpha", version: "0.8.0" }));
		seed(join(toolDir, "0.7.0"));
		seed(join(toolDir, "0.6.0"), "{not json");
		seed(join(toolDir, "0.5.0"), JSON.stringify({ id: "beta", version: "0.5.0" }));
		seed(join(toolDir, "0.4.0"), JSON.stringify({ id: "alpha", version: "0.3.0" }));
		mkdirSync(join(toolDir, "0.3.0", "pancode-install.json"), { recursive: true });
		const staleUnowned = join(toolDir, ".0.7.0.incomplete-1-old");
		const staleOwned = join(toolDir, ".0.8.0.replaced-1-old");
		seed(staleUnowned);
		seed(staleOwned, JSON.stringify({ id: "alpha", version: "0.8.0" }));
		const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
		utimesSync(staleUnowned, twoHoursAgo, twoHoursAgo);
		utimesSync(staleOwned, twoHoursAgo, twoHoursAgo);
		const linked = join(scratch, "linked-alpha");
		seed(linked, JSON.stringify({ id: "alpha", version: "0.2.0" }));
		const linkedDirCreated = trySymlink(linked, join(toolDir, "0.2.0"));
		const externalReceipt = join(scratch, "external-receipt.json");
		writeFileSync(externalReceipt, JSON.stringify({ id: "alpha", version: "0.1.0" }));
		mkdirSync(join(toolDir, "0.1.0"), { recursive: true });
		const linkedReceiptCreated = trySymlink(externalReceipt, join(toolDir, "0.1.0", "pancode-install.json"));
		const owned = await install(alpha.entry, namespaced, ownedRoot);
		equal(owned.ok, true, owned.message);
		deepStrictEqual(owned.pruned, ["0.8.0"]);
		deepStrictEqual(owned.pruneFailed, []);
		const expectedPreserved = [
			...(linkedReceiptCreated ? ["0.1.0"] : ["0.1.0"]),
			...(linkedDirCreated ? ["0.2.0"] : []),
			"0.3.0",
			"0.4.0",
			"0.5.0",
			"0.6.0",
			"0.7.0",
		];
		match(
			owned.message,
			new RegExp(
				`kept ${expectedPreserved.map((v) => v.replaceAll(".", "\\.")).join(", ")} \\(no PanCode install receipt\\)`,
			),
		);
		equal(existsSync(join(toolDir, "0.8.0")), false);
		equal(existsSync(staleOwned), false, "owned stale staging directory swept");
		equal(existsSync(staleUnowned), true, "unowned stale staging directory preserved");
		for (const version of expectedPreserved) {
			equal(existsSync(join(toolDir, version)), true, `${version} preserved`);
		}
		equal(existsSync(join(linked, "pancode-install.json")), true);

		// A verified pin records binarySha256 and skips re-download on repeat install.
		const receiptDoc = JSON.parse(readFileSync(join(toolDir, "1.0.0", "pancode-install.json"), "utf8")) as {
			binarySha256?: Record<string, string>;
		};
		equal(receiptDoc.binarySha256?.alpha, sha256Hex(Buffer.from(alpha.program)));
		const repeated = await install(alpha.entry, flat, ownedRoot);
		equal(repeated.ok, true, repeated.message);
		equal(repeated.skipped, true);

		// Tampering with an installed binary invalidates verification: install repairs instead of skipping.
		writeFileSync(join(toolDir, "1.0.0", "alpha"), "tampered bytes");
		const repairedTampered = await install(alpha.entry, namespaced, ownedRoot);
		equal(repairedTampered.ok, true, repairedTampered.message);
		equal(repairedTampered.skipped, false);
		equal(readFileSync(join(toolDir, "1.0.0", "alpha"), "utf8"), alpha.program);

		// Removing execute bits invalidates verification: install repairs instead of skipping.
		if (process.platform !== "win32") {
			chmodSync(join(toolDir, "1.0.0", "alpha"), 0o644);
			const repairedNonExec = await install(alpha.entry, namespaced, ownedRoot);
			equal(repairedNonExec.ok, true, repairedNonExec.message);
			equal(repairedNonExec.skipped, false);
			equal((statSync(join(toolDir, "1.0.0", "alpha")).mode & 0o111) !== 0, true);
		}

		// A pin dir whose binaries are gone while its PanCode receipt remains repairs without --force (A-r2 #1).
		rmSync(join(toolDir, "1.0.0", "alpha"));
		const repairedReceiptOnly = await install(alpha.entry, namespaced, ownedRoot);
		equal(repairedReceiptOnly.ok, true, repairedReceiptOnly.message);
		equal(repairedReceiptOnly.skipped, false);
		equal(readFileSync(join(toolDir, "1.0.0", "alpha"), "utf8"), alpha.program);

		// A non-runnable replacement fails verification BEFORE touching the live install or pruning older versions
		// (same-pin --force keeps the working copy intact and leaves no quarantine dirs behind).
		if (process.platform !== "win32") {
			const brokenAlpha = fixture("alpha", "1.0.0", "#!/bin/sh\nexit 1\n");
			const brokenMirror = join(scratch, "broken-mirror");
			mkdirSync(join(brokenMirror, "alpha", "1.0.0"), { recursive: true });
			writeFileSync(join(brokenMirror, "alpha", "1.0.0", "alpha-linux"), brokenAlpha.program);
			writeFileSync(join(brokenMirror, "alpha", "1.0.0", "LICENSE"), brokenAlpha.license);
			seed(join(toolDir, "0.8.5"), JSON.stringify({ id: "alpha", version: "0.8.5" }));
			const failedForce = await install(brokenAlpha.entry, brokenMirror, ownedRoot, true);
			equal(failedForce.ok, false);
			match(failedForce.message, /failed executable verification/);
			equal(readFileSync(join(toolDir, "1.0.0", "alpha"), "utf8"), alpha.program, "working pin preserved");
			equal(existsSync(join(toolDir, "0.8.5")), true, "older version not pruned when replacement failed");
			equal(
				readdirSync(toolDir).some((name) => name.startsWith(".pancode-quarantine-")),
				false,
				"no quarantine dir left behind",
			);

			// Post-swap rollback: a replacement that passes staged verification (1st run) and fails post-swap
			// verification (2nd run) restores the retired working copy cleanly and preserves older versions.
			const markerFile = join(scratch, "post-swap-once.marker");
			const flakyAlpha = fixture(
				"alpha",
				"1.0.0",
				`#!/bin/sh\nif [ -f "${markerFile}" ]; then exit 1; fi\n: > "${markerFile}"\nprintf 'alpha 1.0.0\\n'\n`,
			);
			const flakyMirror = join(scratch, "flaky-mirror");
			mkdirSync(join(flakyMirror, "alpha", "1.0.0"), { recursive: true });
			writeFileSync(join(flakyMirror, "alpha", "1.0.0", "alpha-linux"), flakyAlpha.program);
			writeFileSync(join(flakyMirror, "alpha", "1.0.0", "LICENSE"), flakyAlpha.license);
			const failedPostSwap = await install(flakyAlpha.entry, flakyMirror, ownedRoot, true);
			equal(failedPostSwap.ok, false);
			match(failedPostSwap.message, /post-install verification/);
			equal(readFileSync(join(toolDir, "1.0.0", "alpha"), "utf8"), alpha.program, "working pin restored after swap");
			equal(existsSync(join(toolDir, "0.8.5")), true, "older version preserved after rollback");
			equal(
				readdirSync(toolDir).some((name) => name.startsWith(".pancode-quarantine-")),
				false,
				"no quarantine dir left behind after rollback",
			);
			rmSync(join(toolDir, "0.8.5"), { recursive: true, force: true });
		}

		// A symlink at the programs root or at <data>/tools is refused without touching its target.
		const outsideTarget = join(scratch, "outside-tools");
		seed(join(outsideTarget, "alpha", "0.8.0"), JSON.stringify({ id: "alpha", version: "0.8.0" }));
		const symlinkRoot = join(scratch, "symlink-tools");
		if (trySymlink(outsideTarget, symlinkRoot)) {
			const refusedRoot = await install(alpha.entry, namespaced, symlinkRoot);
			equal(refusedRoot.ok, false);
			equal(refusedRoot.failureKind, "disk");
			match(refusedRoot.message, /untrusted root/);
			equal(existsSync(join(outsideTarget, "alpha", "0.8.0")), true, "outside target untouched");
			// Same refusal when <data>/tools itself is a symlink and install uses the default programsRoot().
			const fakeData = join(scratch, "data-symlink-tools");
			mkdirSync(fakeData, { recursive: true });
			symlinkSync(outsideTarget, join(fakeData, "tools"));
			const prevData = process.env.PANCODE_DATA_DIR;
			process.env.PANCODE_DATA_DIR = fakeData;
			resetXdgCache();
			try {
				const refusedDefault = await installPinnedProgram(alpha.entry, {
					mirror: namespaced,
					platform: "linux-x64",
				});
				equal(refusedDefault.ok, false);
				equal(refusedDefault.failureKind, "disk");
				match(refusedDefault.message, /untrusted root/);
				equal(existsSync(join(outsideTarget, "alpha", "0.8.0")), true, "default root outside target untouched");
			} finally {
				if (prevData === undefined) delete process.env.PANCODE_DATA_DIR;
				else process.env.PANCODE_DATA_DIR = prevData;
				resetXdgCache();
			}
		}

		// Explicit `programs remove` deletes only PanCode-owned version dirs and preserves unowned entries.
		const explicitRoot = join(scratch, "tools-explicit-remove");
		seed(join(explicitRoot, "asciinema", "0.9.0"), JSON.stringify({ id: "asciinema", version: "0.9.0" }));
		seed(join(explicitRoot, "asciinema", "custom"));
		const explicitRemoved = removeProgram("asciinema", { root: explicitRoot });
		equal(explicitRemoved.ok, true, explicitRemoved.message);
		deepStrictEqual(explicitRemoved.removed, ["0.9.0"]);
		deepStrictEqual(explicitRemoved.preserved, ["custom"]);
		equal(existsSync(join(explicitRoot, "asciinema", "0.9.0")), false);
		equal(existsSync(join(explicitRoot, "asciinema", "custom")), true);

		// Binary presence alone without a valid pin receipt never short-circuits and never prunes older versions.
		const unverifiedRoot = join(scratch, "tools-unverified");
		const unverifiedDir = join(unverifiedRoot, "alpha");
		seed(join(unverifiedDir, "0.9.0"), JSON.stringify({ id: "alpha", version: "0.9.0" }));
		mkdirSync(join(unverifiedDir, "1.0.0"), { recursive: true });
		writeFileSync(join(unverifiedDir, "1.0.0", "alpha"), "stale binary without receipt");
		const blocked = await install(alpha.entry, namespaced, unverifiedRoot);
		equal(blocked.ok, false);
		equal(blocked.failureKind, "disk");
		match(blocked.message, /without a valid PanCode install receipt/);
		equal(existsSync(join(unverifiedDir, "0.9.0")), true, "older version kept while pin is unverified");

		// A PanCode-owned pin dir with a stale sha256 does not short-circuit: it repairs and then prunes.
		writeFileSync(
			join(unverifiedDir, "1.0.0", "pancode-install.json"),
			JSON.stringify({ id: "alpha", version: "1.0.0", platform: "linux-x64", sha256: "0".repeat(64) }),
		);
		const repaired = await install(alpha.entry, namespaced, unverifiedRoot);
		equal(repaired.ok, true, repaired.message);
		equal(repaired.skipped, false);
		deepStrictEqual(repaired.pruned, ["0.9.0"]);
		equal(existsSync(join(unverifiedDir, "0.9.0")), false);
		equal(readFileSync(join(unverifiedDir, "1.0.0", "alpha"), "utf8"), alpha.program);

		// Cleanup failures are reported in structured pruneFailed and message without failing the install.
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			const failRoot = join(scratch, "tools-prune-fail");
			const lockedOld = join(failRoot, "alpha", "0.8.0");
			seed(lockedOld, JSON.stringify({ id: "alpha", version: "0.8.0" }));
			chmodSync(lockedOld, 0o555);
			t.after(() => {
				try {
					chmodSync(lockedOld, 0o755);
				} catch {
					// Already removed or cleaned up.
				}
			});
			const withPruneErr = await install(alpha.entry, namespaced, failRoot);
			chmodSync(lockedOld, 0o755);
			equal(withPruneErr.ok, true, withPruneErr.message);
			deepStrictEqual(withPruneErr.pruned, []);
			equal(withPruneErr.pruneFailed.length, 1);
			equal(withPruneErr.pruneFailed[0]?.version, "0.8.0");
			ok((withPruneErr.pruneFailed[0]?.error.length ?? 0) > 0);
			match(withPruneErr.message, /could not prune 0\.8\.0/);

			// An unreadable tool directory listing fails visibly instead of looking empty.
			const unreadableRoot = join(scratch, "tools-unreadable");
			const unreadableTool = join(unreadableRoot, "alpha");
			seed(join(unreadableTool, "0.8.0"), JSON.stringify({ id: "alpha", version: "0.8.0" }));
			chmodSync(unreadableTool, 0o000);
			t.after(() => {
				try {
					chmodSync(unreadableTool, 0o755);
				} catch {
					// Already restored or cleaned up.
				}
			});
			const unreadableOutcome = removeVersions("alpha", "1.0.0", { root: unreadableRoot });
			chmodSync(unreadableTool, 0o755);
			equal(unreadableOutcome.ok, false);
			equal(unreadableOutcome.failed.length, 1);
			match(unreadableOutcome.failed[0]?.error ?? "", /could not read directory/);
		}
	});
});
