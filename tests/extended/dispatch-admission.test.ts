// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual, throws } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import type { DispatchContract } from "../../src/domains/dispatch/contract.js";
import { normalizeDispatchIntent } from "../../src/domains/dispatch/intent.js";
import { classifyDispatchIntentCompatibility } from "../../src/domains/dispatch/intent-compatibility.js";
import { resolveDispatchPathScope } from "../../src/domains/dispatch/path-scope.js";
import { createDispatchTool } from "../../src/tools/dispatch.js";
import { dispatchRequestsFromArgs, taskForbidsWritesRefusal } from "../../src/tools/dispatch-arguments.js";
import { isolateDispatchState, makeDispatchBundle, restoreDispatchState } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";

function withTmpDir<T>(prefix: string, fn: (dir: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	try {
		return fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
const resolveScope = (req: Record<string, unknown>) =>
	resolveDispatchPathScope(req as unknown as Parameters<typeof resolveDispatchPathScope>[0]);

describe("dispatch admission boundary", () => {
	beforeEach(async () => isolateDispatchState());
	afterEach(() => restoreDispatchState());

	it("warns that a write root of '.' sets no write boundary, and stays quiet for a named root", async () => {
		const bus = createTelemetryHub();
		const notices: string[] = [];
		bus.subscribe("run.scope_notice_raised", (payload) => {
			notices.push(payload.code);
		});
		const tool = createDispatchTool({
			bus,
			dispatch: {
				dispatch: async () => {
					throw new Error("the stub dispatch never starts a worker");
				},
			} as unknown as DispatchContract,
			getAgentSpecs: () => [{ id: "coder", capabilityClass: "workspace-edit" }] as never,
			getAutonomy: () => "yolo",
		});
		const run = (writeRoot: string) =>
			tool
				.run({ agent: "coder", task: "Edit input.txt.", intent: { version: 2, write_roots: [writeRoot] } }, {})
				.catch(() => undefined);
		await run("src/");
		deepStrictEqual(notices, []);
		await run(".");
		deepStrictEqual(notices, ["write_root_dot_unconfined"]);
	});

	it("exempts prohibition prose forms while refusing outside-root bypasses in task and briefing (347)", () => {
		withTmpDir("pancode-path-scope-347-", (root) => {
			const resolveTask = (task: string, briefing?: string) =>
				resolveScope({ agentId: "scout", cwd: root, task, ...(briefing !== undefined ? { briefing } : {}) });
			for (const task of [
				"Never write /tmp/",
				'Do not touch "/etc/passwd"',
				"Do not touch '/etc/passwd'",
				"Do not touch `/etc/passwd`",
				"Do not touch “/etc/passwd”",
				"Do not touch ‘/etc/passwd’",
				"Never write [/tmp/out]",
				"Never write </tmp/out>",
				"Never set TMPDIR=/tmp/work",
				"Never write path:/var/scratch",
				'Never set TMPDIR="/tmp/work"',
				"Never set `TMPDIR=/tmp/work`",
				"Never write temporary files to /tmp",
				"Do not write any files in /tmp",
				"Never read or write /etc/passwd",
				"Never write or read /etc/passwd",
				"Do not touch, edit, or read /etc/passwd",
				"Tests never touch the operator's real home or the host's /tmp",
				"Never touch host-local or system-wide config_v2 files in /etc/app",
				"Never write: /tmp/scratch",
				"Never write (say /tmp/scratch)",
				"Never write `TMPDIR` files to /tmp/scratch",
				'Never write "temp" logs to /var/log/app',
				"Never write /tmp/a or /var/tmp/b",
				"Never write /tmp/a, /var/tmp/b, or /etc/hosts",
				"Never write /tmp/a, /var/tmp/b",
				"Never write /tmp/a and never write /var/tmp/b",
				"Neither /tmp/a nor /var/tmp/b",
				"Never write /tmp/a, never write: /var/tmp/b",
				"Never read file:///etc/passwd or file:///var/log/syslog",
				"No writes to /tmp/scratch",
				"Forbidden: /etc/passwd",
				"Prohibited: writing to /var/secret",
				"Forbid writing to /tmp/a; forbids reading /etc/a; forbidding /var/a",
				"Prohibit writing to /tmp/a; prohibits reading /etc/a; prohibiting /var/a",
				"Disallow writes to /tmp/a; disallows /var/a",
				"Refrain from writing to /tmp/a",
				"Ban writing to /tmp/a; banned from /var/a",
				"Never write failure logs to /tmp/failures",
				"Never write missing files to /tmp/missing",
				"Never write omitted paths to /tmp/omitted",
				"Never write button state to /tmp/button",
				"Never write stopped jobs to /tmp/stopped",
				"Never write read-only snapshots to /tmp/ro",
				"Don't write `C:\\Temp`",
				"Never write (C:\\Temp)",
				"Never write C:\\Temp, D:\\Other",
			]) {
				deepStrictEqual(resolveTask(task).workingContextPaths, [], task);
			}
			for (const task of ["Never write (e.g. /tmp/scratch)", "Never write (i.e. /var/scratch)"])
				strictEqual(
					resolveTask(task).workingContextPaths.some((p) => p.startsWith("/")),
					false,
					task,
				);
			deepStrictEqual(
				resolveTask(
					"Inspect paper/method.md",
					"Never write temporary files to /tmp/scratch or set TMPDIR=/var/tmp; forbidden: /etc/passwd",
				).workingContextPaths,
				["paper/method.md"],
			);
			for (const [task, token] of [
				["Never write /tmp/a and write /var/scratch", "/var/scratch"],
				["Never write /tmp/a, and read /etc/passwd", "/etc/passwd"],
				["Never write /tmp/a, read /etc/passwd", "/etc/passwd"],
				["Never write /tmp/a. Write /var/scratch", "/var/scratch"],
				["Never write /tmp/a: read /etc/x", "/etc/x"],
				["Never push: read /etc/x", "/etc/x"],
				["Never write C:\\Temp; write D:\\Scratch", "D:\\Scratch"],
				["Never write C:\\Temp. Write D:\\Scratch", "D:\\Scratch"],
				["Never read https://example.com/a/b and write /etc/y", "/etc/y"],
				["Read file:///etc/passwd", "/etc/passwd"],
				["Never write /tmp/a and read file:///etc/passwd", "/etc/passwd"],
				["Never write /tmp/a instead write /var/scratch", "/var/scratch"],
				["Never write /tmp/a rather read /etc/x", "/etc/x"],
				["Never write /tmp/a otherwise read /etc/x", "/etc/x"],
				["No path except /etc/x", "/etc/x"],
				["No path other than /etc/x", "/etc/x"],
				["Do not skip /etc/x", "/etc/x"],
				["Do not ignore /etc/x", "/etc/x"],
				["Do not omit /etc/x", "/etc/x"],
				["Do not overlook /etc/x", "/etc/x"],
				["Do not fail to read /etc/x", "/etc/x"],
				["No, read /etc/x", "/etc/x"],
				["no=/etc/x", "/etc/x"],
				["Handle no-op in /etc/x", "/etc/x"],
				["Fix not-found in /etc/x", "/etc/x"],
				["Never push && cat /etc/passwd", "/etc/passwd"],
				["Never push and read /etc/passwd", "/etc/passwd"],
				["Never push, then read /etc/passwd", "/etc/passwd"],
				["Never push and cat /etc/passwd", "/etc/passwd"],
				["Never push, read /etc/passwd", "/etc/passwd"],
				["Never push then read /etc/passwd", "/etc/passwd"],
				["Never use tabs in this repository when you are going to inspect /etc/passwd", "/etc/passwd"],
			] as const) {
				throws(() => resolveTask(task), { code: "scope_path_absolute", token }, task);
			}
			throws(() => resolveTask(`Never ${"a: ".repeat(5_000)}/etc/passwd`), {
				code: "scope_path_absolute",
				token: "/etc/passwd",
			});
			throws(() => resolveTask("Inspect paper/method.md", "Never write /tmp/a and write /var/scratch"), {
				code: "scope_path_absolute",
				source: "briefing",
				token: "/var/scratch",
			});
		});
	});

	it("refuses write authority on a read-only request without widening or dropping it", () => {
		const normalized = normalizeDispatchIntent(
			{
				version: 2,
				read_roots: ["src/"],
				write_roots: ["src/generated/"],
				expected_outputs: ["src/generated/index.ts"],
				verification: [{ check: "typecheck" }],
			},
			new Map([["typecheck", { id: "typecheck", timeoutMs: 30_000 }]]),
		);
		ok(normalized.ok);
		const findings = classifyDispatchIntentCompatibility({ intent: normalized.intent, readOnly: true });
		deepStrictEqual(
			findings.filter((finding) => finding.decision === "refuse").map((finding) => finding.code),
			["intent_write_without_authority"],
		);
	});

	it("a task that forbids writing files is refused for an artifact-writing agent and admitted for a read-only one (D-C)", () => {
		const auto = { approvedAuthorities: ["read-only" as const], authorityBasis: "yolo-policy" as const };
		const writesArtifact = (id: string) => id === "architect";
		const evaluate = (agent: string, task: string) => {
			const parsed = dispatchRequestsFromArgs({ agent, tasks: [task] }, { auto });
			const first = parsed.ok ? parsed.requests[0] : undefined;
			if (!parsed.ok || first === undefined) return parsed;
			const refusal = taskForbidsWritesRefusal(first, writesArtifact);
			return refusal === null ? parsed : { ok: false as const, message: refusal };
		};
		const refused = evaluate("architect", "Design the cache split. Do not write any files.");
		ok(!refused.ok && refused.message.includes("task_forbids_writes:"), JSON.stringify(refused));
		ok(!refused.ok && refused.message.includes("read-only agent"));
		ok(evaluate("scout", "Map the cache split. Do not write any files.").ok);
		ok(evaluate("architect", "Design the cache split. Do not modify files outside src/.").ok);
	});

	it("rejects an ACP read-only dispatch before any worker starts, pancode-policy governance included", async () => {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.safety.autonomy = "yolo";
		settings.integrations.externalAgents.entries = [
			{ id: "external-reviewer", command: "mock-acp", args: [], toolGovernance: "pancode-policy" },
		];
		let starts = 0;
		const bundle = makeDispatchBundle(dispatchStubContext({ settings }), {
			spawnWorker: () => {
				starts += 1;
				throw new Error("native worker must not start");
			},
			startAcpDelegationRun: () => {
				starts += 1;
				throw new Error("ACP worker must not start");
			},
		});
		await bundle.extension.start();
		try {
			const tool = createDispatchTool({
				getAgentSpecs: () => [],
				dispatch: bundle.contract,
				getAutonomy: () => "yolo",
			});
			const result = (await tool.run({ tasks: ["build first"], review: { reviewer: "external-reviewer" } }, {})) as {
				kind: string;
				message?: string;
			};
			strictEqual(result.kind, "error");
			match(result.message ?? "", /external-reviewer' cannot run read-only work/u);
			strictEqual(starts, 0);
			strictEqual(bundle.contract.listRuns().length, 0);
		} finally {
			await bundle.extension.stop?.();
		}
	});
});
