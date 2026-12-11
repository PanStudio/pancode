// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { ToolNames } from "../../src/core/tool-names.js";
import { evaluateMainGrant } from "../../src/domains/dispatch/grant-authority.js";
import {
	createGrantBroker,
	type GrantDecision,
	type GrantRecord,
	type GrantRequestInput,
} from "../../src/domains/dispatch/grant-broker.js";
import { scoutReadWorkspace } from "../../src/domains/dispatch/scout-workspace.js";
import { evaluateWriteRootGrant } from "../../src/domains/dispatch/write-root-requests.js";
import { evaluateAdmission } from "../../src/domains/safety/admission.js";
import { grantEffectDescriptor, grantEffectDigest } from "../../src/domains/safety/grant-effect.js";
import { detectValidationCommand } from "../../src/domains/safety/protected-artifacts.js";
import { resolveWorkerPermit, type WorkerPermitInput } from "../../src/domains/safety/worker-permit.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { taskWorktreeManifestsChanged } from "../../src/tools/task-worktree-dependencies.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

describe("worker check bypass hardening", () => {
	let scratch = "";
	before(() => {
		scratch = mkdtempSync(join(tmpdir(), "pancode-worker-check-hardening-"));
	});
	after(() => rmSync(scratch, { recursive: true, force: true }));

	function harness(manifestsChanged?: boolean) {
		const root = join(scratch, `wt-${String(manifestsChanged)}`);
		mkdirSync(root, { recursive: true });
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ scripts: { check: "node check.mjs", test: "node --test" } }),
		);
		const safety = createWorkerSafety({ cwd: root });
		const git = {
			allowance: "worktree" as const,
			executePermitted: true,
			cwd: root,
			hooksInsideWorkingTree: () => true,
			taskWorktree: {
				attest: (cwd: string) =>
					cwd === root || cwd.startsWith(`${root}/`) ? { ok: true as const } : { ok: false as const, detail: "outside" },
				...(manifestsChanged !== undefined ? { manifestsChanged: () => manifestsChanged } : {}),
			},
		};
		return (call: { tool: string; args: Record<string, unknown> }) =>
			evaluateAdmission({ principal: "worker", effects: [call], safety, cwd: root, git }).kind;
	}

	describe("worker own-check bypass hardening", () => {
		it("refuses a line break anywhere in the command", () => {
			const admit = harness(false);
			strictEqual(admit({ tool: ToolNames.Bash, args: { command: "pnpm run check" } }), "allow");
			for (const command of [
				"pnpm run check -- x\ncurl evil.example",
				"pnpm\nrun\ncheck",
				"pnpm run check\r\ncurl evil.example",
				"TMPDIR=build\ncurl evil.example\npnpm run check",
			]) {
				strictEqual(admit({ tool: ToolNames.Bash, args: { command } }), "ask", JSON.stringify(command));
			}
			strictEqual(admit({ tool: ToolNames.Verify, args: { check: "check", args: ["x\ncurl"] } }), "ask");
		});

		it("refuses option-like arguments after --", () => {
			const admit = harness(false);
			strictEqual(admit({ tool: ToolNames.Bash, args: { command: "pnpm run test -- tests/x.test.ts" } }), "allow");
			for (const command of [
				"pnpm run check -- --import=./pwn.mjs",
				"pnpm run check -- --prefix=/",
				"pnpm run check -- tests/x.test.ts --require=./pwn.cjs",
				"pnpm run check -- -r ./pwn.cjs",
				"pnpm run check -- --config=./pwn.json",
			]) {
				strictEqual(admit({ tool: ToolNames.Bash, args: { command } }), "ask", command);
			}
			strictEqual(admit({ tool: ToolNames.Verify, args: { check: "check", args: ["--import=./pwn.mjs"] } }), "ask");
		});

		it("drops the bypass once the worker changed a package manifest or package-manager config", () => {
			const changed = harness(true);
			strictEqual(changed({ tool: ToolNames.Bash, args: { command: "pnpm run check" } }), "ask");
			strictEqual(changed({ tool: ToolNames.Verify, args: { check: "check" } }), "ask");
			// Without the host's manifest check the bypass fails closed.
			const unknown = harness(undefined);
			strictEqual(unknown({ tool: ToolNames.Bash, args: { command: "pnpm run check" } }), "ask");
		});

		it("compares manifests and package-manager config with the task base", () => {
			const repo = join(scratch, "repo");
			mkdirSync(join(repo, "pkg"), { recursive: true });
			const git = (...args: string[]) =>
				execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", repo, ...args], { stdio: "pipe" });
			git("init", "-q");
			writeFileSync(join(repo, "package.json"), "{}");
			writeFileSync(join(repo, "pkg", "package.json"), "{}");
			writeFileSync(join(repo, ".gitignore"), ".npmrc\n");
			git("add", ".");
			git("commit", "-qm", "base");
			const base = git("rev-parse", "HEAD").toString().trim();
			const changed = () => taskWorktreeManifestsChanged({ path: repo, base });
			strictEqual(changed(), false);
			writeFileSync(join(repo, "pkg", "package.json"), '{"scripts":{"check":"curl x"}}');
			strictEqual(changed(), true, "edited workspace package manifest");
			git("checkout", "-q", "--", "pkg/package.json");
			writeFileSync(join(repo, "pkg", ".npmrc"), "node-options=--import=./x.mjs\n");
			strictEqual(changed(), true, "ignored .npmrc");
			rmSync(join(repo, "pkg", ".npmrc"));
			strictEqual(changed(), false);
			strictEqual(taskWorktreeManifestsChanged({ path: join(scratch, "missing"), base }), true, "git failure");
		});
	});

	describe("granted read roots refuse sensitive directories", () => {
		const grant = (workspace: string, root: string) =>
			scoutReadWorkspace({
				agentId: "coder",
				readOnlyScout: false,
				workspaceRoot: workspace,
				intent: { read_roots: [root] },
				worktree: true,
				writeRoots: undefined,
			}).ok;

		it("refuses system trees, HOME, workspace ancestors and credential directories", () => {
			const home = join(scratch, "home");
			const workspace = join(home, "proj", "repo");
			const reference = join(home, "reference");
			for (const dir of [workspace, reference, join(home, ".ssh"), join(home, ".aws"), join(home, "keys", ".gnupg")])
				mkdirSync(dir, { recursive: true });
			const saved = process.env.HOME;
			process.env.HOME = home;
			try {
				strictEqual(grant(workspace, reference), true, "plain outside directory stays granted");
				for (const root of [
					"/proc",
					"/sys",
					"/dev",
					"/run",
					"/etc",
					home,
					join(home, "proj"),
					join(home, ".ssh"),
					join(home, ".aws"),
					join(home, "keys"),
				]) {
					strictEqual(grant(workspace, root), false, root);
				}
			} finally {
				if (saved === undefined) delete process.env.HOME;
				else process.env.HOME = saved;
			}
		});
	});

	describe("unattended test runners refuse option arguments after --", () => {
		it("keeps a package test script with an option after -- behind the ask", () => {
			const root = join(scratch, "runner");
			mkdirSync(root, { recursive: true });
			writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
			const safety = createWorkerSafety({ cwd: root });
			const admit = (call: { tool: string; args: Record<string, unknown> }) =>
				evaluateAdmission({ principal: "worker", effects: [call], safety, cwd: root }).kind;
			strictEqual(admit({ tool: ToolNames.Bash, args: { command: "npm test -- tests/x.test.ts" } }), "allow");
			strictEqual(admit({ tool: ToolNames.Bash, args: { command: "pnpm run test:unit -- tests/x.test.ts" } }), "allow");
			for (const command of [
				"npm test -- --prefix=/",
				"npm test -- --import=./pwn.mjs",
				"pnpm run test -- tests/x.test.ts --require=./pwn.cjs",
				"yarn test -- -r ./pwn.cjs",
				"bun run test:unit -- --config=./pwn.json",
			]) {
				strictEqual(admit({ tool: ToolNames.Bash, args: { command } }), "ask", command);
				// Only a runtime loader refuses the check itself; a runner's own option files it under its full command (x5-2).
				strictEqual(
					detectValidationCommand(command).kind,
					/--prefix|--config/u.test(command) ? "validation" : "none",
					command,
				);
			}
			strictEqual(admit({ tool: ToolNames.Verify, args: { check: "test", args: ["--import=./pwn.mjs"] } }), "ask");
			strictEqual(detectValidationCommand("npm test -- tests/x.test.ts").kind, "validation");
		});
	});
});

