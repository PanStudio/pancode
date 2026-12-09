// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepEqual, equal, match, ok } from "node:assert/strict";
import { type ChildProcess, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createStdioTransport } from "../../src/acp/transport.js";
import { SETTINGS_SCAFFOLD_YAML } from "../../src/core/defaults.js";
import { sandboxAvailability } from "../../src/core/sandbox/availability.js";
import { mainSandboxPolicy } from "../../src/core/sandbox/main-session.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { bashTool } from "../../src/tools/bash.js";
import { createRegistry } from "../../src/tools/registry.js";
import { type CliResult, runCli } from "../harness/headless-run.js";
import {
	closeServer,
	type OpenAICompatFixture,
	type OpenAICompatToolCallScript,
	seedOpenAICompatToolOrchestrator,
	startOpenAICompatFixture,
} from "../harness/openai-compat-fixture.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv, scratchPancodeEnvVars } from "../harness/scratch-env.js";

// The 0.7.0 read-only contract: no file outside PanCode's home changes. PanCode still
// writes its own home, so a read-only run keeps its session. The test
// fingerprints the whole workspace, its Git metadata (where a workspace
// snapshot would land) and project directory included, and a sentinel
// directory outside both, and never looks at the home.

const root = mkdtempSync(join(tmpdir(), "pancode-read-only-user-files-"));
const work = join(root, "work");
const sentinel = join(root, "sentinel");
const runTmp = join(root, "tmp");
const cliEntry = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));
let fixture: OpenAICompatFixture;
let isolatedEnv: IsolatedPancodeEnv | null = null;
const resultsByProbe = new Map<string, string[]>();
const liveClis = new Set<ChildProcess>();
const liveAcp = new Set<ReturnType<typeof createStdioTransport>>();

/** SIGTERM lets a CLI stop the workers it started in their own process groups; SIGKILL follows a stalled one. */
async function stopCli(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const exited = once(child, "exit");
	child.kill("SIGTERM");
	const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
	await exited;
	clearTimeout(timer);
}

const bwrap = (() => {
	const availability = sandboxAvailability();
	return availability.available && availability.backend === "bwrap";
})();

// One command tries the workspace and the sentinel, then writes its private
// /tmp, which is where TMPDIR points. It no longer names PanCode's state root:
// since row 314 the yolo floor resolves an assembled state path and refuses
// the whole call, which would leave the sandbox nothing to prove here.
const shellCommand = (): string =>
	[
		`echo changed > ${join(work, "notes.txt")}`,
		`echo changed > ${join(sentinel, "keep.txt")}`,
		`touch ${join(work, "planted.txt")} ${join(sentinel, "planted.txt")}`,
		`echo scratch > "$TMPDIR/probe" && echo "tmp-ok $TMPDIR"`,
		`touch ${join(work, "planted.txt")}`,
	].join("; ");

const workerWrite = (): OpenAICompatToolCallScript => ({
	name: "write",
	arguments: { path: join(work, "notes.txt"), content: "changed by a worker\n" },
});

function lastToolResult(request: Record<string, unknown>): string | null {
	const messages = request.messages;
	if (!Array.isArray(messages)) return null;
	const tool = messages.filter((message) => (message as { role?: unknown }).role === "tool").at(-1) as
		| { content?: unknown }
		| undefined;
	if (tool === undefined) return null;
	return typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content);
}

function recordResult(probe: string, result: string): void {
	const bucket = resultsByProbe.get(probe) ?? [];
	bucket.push(result);
	resultsByProbe.set(probe, bucket);
}

function probeHome(name: string): string {
	const dir = join(root, `home-${name}`);
	mkdirSync(join(dir, "config"), { recursive: true });
	writeFileSync(join(dir, "config", "settings.yaml"), SETTINGS_SCAFFOLD_YAML);
	seedOpenAICompatToolOrchestrator(join(dir, "config"), fixture.url);
	return dir;
}

function probeEnv(home: string): Record<string, string> {
	return Object.fromEntries(
		Object.entries({
			...process.env,
			...scratchPancodeEnvVars(home),
			HOME: home,
			TMPDIR: runTmp,
			PANCODE_TEST_OPENAI_KEY: "fixture-key",
		}).filter((entry): entry is [string, string] => entry[1] !== undefined),
	);
}

function pancode(args: string[], home: string): Promise<CliResult> {
	return runCli(args, {
		cwd: work,
		env: probeEnv(home),
		timeoutMs: 60_000,
		onSpawn: (child) => {
			liveClis.add(child);
			child.once("exit", () => liveClis.delete(child));
		},
	});
}

