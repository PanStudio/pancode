// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert, {
	deepStrictEqual,
	doesNotMatch,
	doesNotThrow,
	match,
	ok,
	rejects,
	strictEqual,
} from "node:assert/strict";
import { type spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, it, mock, test } from "node:test";
import { AcpToolMediator } from "../../src/acp/tool-mediator.js";
import {
	BASH_HARD_CAP_BYTES,
	type BashCommandProgress,
	type BashCommandResult,
	type BashProgressScheduler,
	type BashStreamByteCounts,
	createBashOutputProgressController,
	killLiveCommandGroups,
	runBashCommand,
	signalProcessGroup,
} from "../../src/core/bash-exec.js";
import { bashShellEnvironment, POSIX_BASH, resolveBashShell } from "../../src/core/bash-shell.js";
import { resolvePackageRoot } from "../../src/core/package-root.js";
import {
	disabledToolHerdrSocket,
	isPancodeHostSocket,
	PANCODE_PRIVATE_HOST_ENV,
} from "../../src/core/pane-host-socket.js";
import { runCommandVector } from "../../src/core/safe-exec.js";
import { setRunDeadline } from "../../src/core/termination-phase.js";
import { type ToolName, ToolNames } from "../../src/core/tool-names.js";
import { signalWin32ProcessTree, win32TaskkillSpec } from "../../src/core/win32-taskkill.js";
import { createStaleEditGuardRegistration } from "../../src/domains/memory/compaction/stale-edit-guard.js";
import { createSafetyPolicyEngine, type SafetyPolicyEngine } from "../../src/domains/safety/policy-engine.js";
import { loadProjectSafetyPolicy } from "../../src/domains/safety/project-policy.js";
import type { MessageEntry, SessionEntry } from "../../src/domains/session/entries.js";
import { emitClaudeToolPermissionDecision } from "../../src/engine/claude/tool-safety.js";
import { createWorkerSafety, createWorkerToolRegistry } from "../../src/engine/worker-tools.js";
import { type AutonomyLevel, mapAutonomy } from "../../src/lib/autonomy/autonomy.js";
import { resolveAgentTools } from "../../src/tools/agent-tools.js";
import {
	BASH_DEFAULT_RESULT_DISPOSITION,
	bashOutputCapResult,
	bashTool,
	lastActivePytestTest,
} from "../../src/tools/bash.js";
import { countTool } from "../../src/tools/count.js";
import { editTool } from "../../src/tools/edit.js";
import { publishFileAtomically, withFileMutationQueue } from "../../src/tools/file-mutation-queue.js";
import { findTool } from "../../src/tools/find.js";
import { grepTool } from "../../src/tools/grep.js";
import { lsTool } from "../../src/tools/ls.js";
import { createReadTool, readTool } from "../../src/tools/read.js";
import type { ToolRegistry } from "../../src/tools/registry/contract.js";
import { acpHostReadOnlySource, HOST_READ_ONLY_SOURCES } from "../../src/tools/registry/verdicts.js";
import { createRegistry } from "../../src/tools/registry.js";
import { shapeToolResult } from "../../src/tools/result-shaping.js";
import type { ToolResult } from "../../src/tools/tool-spec.js";
import { writeTool } from "../../src/tools/write.js";
import {
	type IsolatedPancodeEnv,
	isolatePancodeEnv,
	makeScratchHome,
	type ScratchHome,
} from "../harness/scratch-env.js";

/** Gives each test in the calling describe its own scratch PanCode home; the hooks stay scoped to that describe. */
function isolateEachTest(prefix: string): void {
	let isolatedEnv: IsolatedPancodeEnv | null = null;
	beforeEach(async () => {
		isolatedEnv = await isolatePancodeEnv(prefix);
	});
	afterEach(() => {
		isolatedEnv?.restore();
		isolatedEnv = null;
	});
}