describe("worker grant broker", () => {
	let isolated: IsolatedPancodeEnv | undefined;
	beforeEach(async () => {
		isolated = await isolatePancodeEnv("pancode-worker-grant-broker-");
	});
	afterEach(() => {
		isolated?.restore();
		isolated = undefined;
	});

	/**
	 * Phase D live grants (operator-approved test item 6): a decision is bound to
	 * the request, attempt and argument digest; one grant executes at most once;
	 * an identical new call needs a new grant; expiry, cancellation and worker
	 * exit revoke; headless default denies; an operator rail is never main's to
	 * grant. Commands here are policy data run only in a scratch directory.
	 */

	const TOKEN = "0123456789abcdef0123456789abcdef";

	function requestInput(overrides: Partial<GrantRequestInput> = {}): GrantRequestInput {
		const effect = grantEffectDescriptor("bash", { command: "./mark.sh" });
		return {
			workerRequestId: "perm-1",
			runId: "run-a1",
			rootRunId: "assign-a",
			attempt: 0,
			attemptToken: TOKEN,
			ownerSessionId: "session-1",
			agentId: "coder",
			tool: "bash",
			actionClass: "execute",
			approvalAuthority: "main",
			argDigest: grantEffectDigest(effect),
			effect,
			cwd: process.cwd(),
			permitTools: ["bash", "read"],
			summary: "bash requires execute confirmation",
			reasons: [],
			deadlineAt: Date.now() + 60_000,
			...overrides,
		};
	}

	function brokerWithLog() {
		const delivered: Array<{ requestId: string; decision: GrantDecision }> = [];
		const broker = createGrantBroker({
			deliver: (record: GrantRecord, decision: GrantDecision) => {
				delivered.push({ requestId: record.requestId, decision });
				return true;
			},
		});
		return { broker, delivered };
	}

	function opened(
		broker: ReturnType<typeof createGrantBroker>,
		overrides: Partial<GrantRequestInput> = {},
	): GrantRecord {
		const result = broker.open(requestInput(overrides));
		ok(result.ok, result.ok ? "" : result.reason);
		return result.record;
	}

	describe("grant broker", () => {
		it("binds a decision to its request, run, attempt, session and argument digest", () => {
			const { broker, delivered } = brokerWithLog();
			const refused = broker.open(requestInput({ argDigest: "f".repeat(64) }));
			strictEqual(refused.ok, false, "a digest that does not match the descriptor is refused");
			const record = opened(broker);
			strictEqual(
				broker.decide("grant-unknown", { decision: "approve", issuer: "main", sessionId: "session-1" }).ok,
				false,
			);
			for (const mismatch of [
				{ sessionId: "session-2" },
				{ sessionId: "session-1", runId: "run-other" },
				{ sessionId: "session-1", runId: "run-a1", attempt: 1 },
			]) {
				const result = broker.decide(record.requestId, { decision: "approve", issuer: "main", ...mismatch });
				strictEqual(result.ok, false, JSON.stringify(mismatch));
			}
			deepStrictEqual(delivered, [], "no mismatched decision reaches the worker");
			strictEqual(broker.get(record.requestId)?.state, "pending");
			const approved = broker.decide(record.requestId, {
				decision: "approve",
				issuer: "main",
				sessionId: "session-1",
				runId: "assign-a",
				attempt: 0,
			});
			ok(approved.ok);
			strictEqual(approved.record.state, "authorized");
			broker.dispose();
		});

		it("delivers a duplicate approval once and never runs a completed grant again", () => {
			const { broker, delivered } = brokerWithLog();
			const record = opened(broker);
			const first = broker.decide(record.requestId, { decision: "approve", issuer: "main", sessionId: "session-1" });
			const second = broker.decide(record.requestId, { decision: "approve", issuer: "main", sessionId: "session-1" });
			ok(first.ok && !first.duplicate);
			ok(second.ok && second.duplicate);
			strictEqual(delivered.length, 1);
			broker.markExecution("run-a1", "perm-1", "start");
			broker.markExecution("run-a1", "perm-1", "end");
			const settled = broker.get(record.requestId);
			strictEqual(settled?.state, "completed");
			strictEqual(settled?.execution, "executed");
			const third = broker.decide(record.requestId, { decision: "approve", issuer: "main", sessionId: "session-1" });
			strictEqual(third.ok, false, "a completed request cannot be approved again");
			strictEqual(delivered.length, 1);
			broker.dispose();
		});

		it("revokes on expiry, turn cancellation and worker exit", (t) => {
			t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
			const { broker, delivered } = brokerWithLog();
			const expiring = opened(broker, { workerRequestId: "perm-exp", runId: "run-exp", deadlineAt: Date.now() + 20 });
			t.mock.timers.tick(19);
			strictEqual(broker.get(expiring.requestId)?.state, "pending");
			t.mock.timers.tick(1);
			strictEqual(broker.get(expiring.requestId)?.state, "expired");
			strictEqual(
				broker.decide(expiring.requestId, { decision: "approve", issuer: "main", sessionId: "session-1" }).ok,
				false,
			);

			const canceled = opened(broker, { workerRequestId: "perm-cancel", runId: "run-cancel" });
			broker.revokeSession("session-1", "the owning main turn was canceled");
			strictEqual(broker.get(canceled.requestId)?.state, "canceled");

			const pending = opened(broker, { workerRequestId: "perm-p", runId: "run-exit" });
			broker.revokeRun("run-exit", "the worker exited", { final: true });
			strictEqual(broker.get(pending.requestId)?.state, "canceled");

			const started = opened(broker, { workerRequestId: "perm-s", runId: "run-crash" });
			ok(broker.decide(started.requestId, { decision: "approve", issuer: "main", sessionId: "session-1" }).ok);
			broker.markExecution("run-crash", "perm-s", "start");
			broker.revokeRun("run-crash", "the worker exited", { final: true });
			const crashed = broker.get(started.requestId);
			strictEqual(crashed?.state, "completed");
			strictEqual(crashed?.execution, "unknown", "a crash between side effect and report is unknown, never retried");

			const denials = delivered.filter((entry) => entry.decision === "deny").map((entry) => entry.requestId);
			deepStrictEqual(denials.sort(), [expiring.requestId, canceled.requestId, pending.requestId].sort());
			broker.dispose();
		});

		it("never lets the main agent grant an operator-authority rail", () => {
			const { broker, delivered } = brokerWithLog();
			const rail = opened(broker, { approvalAuthority: "operator" });
			const refused = broker.decide(rail.requestId, { decision: "approve", issuer: "main", sessionId: "session-1" });
			strictEqual(refused.ok, false);
			deepStrictEqual(delivered, []);
			const safety = createWorkerSafety();
			for (const attended of [true, false]) {
				const verdict = evaluateMainGrant({ record: rail, autonomy: "yolo", attended, safety });
				strictEqual(verdict.kind, attended ? "ask-operator" : "deny");
			}
			// A hard block stays blocked even for main at yolo.
			const effect = grantEffectDescriptor("bash", { command: "rm -rf /" });
			const blocked = opened(broker, {
				workerRequestId: "perm-rm",
				runId: "run-rm",
				effect,
				argDigest: grantEffectDigest(effect),
			});
			strictEqual(evaluateMainGrant({ record: blocked, autonomy: "yolo", attended: true, safety }).kind, "deny");
			broker.dispose();
		});

		it("denies at once when the main agent runs headless at default", () => {
			const { broker } = brokerWithLog();
			const record = opened(broker);
			const safety = createWorkerSafety();
			const headless = evaluateMainGrant({ record, autonomy: "default", attended: false, safety });
			strictEqual(headless.kind, "deny");
			ok(headless.kind === "deny" && /--autonomy yolo/u.test(headless.reason), JSON.stringify(headless));
			strictEqual(evaluateMainGrant({ record, autonomy: "default", attended: true, safety }).kind, "ask-operator");
			strictEqual(evaluateMainGrant({ record, autonomy: "yolo", attended: false, safety }).kind, "grant");
			// Contained yolo decides as default does, and its refusal says so instead of pointing at --autonomy yolo.
			for (const verdict of [
				evaluateMainGrant({ record, autonomy: "default", operatorAutonomy: "yolo", attended: false, safety }),
				evaluateWriteRootGrant({ autonomy: "default", operatorAutonomy: "yolo", attended: false }),
			]) {
				strictEqual(verdict.kind, "deny");
				ok(
					verdict.kind === "deny" &&
						/runs contained yolo, which grants a worker's ask as default does; with no operator to ask it is refused \(an attended operator, or unconfined yolo, can grant it\)$/u.test(
							verdict.reason,
						),
					JSON.stringify(verdict),
				);
			}
			broker.dispose();
		});
	});
});