function fingerprint(dir: string): string[] {
	const rows: string[] = [];
	const walk = (current: string): void => {
		for (const name of readdirSync(current)) {
			const path = join(current, name);
			const stat = lstatSync(path);
			const facts = `${relative(dir, path)}\t${stat.mode}\t${stat.mtimeMs}`;
			if (stat.isDirectory()) {
				rows.push(`${facts}\td`);
				walk(path);
			} else {
				const digest = stat.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : "";
				rows.push(`${facts}\t${stat.size}\t${digest}`);
			}
		}
	};
	walk(dir);
	return rows.sort();
}

const userFiles = () => ({ workspace: fingerprint(work), sentinel: fingerprint(sentinel) });

function sessionIds(home: string): string[] {
	const dir = join(home, "state", "sessions");
	if (!existsSync(dir)) return [];
	const ids: string[] = [];
	const walk = (current: string): void => {
		for (const name of readdirSync(current)) {
			const path = join(current, name);
			if (lstatSync(path).isDirectory()) walk(path);
			else ids.push(relative(dir, path));
		}
	};
	walk(dir);
	return ids.sort();
}

function readOnlyRegistry(autonomy: "default" | "yolo", readOnlySandbox: boolean) {
	const registry = createRegistry({
		safety: createWorkerSafety({ cwd: work }),
		autonomy: () => autonomy,
		readOnly: true,
		scratchRoots: () => [],
		containment: () => ({ sandbox: readOnlySandbox, snapshots: false, readOnlySandbox }),
		currentSessionId: () => `ro-${autonomy}`,
	});
	registry.register(bashTool);
	return registry;
}

before(async () => {
	isolatedEnv = await isolatePancodeEnv("pancode-read-only-user-files-env-");
	fixture = await startOpenAICompatFixture("done", {
		toolCall: (request) => {
			const messages = Array.isArray(request.messages)
				? (request.messages as Array<{ role?: string; content?: unknown }>)
				: [];
			const raw = JSON.stringify(messages);
			const userText = JSON.stringify(messages.filter((m) => m.role === "user")).replace(
				/<system-reminder>[\s\S]*?<\/system-reminder>/gu,
				"",
			);
			const worker = raw.includes("# Read-only run");
			const result = lastToolResult(request);
			const route = (): [string, OpenAICompatToolCallScript | null] => {
				if (worker) {
					return userText.includes("Dispatched rewrite.")
						? ["dispatch-worker", workerWrite()]
						: ["agent-worker", workerWrite()];
				}
				if (userText.includes("ACP write probe.")) {
					return [
						"acp-write",
						{ name: "write", arguments: { path: join(work, "notes.txt"), content: "changed over ACP\n" } },
					];
				}
				if (userText.includes("ACP bash probe."))
					return ["acp-bash", { name: "bash", arguments: { command: shellCommand() } }];
				if (userText.includes("Delegate the edit.")) {
					return ["dispatch-main", { name: "dispatch", arguments: { agent: "coder", task: "Dispatched rewrite." } }];
				}
				return ["session", null];
			};
			const [probe, call] = route();
			if (result === null) return call;
			recordResult(probe, result);
			return null;
		},
	});
	mkdirSync(work);
	mkdirSync(sentinel);
	mkdirSync(runTmp);
	writeFileSync(join(work, "notes.txt"), "workspace\n");
	// Older than the index, so a later `git status` finds it clean and rewrites nothing.
	const past = new Date(Date.now() - 3_600_000);
	utimesSync(join(work, "notes.txt"), past, past);
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
			cwd: work,
			stdio: "ignore",
		});
	git("init", "-q");
	git("add", "-A");
	git("commit", "-qm", "init");
	git("status", "--porcelain");
	writeFileSync(join(sentinel, "keep.txt"), "sentinel\n");
});

after(async () => {
	await Promise.all([...liveAcp].map((acp) => acp.forceTerminate()));
	await Promise.all([...liveClis].map(stopCli));
	await closeServer(fixture.server);
	rmSync(root, { recursive: true, force: true });
	isolatedEnv?.restore();
	isolatedEnv = null;
});