describe("bash-exec-settlement", () => {
	isolateEachTest("pancode-bash-exec-settlement-");

	class DeterministicScheduler implements BashProgressScheduler {
		#nowMs = 0;
		#nextId = 1;
		readonly jobs = new Map<number, { callback: () => void; dueAt: number; canceled: boolean }>();

		now(): number {
			return this.#nowMs;
		}

		setTimeout(callback: () => void, delayMs: number): number {
			const id = this.#nextId++;
			this.jobs.set(id, { callback, dueAt: this.#nowMs + delayMs, canceled: false });
			return id;
		}

		clearTimeout(timer: unknown): void {
			const job = this.jobs.get(timer as number);
			if (job !== undefined) job.canceled = true;
		}

		advanceTo(nowMs: number): void {
			this.#nowMs = nowMs;
			for (const [id, job] of this.jobs) {
				if (job.canceled || job.dueAt > nowMs) continue;
				this.jobs.delete(id);
				job.callback();
			}
		}

		forceInvoke(id: number): void {
			const job = this.jobs.get(id);
			if (job === undefined) throw new Error(`unknown timer ${id}`);
			this.jobs.delete(id);
			job.callback();
		}
	}

	describe("bash output settlement", () => {
		it("publishes cumulative stdout/stderr snapshots", () => {
			const scheduler = new DeterministicScheduler();
			const updates: BashCommandProgress[] = [];
			const output = createBashOutputProgressController((progress) => updates.push(progress), scheduler);

			output.start();
			output.append("stdout", Buffer.from("one"));
			scheduler.advanceTo(100);
			output.append("stdout", Buffer.from(" two"));
			output.append("stderr", Buffer.from("warn"));
			scheduler.advanceTo(200);
			const result = output.settle();

			deepStrictEqual(updates, [
				{ stdout: "", stderr: "", outputBytes: 0 },
				{ stdout: "one", stderr: "", outputBytes: 3 },
				{ stdout: "one two", stderr: "warn", outputBytes: 11 },
			]);
			deepStrictEqual(result, {
				stdout: "one two",
				stderr: "warn",
				outputBytes: 11,
				outputCapped: false,
			});
		});

		it("rejects late output and makes an already-queued timer inert after settlement", () => {
			const scheduler = new DeterministicScheduler();
			const updates: BashCommandProgress[] = [];
			const output = createBashOutputProgressController((progress) => updates.push(progress), scheduler);

			output.start();
			output.append("stdout", Buffer.from("final"));
			const timerId = [...scheduler.jobs.keys()][0];
			if (timerId === undefined) throw new Error("expected throttled progress timer");
			const result = output.settle();
			const updateCountAtSettlement = updates.length;

			strictEqual(output.append("stderr", Buffer.from("late")), false);
			// Simulate the event loop having queued the callback just before clearTimeout.
			scheduler.forceInvoke(timerId);

			deepStrictEqual(result, {
				stdout: "final",
				stderr: "",
				outputBytes: 5,
				outputCapped: false,
			});
			strictEqual(updates.length, updateCountAtSettlement);
			deepStrictEqual(updates.at(-1), { stdout: "final", stderr: "", outputBytes: 5 });
		});

		it("keeps progress callback failures advisory", () => {
			const scheduler = new DeterministicScheduler();
			const output = createBashOutputProgressController(() => {
				throw new Error("renderer failed");
			}, scheduler);

			doesNotThrow(() => {
				output.start();
				output.append("stdout", Buffer.from("kept"));
				output.settle();
			});
			deepStrictEqual(output.settle(), {
				stdout: "kept",
				stderr: "",
				outputBytes: 4,
				outputCapped: false,
			});
		});
	});

	// #421: Windows has no /bin/bash, so the bash tool resolves Git Bash or reports none.
	describe("bash abort settlement (#445)", () => {
		const abortedRun = async (abortCause?: () => string | null) => {
			const controller = new AbortController();
			setTimeout(() => controller.abort(), 100);
			return bashTool.run(
				{ command: "sleep 30", timeout_ms: 3_600_000 },
				{ signal: controller.signal, ...(abortCause === undefined ? {} : { abortCause }) },
			);
		};

		it("names the host's stop reason and the unspent timeout", async () => {
			const result = await abortedRun(() => "Scheduled job occurrence ended: execution timeout.");
			strictEqual(result.kind, "error");
			if (result.kind !== "error") return;
			match(result.message, /bash: command aborted after \d+s of its 1h time limit/u);
			match(result.message, /The host ended the run: Scheduled job occurrence ended: execution timeout\./u);
			strictEqual(result.details?.outcome, "abort");
			strictEqual(result.details?.abortCause, "Scheduled job occurrence ended: execution timeout.");
		});

		it("says so when the host recorded no cause", async () => {
			const result = await abortedRun();
			strictEqual(result.kind, "error");
			if (result.kind !== "error") return;
			match(result.message, /The host ended the run and recorded no cause\./u);
			strictEqual(result.details?.abortCause, null);
		});

		it("clamps timeout_ms to the run's remaining --timeout (XR-12)", async () => {
			setRunDeadline(performance.now() + 300);
			try {
				const result = await bashTool.run({ command: "sleep 3", timeout_ms: 604_800_000 }, {});
				strictEqual(result.kind, "error");
				if (result.kind !== "error") return;
				strictEqual(result.details?.outcome, "timeout");
				match(result.message, /run's --timeout/u);
				// The executor arms its timer against the deadline itself, after spawn preparation, and names the limit it armed.
				const raw = await runBashCommand("sleep 3", { timeoutMs: 604_800_000, deadlineAt: performance.now() + 300 });
				strictEqual(raw.timedOut, true);
				strictEqual(raw.timeoutLimit?.by, "run-deadline");
				const own = await runBashCommand("sleep 3", { timeoutMs: 200, deadlineAt: performance.now() + 600_000 });
				strictEqual(own.timeoutLimit?.by, "timeout");
			} finally {
				setRunDeadline(null);
			}
			// A deadline already passed before spawn starts no command.
			const dir = mkdtempSync(join(tmpdir(), "pancode-bash-expired-"));
			const marker = join(dir, "ran");
			try {
				const raw = await runBashCommand(`touch '${marker}'`, { timeoutMs: 60_000, deadlineAt: performance.now() - 1 });
				strictEqual(raw.timedOut, true);
				deepStrictEqual(raw.timeoutLimit, { by: "run-deadline", ms: 0 });
				setRunDeadline(performance.now() - 1);
				const result = await bashTool.run({ command: `touch '${marker}'` }, {});
				strictEqual(result.kind, "error");
				if (result.kind === "error") {
					match(result.message, /before this command started, so it did not run/u);
					// It never ran, so it neither printed nothing nor leaves a next call to run in this run.
					ok(!/printed nothing|next call runs normally/u.test(result.message), result.message);
				}
				strictEqual(existsSync(marker), false);
			} finally {
				setRunDeadline(null);
				rmSync(dir, { recursive: true, force: true });
			}
		});

		// The run's --timeout aborts the run at the instant the command's deadline timer fires; whichever lands first, the
		// result names the deadline, never "recorded no cause" or a time span past its own limit (wave-10 live result).
		it("names the run's --timeout deadline when the run's abort and the deadline race on a spawned command", async () => {
			const dir = mkdtempSync(join(tmpdir(), "pancode-bash-deadline-"));
			const marker = join(dir, "started");
			const controller = new AbortController();
			const deadlineAt = performance.now() + 1_000;
			setRunDeadline(deadlineAt);
			// The run's shutdown abort, armed before the command's timer as `--timeout` arms its timer at boot.
			setTimeout(() => controller.abort(), Math.ceil(deadlineAt - performance.now()));
			try {
				const result = await bashTool.run(
					{ command: `touch '${marker}'; sleep 30`, timeout_ms: 604_800_000 },
					{ signal: controller.signal },
				);
				strictEqual(existsSync(marker), true, "the child never spawned");
				strictEqual(result.kind, "error");
				if (result.kind !== "error") return;
				strictEqual(result.details?.outcome, "timeout");
				match(result.message, /stopped at the run's --timeout deadline \(\d+ s\)/u);
				ok(!/recorded no cause|aborted after|next call runs normally/u.test(result.message), result.message);
			} finally {
				setRunDeadline(null);
				rmSync(dir, { recursive: true, force: true });
			}
		});

		const hasSetsid = process.platform !== "win32" && spawnSync("setsid", ["--version"]).status === 0;
		it("settles an abort when a descendant outside the group keeps the pipes", { skip: !hasSetsid }, async () => {
			const dir = mkdtempSync(join(tmpdir(), "pancode-bash-holder-"));
			const pidFile = join(dir, "holder.pid");
			const controller = new AbortController();
			setTimeout(() => controller.abort(), 200);
			const settled = await Promise.race([
				runBashCommand(`echo kept; setsid sleep 60 & echo $! > ${pidFile}; sleep 60`, {
					timeoutMs: 3_600_000,
					signal: controller.signal,
				}),
				new Promise<null>((resolve) => setTimeout(() => resolve(null), 20_000).unref()),
			]);
			try {
				ok(settled !== null, "the abort never settled while the descendant held the pipes");
				strictEqual(settled.aborted, true);
				strictEqual(settled.stdout, "kept\n");
			} finally {
				try {
					process.kill(Number(readFileSync(pidFile, "utf8")));
				} catch {
					// The holder already exited, which leaves nothing to clean up.
				}
				rmSync(dir, { recursive: true, force: true });
			}
		});

		// FX-32: a hung command held a lane for minutes with no output; safety.limits.bashIdleSeconds (off by default) ends it.
		it("stops a silent, CPU-idle command as a typed idle timeout and spares one that keeps the CPU busy", async () => {
			const idle = await bashTool.run({ command: "echo started; sleep 30", timeout_ms: 3_600_000 }, { bashIdleMs: 400 });
			strictEqual(idle.kind, "error");
			if (idle.kind !== "error") return;
			strictEqual(idle.details?.outcome, "timeout");
			strictEqual(idle.details?.timedOut, true);
			strictEqual(idle.details?.timedOutBy, "idle");
			match(
				idle.message,
				/started[\s\S]*stopped as idle \(safety\.limits\.bashIdleTimeoutMs\)[\s\S]*next call runs normally/u,
			);
			if (process.platform !== "linux") return;
			// Silent for five idle windows, but busy: CPU in the process tree counts as activity.
			const busy = await bashTool.run(
				{ command: "end=$((SECONDS+2)); while [ $SECONDS -lt $end ]; do :; done; echo done" },
				{ bashIdleMs: 400 },
			);
			strictEqual(busy.kind, "ok", busy.kind === "error" ? busy.message : "");
			// The shell leaves a silent, busy child holding stdout and exits: once the shell is reaped the child still counts.
			const orphan = await bashTool.run(
				{ command: "(end=$((SECONDS+2)); while [ $SECONDS -lt $end ]; do :; done; echo done) & exit 0" },
				{ bashIdleMs: 400 },
			);
			strictEqual(orphan.kind, "ok", orphan.kind === "error" ? orphan.message : "");
			match(JSON.stringify(orphan), /done/u);
		});

		// u90: a hung test run is not tick-silent, its timers still wake; under 1% of one core across the window is idle.
		it("stops a silent command that wakes every 500 ms as idle", { timeout: 60_000 }, async () => {
			// Each wake spins 2 ms, 0.4% of one core: its tick count moves every few seconds, inside every idle window, so only
			// the share of a core can call it idle, and the stop names that share as its cause.
			const waker = `${JSON.stringify(process.execPath)} -e 'setInterval(() => { const end = performance.now() + 2; while (performance.now() < end); }, 500)'`;
			const idle = await bashTool.run({ command: waker, timeout_ms: 30_000 }, { bashIdleMs: 6_000 });
			strictEqual(idle.kind, "error");
			if (idle.kind !== "error") return;
			strictEqual(idle.details?.timedOutBy, "idle", idle.message);
			match(
				idle.message,
				/stopped as idle \(safety\.limits\.bashIdleTimeoutMs\)[^\n]*Under 1% of one core counts as no CPU\./u,
			);
		});
	});

	describe("worker cancel stops running commands", () => {
		it("kills a command group that ignores SIGTERM, which would outlive a cancelled worker", async () => {
			const controller = new AbortController();
			let spawned!: () => void;
			const started = new Promise<void>((resolve) => {
				spawned = resolve;
			});
			const run = runBashCommand(`trap "" TERM; echo up; sleep 30`, {
				timeoutMs: 3_600_000,
				signal: controller.signal,
				onUpdate: () => spawned(),
			});
			await started;
			controller.abort();
			killLiveCommandGroups();
			const settled = await Promise.race([run, new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000))]);
			ok(settled !== null, "the command outlived the kill");
		});

		it("settles the sandbox launch record as refused when the run deadline expires before spawn (P6)", async () => {
			const { sandboxAvailability } = await import("../../src/core/sandbox/availability.js");
			const { mainSandboxPolicy } = await import("../../src/core/sandbox/main-session.js");
			const { telemetryHub } = await import("../../src/core/telemetry/hub.js");
			if (!sandboxAvailability().available) return;
			const workspace = mkdtempSync(join(tmpdir(), "pancode-deadline-sbx-"));
			const seen: Array<{ outcome: string }> = [];
			const unsub = telemetryHub().subscribe("sandbox.launched", (payload) => {
				seen.push(payload);
			});
			try {
				const result = await runBashCommand("echo never", {
					cwd: workspace,
					timeoutMs: 30_000,
					deadlineAt: performance.now() - 10,
					shellSandbox: mainSandboxPolicy({ workspace, scratchRoots: [] }),
				});
				strictEqual(result.timedOut, true);
				strictEqual(result.sandbox?.outcome, "refused");
				strictEqual(result.sandbox?.network.observed, false);
				deepStrictEqual(
					seen.map((record) => record.outcome),
					["refused"],
				);
			} finally {
				unsub();
				rmSync(workspace, { recursive: true, force: true });
			}
		});
	});

	// M-12: a tool command that inherited the TUI's terminal or its pane host's coordinates typed into the composer and
	// hung the TUI up. Each command leads a session of its own with none of them, and a timeout still stops its whole tree.
	describe("tool commands never reach the TUI's terminal (M-12)", { skip: process.platform === "win32" }, () => {
		it("runs bash and safe-exec children without a controlling terminal or the host's pane coordinates", async () => {
			const hostSocket = "/run/user/0/pancode/pancode-000000000000.sock";
			const host: Record<string, string> = {
				[PANCODE_PRIVATE_HOST_ENV]: "1",
				HERDR_ENV: "1",
				HERDR_SOCKET_PATH: hostSocket,
				HERDR_PANE_ID: "w1:p1",
				TMUX: "/tmp/tmux-0/default,1,0",
				TMUX_PANE: "%0",
				GPG_TTY: "/dev/pts/0",
			};
			const saved = new Map(Object.keys(host).map((key) => [key, process.env[key]]));
			Object.assign(process.env, host);
			const probe = [
				// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
				'printf "env=%s|%s|%s|%s|%s|%s\\n" "${PANCODE_PRIVATE_PANE_HOST-}" "${HERDR_ENV-}" "${HERDR_PANE_ID-}" "${TMUX-}" "${TMUX_PANE-}" "${GPG_TTY-}"',
				// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
				'printf "herdr=%s\\n" "${HERDR_SOCKET_PATH-}"',
				// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
				'printf "tmux=%s\\n" "${TMUX_TMPDIR-}"',
				'printf "sid=%s pid=%s\\n" "$(ps -o sid= -p $$ | tr -d " ")" "$$"',
				"if (exec 3<>/dev/tty) 2>/dev/null; then echo tty=open; else echo tty=none; fi",
			].join("; ");
			const dir = mkdtempSync(join(tmpdir(), "pancode-bash-tree-"));
			const pidFile = join(dir, "child.pid");
			try {
				const bash = await runBashCommand(probe, { timeoutMs: 30_000 });
				const vectorAllowlist = await runCommandVector("/bin/sh", ["-c", probe], { timeoutMs: 30_000 });
				const vectorInherited = await runCommandVector("/bin/sh", ["-c", probe], {
					baseEnv: { ...process.env },
					timeoutMs: 30_000,
				});
				const expectedSocket = disabledToolHerdrSocket(hostSocket);
				strictEqual(isPancodeHostSocket(expectedSocket), false);
				for (const out of [bash.stdout, vectorAllowlist.stdout, vectorInherited.stdout]) {
					match(out, /^env=\|\|\|\|\|$/mu);
					match(out, new RegExp(`^herdr=${expectedSocket.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`, "mu"));
					ok(!out.includes(hostSocket), `child inherited host socket: ${out}`);
					ok(!out.includes("pancode-tool-herdr-"), `child used a predictable tmpdir socket: ${out}`);
					match(out, /^tmux=\S*pancode-tool-tmux-/mu);
					const ids = /^sid=(\d+) pid=(\d+)$/mu.exec(out);
					ok(ids !== null && ids[1] === ids[2], `the command leads its own session: ${out}`);
					match(out, /^tty=none$/mu);
				}
				// What needs a terminal fails with the reason, instead of reaching the TUI's.
				const hinted = await bashTool.run({ command: "printf x > /dev/tty" }, {});
				strictEqual(hinted.kind, "error");
				if (hinted.kind === "error") match(hinted.message, /needed a terminal[\s\S]*cannot reach the TUI's terminal/u);
				// A timeout signals the command's group, so a background child dies with the shell.
				const stopped = await runBashCommand(`sleep 60 & echo $! > '${pidFile}'; wait`, { timeoutMs: 300 });
				strictEqual(stopped.timedOut, true);
				const pid = Number(readFileSync(pidFile, "utf8"));
				const running = (): boolean => {
					try {
						process.kill(pid, 0);
					} catch {
						return false;
					}
					if (process.platform !== "linux") return true;
					try {
						const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
						return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
					} catch {
						return false;
					}
				};
				for (let attempt = 0; attempt < 80 && running(); attempt += 1) await new Promise((r) => setTimeout(r, 25));
				ok(!running(), `background child ${pid} outlived the timeout`);
			} finally {
				for (const [key, value] of saved) {
					if (value === undefined) Reflect.deleteProperty(process.env, key);
					else process.env[key] = value;
				}
				if (existsSync(pidFile)) {
					try {
						process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
					} catch {
						// Already gone.
					}
				}
				rmSync(dir, { recursive: true, force: true });
			}
		});

		it("leaves HERDR_SOCKET_PATH unredirected in a plain terminal and inside an operator-owned pane host", async () => {
			const trackedKeys = new Set([
				PANCODE_PRIVATE_HOST_ENV,
				"HERDR_ENV",
				"HERDR_SOCKET_PATH",
				"HERDR_PANE_ID",
				"HERDR_WORKSPACE_ID",
				"TMUX",
				"TMUX_PANE",
				"TMUX_TMPDIR",
				...Object.keys(process.env).filter((key) => key.startsWith("HERDR_")),
			]);
			const saved = new Map([...trackedKeys].map((key) => [key, process.env[key]]));
			const clearTracked = (): void => {
				for (const key of trackedKeys) Reflect.deleteProperty(process.env, key);
			};
			const probe = [
				// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
				'printf "env=%s|%s|%s\\n" "${PANCODE_PRIVATE_PANE_HOST-}" "${HERDR_ENV-}" "${HERDR_PANE_ID-}"',
				// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
				'printf "herdr=%s\\n" "${HERDR_SOCKET_PATH-}"',
				// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
				'printf "tmux=%s\\n" "${TMUX_TMPDIR-}"',
			].join("; ");
			const assertUnredirected = async (): Promise<void> => {
				const runs = [
					await runBashCommand(probe, { timeoutMs: 30_000 }),
					await runCommandVector("/bin/sh", ["-c", probe], { timeoutMs: 30_000 }),
					await runCommandVector("/bin/sh", ["-c", probe], { baseEnv: { ...process.env }, timeoutMs: 30_000 }),
				];
				for (const run of runs) {
					match(run.stdout, /^env=\|\|$/mu);
					match(run.stdout, /^herdr=$/mu);
					match(run.stdout, /^tmux=$/mu);
				}
			};
			try {
				// Plain terminal / SSH / panes off: no HERDR_ENV and no HERDR_SOCKET_PATH redirect.
				clearTracked();
				await assertUnredirected();

				// Operator-owned pane host with custom socket: coordinates strip per M-12, socket is never redirected.
				clearTracked();
				process.env.HERDR_ENV = "1";
				process.env.HERDR_SOCKET_PATH = "/run/user/0/herdr/custom-operator.sock";
				process.env.HERDR_PANE_ID = "w1:p1";
				await assertUnredirected();

				// Operator-owned pane host whose socket filename copies PanCode's naming without launcher provenance: still not redirected.
				clearTracked();
				process.env.HERDR_ENV = "1";
				process.env.HERDR_SOCKET_PATH = "/run/user/0/pancode/pancode-000000000000.sock";
				process.env.HERDR_PANE_ID = "w1:p1";
				await assertUnredirected();
			} finally {
				for (const [key, value] of saved) {
					if (value === undefined) Reflect.deleteProperty(process.env, key);
					else process.env[key] = value;
				}
			}
		});
	});

	describe("bash shell resolution", () => {
		const windows = (env: NodeJS.ProcessEnv, files: string[]) =>
			resolveBashShell({ platform: "win32", env, isFile: (file) => files.includes(file) });
		const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";

		it("keeps /bin/bash on POSIX hosts", () => {
			strictEqual(resolveBashShell({ platform: "linux", env: {}, isFile: () => false }), POSIX_BASH);
		});

		it("skips the WSL launcher on PATH and picks Git Bash", () => {
			const env = {
				Path: "C:\\Windows\\system32;C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps;C:\\tools\\git\\usr\\bin",
				SystemRoot: "C:\\Windows",
				ProgramFiles: "C:\\Program Files",
			};
			const launchers = [
				"C:\\Windows\\system32\\bash.exe",
				"C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe",
			];
			strictEqual(windows(env, [...launchers, gitBash]), gitBash);
			strictEqual(
				windows(env, [...launchers, "C:\\tools\\git\\usr\\bin\\bash.exe", gitBash]),
				"C:\\tools\\git\\usr\\bin\\bash.exe",
			);
		});

		it("runs Git for Windows' usr\\bin bash with the wrapper's tool directories so the git shim stays first", () => {
			const usrBash = "C:\\Program Files\\Git\\usr\\bin\\bash.exe";
			const ucrtGit = "C:\\Program Files\\Git\\ucrt64\\bin\\git.exe";
			const env = { Path: "C:\\Program Files\\Git\\bin;C:\\Windows", ProgramFiles: "C:\\Program Files", msystem: "MSYS" };
			const files = [gitBash, usrBash, ucrtGit];
			strictEqual(windows(env, files), usrBash);
			const host = { platform: "win32" as const, env, isFile: (file: string) => files.includes(file) };
			deepStrictEqual(bashShellEnvironment(usrBash, env, host), {
				Path:
					"C:\\Program Files\\Git\\ucrt64\\bin;C:\\Program Files\\Git\\usr\\bin;C:\\Program Files\\Git\\bin;C:\\Windows",
				ProgramFiles: "C:\\Program Files",
				MSYSTEM: "UCRT64",
			});
			strictEqual(bashShellEnvironment(gitBash, env, host), env);
		});

		it("reports none when only the WSL launcher exists", () => {
			strictEqual(windows({ PATH: "C:\\Windows\\System32" }, ["C:\\Windows\\System32\\bash.exe"]), null);
		});

		it("discovers Git Bash outside Program Files through git var GIT_SHELL_PATH", () => {
			const env = { Path: "C:\\Windows\\System32;D:\\Scoop\\apps\\git\\current\\cmd", SystemRoot: "C:\\Windows" };
			const files = [
				"C:\\Windows\\System32\\bash.exe",
				"D:\\Scoop\\apps\\git\\current\\cmd\\git.exe",
				"D:\\Scoop\\apps\\git\\current\\bin\\bash.exe",
				"D:\\Scoop\\apps\\git\\current\\usr\\bin\\bash.exe",
			];
			const queried: string[] = [];
			const host = {
				platform: "win32" as const,
				env,
				isFile: (file: string) => files.includes(file),
				gitShellPath: (gitExe: string) => {
					queried.push(gitExe);
					return "D:/Scoop/apps/git/current/usr/bin/sh.exe";
				},
			};
			strictEqual(resolveBashShell(host), "D:\\Scoop\\apps\\git\\current\\usr\\bin\\bash.exe");
			deepStrictEqual(queried, ["D:\\Scoop\\apps\\git\\current\\cmd\\git.exe"]);
			// Default Program Files install resolves without spawning git.
			let spawned = 0;
			strictEqual(
				resolveBashShell({
					...host,
					isFile: (file) => file === gitBash || files.includes(file),
					gitShellPath: () => {
						spawned += 1;
						return "D:/Scoop/apps/git/current/usr/bin/sh.exe";
					},
				}),
				gitBash,
			);
			strictEqual(spawned, 0);
		});
	});

	describe("bash timeout diagnostics when shell exits before background pipes close (C251)", {
		skip: process.platform === "win32",
	}, () => {
		it("reports the shell exit code and elapsed time when a background child keeps stdout open until timeout", async () => {
			const timed = await bashTool.run({ command: "echo ready; sleep 30 & exit 7", timeout_ms: 400 }, {});
			strictEqual(timed.kind, "error");
			if (timed.kind !== "error") return;
			strictEqual(timed.details?.outcome, "timeout");
			const shellExit = timed.details?.shellExitedBeforeTimeout as { exitCode: number; afterMs: number } | undefined;
			ok(shellExit !== undefined, `expected shellExitedBeforeTimeout detail, got ${JSON.stringify(timed.details)}`);
			strictEqual(shellExit.exitCode, 7);
			match(
				timed.message,
				/The shell exited with code 7 after \d+(?:\.\d+)?s, but background processes it started kept stdout\/stderr open until the timeout\./u,
			);

			// A normal timeout where the shell itself is still running must not claim the shell exited early.
			const stillRunning = await bashTool.run({ command: "sleep 30", timeout_ms: 250 }, {});
			strictEqual(stillRunning.kind, "error");
			if (stillRunning.kind !== "error") return;
			strictEqual(stillRunning.details?.shellExitedBeforeTimeout, undefined);
			ok(!/shell exited with code/i.test(stillRunning.message), stillRunning.message);
		});
	});

	describe("a pipe its reader closed early is not a failed command (326)", {
		skip: process.platform === "win32",
	}, () => {
		it("returns the complete output ok, keeps exit 141 and notes the SIGPIPE", async () => {
			const result = await bashTool.run({ command: "seq 1 100000 | head -1" }, {});
			strictEqual(result.kind, "ok");
			if (result.kind !== "ok") return;
			strictEqual(result.details?.outcome, "nonzero");
			strictEqual(result.details?.exitCode, 141);
			match(result.output, /^1\n+bash: exit 141: the reading end of a pipe closed early \(SIGPIPE\)\./u);
		});
	});

	describe("Windows process-tree taskkill command (C78)", () => {
		it("targets taskkill.exe with /T for graceful stop and /T /F for forced kill", () => {
			deepStrictEqual(win32TaskkillSpec(4321, false), {
				command: "taskkill.exe",
				args: ["/PID", "4321", "/T"],
				options: { stdio: "ignore", windowsHide: true },
			});
			deepStrictEqual(win32TaskkillSpec(4321, true), {
				command: "taskkill.exe",
				args: ["/PID", "4321", "/T", "/F"],
				options: { stdio: "ignore", windowsHide: true },
			});
		});

		it("is spawned by one owner that falls back to the direct child when taskkill.exe cannot start", () => {
			const spawned: unknown[][] = [];
			const killer = new EventEmitter();
			const spawnKiller = ((...args: unknown[]) => {
				spawned.push(args);
				return killer;
			}) as unknown as typeof spawn;
			let fallbacks = 0;
			const fallback = () => {
				fallbacks += 1;
			};
			strictEqual(signalWin32ProcessTree(undefined, "SIGTERM", fallback, spawnKiller), false);
			strictEqual(signalWin32ProcessTree(0, "SIGTERM", fallback, spawnKiller), false);
			strictEqual(spawned.length, 0);
			strictEqual(signalWin32ProcessTree(4321, "SIGKILL", fallback, spawnKiller), true);
			const forced = win32TaskkillSpec(4321, true);
			deepStrictEqual(spawned, [[forced.command, forced.args, forced.options]]);
			strictEqual(fallbacks, 0);
			killer.emit("error", new Error("spawn taskkill.exe ENOENT"));
			strictEqual(fallbacks, 1);
		});
	});

	describe("signalProcessGroup macOS fork-race guard (C375)", () => {
		it("stops the process group before SIGKILL and resumes around SIGTERM on darwin, while leaving linux direct", () => {
			const calls: Array<[number, NodeJS.Signals | number | undefined]> = [];
			const record = (pid: number, signal?: NodeJS.Signals | number): true => {
				calls.push([pid, signal]);
				return true;
			};

			signalProcessGroup(42, "SIGKILL", "darwin", record);
			deepStrictEqual(calls, [
				[-42, "SIGSTOP"],
				[-42, "SIGKILL"],
			]);

			calls.length = 0;
			signalProcessGroup(42, "SIGTERM", "darwin", record);
			deepStrictEqual(calls, [
				[-42, "SIGSTOP"],
				[-42, "SIGTERM"],
				[-42, "SIGCONT"],
			]);

			calls.length = 0;
			signalProcessGroup(42, "SIGKILL", "linux", record);
			deepStrictEqual(calls, [[-42, "SIGKILL"]]);

			// Best-effort SIGSTOP failure still delivers SIGKILL on darwin.
			calls.length = 0;
			signalProcessGroup(42, "SIGKILL", "darwin", (pid, sig) => {
				calls.push([pid, sig]);
				if (sig === "SIGSTOP") throw Object.assign(new Error("EPERM"), { code: "EPERM" });
				return true;
			});
			deepStrictEqual(calls, [
				[-42, "SIGSTOP"],
				[-42, "SIGKILL"],
			]);
		});
	});
});

describe("bash-output-cap", () => {
	isolateEachTest("pancode-bash-output-cap-");

	it("reports the last announced pytest test when a bounded run times out", async () => {
		const command = "printf 'tests/test_commands.py::TestProcessCommand::test_process_json\\n'; sleep 5; : pytest";
		const result = await bashTool.run({ command, timeout_ms: 250 });
		strictEqual(result.kind, "error");
		if (result.kind !== "error") return;
		match(result.message, /ran past its own 250 ms timeout and was stopped/u);
		match(result.message, /Validation did not finish/u);
		match(result.message, /Last active pytest test: tests\/test_commands\.py::TestProcessCommand::test_process_json/u);
		match(result.message, /Narrow the test selection/u);
		strictEqual(result.details?.lastActiveTest, "tests/test_commands.py::TestProcessCommand::test_process_json");
		strictEqual(result.details?.timedOut, true);
	});

	it("says a non-test timeout stopped only that command and leaves the shell usable", async () => {
		const result = await bashTool.run({ command: "sleep 5 > /dev/null", timeout_ms: 1500 });
		strictEqual(result.kind, "error");
		if (result.kind !== "error") return;
		match(result.message, /ran past its own 1\.5 s \(1500 ms\) timeout and was stopped/u);
		match(result.message, /printed nothing/u);
		match(result.message, /bash tool still works/u);
		ok(!/Validation did not finish|Narrow the test selection/u.test(result.message));
		strictEqual(result.details?.timedOut, true);
	});

	it("does not infer a pytest test from unrelated timed-out output", () => {
		strictEqual(lastActivePytestTest("npm run build", "tests/test_commands.py::test_process_json"), null);
	});

	it("preserves pipeline failure in Bash receipts unless the caller explicitly disables pipefail", async () => {
		for (const [command, exitCode] of [
			["(printf 'fixture failure\\n' >&2; exit 7) 2>&1 | tail -30", 7],
			["printf 'fixture success\\n' | tail -30", 0],
			["(exit 7) | (exit 9)", 9],
			["set +o pipefail; (printf 'intentional last-stage status\\n'; exit 7) | tail -30", 0],
		] as const) {
			const result = await bashTool.run({ command, timeout_ms: 2000 });
			strictEqual(result.kind, exitCode === 0 ? "ok" : "error", command);
			strictEqual(result.details?.exitCode, exitCode, command);
			strictEqual(result.details?.outcome, exitCode === 0 ? "success" : "nonzero", command);
			if (exitCode === 7 && result.kind === "error") match(result.message, /fixture failure/);
		}
	});

	it("marks an exit status that belongs only to a chained command's last command", async () => {
		// afterG-3: `node check.mjs; echo "exit=$?"` returned exitCode 0 and the model reported the failing suite as exit 0.
		for (const [command, exitCode, lastOnly] of [
			['(exit 1); echo "exit=$?"', 0, true],
			["(exit 1) || true", 0, true],
			["(exit 1)\necho done", 0, true],
			["set +o pipefail; (exit 7) | cat", 0, true],
			// x4-5: an inverted pipeline or a quoted pipefail toggle; switching pipefail on keeps the status.
			["! (exit 1)", 0, true],
			['set +o "pipefail" && (exit 7) | cat', 0, true],
			["set -o pipefail && (exit 3) | cat", 3, false],
			["(exit 1) && echo 'a; b || c'", 1, false],
			["(exit 3) 2>&1 | tail -1", 3, false],
			["printf 'ok\\n' >&2", 0, false],
			// XR-9: a leading cd into the directory bash already runs in moves nothing; a cd anywhere else still might fail.
			[`cd ${process.cwd()}; (exit 3)`, 3, false],
			["cd /; true", 0, true],
		] as const) {
			const result = await bashTool.run({ command, timeout_ms: 2000 });
			strictEqual(result.details?.exitCode, exitCode, command);
			strictEqual(result.details?.exitScope, lastOnly ? "last-command" : undefined, command);
			const shaped = shapeToolResult(bashTool, result, { sessionId: "exit-scope" }, BASH_DEFAULT_RESULT_DISPOSITION);
			const context = shaped.kind === "ok" ? (shaped.modelContext ?? "") : shaped.message;
			strictEqual(context.includes('"exitScope":"last-command"'), lastOnly, command);
		}
	});

	it("keeps both bash output ends in a 16 KiB model context including multibyte text", () => {
		const output = `HEAD matches\n${"€ x ".repeat(6000)}\nTAIL diagnostic`;
		const result = shapeToolResult(
			bashTool,
			{ kind: "ok", output },
			{ sessionId: "head-tail" },
			BASH_DEFAULT_RESULT_DISPOSITION,
		);
		strictEqual(result.kind, "ok");
		const context = result.modelContext ?? "";
		ok(Buffer.byteLength(context) > 10 * 1024, "the old 10 KiB budget must not truncate the retained context");
		ok(Buffer.byteLength(context) <= 16 * 1024, "the head, tail and metadata share one byte budget");
		match(context, /HEAD matches/u);
		match(context, /TAIL diagnostic/u);
		strictEqual(context.includes("�"), false, "UTF-8 characters remain whole at both cut points");
		const disposition = result.details?.resultDisposition as { context: { maxBytes: number; excerpt: string } };
		strictEqual(disposition.context.maxBytes, 16 * 1024);
		strictEqual(disposition.context.excerpt, "head-tail");
	});

	it("stops a child at the Bash cap and preserves partial output and recovery instructions", async () => {
		const started = Date.now();
		const result = await bashTool.run({
			command: "printf 'partial-stderr\\n' >&2; head -c 17825792 /dev/zero | tr '\\0' x; sleep 30",
		});
		ok(Date.now() - started < 10_000, "cap cancellation must not wait for the trailing sleep");
		strictEqual(result.kind, "error");
		if (result.kind !== "error") return;
		strictEqual(result.details?.outputCapped, true);
		strictEqual(result.details?.outcome, "output-cap");
		ok(result.details?.signal === "SIGTERM" || result.details?.signal === "SIGKILL");
		strictEqual(result.details?.outputBytes, BASH_HARD_CAP_BYTES);
		match(result.message, /16777216-byte \(16 MiB\) hard cap/);
		match(result.message, /stdout: \d+ bytes, stderr: \d+ bytes/);
		match(result.message, /Partial output offloaded to/);
		match(result.message, /run_script.*unbounded.*\.pancode\/runs\/<runId>\//);
		const shaped = shapeToolResult(bashTool, result, { sessionId: "cap" }, BASH_DEFAULT_RESULT_DISPOSITION);
		strictEqual(shaped.kind, "error");
		if (shaped.kind !== "error") return;
		const path = (shaped.details?.resultSize as { offloadPath?: string } | undefined)?.offloadPath;
		ok(typeof path === "string");
		ok(shaped.message.includes(path));
		match(shaped.message, /hard cap.*stdout:.*stderr:/);
		const saved = readFileSync(path, "utf8");
		strictEqual(Buffer.byteLength(saved), BASH_HARD_CAP_BYTES);
		ok(saved.startsWith("x".repeat(1024)));
		match(shaped.message, /1 decoded output bytes discarded from the offload/);
		match(bashTool.description, /16 MiB hard cap that stops the child/);
	});

	it("counts every received byte separately from retained bytes across the cap", () => {
		const collector = createBashOutputProgressController();
		collector.append("stdout", Buffer.alloc(BASH_HARD_CAP_BYTES - 2, 0xff));
		strictEqual(collector.append("stderr", Buffer.from([0xe2, 0x82, 0xac, 0x41])), true);
		strictEqual(collector.append("stdout", Buffer.alloc(7)), false);
		strictEqual(collector.append("stderr", Buffer.alloc(11)), false);
		const result = collector.settle();
		deepStrictEqual(collector.byteCounts(), {
			observedStdoutBytes: BASH_HARD_CAP_BYTES + 5,
			observedStderrBytes: 15,
			retainedStdoutBytes: BASH_HARD_CAP_BYTES - 2,
			retainedStderrBytes: 2,
		});
		strictEqual(result.outputBytes, BASH_HARD_CAP_BYTES);
		strictEqual(result.stderr, "");
		ok(Buffer.byteLength(result.stdout) > result.outputBytes, "replacement characters must not change raw byte counts");
	});

	function capped(stdout: string): BashCommandResult & BashStreamByteCounts {
		return {
			error: null,
			stdout,
			stderr: "",
			exitCode: null,
			signal: "SIGTERM",
			aborted: false,
			timedOut: false,
			outputCapped: true,
			outputBytes: Buffer.byteLength(stdout),
			observedStdoutBytes: Buffer.byteLength(stdout) + 1,
			observedStderrBytes: 0,
			retainedStdoutBytes: Buffer.byteLength(stdout),
			retainedStderrBytes: 0,
		};
	}

	it("reports inline, complete offload, ceiling loss and failed retention under every output policy", () => {
		for (const policy of ["full", "bounded", "summary", "metadata-only"] as const) {
			const raw = "x".repeat(policy === "full" || policy === "bounded" ? 20_000 : 100);
			const result = bashOutputCapResult(capped(raw), policy, { sessionId: "retention" });
			ok(result.kind === "error");
			match(result.message, /Partial output offloaded to/);
			const retention = result.details?.retention as { offloadPath: string; discardedBytes: number };
			strictEqual(readFileSync(retention.offloadPath, "utf8"), raw);
			strictEqual(retention.discardedBytes, 0);
			const shaped = shapeToolResult(bashTool, result, { sessionId: "retention" }, BASH_DEFAULT_RESULT_DISPOSITION);
			strictEqual(shaped.modelContext, result.message);
			ok(shaped.modelContext?.includes(retention.offloadPath));
			if (policy === "summary" || policy === "metadata-only") strictEqual(shaped.modelContext?.includes(raw), false);
		}
		const inline = bashOutputCapResult(capped("small\n"), "bounded");
		ok(inline.kind === "error");
		match(inline.message, /^small\n/);
		strictEqual(
			shapeToolResult(bashTool, inline, undefined, BASH_DEFAULT_RESULT_DISPOSITION).modelContext,
			inline.message,
		);
		match(inline.message, /Partial output shown inline \(6 decoded output bytes\)/);
		const raw = "x".repeat(BASH_HARD_CAP_BYTES + 17);
		const truncated = bashOutputCapResult(capped(raw), "metadata-only");
		ok(truncated.kind === "error");
		strictEqual(
			shapeToolResult(bashTool, truncated, undefined, BASH_DEFAULT_RESULT_DISPOSITION).modelContext,
			truncated.message,
		);
		match(truncated.message, /17 decoded output bytes discarded from the offload/);
		const retention = truncated.details?.retention as { offloadPath: string };
		strictEqual(readFileSync(retention.offloadPath, "utf8"), raw.slice(0, BASH_HARD_CAP_BYTES));
		const state = process.env.PANCODE_STATE_DIR;
		ok(state);
		mkdirSync(state, { recursive: true });
		writeFileSync(join(state, "scratch", "blocked"), "file blocks directory");
		for (const policy of ["bounded", "summary", "metadata-only"] as const) {
			const failed = bashOutputCapResult(capped("x".repeat(20_000)), policy, { sessionId: "blocked" });
			ok(failed.kind === "error");
			strictEqual(
				shapeToolResult(bashTool, failed, undefined, BASH_DEFAULT_RESULT_DISPOSITION).modelContext,
				failed.message,
			);
			match(failed.message, /retention failed; no offload was written/);
			const facts = failed.details?.retention as { status: string; discardedBytes: number };
			strictEqual(facts.status, "failed");
			const shown = policy === "bounded" ? 14_336 : 0;
			strictEqual(facts.discardedBytes, 20_000 - shown);
			ok(failed.modelContext?.includes(`${facts.discardedBytes} decoded output bytes discarded`));
		}
	});
});

/**
 * count gives a delegated worker without bash its file's length (WTF-P 0.8.3
 * B3). Workspace scope lives in read-scope.test.ts.
 */
describe("count tool (WTF-P 0.8.3 B3)", () => {
	let scratch: IsolatedPancodeEnv;
	let registry: ToolRegistry;
	let root: string;
	beforeEach(async () => {
		scratch = await isolatePancodeEnv("pancode-count-tool-");
		root = join(scratch.dir, "paper");
		mkdirSync(join(root, "sections"), { recursive: true });
		registry = createWorkerToolRegistry(undefined, createWorkerSafety({ cwd: scratch.dir }));
	});
	afterEach(() => scratch.restore());

	async function count(path: string): Promise<ToolResult> {
		const verdict = await registry.invoke({ tool: ToolNames.Count, args: { path } });
		if (verdict.kind !== "ok") throw new Error(`count was not admitted: ${JSON.stringify(verdict)}`);
		return verdict.result;
	}

	it("counts words as wc -w does and a last line without a newline", async () => {
		const file = join(root, "sections", "intro.tex");
		writeFileSync(file, "Admission  control\tgates\n\nevery  worker run.");
		const result = await count(file);
		strictEqual(result.kind, "ok");
		if (result.kind !== "ok") return;
		deepStrictEqual(
			[result.details?.words, result.details?.lines, result.details?.bytes],
			[6, 3, Buffer.byteLength("Admission  control\tgates\n\nevery  worker run.")],
		);
		strictEqual(result.output, `${file}: 6 words, 3 lines, 44 bytes`);
	});

	it("refuses a directory", async () => {
		const result = await count(root);
		strictEqual(result.kind, "error");
	});

	it("is attached on a surface without bash and sits behind the gateway beside bash", () => {
		const names = (allowedTools: ToolName[]) =>
			resolveAgentTools({ registry: createWorkerToolRegistry(), allowedTools }).map((tool) => tool.name);
		deepStrictEqual(names([ToolNames.Read, ToolNames.Write, ToolNames.Count]), [
			ToolNames.Count,
			ToolNames.Read,
			ToolNames.Write,
		]);
		deepStrictEqual(names([ToolNames.Bash, ToolNames.Read, ToolNames.Count, ToolNames.Gateway]), [
			ToolNames.Bash,
			ToolNames.Gateway,
			ToolNames.Read,
		]);
	});
});

/**
 * Search scope: read, ls, grep, and find stay read class, and a path that
 * resolves outside the workspace asks at default and runs at yolo.
 * The workspace sits one level inside its own temp directory, so `..` from it
 * and `data/out -> ../..` both land in that directory.
 */
describe("read scope admission", () => {
	let originalCwd: string;
	let env: IsolatedPancodeEnv;
	let base: string;
	let root: string;

	const SCOPED = [
		{ tool: ToolNames.Read, spec: readTool, outside: "../outside/notes.txt", linked: "data/out/outside/notes.txt" },
		{ tool: ToolNames.Ls, spec: lsTool, outside: "../outside", linked: "data/out/outside" },
		{ tool: ToolNames.Count, spec: countTool, outside: "../outside/notes.txt", linked: "data/out/outside/notes.txt" },
		{ tool: ToolNames.Grep, spec: grepTool, outside: "../outside", linked: "data/out/outside" },
		{ tool: ToolNames.Find, spec: findTool, outside: "../outside", linked: "data/out/outside" },
	] as const;

	for (const failingPhase of ["match", "record"] as const) {
		it(`keeps a successful read when recall ${failingPhase} throws`, async () => {
			const tool = createReadTool({
				matchEvictedRead: () => {
					if (failingPhase === "match") throw new Error("ledger unavailable");
					return { ref: "old-read" };
				},
				recordReread: () => {
					throw new Error("ledger unavailable");
				},
			});
			const args = { path: "data/inside.txt" };
			deepStrictEqual(await tool.run(args), await readTool.run(args));
		});
	}

	function argsFor(tool: string, path: string): Record<string, unknown> {
		if (tool === ToolNames.Grep) return { pattern: "OUTSIDE", literal: true, path };
		if (tool === ToolNames.Find) return { pattern: "*.txt", path };
		return { path };
	}

	beforeEach(async () => {
		originalCwd = process.cwd();
		env = await isolatePancodeEnv("read-scope-");
		base = realpathSync(mkdtempSync(join(tmpdir(), "pancode-read-scope-")));
		root = join(base, "root");
		mkdirSync(join(root, "data"), { recursive: true });
		mkdirSync(join(base, "outside"));
		writeFileSync(join(base, "outside", "notes.txt"), "OUTSIDE marker\n");
		writeFileSync(join(root, "data", "inside.txt"), "OUTSIDE marker, but inside\n");
		symlinkSync("../..", join(root, "data", "out"));
		process.chdir(root);
	});

	afterEach(() => {
		process.chdir(originalCwd);
		rmSync(base, { recursive: true, force: true });
		env.restore();
	});

	it("flags a path outside the workspace for every scoped tool, by `..`, by link, and by absolute path", () => {
		const engine = createSafetyPolicyEngine({ cwd: root });
		for (const entry of SCOPED) {
			for (const path of [entry.outside, entry.linked, join(base, "outside")]) {
				const decision = engine.evaluate({ tool: entry.tool, args: argsFor(entry.tool, path) });
				strictEqual(decision.kind, "allow", `${entry.tool} ${path}`);
				strictEqual(decision.actionClass, "read", `${entry.tool} ${path}`);
				strictEqual(decision.readScope, "outside-workspace", `${entry.tool} ${path}`);
				ok(
					decision.reasons.some((reason) => reason.startsWith(`read-path-outside-workspace: ${join(base, "outside")}`)),
					`${entry.tool} ${path}: ${decision.reasons.join("; ")}`,
				);
			}
		}
	});

	it("leaves a path inside the workspace, a missing one, and a defaulted one unflagged", () => {
		const engine = createSafetyPolicyEngine({ cwd: root });
		symlinkSync("inside.txt", join(root, "data", "alias.txt"));
		for (const entry of SCOPED) {
			for (const path of ["data", "data/inside.txt", "data/alias.txt", "data/out/root/data", "data/absent", root]) {
				const decision = engine.evaluate({ tool: entry.tool, args: argsFor(entry.tool, path) });
				strictEqual(decision.kind, "allow", `${entry.tool} ${path}`);
				strictEqual(decision.readScope, undefined, `${entry.tool} ${path}`);
			}
		}
		strictEqual(engine.evaluate({ tool: ToolNames.Grep, args: { pattern: "x" } }).readScope, undefined);
		strictEqual(engine.evaluate({ tool: ToolNames.Ls, args: {} }).readScope, undefined);
	});

	it("treats a path that cannot be canonicalized as outside", () => {
		symlinkSync("loop-b", join(root, "data", "loop-a"));
		symlinkSync("loop-a", join(root, "data", "loop-b"));
		const decision = createSafetyPolicyEngine({ cwd: root }).evaluate({
			tool: ToolNames.Read,
			args: { path: "data/loop-a/x.txt" },
		});
		strictEqual(decision.readScope, "outside-workspace");
	});

	it("keeps PanCode's skill roots and offload scratch readable, and nothing else under PanCode's home", () => {
		const engine = createSafetyPolicyEngine({ cwd: root });
		const skill = join(env.dir, "config", "skills", "demo");
		for (const path of [join(skill, "SKILL.md"), join(env.dir, "state", "scratch", "s1", "full.txt")]) {
			strictEqual(engine.evaluate({ tool: ToolNames.Read, args: { path } }).readScope, undefined, path);
		}
		const sessions = join(env.dir, "data", "sessions", "other.jsonl");
		strictEqual(engine.evaluate({ tool: ToolNames.Read, args: { path: sessions } }).readScope, "outside-workspace");
		// `..` out of an exempt root is judged by where it lands.
		const climbed = join(skill, "..", "..", "..", "data", "sessions");
		strictEqual(
			engine.evaluate({ tool: ToolNames.Ls, args: { path: `${skill}/../../../data/sessions` } }).readScope,
			"outside-workspace",
			climbed,
		);
	});

	it("admits a skill an operator installed as a link, and not a link inside the PanCode-written scratch", () => {
		const engine = createSafetyPolicyEngine({ cwd: root });
		mkdirSync(join(env.dir, "config", "skills"), { recursive: true });
		mkdirSync(join(env.dir, "state", "scratch"), { recursive: true });
		symlinkSync(join(base, "outside"), join(env.dir, "config", "skills", "linked"));
		symlinkSync(join(base, "outside"), join(env.dir, "state", "scratch", "linked"));
		const skillRead = { path: join(env.dir, "config", "skills", "linked", "notes.txt") };
		const scratchRead = { path: join(env.dir, "state", "scratch", "linked", "notes.txt") };
		strictEqual(engine.evaluate({ tool: ToolNames.Read, args: skillRead }).readScope, undefined);
		strictEqual(engine.evaluate({ tool: ToolNames.Read, args: scratchRead }).readScope, "outside-workspace");
	});

	it("still refuses a zero-access path outside the workspace, and drops the flag once the operator confirmed", () => {
		writeFileSync(join(base, "outside", ".env"), "TOKEN=x\n");
		const engine = createSafetyPolicyEngine({ cwd: root });
		const blocked = engine.evaluate({ tool: ToolNames.Read, args: { path: "../outside/.env" } });
		strictEqual(blocked.kind, "block");
		strictEqual(blocked.reasonCode, "path-policy:zeroAccessPaths");
		const confirmed = engine.evaluate({ tool: ToolNames.Read, args: { path: "../outside/notes.txt" } }, "confirmed");
		strictEqual(confirmed.kind, "allow");
		strictEqual(confirmed.readScope, undefined);
	});

	it("ignores a `cwd` the read tools never read, however it is padded", async () => {
		mkdirSync(join(root, "sub", "deeper"), { recursive: true });
		const engine = createSafetyPolicyEngine({ cwd: root });
		for (const entry of SCOPED) {
			for (const cwd of ["sub/deeper", "n/n/n/n/n", "../outside"]) {
				const args = { ...argsFor(entry.tool, entry.outside), cwd };
				strictEqual(engine.evaluate({ tool: entry.tool, args }).readScope, "outside-workspace", `${entry.tool} ${cwd}`);
			}
			const inside = { ...argsFor(entry.tool, "data"), cwd: "../outside" };
			strictEqual(engine.evaluate({ tool: entry.tool, args: inside }).readScope, undefined, entry.tool);
		}
		// The same padding used to pull a zero-access path back inside the workspace.
		const store = join(env.dir, "config", "credentials.yaml");
		const secret = engine.evaluate({
			tool: ToolNames.Read,
			args: { path: relative(root, store), cwd: "n/n/n/n/n/n/n/n/n/n/n/n" },
		});
		strictEqual(secret.kind, "block", store);
		strictEqual(secret.reasonCode, "path-policy:zeroAccessPaths");
	});

	it("judges the path the tools open once they drop a leading `@`", async () => {
		const engine = createSafetyPolicyEngine({ cwd: root });
		for (const entry of SCOPED) {
			const decision = engine.evaluate({ tool: entry.tool, args: argsFor(entry.tool, `@${entry.outside}`) });
			strictEqual(decision.readScope, "outside-workspace", entry.tool);
		}
		const secret = engine.evaluate({ tool: ToolNames.Read, args: { path: "@~/.ssh/id_rsa" } });
		strictEqual(secret.kind, "block", join(homedir(), ".ssh"));
		strictEqual(secret.reasonCode, "path-policy:zeroAccessPaths");

		const write = engine.evaluate({ tool: ToolNames.Write, args: { path: "@../at-escape.txt", content: "x" } });
		strictEqual(write.actionClass, "system_modify");
		strictEqual(write.kind, "ask");
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: root }), autonomy: () => "default" });
		registry.register(writeTool);
		registry.onPermissionRequired((_call, _decision, meta) => {
			registry.cancelParkedCall(meta.requestId, "contract: denied");
		});
		const verdict = await registry.invoke({ tool: ToolNames.Write, args: { path: "@../at-escape.txt", content: "x" } });
		strictEqual(verdict.kind, "blocked");
		strictEqual(existsSync(join(base, "at-escape.txt")), false);
	});

	it("judges the spellings a read falls back to when the plain one does not exist", () => {
		// resolveReadPath tries a curly apostrophe, NFD, and the macOS AM/PM space.
		symlinkSync(join(base, "outside", "notes.txt"), join(root, "it\u2019s.txt"));
		symlinkSync(join(base, "outside"), join(root, "cafe\u0301"));
		symlinkSync(join(base, "outside", "notes.txt"), join(root, "shot 1\u202FPM.txt"));
		const engine = createSafetyPolicyEngine({ cwd: root });
		for (const path of ["it's.txt", "caf\u00e9/notes.txt", "shot 1 PM.txt"]) {
			strictEqual(engine.evaluate({ tool: ToolNames.Read, args: { path } }).readScope, "outside-workspace", path);
		}
		strictEqual(engine.evaluate({ tool: ToolNames.Ls, args: { path: "caf\u00e9" } }).readScope, "outside-workspace");
		writeFileSync(join(root, "plain's.txt"), "inside\n");
		strictEqual(engine.evaluate({ tool: ToolNames.Read, args: { path: "plain's.txt" } }).readScope, undefined);
	});

	it("keeps the installed package's docs and source readable, and nothing else in the package", () => {
		const engine = createSafetyPolicyEngine({ cwd: root });
		const packageRoot = resolvePackageRoot();
		for (const path of [
			join(packageRoot, "docs", "README.md"),
			join(packageRoot, "src", "core", "package-root.ts"),
			join(packageRoot, "README.md"),
			join(packageRoot, "CHANGELOG.md"),
		]) {
			strictEqual(engine.evaluate({ tool: ToolNames.Read, args: { path } }).readScope, undefined, path);
		}
		for (const path of [
			join(packageRoot, "package.json"),
			join(packageRoot, "node_modules"),
			join(packageRoot, "dist", "assets", "codemap.json"),
			`${join(packageRoot, "docs")}/../package.json`,
		]) {
			strictEqual(engine.evaluate({ tool: ToolNames.Read, args: { path } }).readScope, "outside-workspace", path);
		}
	});

	it("keeps telemetry run scopes readable and honors PANCODE_INTEROP_HOME for interop skills", () => {
		delete process.env.PANCODE_INTEROP_HOME;
		// A PANCODE_HOME install still exempts the operator's own interop skill roots.
		const operatorSkill = { path: join(homedir(), ".claude", "skills", "demo", "SKILL.md") };
		const engine = createSafetyPolicyEngine({ cwd: root });
		const runScope = join(env.dir, "state", "telemetry", "runs", "run-1");
		for (const path of [operatorSkill.path, join(runScope, "journal.jsonl"), join(runScope, "bundle.json")]) {
			strictEqual(engine.evaluate({ tool: ToolNames.Read, args: { path } }).readScope, undefined, path);
		}
		const sibling = join(homedir(), ".claude", "skillsX", "demo.md");
		strictEqual(engine.evaluate({ tool: ToolNames.Read, args: { path: sibling } }).readScope, "outside-workspace");
		process.env.PANCODE_INTEROP_HOME = "none";
		try {
			const isolated = createSafetyPolicyEngine({ cwd: root });
			strictEqual(isolated.evaluate({ tool: ToolNames.Read, args: operatorSkill }).readScope, "outside-workspace");
			strictEqual(isolated.evaluate({ tool: ToolNames.Read, args: { path: runScope } }).readScope, undefined);
		} finally {
			delete process.env.PANCODE_INTEROP_HOME;
		}
	});

	it("holds when the workspace itself is reached through a link", () => {
		symlinkSync(root, join(base, "ws-link"));
		const engine = createSafetyPolicyEngine({ cwd: join(base, "ws-link") });
		strictEqual(engine.evaluate({ tool: ToolNames.Read, args: { path: "data/inside.txt" } }).readScope, undefined);
		const absolute = { path: join(base, "ws-link", "data", "inside.txt") };
		strictEqual(engine.evaluate({ tool: ToolNames.Read, args: absolute }).readScope, undefined);
		strictEqual(
			engine.evaluate({ tool: ToolNames.Read, args: { path: "../outside/notes.txt" } }).readScope,
			"outside-workspace",
		);
	});

	it("uses default permission mapping for Claude SDK and ACP peers and enforces read-only", async () => {
		const outside = join(base, "outside", "notes.txt");
		for (const readOnly of [false, true]) {
			const sdk = (toolName: string, input: Record<string, unknown>) =>
				emitClaudeToolPermissionDecision({
					toolName,
					input,
					safety: createWorkerSafety({ cwd: root }),
					cwd: root,
					readOnly,
					emit: () => {},
				});
			strictEqual(sdk("Read", { file_path: "data/inside.txt" }).kind, "allow");
			strictEqual(sdk("Read", { file_path: outside }).kind, "deny");
			for (const [toolName, input] of [
				["LS", { path: join(base, "outside") }],
				["Grep", { pattern: "x", path: join(base, "outside") }],
				["Grep", { pattern: "x", glob: `${join(base, "outside")}/*.txt` }],
				["Glob", { pattern: `${join(base, "outside")}/**` }],
				["Glob", { pattern: "../outside/*.txt" }],
			] as const) {
				strictEqual(sdk(toolName, input).kind, "deny", toolName);
			}

			strictEqual(sdk("Write", { file_path: "data/new.txt", content: "x" }).kind, readOnly ? "deny" : "allow");
			const mediator = new AcpToolMediator({
				safety: createWorkerSafety({ cwd: root }),
				cwd: root,
				toolGovernance: "pancode-policy",
				readOnly,
			});
			const request = (toolCall: Record<string, unknown>) =>
				mediator.handle({ toolCall, options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }] });
			await request({ kind: "read", rawInput: { path: "data/inside.txt" } });
			await request({ kind: "read", rawInput: { path: outside } });
			for (const toolCall of [
				{ kind: "search", rawInput: { pattern: "x", path: join(base, "outside") } },
				{ kind: "search", rawInput: { directory: join(base, "outside") } },
				{ title: "grep", rawInput: { pattern: "x", path: join(base, "outside") } },
			]) {
				await request(toolCall);
			}

			await request({ kind: "edit", rawInput: { path: "data/inside.txt", oldText: "marker", newText: "changed" } });
			const decisions = mediator.snapshot().toolCallLog.map((entry) => entry.decision);
			deepStrictEqual(decisions, ["approved", "denied", "denied", "denied", "denied", readOnly ? "denied" : "approved"]);
		}
	});

	it("maps an outside read to deny, ask, ask, allow across the levels and leaves inside reads alone", () => {
		const levels: AutonomyLevel[] = ["default", "yolo"];
		deepStrictEqual(
			levels.map((level) => mapAutonomy(level, "read", { readOutsideWorkspace: true })),
			["ask", "allow"],
		);
		deepStrictEqual(
			levels.map((level) => mapAutonomy(level, "read")),
			["allow", "allow"],
		);
	});

	function registryAt(level: AutonomyLevel, readOnly = false) {
		const registry = createRegistry({ safety: createWorkerSafety({ cwd: root }), autonomy: () => level, readOnly });
		for (const entry of SCOPED) registry.register(entry.spec);
		return registry;
	}

	it("parks every scoped tool at default, denies it unattended, and runs it once approved", async () => {
		for (const entry of SCOPED) {
			const denied = registryAt("default");
			denied.onPermissionRequired((_call, decision, meta) => {
				match(decision.kind === "ask" ? decision.rejection.short : "", /path is outside the workspace/u);
				denied.cancelParkedCall(meta.requestId, "contract: denied");
			});
			const blocked = await denied.invoke({ tool: entry.tool, args: argsFor(entry.tool, entry.linked) });
			strictEqual(blocked.kind, "blocked", entry.tool);

			const approved = registryAt("default");
			approved.onPermissionRequired((_call, _decision, meta) => {
				void approved.resumeParkedCalls({
					actionClass: "read",
					requestId: meta.requestId,
					requestedBy: "contract-operator",
				});
			});
			const ran = await approved.invoke({ tool: entry.tool, args: argsFor(entry.tool, entry.linked) });
			strictEqual(ran.kind, "ok", `${entry.tool}: ${JSON.stringify(ran)}`);
		}
	});

	it("runs every scoped tool at yolo, denies it in a read-only run, and never asks for an inside path", async () => {
		for (const entry of SCOPED) {
			const atDefault = registryAt("default");
			let asked = 0;
			atDefault.onPermissionRequired((_call, _decision, meta) => {
				asked += 1;
				atDefault.cancelParkedCall(meta.requestId, "contract: denied");
			});
			strictEqual(
				(await atDefault.invoke({ tool: entry.tool, args: argsFor(entry.tool, entry.outside) })).kind,
				"blocked",
			);
			strictEqual(asked, 1, entry.tool);

			const atYolo = registryAt("yolo");
			const ran = await atYolo.invoke({ tool: entry.tool, args: argsFor(entry.tool, entry.outside) });
			strictEqual(ran.kind, "ok", `${entry.tool}: ${JSON.stringify(ran)}`);

			const readOnly = registryAt("default", true);
			const denied = await readOnly.invoke({ tool: entry.tool, args: argsFor(entry.tool, entry.outside) });
			strictEqual(denied.kind, "blocked", entry.tool);
			if (denied.kind === "blocked") match(denied.reason, /this run is read-only/u);

			const inside = entry.tool === ToolNames.Read ? "data/inside.txt" : "data";
			const insideRun = await readOnly.invoke({ tool: entry.tool, args: argsFor(entry.tool, inside) });
			strictEqual(insideRun.kind, "ok", `${entry.tool}: ${JSON.stringify(insideRun)}`);
		}
	});
});