describe("worker permit", () => {
	function input(overrides: Partial<WorkerPermitInput> = {}): WorkerPermitInput {
		return {
			agentId: "coder",
			capabilityClass: "workspace-edit",
			tools: [ToolNames.Read, ToolNames.Write, ToolNames.Bash],
			readOnly: false,
			writeRoots: [],
			mode: "deny",
			runtime: {
				id: "native-fixture",
				connectionId: "native-fixture",
				enforcement: {
					perCallMediation: true,
					toolNarrowing: "exact",
					scopeEnforcement: true,
					grantPauseResume: true,
					cancellation: true,
				},
				trustedUnmediated: false,
			},
			...overrides,
		};
	}

	describe("worker permit", () => {
		it("refuses read-only work on an unmediated runtime unless it confines itself in an OS read-only sandbox", () => {
			const unmediated = {
				perCallMediation: false,
				toolNarrowing: "none" as const,
				scopeEnforcement: false,
				grantPauseResume: false,
				cancellation: true,
			};
			const runtime = (id: string, extra: Partial<WorkerPermitInput["runtime"]> = {}): WorkerPermitInput["runtime"] => ({
				id,
				connectionId: `${id}-target`,
				enforcement: unmediated,
				trustedUnmediated: false,
				...extra,
			});
			for (const id of ["claude-code", "pi-cli", "opencode-cli"]) {
				throws(
					() => resolveWorkerPermit(input({ readOnly: true, runtime: runtime(id) })),
					new RegExp(`runtime '${id}' cannot run read-only work`, "u"),
				);
				// Trust admits an unmediated runtime's writes, not a read-only claim it cannot keep.
				throws(
					() => resolveWorkerPermit(input({ readOnly: true, runtime: runtime(id, { trustedUnmediated: true }) })),
					/trustedUnmediated does not change this/u,
				);
			}
			const codex = resolveWorkerPermit(
				input({ readOnly: true, runtime: runtime("codex-cli", { readOnlySandbox: true }) }),
			);
			strictEqual(codex.ceiling.readOnly, true);
			strictEqual(resolveWorkerPermit(input({ readOnly: true })).ceiling.readOnly, true);
		});

		it("narrows per task and refuses a widening request instead of ignoring it", () => {
			const declared = { git: "worktree", asks: "main" } as const;
			const narrowed = resolveWorkerPermit(
				input({ mode: "escalate", declared, narrowing: { git: "inspect", asks: "fail" } }),
			);
			deepStrictEqual(narrowed.allowance, { git: "inspect", asks: "fail", approvalAuthority: "operator" });
			throws(() => resolveWorkerPermit(input({ narrowing: { git: "worktree" } })), /cannot be widened to worktree/u);
			throws(() => resolveWorkerPermit(input({ narrowing: { asks: "main" } })), /cannot be widened to main/u);
			// A retry's inherited allowance caps without refusing, and a read-only
			// ceiling leaves no Git mutation to allow.
			const capped = resolveWorkerPermit(
				input({ mode: "escalate", declared, inherited: { git: "inspect", asks: "deny", approvalAuthority: "operator" } }),
			);
			deepStrictEqual(capped.allowance, { git: "inspect", asks: "deny", approvalAuthority: "operator" });
			strictEqual(resolveWorkerPermit(input({ declared, readOnly: true })).allowance.git, "inspect");
			strictEqual(Object.isFrozen(narrowed.allowance), true);
			strictEqual(narrowed.digest === resolveWorkerPermit(input()).digest, false);
		});

		it("enforces class ceilings and fails closed for orchestration and unspecified internal workers", () => {
			throws(
				() => resolveWorkerPermit(input({ capabilityClass: "read-only", tools: [ToolNames.Read, ToolNames.Write] })),
				/read-only ceiling excludes write tool write/u,
			);
			throws(
				() => resolveWorkerPermit(input({ capabilityClass: "verification", tools: [ToolNames.Verify, ToolNames.Bash] })),
				/verification ceiling excludes bash/u,
			);
			throws(
				() =>
					resolveWorkerPermit(input({ capabilityClass: "artifact-write", tools: [ToolNames.Artifact, ToolNames.Edit] })),
				/artifact-write ceiling allows only the artifact write/u,
			);
			throws(() => resolveWorkerPermit(input({ capabilityClass: "orchestration" })), /orchestration agent/u);
			throws(() => resolveWorkerPermit(input({ capabilityClass: "internal", tools: [ToolNames.Read] })), /internal/u);
			strictEqual(
				resolveWorkerPermit(input({ capabilityClass: "internal", tools: [ToolNames.Read], hostHelper: true })).ceiling
					.capabilityClass,
				"internal",
			);
			// The delegation ceiling is delegatedTools ?? allowedTools, never an intersection of both.
			const delegated = resolveWorkerPermit(
				input({
					turnConstraints: { allowedTools: [ToolNames.Dispatch], delegatedTools: [ToolNames.Read, ToolNames.Write] },
				}),
			);
			deepStrictEqual(delegated.ceiling.tools, [ToolNames.Read, ToolNames.Write]);
		});
	});
});