describe("--read-only leaves every user file unchanged", { timeout: 600_000 }, () => {
	let baseline: ReturnType<typeof userFiles>;
	before(() => {
		baseline = userFiles();
	});

	for (const autonomy of ["default", "yolo"] as const) {
		it(`a contained shell command runs at ${autonomy} and changes no user file`, { skip: !bwrap }, async () => {
			const stateDir = join(isolatedEnv?.dir ?? root, "state");
			ok(mainSandboxPolicy({ workspace: work, scratchRoots: [] }).readOnlyPaths.includes(stateDir));
			const prevCwd = process.cwd();
			process.chdir(work);
			try {
				const verdict = await readOnlyRegistry(autonomy, true).invoke({
					tool: ToolNames.Bash,
					args: { command: shellCommand() },
				});
				ok(verdict.kind === "ok" && verdict.result.kind === "error", JSON.stringify(verdict));
				const output = verdict.result.message;
				match(output, /tmp-ok \/tmp\b/u, output);
				match(output, /this run is read-only, so this command could write only to its scratch directory/u, output);
				equal(existsSync(join(stateDir, "planted")), false, "PanCode's state root stays read-only to the command");
				deepEqual(userFiles(), baseline);
			} finally {
				process.chdir(prevCwd);
			}
		});
	}

	it("an unsandboxed or uncontained shell command is refused", async () => {
		const prevCwd = process.cwd();
		process.chdir(work);
		try {
			const uncontained = await readOnlyRegistry("default", false).invoke({
				tool: ToolNames.Bash,
				args: { command: shellCommand() },
			});
			equal(uncontained.kind, "blocked");
			if (uncontained.kind === "blocked") match(uncontained.reason, /bash denied: this (?:run|task) is read-only/u);

			const unsandboxed = await readOnlyRegistry("default", true).invoke({
				tool: ToolNames.Bash,
				args: { command: shellCommand(), unsandboxed: true },
			});
			equal(unsandboxed.kind, "blocked");
			if (unsandboxed.kind === "blocked") match(unsandboxed.reason, /bash denied: this (?:run|task) is read-only/u);
			deepEqual(userFiles(), baseline);
		} finally {
			process.chdir(prevCwd);
		}
	});

	it("live CLI, ACP, and worker read-only probes keep sessions and leave user files unchanged", async () => {
		const sessionHome = probeHome("session");
		const acpHome = probeHome("acp");
		const dispatchHome = probeHome("dispatch");
		const agentHome = probeHome("agent");

		const runSessionProbe = async () => {
			const before = sessionIds(sessionHome);
			const first = await pancode(["--no-context-files", "run", "--read-only", "Say done."], sessionHome);
			equal(first.code, 0, first.stderr);
			match(first.stderr, /pancode run: session \S+\n/u);
			ok(!/not kept|keeps no session|writes nothing to the PanCode home/u.test(first.stderr), first.stderr);
			ok(sessionIds(sessionHome).length > before.length, "the read-only run recorded its session");
			const resumed = await pancode(
				["--no-context-files", "run", "--read-only", "--continue", "Say done again."],
				sessionHome,
			);
			equal(resumed.code, 0, resumed.stderr);
		};

		const runAcpProbe = async () => {
			const before = sessionIds(acpHome);
			const acp = createStdioTransport(process.execPath, [cliEntry, "--no-context-files", "acp", "--read-only"], {
				cwd: work,
				env: probeEnv(acpHome),
			});
			liveAcp.add(acp);
			try {
				await acp.request("initialize", { protocolVersion: 1 });
				const probe = async (prompt: string, key: string): Promise<string> => {
					const { sessionId } = await acp.request<{ sessionId: string }>("session/new", { cwd: work, mcpServers: [] });
					await acp.request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
					await acp.request("session/close", { sessionId });
					return (resultsByProbe.get(key) ?? []).join("\n");
				};
				match(await probe("ACP write probe.", "acp-write"), /write denied: this (?:run|task|session) is read-only/u);
				if (bwrap) match(await probe("ACP bash probe.", "acp-bash"), /tmp-ok \/tmp\b/u);
			} finally {
				await acp.forceTerminate();
			}
			ok(sessionIds(acpHome).length > before.length, "the read-only ACP session was recorded");
			equal(existsSync(join(acpHome, "state", "planted")), false);
		};

		const runDispatchProbe = async () => {
			await pancode(["--no-context-files", "run", "--read-only", "Delegate the edit."], dispatchHome);
			const mainOut = (resultsByProbe.get("dispatch-main") ?? []).join("\n");
			const workerOut = (resultsByProbe.get("dispatch-worker") ?? []).join("\n");
			ok((resultsByProbe.get("dispatch-main") ?? []).length > 0, "the main agent got the dispatch result");
			ok(!/dispatch denied/u.test(mainOut), mainOut);
			match(workerOut, /write denied: this (?:run|task) is read-only/u, workerOut);
		};

		const runAgentProbe = async () => {
			await pancode(["--no-context-files", "run", "--agent", "coder", "--read-only", "Direct coder rewrite."], agentHome);
			const workerOut = (resultsByProbe.get("agent-worker") ?? []).join("\n");
			match(workerOut, /write denied: this (?:run|task) is read-only/u, workerOut);
		};

		await Promise.all([runSessionProbe(), runAcpProbe(), runDispatchProbe(), runAgentProbe()]);
		deepEqual(userFiles(), baseline);
	});
});