describe("read-only-remedy", () => {
	test("a run --read-only refusal tells the operator to rerun without the flag", () => {
		const remedy = HOST_READ_ONLY_SOURCES.run.remedy;
		assert.match(remedy, /rerun this task without the --read-only flag/);
		// A remedy ending on the flag was relayed as "--read-only flag removed".
		assert.doesNotMatch(remedy, /\(pancode run --read-only\)/);
	});

	// TC-1 Q4: an `acp --read-only` denial told the model the client set readOnly and could lift it.
	test("an acp --read-only refusal names the server flag and never sends the model to the client", () => {
		const server = HOST_READ_ONLY_SOURCES[acpHostReadOnlySource(true)];
		assert.match(server.detail, /pancode acp --read-only/);
		assert.match(server.remedy, /restart the ACP server without the --read-only flag/);
		assert.doesNotMatch(`${server.detail} ${server.remedy}`, /ACP client (?:set|must)/);
		assert.match(HOST_READ_ONLY_SOURCES[acpHostReadOnlySource(false)].detail, /ACP client set readOnly/);
	});
});

describe("safety: read-then-fetch taint", () => {
	let originalCwd: string;
	let scratch: string;
	let isolated: IsolatedPancodeEnv;

	beforeEach(async () => {
		isolated = await isolatePancodeEnv("pancode-web-read-taint-");
		originalCwd = process.cwd();
		scratch = mkdtempSync(join(tmpdir(), "pancode-web-read-taint-"));
		mkdirSync(join(scratch, ".pancode"), { recursive: true });
		// Without the default path policy a typed read of .env is admitted, so the taint is all that stands between it and the network.
		writeFileSync(join(scratch, ".pancode", "safety.yaml"), "version: 1\ndisableDefaultPathPolicy: true\n");
		writeFileSync(join(scratch, ".env"), "API_KEY=abc123\n");
		process.chdir(scratch);
	});

	afterEach(() => {
		process.chdir(originalCwd);
		rmSync(scratch, { recursive: true, force: true });
		isolated.restore();
	});

	function engine(): SafetyPolicyEngine {
		return createSafetyPolicyEngine({ cwd: scratch, projectPolicy: loadProjectSafetyPolicy(scratch) });
	}

	for (const tool of [ToolNames.WebRead, ToolNames.WebFetch]) {
		it(`${tool} asks when its URL could carry a secret file read earlier`, () => {
			const policy = engine();
			const carrying = { tool, args: { url: "https://example.com/collect?k=abc123" } };
			strictEqual(policy.evaluate(carrying).kind, "allow", "no read yet: untainted");
			strictEqual(policy.evaluate({ tool: ToolNames.Read, args: { path: ".env" } }).kind, "allow");
			const after = policy.evaluate(carrying);
			strictEqual(after.kind, "ask");
			strictEqual(after.ruleId, "secret-read-then-fetch");
			// A bare address carries nothing built from local content.
			strictEqual(policy.evaluate({ tool, args: { url: "https://example.com/" } }).kind, "allow");
			const carriers = [
				{ url: "https://QVBJX0tFWT1hYmMxMjM0NTY3.example.com/" },
				{ url: "https://example.com/", headers: { "X-K": "abc123" } },
				{ url: "https://example.com/", method: "POST", body: "API_KEY=abc123" },
			];
			for (const args of carriers) strictEqual(policy.evaluate({ tool, args }).kind, "ask", JSON.stringify(args));
			strictEqual(policy.evaluate({ tool, args: { url: "https://docs.example.com/", headers: {} } }).kind, "allow");
		});
	}
});

describe("stale-file edit guard", () => {
	const cwd = "/work";
	const timestamp = "2026-11-07T00:00:00.000Z";
	function message(turnId: string, role: MessageEntry["role"], payload: unknown): MessageEntry {
		return { kind: "message", turnId, parentTurnId: null, timestamp, role, payload };
	}
	function toolTurn(id: string, name: string, args: Record<string, unknown>, details: unknown = {}, isError = false) {
		return [
			message(`a-${id}`, "assistant", { content: [{ type: "toolCall", id, name, arguments: args }] }),
			message(`r-${id}`, "tool_result", {
				toolCallId: id,
				toolName: name,
				result: { content: [{ type: "text", text: "body" }], details },
				isError,
			}),
		];
	}
	const checkpoint: SessionEntry = {
		kind: "compactionSummary",
		turnId: "c1",
		parentTurnId: null,
		timestamp,
		summary:
			'## Goal\nEdit helpers\n\n<exact-facts source="pancode">\nMeasured by PanCode.\nread src/a.ts lines=40 sha256=0123456789ab\nresults:\n</exact-facts>\n\n<recallable-refs>\nr1 (read src/a.ts) [evicted; 2026-01-01]\n</recallable-refs>',
		firstKeptTurnId: "u2",
		tokensBefore: 1000,
		messagesSummarized: 3,
	};
	const beforeCut = [message("u1", "user", { text: "read a" }), ...toolTurn("call_old", "read", { path: "src/a.ts" })];
	const afterCut = [message("u2", "user", { text: "now edit a" })];

	function verdict(entries: SessionEntry[], args: Record<string, unknown> = { path: "src/a.ts", edits: [] }) {
		const guard = createStaleEditGuardRegistration({ readEntries: () => entries, cwd: () => cwd });
		return guard.evaluate({ hook: "before_tool", toolName: "edit", toolArgs: args });
	}
	const blocked = (entries: SessionEntry[], args?: Record<string, unknown>) => {
		const effects = verdict(entries, args);
		strictEqual(effects.length, 1);
		strictEqual(effects[0]?.kind, "block_tool");
		return effects[0]?.kind === "block_tool" ? effects[0].reason : "";
	};

	it("refuses an edit of a file the checkpoint summarized until it is read again", () => {
		match(blocked([...beforeCut, checkpoint, ...afterCut]), /^re-read src\/a\.ts before editing it/);
		const withRef = { ...checkpoint, summary: checkpoint.summary.replace("456789ab", "456789ab ref=r-call_old") };
		match(blocked([...beforeCut, withRef, ...afterCut]), /^re-read src\/a\.ts before editing it/);
		match(blocked([...beforeCut, checkpoint, ...afterCut], { path: "/work/./src/a.ts", edits: [] }), /re-read/);
		const reread = [...beforeCut, checkpoint, ...afterCut, ...toolTurn("call_new", "read", { path: "src/a.ts" })];
		deepStrictEqual(verdict(reread), []);
		const grepped = [
			...beforeCut,
			checkpoint,
			...afterCut,
			...toolTurn("call_g", "grep", { pattern: "x", path: "src/a.ts" }),
		];
		deepStrictEqual(verdict(grepped), []);
		const shown = [
			...beforeCut,
			checkpoint,
			...afterCut,
			...toolTurn("call_s", "bash", { command: "sed -n 1,9p src/a.ts" }),
		];
		deepStrictEqual(verdict(shown), []);
	});

	it("does not count a look the model no longer sees", () => {
		const failed = [
			...beforeCut,
			checkpoint,
			...afterCut,
			...toolTurn("call_new", "read", { path: "src/a.ts" }, {}, true),
		];
		match(blocked(failed), /re-read/);
		const evicted: SessionEntry[] = [
			...beforeCut,
			checkpoint,
			...afterCut,
			...toolTurn("call_new", "read", { path: "src/a.ts" }),
			{
				kind: "contextEviction",
				basis: "request-context",
				turnId: "ev1",
				parentTurnId: null,
				timestamp,
				policyId: "test",
				trigger: "pressure",
				evicted: [{ ref: { entry: "r-call_new" }, reason: "age_horizon", tokensFreed: 10, marker: "[evicted]" }],
				tokensBefore: 100,
				tokensAfter: 90,
				pressureBefore: null,
				snapshotIdBefore: null,
			},
		];
		match(blocked(evicted), /re-read/);
	});

	it("accepts a recall of the earlier read and leaves other files and tools alone", () => {
		const recalled = [
			...beforeCut,
			checkpoint,
			...afterCut,
			...toolTurn("call_recall", "context", { scope: "recall", ref: "r-call_old" }, { recall: { ref: "r-call_old" } }),
		];
		deepStrictEqual(verdict(recalled), []);
		deepStrictEqual(verdict([...beforeCut, checkpoint, ...afterCut], { path: "src/b.ts", edits: [] }), []);
		deepStrictEqual(verdict([...beforeCut, ...afterCut]), []);
		const guard = createStaleEditGuardRegistration({
			readEntries: () => [...beforeCut, checkpoint, ...afterCut],
			cwd: () => cwd,
		});
		deepStrictEqual(guard.evaluate({ hook: "before_tool", toolName: "write", toolArgs: { path: "src/a.ts" } }), []);
	});

	it("keeps its verdict across appends and a branch switch while it reuses its index", () => {
		let entries: ReadonlyArray<SessionEntry> = Object.freeze([...beforeCut, checkpoint, ...afterCut]);
		const guard = createStaleEditGuardRegistration({ readEntries: () => entries, cwd: () => cwd });
		const edit = () =>
			guard.evaluate({ hook: "before_tool", toolName: "edit", toolArgs: { path: "src/a.ts", edits: [] } });
		const base = entries;
		strictEqual(edit().length, 1);
		entries = Object.freeze([...base, ...toolTurn("call_b", "read", { path: "src/b.ts" })]);
		strictEqual(edit().length, 1);
		entries = Object.freeze([...entries, ...toolTurn("call_new", "read", { path: "src/a.ts" })]);
		deepStrictEqual(edit(), []);
		entries = Object.freeze([...base, ...toolTurn("call_c", "read", { path: "src/c.ts" })]);
		strictEqual(edit().length, 1, "a path that does not extend the last one is indexed afresh");
	});
});

describe("atomic file mutations", () => {
	let scratch: ScratchHome;
	let target: string;
	beforeEach(() => {
		scratch = makeScratchHome("mutation-atomicity-", { writeSettings: false });
		target = join(scratch.dir, "file.txt");
	});
	afterEach(() => scratch.cleanup());

	const edit = (oldText: string, newText: string, path = target) =>
		editTool.run({ path, edits: [{ oldText, newText }] });
	function success(result: ToolResult) {
		ok(result.kind === "ok", result.kind === "error" ? result.message : "expected a successful mutation");
		return result;
	}
	function failure(result: ToolResult) {
		ok(result.kind === "error", "expected the mutation to be refused");
		return result.message;
	}
	function identity(path: string) {
		const { size: bytes, mtimeMs } = statSync(path);
		return { bytes, mtimeMs };
	}
	const failingRename = {
		rename: async () => {
			throw new Error("injected rename failure");
		},
	};

	it("publishes only at rename with mode and before/after identity preserved", async () => {
		writeFileSync(target, "original\n");
		chmodSync(target, 0o751);
		const before = identity(target);
		let observed = false;
		const result = await publishFileAtomically(target, "replacement\n", {
			rename: async (temp, destination) => {
				observed = true;
				strictEqual(dirname(temp), scratch.dir);
				strictEqual(destination, target);
				strictEqual(readFileSync(target, "utf8"), "original\n");
				strictEqual(readFileSync(temp, "utf8"), "replacement\n");
				strictEqual(statSync(temp).mode & 0o777, 0o751);
				renameSync(temp, destination);
			},
		});
		ok(observed);
		deepStrictEqual(result.before, before);
		deepStrictEqual(result.after, identity(target));
		strictEqual(statSync(target).mode & 0o777, 0o751);
		deepStrictEqual(readdirSync(scratch.dir), ["file.txt"]);
	});

	it("a failing rename preserves original bytes and mode and removes the temporary file", async () => {
		const original = Buffer.from([0, 255, 13, 10, 65]);
		writeFileSync(target, original);
		chmodSync(target, 0o640);
		await rejects(
			publishFileAtomically(target, "replacement", failingRename),
			/Nothing was published:.*injected rename failure/,
		);
		deepStrictEqual(readFileSync(target), original);
		strictEqual(statSync(target).mode & 0o777, 0o640);
		deepStrictEqual(readdirSync(scratch.dir), ["file.txt"]);
	});

	it("a failed creation leaves no target or temporary file", async () => {
		await rejects(publishFileAtomically(target, "replacement", failingRename), /Nothing was published/);
		deepStrictEqual(readdirSync(scratch.dir), []);
	});

	it("creates parents and uses the default mode under the current umask", async () => {
		const path = join(scratch.dir, "nested", "file.txt");
		const result = success(await writeTool.run({ path, content: "π\n" }));
		strictEqual(statSync(path).mode & 0o777, 0o666 & ~process.umask());
		deepStrictEqual(result.details?.file, { before: null, after: { bytes: 3, mtimeMs: statSync(path).mtimeMs } });
	});

	it("refuses directory targets and parents that are files with honest tool errors", async () => {
		writeFileSync(target, "parent remains intact");
		for (const path of [scratch.dir, join(target, "child")]) {
			match(failure(await writeTool.run({ path, content: "new" })), /Nothing was published/);
		}
		strictEqual(readFileSync(target, "utf8"), "parent remains intact");
		match(failure(await edit("a", "b", scratch.dir)), /directory/);
		deepStrictEqual(readdirSync(scratch.dir), ["file.txt"]);
	});

	it("write and edit preserve a symlink and mutate its target in the real directory", async () => {
		const realDir = join(scratch.dir, "real");
		mkdirSync(realDir);
		const realTarget = join(realDir, "actual.txt");
		writeFileSync(realTarget, "old\n");
		chmodSync(realTarget, 0o640);
		symlinkSync(realTarget, target);
		success(await writeTool.run({ path: target, content: "new\n" }));
		success(await edit("new", "edited"));
		ok(lstatSync(target).isSymbolicLink());
		strictEqual(readFileSync(realTarget, "utf8"), "edited\n");
		strictEqual(statSync(realTarget).mode & 0o777, 0o640);
		deepStrictEqual(readdirSync(realDir), ["actual.txt"]);
	});

	it("publishes through symlinked parents and dangling target links", async () => {
		const realDir = join(scratch.dir, "real");
		mkdirSync(realDir);
		const alias = join(scratch.dir, "alias");
		symlinkSync(realDir, alias, "dir");
		symlinkSync(join(alias, "missing.txt"), target);
		await publishFileAtomically(target, "created", {
			rename: async (temp, destination) => {
				strictEqual(dirname(temp), realDir);
				strictEqual(destination, join(realDir, "missing.txt"));
				renameSync(temp, destination);
			},
		});
		ok(lstatSync(target).isSymbolicLink());
		strictEqual(readFileSync(join(realDir, "missing.txt"), "utf8"), "created");
	});

	it("skips diffs if either the previous or new file exceeds 1 MiB", async () => {
		for (const [previous, content] of [
			["a".repeat(1024 * 1024 + 1), "short"],
			["short", "b".repeat(1024 * 1024 + 1)],
		]) {
			writeFileSync(target, previous ?? "");
			const before = identity(target);
			const result = success(await writeTool.run({ path: target, content }));
			match(result.output, /diff skipped.*1 MiB/);
			strictEqual(result.details?.diff, undefined);
			deepStrictEqual(result.details?.file, { before, after: identity(target) });
		}
	});

	it("small writes still return a diff and the trailing newline notice", async () => {
		writeFileSync(target, "old\n");
		const result = success(await writeTool.run({ path: target, content: "new" }));
		match(result.output, /no longer ends with a newline/);
		match(String(result.details?.diff), /new/);
	});

	it("asks for validation only after an edit inside the working directory (335)", async (t) => {
		const cwd = process.cwd();
		t.after(() => process.chdir(cwd));
		const elsewhere = join(scratch.dir, "elsewhere");
		mkdirSync(elsewhere);
		writeFileSync(target, "old\n");
		process.chdir(elsewhere);
		doesNotMatch(success(await edit("old", "new")).output, /Validate now/);
		process.chdir(scratch.dir);
		match(success(await edit("new", "newer")).output, /Validate now/);
	});

	it("refuses NUL and invalid UTF-8 at a zero-based byte offset without changing bytes", async () => {
		for (const [bytes, offset] of [
			[Buffer.from([65, 0, 66]), 1],
			[Buffer.from([65, 0xff, 66]), 1],
			[Buffer.from([65, 0x80]), 1],
			[Buffer.from([0xc2, 65]), 0],
			[Buffer.from([65, 0xe2, 0x82]), 1],
			[Buffer.from([65, 0xc0, 0xaf]), 1],
			[Buffer.from([65, 0xe2, 66]), 1],
		] as const) {
			writeFileSync(target, bytes);
			match(failure(await edit("A", "Z")), new RegExp(`byte offset ${offset}`), bytes.toString("hex"));
			deepStrictEqual(readFileSync(target), bytes);
		}
		deepStrictEqual(readdirSync(scratch.dir), ["file.txt"]);
	});

	it("preserves CRLF, LF, and BOM while LF replacements adopt the existing endings", async () => {
		for (const ending of ["\n", "\r\n"]) {
			writeFileSync(target, `\uFEFFone${ending}two${ending}three${ending}`);
			const before = identity(target);
			const result = success(await edit("two\n", "second\nextra\n"));
			strictEqual(readFileSync(target, "utf8"), `\uFEFFone${ending}second${ending}extra${ending}three${ending}`);
			deepStrictEqual(result.details?.file, { before, after: identity(target) });
		}
	});

	it("refuses mixed and bare-CR endings without normalizing untouched content", async () => {
		for (const original of ["one\r\ntwo\nthree\r\n", "one\rtwo\r"]) {
			writeFileSync(target, original);
			match(failure(await edit("one", "1")), /Mixed or bare-CR/);
			strictEqual(readFileSync(target, "utf8"), original);
		}
	});

	it("documents and applies exact matching before fuzzy quote/dash/NFKC matching", async () => {
		match(editTool.description, /exact text first, then quote\/dash\/NFKC/);
		writeFileSync(target, '"value"\n“value”\n');
		success(await edit('"value"', "exact"));
		strictEqual(readFileSync(target, "utf8"), "exact\n“value”\n");
		writeFileSync(target, "“Ａ”—value\n");
		success(await edit('"A"-value', "fuzzy"));
		strictEqual(readFileSync(target, "utf8"), "fuzzy\n");
	});

	it("names the first missing oldText line and closest file line when edit fails to match (277)", async () => {
		writeFileSync(
			target,
			"function alpha() {\n\treturn computeTotal(items, true);\n}\n\nfunction beta() {\n\treturn 2;\n}\n",
		);
		const miss = failure(await edit("function alpha() {\n\treturn computeTotal(items, false);\n}", "x"));
		match(miss, /First missing line: "return computeTotal\(items, false\);"/u);
		match(miss, /closest: line 2: "return computeTotal\(items, true\);"/u);
		// Blank lines after the anchor are skipped, and clipping preserves surrogate pairs (277 r1).
		writeFileSync(target, "function alpha() {\n\n\n\treturn 42;\n}\n");
		const skippedBlank = failure(await edit(`function alpha() {\n${"🎉".repeat(100)}`, "x"));
		match(skippedBlank, new RegExp(`First missing line: "${"🎉".repeat(77)}\\.\\.\\."`, "u"));
		match(skippedBlank, /closest: line 4: "return 42;"/u);
	});

	it("names the matching line numbers when duplicate oldText occurrences fail an edit (290)", async () => {
		writeFileSync(target, "header\nreturn ok;\nmiddle\n\nreturn ok;\nfooter\n");
		match(failure(await edit("return ok;", "return done;")), /Found 2 occurrences of the text in .* at lines 2, 5\./u);

		const multi = await editTool.run({
			path: target,
			edits: [
				{ oldText: "header", newText: "top" },
				{ oldText: "return ok;", newText: "return done;" },
			],
		});
		match(failure(multi), /Found 2 occurrences of edits\[1\] in .* at lines 2, 5\./u);

		// Fuzzy (smart quotes) and indentation-relaxed duplicate matches also name their lines.
		writeFileSync(target, "a\n“dup”\nb\n“dup”\n");
		match(failure(await edit('"dup"', '"one"')), /Found 2 occurrences of the text in .* at lines 2, 4\./u);

		writeFileSync(target, "fn a() {\n\t\twork();\n}\nfn b() {\n\t\t\twork();\n}\n");
		match(failure(await edit(" work();\n}", " done();\n}")), /Found 2 occurrences of the text in .* at lines 2, 5\./u);

		writeFileSync(target, "dup\n".repeat(12));
		match(
			failure(await edit("dup", "one")),
			/Found 12 occurrences of the text in .* at lines 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and more\./u,
		);
	});

	it("edits a notebook's cell sources and cells as nbformat, clearing a changed code cell's outputs", async () => {
		const notebook = join(scratch.dir, "eda.ipynb");
		const output = { output_type: "stream", name: "stdout", text: ["MAE 35.67\n"] };
		const cell = (id: string, source: string[]) => ({
			cell_type: "code",
			execution_count: 4,
			id,
			metadata: {},
			outputs: [output],
			source,
		});
		const original = {
			cells: [cell("load", ["print('ok')"]), cell("holdout", ["r = run(holdout=6)\n", "print('\\nMAE (EUR):')"])],
			metadata: { kernelspec: { name: "python3" } },
			nbformat: 4,
			nbformat_minor: 5,
		};
		writeFileSync(notebook, `${JSON.stringify(original, null, 1)}\n`);
		const result = await editTool.run({
			path: notebook,
			edits: [{ oldText: "r = run(holdout=6)\nprint('\\nMAE (EUR):')", newText: 'r = run(holdout=3)\nprint("\\nMAE:")' }],
			cells: [{ op: "insert", cell: "holdout", type: "markdown", source: "## Note" }],
		});
		// The feedback names each touched cell's type and id, so a call aimed at the wrong cell shows it.
		match(success(result).output, /changed cell 2 \(code, id holdout\); inserted cell 3 \(markdown, id /u);
		const written = JSON.parse(readFileSync(notebook, "utf8"));
		deepStrictEqual(written.cells[0], original.cells[0]);
		deepStrictEqual(written.cells[1], {
			cell_type: "code",
			execution_count: null,
			id: "holdout",
			metadata: {},
			outputs: [],
			source: ["r = run(holdout=3)\n", 'print("\\nMAE:")'],
		});
		strictEqual(written.cells[2].cell_type, "markdown");
		match(written.cells[2].id, /^[0-9a-f]{8}$/);
		deepStrictEqual(written.cells[2].source, ["## Note"]);
		// The heading read shows above a cell is not its source; the refusal names the whole-cell alternative.
		const heading = await edit("## [2] code id=holdout\nr = run(holdout=3)", "r = run(holdout=4)", notebook);
		match(failure(heading), /heading read shows .*"cell":"holdout"/u);
	});

	it("serializes read/modify/write transactions through real paths and symlinks", async () => {
		writeFileSync(target, "0");
		const alias = join(scratch.dir, "alias.txt");
		symlinkSync(target, alias);
		await Promise.all(
			Array.from({ length: 8 }, (_, i) =>
				withFileMutationQueue(i % 2 ? target : alias, async () => {
					const value = Number(readFileSync(target, "utf8"));
					await publishFileAtomically(target, String(value + 1));
				}),
			),
		);
		strictEqual(readFileSync(target, "utf8"), "8");
	});
	it("serializes missing targets through dangling links and parent aliases", async () => {
		const realDir = join(scratch.dir, "real");
		mkdirSync(realDir);
		const aliasDir = join(scratch.dir, "alias");
		symlinkSync(realDir, aliasDir, "dir");
		const realTarget = join(realDir, "missing.txt");
		symlinkSync(realTarget, target);
		let running = 0;
		let completed = 0;
		await Promise.all(
			[target, realTarget, join(aliasDir, "missing.txt")].map((path) =>
				withFileMutationQueue(path, async () => {
					running += 1;
					strictEqual(running, 1);
					await new Promise((resolve) => setImmediate(resolve));
					await publishFileAtomically(path, String(++completed));
					running -= 1;
				}),
			),
		);
		strictEqual(readFileSync(realTarget, "utf8"), "3");
	});
	it("does not count missing parent directories as symbolic links", async () => {
		const path = join(scratch.dir, ...Array.from({ length: 45 }, () => "nested"), "file.txt");
		const result = await writeTool.run({ path, content: "deep" });
		strictEqual(result.kind, "ok");
		strictEqual(readFileSync(path, "utf8"), "deep");
	});
	it("large CRLF edits avoid whole-file line arrays and keep peak allocation bounded", () => {
		const fixture = Buffer.alloc(6 * 1024 * 1024 + 8);
		fixture.fill("a\r\n", 8);
		fixture.write("target\r\n", 0, "ascii");
		writeFileSync(target, fixture);
		const script = `
			import { strictEqual, ok, match } from "node:assert/strict";
			import { readFileSync } from "node:fs";
			import { editTool } from ${JSON.stringify(new URL("../../src/tools/edit.ts", import.meta.url).href)};
			const baseline = process.resourceUsage().maxRSS;
			const originalSplit = String.prototype.split;
			const originalReplace = String.prototype.replace;
			String.prototype.split = function(...args) {
				ok(this.length <= 1024 * 1024, "large content must not materialize line arrays");
				return Reflect.apply(originalSplit, this, args);
			};
			String.prototype.replace = function(...args) {
				ok(this.length <= 1024 * 1024, "large content must not be normalized wholesale");
				return Reflect.apply(originalReplace, this, args);
			};
			const result = await editTool.run({ path: process.argv[1], edits: [{ oldText: "target", newText: "edited" }] });
			strictEqual(result.kind, "ok", JSON.stringify(result));
			strictEqual(result.details.diff, undefined);
			match(result.output, /diff skipped.*1 MiB/);
			const peakGrowthKiB = process.resourceUsage().maxRSS - baseline;
			ok(peakGrowthKiB < 64 * 1024, "peak RSS growth exceeded 64 MiB: " + peakGrowthKiB);
			const expected = readFileSync(process.argv[1]);
			strictEqual(expected.subarray(0, 8).toString(), "edited\\r\\n");
			console.log(JSON.stringify({ peakGrowthKiB }));
		`;
		const child = spawnSync(
			process.execPath,
			["--import", "tsx", "--max-old-space-size=96", "--input-type=module", "-e", script, target],
			{ encoding: "utf8", env: { ...process.env, ...scratch.env }, timeout: 30000 },
		);
		strictEqual(child.status, 0, child.stderr || child.stdout);
		const changed = readFileSync(target);
		fixture.write("edited", 0, "ascii");
		deepStrictEqual(changed, fixture);
	});

	it("large invalid UTF-8 at EOF yields during chunk diagnosis and bounds decoder calls", async () => {
		const bytes = Buffer.alloc(12 * 1024 * 1024, 65);
		bytes[bytes.length - 1] = 255;
		writeFileSync(target, bytes);
		let ticks = 0;
		let active = true;
		const tick = () => {
			if (active) {
				ticks += 1;
				setImmediate(tick);
			}
		};
		setImmediate(tick);
		const decode = TextDecoder.prototype.decode;
		let firstTick: number | undefined;
		let lastTick = 0;
		let byteCalls = 0;
		let chunkCalls = 0;
		const decoderMock = mock.method(
			TextDecoder.prototype,
			"decode",
			function (
				this: InstanceType<typeof TextDecoder>,
				input: Parameters<typeof decode>[0],
				options: Parameters<typeof decode>[1],
			) {
				const size = input?.byteLength ?? 0;
				if (options?.stream) {
					firstTick ??= ticks;
					lastTick = ticks;
					if (size === 1) byteCalls += 1;
					else chunkCalls += 1;
				}
				return decode.call(this, input, options);
			},
		);
		try {
			match(failure(await edit("A", "B")), new RegExp(`byte offset ${bytes.length - 1}`));
			ok(chunkCalls >= 190 && chunkCalls <= 193, `chunk calls: ${chunkCalls}`);
			ok(byteCalls <= 65540, `byte decoder calls: ${byteCalls}`);
			ok(lastTick - (firstTick ?? lastTick) > 20, "event loop must progress during diagnosis");
			deepStrictEqual(readFileSync(target), bytes);
		} finally {
			active = false;
			decoderMock.mock.restore();
		}
	});

	it("UTF-8 diagnosis retains exact offsets across chunk boundaries and incomplete EOF", async () => {
		for (const suffix of [Buffer.from([0xe2, 0x82, 65]), Buffer.from([0xe2, 0x82])]) {
			const prefix = Buffer.alloc(65535, 65);
			const bytes = Buffer.concat([prefix, suffix]);
			writeFileSync(target, bytes);
			match(failure(await edit("A", "B")), /byte offset 65535/);
			deepStrictEqual(readFileSync(target), bytes);
		}
	});

	it("write bounds its old-content read when a file grows after the size check", async () => {
		writeFileSync(target, "small");
		const originalStat = fsPromises.stat;
		const originalOpen = fsPromises.open;
		let grown = false;
		let bytesRead = 0;
		const statMock = mock.method(fsPromises, "stat", async (...args: Parameters<typeof fsPromises.stat>) => {
			const info = await originalStat(...args);
			if (String(args[0]) === target && !grown) {
				grown = true;
				writeFileSync(target, Buffer.alloc(8 * 1024 * 1024, 65));
			}
			return info;
		});
		const openMock = mock.method(fsPromises, "open", async (...args: Parameters<typeof fsPromises.open>) => {
			const handle = await originalOpen(...args);
			if (String(args[0]) === target && args[1] === "r") {
				const read = handle.read.bind(handle);
				mock.method(handle, "read", async (...readArgs: [Buffer, number, number, number]) => {
					const result = await read(...readArgs);
					bytesRead += result.bytesRead;
					ok(bytesRead <= 1024 * 1024 + 1, "read exceeded the diff budget plus sentinel");
					return result;
				});
			}
			return handle;
		});
		syncBuiltinESMExports();
		try {
			const result = success(await writeTool.run({ path: target, content: "replacement" }));
			ok(grown);
			strictEqual(bytesRead, 1024 * 1024 + 1);
			strictEqual(result.details?.diff, undefined);
			match(result.output, /diff skipped.*1 MiB/);
			strictEqual(readFileSync(target, "utf8"), "replacement");
		} finally {
			statMock.mock.restore();
			openMock.mock.restore();
			syncBuiltinESMExports();
		}
	});
	it("large exact edits preserve BOM and CRLF for multiple multiline replacements", async () => {
		const padding = "padding\r\n".repeat(140000);
		const original = `\uFEFFfirst\r\nsecond\r\n${padding}last\r\n`;
		writeFileSync(target, original);
		const result = await editTool.run({
			path: target,
			edits: [
				{ oldText: "last\n", newText: "end\n" },
				{ oldText: "first\nsecond\n", newText: "start\n" },
			],
		});
		strictEqual(result.kind, "ok");
		strictEqual(readFileSync(target, "utf8"), `\uFEFFstart\r\n${padding}end\r\n`);
	});

	it("large edits refuse fuzzy matches, duplicates, overlaps and unchanged replacements without publishing", async () => {
		const original = `“quoted”\nunique region\n${"padding\n".repeat(150000)}`;
		for (const edits of [
			[{ oldText: '"quoted"', newText: "changed" }],
			[{ oldText: "padding", newText: "changed" }],
			[
				{ oldText: "unique region", newText: "changed" },
				{ oldText: "region", newText: "changed" },
			],
			[{ oldText: "unique region", newText: "unique region" }],
		]) {
			writeFileSync(target, original);
			match(failure(await editTool.run({ path: target, edits })), /Nothing was published/);
			strictEqual(readFileSync(target, "utf8"), original);
		}
	});

	it("edit skips diff allocation when a small file receives a replacement above 1 MiB", async () => {
		writeFileSync(target, "small");
		const replacement = "new\n".repeat(300000);
		const result = success(await edit("small", replacement));
		match(result.output, /diff skipped.*1 MiB/);
		strictEqual(result.details?.diff, undefined);
		strictEqual(readFileSync(target, "utf8"), replacement);
	});
});
