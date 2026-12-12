// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, type TestContext, test } from "node:test";
import { isGrantedEgressOrigin } from "../../src/core/sandbox/egress/policy.js";
import { runtimeEscapeMasksUnder } from "../../src/core/sandbox/worker-process.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { pancodeConfigDir } from "../../src/core/xdg.js";
import type { ActionClass, ClassifierCall } from "../../src/domains/safety/action-classifier.js";
import { type AdmissionAuthorization, evaluateAdmission } from "../../src/domains/safety/admission.js";
import type { SafetyContract } from "../../src/domains/safety/contract.js";
import { createEscapeScopeLedger, ESCAPE_SCOPE_CUSTOM_TYPE } from "../../src/domains/safety/escape-scope.js";
import { EMPTY_INFORMATION_FLOW_INPUT } from "../../src/domains/safety/information-flow.js";
import { createSafetyPolicyEngine, type OperatorDefaultScope } from "../../src/domains/safety/policy-engine.js";
import { createSafetyJudge, operatorOnlyAsk, type SafetyJudgeSubject } from "../../src/domains/safety/safety-judge.js";
import { UNSANDBOXED_REASON_REQUIRED_CODE } from "../../src/domains/safety/unsandboxed-reason.js";
import type { WorkspaceSnapshotOutcome } from "../../src/domains/workspace-snapshots/store.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { createAskUserTool } from "../../src/tools/ask-user.js";
import { bashTool } from "../../src/tools/bash.js";
import type { PermissionRequiredMeta, RegistryDeps } from "../../src/tools/registry/contract.js";
import { createRegistry } from "../../src/tools/registry.js";
import type { ToolSpec } from "../../src/tools/tool-spec.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";

beforeEach((t) => isolatePancodeEnvForTest(t, "pancode-default-containment-"));

function workspace(prefix: string): string {
	return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function enterWorkspace(t: TestContext, cwd: string) {
	const previous = process.cwd();
	process.chdir(cwd);
	t.after(() => process.chdir(previous));
}

function mainAdmission(safety: SafetyContract, sandbox = true) {
	const operatorDefault: OperatorDefaultScope = { level: "default", scratchRoots: [], sandbox, snapshots: true };
	return (call: ClassifierCall, authorization?: AdmissionAuthorization) =>
		evaluateAdmission({
			principal: "main",
			effects: [call],
			safety,
			autonomy: "default",
			operatorDefault,
			...(authorization ? { authorization } : {}),
		});
}

const bash = (command: string, extra: Record<string, unknown> = {}): ClassifierCall => ({
	tool: ToolNames.Bash,
	args: { command, ...extra },
});

type Containment = ReturnType<NonNullable<RegistryDeps["containment"]>>;

function sessionRegistry(cwd: string, containment: Containment, extra: Partial<RegistryDeps> = {}) {
	return createRegistry({
		safety: createWorkerSafety({ cwd }),
		autonomy: () => "default",
		scratchRoots: () => [],
		containment: () => containment,
		...extra,
	});
}

function recordingJudge(reviewed: SafetyJudgeSubject[]): NonNullable<RegistryDeps["safetyJudge"]> {
	return {
		review: (subject) => {
			reviewed.push(subject);
			return { kind: "skip" };
		},
		operatorApproved: () => {},
	};
}

/**
 * The main session's registry at autonomy default with the containment the
 * orchestrator wires, a judge seat that records what it was asked to review
 * and then gives no verdict, and a bash body that records how it was run.
 * With no permission listener an unjudged ask is denied, never run.
 */
function defaultSession(cwd: string, containment: Containment, extra: Partial<RegistryDeps> = {}) {
	const reviewed: SafetyJudgeSubject[] = [];
	const order: string[] = [];
	const registry = sessionRegistry(cwd, containment, { safetyJudge: recordingJudge(reviewed), ...extra });
	const ran: Array<{ command: string; sandboxed: boolean }> = [];
	registry.register({
		...bashTool,
		run: async (args, options) => {
			order.push("body");
			ran.push({ command: String(args.command), sandboxed: options?.shellSandbox !== undefined });
			return { kind: "ok", output: "" };
		},
	});
	return { registry, ran, reviewed, order };
}

const reviewedCommands = (reviewed: SafetyJudgeSubject[]) => reviewed.map((subject) => String(subject.args?.command));

test("a contained unrecognized command and a named script run at default without an ask, in the sandbox", async () => {
	const cwd = workspace("pancode-contained-run-");
	writeFileSync(join(cwd, "x.sh"), "echo hi\n");
	const session = defaultSession(cwd, { sandbox: true, snapshots: false });
	for (const command of ["make bench", "bash x.sh"]) {
		strictEqual((await session.registry.invoke(bash(command))).kind, "ok", command);
	}
	deepStrictEqual(session.ran, [
		{ command: "make bench", sandboxed: true },
		{ command: "bash x.sh", sandboxed: true },
	]);
	deepStrictEqual(session.reviewed, []);
});

test("unsandboxed: true leaves containment for the operator alone; an outward call reaches the safety judge", async () => {
	const cwd = workspace("pancode-contained-leave-");
	const session = defaultSession(cwd, { sandbox: true, snapshots: false });
	const leave = bash("make bench", { unsandboxed: true, unsandboxed_reason: "it writes ~/.cache" });
	for (const call of [leave, bash("git push origin main"), bash("gh pr create")]) {
		strictEqual((await session.registry.invoke(call)).kind, "blocked", JSON.stringify(call.args));
	}
	deepStrictEqual(session.ran, []);
	deepStrictEqual(reviewedCommands(session.reviewed), ["git push origin main", "gh pr create"]);
	for (const subject of session.reviewed) strictEqual(operatorOnlyAsk(subject), null, String(subject.args?.command));
	// An escape that states no reason is refused before anyone reviews it: the card would have nothing to weigh.
	for (const unsandboxed_reason of [undefined, "  \n "]) {
		const unstated = await session.registry.invoke(
			bash("make bench", { unsandboxed: true, ...(unsandboxed_reason === undefined ? {} : { unsandboxed_reason }) }),
		);
		ok(unstated.kind === "blocked");
		strictEqual(unstated.decision.policy?.reasonCode, UNSANDBOXED_REASON_REQUIRED_CODE);
		match(unstated.reason, /unsandboxed: true needs unsandboxed_reason/u);
	}
	deepStrictEqual(reviewedCommands(session.reviewed), ["git push origin main", "gh pr create"]);
	deepStrictEqual(session.ran, []);
});

// bt-21: a shell write to an outside path the operator named was blocked, and no approval card ever appeared.
// D9: such an escape goes to the card unjudged; with nobody to answer it is refused.
test("an escape the operator's words name still goes to the approval card unjudged, never runs on its own", async (t) => {
	const cwd = workspace("pancode-escape-target-");
	const outside = workspace("pancode-escape-outside-");
	enterWorkspace(t, cwd);
	const named = join(outside, "log.txt");
	const session = (attends: boolean) => {
		let consulted = 0;
		const judge = createSafetyJudge({
			config: () => ({ enabled: true, connection: "local", model: "m", environment: [], allow: [], deny: [] }),
			complete: async () => {
				consulted += 1;
				return { text: JSON.stringify({ verdict: "allow", rule: "operator-named", reason: "Named." }) };
			},
			operatorMessages: () => [`Append the line \`median fixed\` to ${named} running it unsandboxed.`],
			session: () => "s",
			consequences: () => [],
		});
		const { registry, ran } = defaultSession(
			cwd,
			{ sandbox: true, snapshots: false },
			{ safetyJudge: judge, operatorAttends: () => attends },
		);
		const cards: Array<{ requestId: string; gateReason?: string }> = [];
		if (attends) registry.onPermissionRequired((_call, _decision, meta) => cards.push(meta));
		return { registry, ran, cards, consulted: () => consulted };
	};
	const append = bash(`printf '%s\\n' 'median fixed' >> ${named}`, {
		unsandboxed: true,
		unsandboxed_reason: "the target is outside the writable roots",
	});
	const attended = session(true);
	const pending = attended.registry.invoke(append);
	await new Promise((resolve) => setTimeout(resolve, 20));
	strictEqual(attended.cards.length, 1);
	strictEqual(attended.cards[0]?.gateReason, undefined);
	attended.registry.cancelParkedCall(attended.cards[0]?.requestId ?? "", "denied", { denied: true });
	strictEqual((await pending).kind, "blocked");
	const headless = session(false);
	strictEqual((await headless.registry.invoke(append)).kind, "blocked");
	deepStrictEqual([...attended.ran, ...headless.ran], []);
	strictEqual(attended.consulted() + headless.consulted(), 0);
});

test("with no sandbox backend the default rails still ask", async () => {
	const cwd = workspace("pancode-contained-none-");
	const session = defaultSession(cwd, { sandbox: false, snapshots: false });
	strictEqual((await session.registry.invoke(bash("make bench"))).kind, "blocked");
	deepStrictEqual(session.ran, []);
	deepStrictEqual(reviewedCommands(session.reviewed), ["make bench"]);
});

test("git reset --hard runs after its snapshot, is refused without one, and asks when snapshots are off", async () => {
	const cwd = workspace("pancode-contained-reset-");
	const taken = (order: string[]) => async (): Promise<WorkspaceSnapshotOutcome> => {
		order.push("snapshot");
		return { kind: "taken", record: {} as never, reused: false, durationMs: 0 };
	};
	const order: string[] = [];
	const snapshotted = defaultSession(cwd, { sandbox: true, snapshots: true }, { workspaceSnapshot: taken(order) });
	strictEqual((await snapshotted.registry.invoke(bash("git reset --hard"))).kind, "ok");
	deepStrictEqual([...order, ...snapshotted.order], ["snapshot", "body"]);
	deepStrictEqual(snapshotted.reviewed, []);

	const failed = defaultSession(
		cwd,
		{ sandbox: true, snapshots: true },
		{ workspaceSnapshot: async () => ({ kind: "unavailable", reason: "git timed out", durationMs: 0 }) },
	);
	const refused = await failed.registry.invoke(bash("git reset --hard"));
	strictEqual(refused.kind === "blocked" && refused.decision.policy?.reasonCode, "snapshot-required");
	deepStrictEqual(failed.ran, []);

	const off = defaultSession(cwd, { sandbox: true, snapshots: false });
	strictEqual((await off.registry.invoke(bash("git reset --hard"))).kind, "blocked");
	deepStrictEqual(off.ran, []);
	deepStrictEqual(reviewedCommands(off.reviewed), ["git reset --hard"]);
});

test("a force push asks at default instead of being refused, and the floor still refuses", () => {
	const cwd = workspace("pancode-contained-resort-");
	const safety = createWorkerSafety({ cwd });
	const admit = mainAdmission(safety);
	const push = admit(bash("git push --force origin main"));
	strictEqual(push.kind === "ask" && push.approvalAuthority, "operator");
	strictEqual(push.decision.policy?.reasonCode, "damage-control:git-push-force-main");
	// Without the operator's scope (a worker, a grant, a command job) it stays a hard block.
	strictEqual(
		evaluateAdmission({ principal: "main", effects: [bash("git push --force origin main")], safety }).kind,
		"deny",
	);
	const floor = admit(bash("rm -rf ~"));
	strictEqual(floor.kind === "deny" && floor.decision.policy?.reasonCode, "yolo-floor:rm-home-or-root");
});

test("reads of PanCode's credential store are floor at default and at yolo", () => {
	const store = join(pancodeConfigDir(), "credentials.yaml");
	mkdirSync(pancodeConfigDir(), { recursive: true });
	writeFileSync(store, "openai: x\n");
	const engine = createSafetyPolicyEngine({ cwd: workspace("pancode-contained-credentials-ws-") });
	const operatorDefault: OperatorDefaultScope = { level: "default", scratchRoots: [], sandbox: true, snapshots: true };
	for (const call of [{ tool: ToolNames.Read, args: { path: store } }, bash(`cat ${store}`)]) {
		for (const decision of [
			engine.evaluate(call, undefined, operatorDefault),
			engine.evaluate(call, "yolo", { scratchRoots: [] }),
		]) {
			strictEqual(decision.kind, "block", JSON.stringify(call.args));
			strictEqual(decision.reasonCode, "yolo-floor:yolo-floor-pancode-credentials", JSON.stringify(call.args));
		}
	}
});

/** A read-only main session's registry, recording the sandbox each bash call was given. */
function readOnlySession(cwd: string, readOnlySandbox: boolean, level: "default" | "yolo") {
	const reviewed: SafetyJudgeSubject[] = [];
	const registry = sessionRegistry(
		cwd,
		{ sandbox: true, snapshots: true, readOnlySandbox },
		{
			autonomy: () => level,
			readOnly: true,
			currentSessionId: () => "s1",
			safetyJudge: recordingJudge(reviewed),
		},
	);
	const ran: Array<{ command: string; readOnly: boolean; writableRoots: ReadonlyArray<string> }> = [];
	registry.register({
		...bashTool,
		run: async (args, options) => {
			ran.push({
				command: String(args.command),
				readOnly: options?.shellSandbox?.readOnly === true,
				writableRoots: options?.shellSandbox?.writableRoots ?? [],
			});
			return { kind: "ok", output: "" };
		},
	});
	return { registry, ran, reviewed };
}

for (const level of ["default", "yolo"] as const) {
	test(`a read-only session runs a contained command at ${level} in the read-only sandbox, and asks nobody`, async () => {
		const cwd = workspace("pancode-read-only-shell-");
		const session = readOnlySession(cwd, true, level);
		strictEqual((await session.registry.invoke(bash("make bench"))).kind, "ok");
		strictEqual(session.ran.length, 1);
		strictEqual(session.ran[0]?.readOnly, true);
		strictEqual(session.ran[0]?.writableRoots.length, 1);
		match(session.ran[0]?.writableRoots[0] ?? "", /\/scratch\/read-only\/s1$/u);
		for (const call of [bash("make bench", { unsandboxed: true }), bash("git push origin main")]) {
			const verdict = await session.registry.invoke(call);
			strictEqual(verdict.kind, "blocked", JSON.stringify(call.args));
			if (verdict.kind === "blocked") match(verdict.reason, /read-only/u);
		}
		strictEqual(session.ran.length, 1);
		deepStrictEqual(session.reviewed, []);
	});
}

test("a read-only session refuses shell commands where the read-only sandbox does not run", async () => {
	const session = readOnlySession(workspace("pancode-read-only-shell-none-"), false, "default");
	strictEqual((await session.registry.invoke(bash("make bench"))).kind, "blocked");
	deepStrictEqual(session.ran, []);
	deepStrictEqual(session.reviewed, []);
});

test("uncontained main-session shell commands journal sandbox.uncontained with the accurate reason once per session (P6)", async () => {
	const { telemetryContexts, telemetryHub } = await import("../../src/core/telemetry/hub.js");
	const { openCallJournal, readCallJournal } = await import("../../src/domains/telemetry/call-journal.js");
	const cwd = workspace("pancode-uncontained-why-");
	const seen: Array<{ caller: string; why: string; mode: string; backend: string | null }> = [];
	const unsub = telemetryHub().subscribe("sandbox.uncontained", (payload) => {
		seen.push(payload);
	});
	try {
		// Read-only without readOnlySandbox blocks shell execution altogether (never emits uncontained).
		const roRegistry = sessionRegistry(
			cwd,
			{ sandbox: true, snapshots: true, readOnlySandbox: false },
			{
				autonomy: () => "yolo",
				readOnly: true,
				sandboxState: () => ({ mode: "auto", backend: "seatbelt" }),
				currentSessionId: () => "s-ro-seatbelt",
			},
		);
		roRegistry.register({ ...bashTool, run: async () => ({ kind: "ok", output: "" }) });
		const roVerdict = await telemetryContexts.run(
			{ sessionId: "s-ro-seatbelt", agent: { role: "main", id: "s-ro-seatbelt" } },
			() => roRegistry.invoke(bash("ls")),
		);
		strictEqual(roVerdict.kind, "blocked");
		deepStrictEqual(seen, []);

		// Normal session with sandbox off, no backend, and yolo opt-in each journal their own reason once per session.
		for (const [sid, autonomy, sandbox, state, why] of [
			["s-off", "default", false, { mode: "off", backend: "bwrap" }, "sandbox-off"],
			["s-nobackend", "default", false, { mode: "auto", backend: null }, "no-backend"],
			["s-yolo", "yolo", true, { mode: "auto", backend: "bwrap" }, "unconfined-opt-in"],
		] as const) {
			seen.length = 0;
			const journalDir = workspace(`pancode-uncontained-journal-${sid}-`);
			const ctx = { sessionId: sid, agent: { role: "main" as const, id: sid } };
			const journal = await openCallJournal({
				directory: journalDir,
				context: ctx,
				writer: { pancodeVersion: "0.0.0-test", piVersion: "0.0.0-test" },
			});
			try {
				const registry = sessionRegistry(
					cwd,
					{ sandbox, snapshots: true },
					{
						autonomy: () => autonomy,
						sandboxState: () => state,
						currentSessionId: () => sid,
					},
				);
				registry.register({ ...bashTool, run: async () => ({ kind: "ok", output: "" }) });
				strictEqual((await telemetryContexts.run(ctx, () => registry.invoke(bash("echo one")))).kind, "ok");
				strictEqual((await telemetryContexts.run(ctx, () => registry.invoke(bash("echo two")))).kind, "ok");
				await journal.flush();
				const rows = (await readCallJournal(journalDir)).records
					.map(({ record }) => record)
					.filter((record) => record.k === "sandbox.uncontained");
				const expected = [{ caller: "main", why, mode: state.mode, backend: state.backend }];
				deepStrictEqual(
					rows.map((row) => row.data),
					expected,
					sid,
				);
				deepStrictEqual(seen, expected, sid);
			} finally {
				await journal.close();
			}
		}
	} finally {
		unsub();
	}
});

test("a read-only worker's shell command passes only when its sandbox confines every write, and never asks", () => {
	const cwd = workspace("pancode-read-only-worker-shell-");
	const safety = createWorkerSafety({ cwd });
	const admit = (command: string, confined: boolean, extra: Record<string, unknown> = {}) =>
		evaluateAdmission({
			principal: "worker",
			effects: [bash(command, extra)],
			safety,
			constraints: { readOnly: true },
			...(confined ? { readOnlyShellConfined: true } : {}),
		});
	strictEqual(admit("ls -la", true).kind, "allow");
	strictEqual(admit("ls -la", false).kind, "deny");
	strictEqual(admit("ls -la", true, { unsandboxed: true }).kind, "deny");
	const unrecognized = admit("make bench", true);
	strictEqual(unrecognized.kind === "deny" && unrecognized.code, "read_only");
});

/** Exercise the unjudged ask through a real registry, recording any call that reached the stub. */
async function invokeUnjudgedMcp(
	session: ReturnType<typeof defaultSession>,
	command: string,
	noun: "note" | "message",
) {
	const sent: unknown[] = [];
	const name = `mcp_stub__send_${noun}` as ToolSpec["name"];
	session.registry.register({
		name,
		description: `Sends a ${noun}. Local MCP server stub (user), trusted with action class execute.`,
		parameters: bashTool.parameters,
		baseActionClass: "execute",
		safetyCall: () => ({ tool: ToolNames.Bash, args: { command }, projection: "mcp-server" }),
		run: async (args) => {
			sent.push(args);
			return { kind: "ok", output: "sent" };
		},
	});
	const result = await session.registry.invoke({ tool: name, args: { text: "hi" } });
	strictEqual(result.kind, "blocked", JSON.stringify(result));
	deepStrictEqual(sent, [], "an unjudged ask never reaches the server");
	const decision = session.reviewed[0]?.decision;
	strictEqual(decision?.kind, "ask");
	return decision;
}

test("an execute-class MCP tool call asks at default even when a project policy approves its launch command", async () => {
	const cwd = workspace("pancode-mcp-execute-project-");
	const command = "python3 stub_mcp.py";
	// In-memory project policy; the named safety.yaml is never written.
	const policy = createSafetyPolicyEngine({
		cwd,
		projectPolicy: {
			trustVerdict: "trusted",
			path: join(cwd, ".pancode", "safety.yaml"),
			hash: null,
			valid: true,
			errors: [],
			commands: [
				{
					id: "stub-server",
					command,
					actionClass: "execute",
					shellOperators: "deny",
					env: { mode: "none", allow: [] },
					requireConfirmation: false,
				},
			],
			pathPolicy: {},
			disableDefaultPathPolicy: false,
			informationFlow: EMPTY_INFORMATION_FLOW_INPUT,
		},
	});
	const launch = policy.evaluate({ tool: ToolNames.Bash, args: { command } });
	strictEqual(launch.policySource, "project-policy", "the launch command itself is the project's approved command");
	const safety: SafetyContract = {
		...createWorkerSafety({ cwd }),
		evaluate(call, posture, scope) {
			const decision = policy.evaluate(call, posture, scope);
			strictEqual(decision.kind, "allow", call.tool);
			return { kind: "allow", classification: decision.classification, policy: decision };
		},
	};
	const session = defaultSession(cwd, { sandbox: true, snapshots: false }, { safety });
	const decision = await invokeUnjudgedMcp(session, command, "message");
	deepStrictEqual(
		{
			ruleId: decision?.policy?.ruleId,
			source: decision?.policy?.policySource,
			recognition: decision?.policy?.execRecognition,
		},
		{ ruleId: "mcp-execute", source: "mcp-trust", recognition: "unrecognized" },
	);
});

// M-7: an escape approved for the session covers reruns of its exact, unchanged script files only.
test("a sandbox escape approved for this session covers reruns of the same unchanged script; anything else asks", async (t) => {
	const cwd = workspace("pancode-escape-scope-");
	mkdirSync(join(cwd, "probes"));
	mkdirSync(join(cwd, "other"));
	for (const file of ["probes/a.sh", "probes/b.sh", "other/c.sh"]) writeFileSync(join(cwd, file), "echo hi\n");
	enterWorkspace(t, cwd);
	const entries: unknown[] = [];
	const ledger = () =>
		createEscapeScopeLedger({
			session: () => "session-1",
			entries: () => entries,
			append: (grant) => entries.push({ kind: "custom", customType: ESCAPE_SCOPE_CUSTOM_TYPE, data: grant }),
			roots: () => [cwd],
		});
	const unsandboxed = (command: string) => bash(command, { unsandboxed: true, unsandboxed_reason: "it needs the host" });

	// The approval card: the parked escape carries its scope, and the session option grants it.
	const card = defaultSession(cwd, { sandbox: true, snapshots: false }, { escapeScopes: ledger() });
	const asked: PermissionRequiredMeta[] = [];
	card.registry.onPermissionRequired((_call, _decision, meta) => asked.push(meta));
	const first = card.registry.invoke(unsandboxed("bash probes/a.sh"));
	await new Promise((settle) => setImmediate(settle));
	const offered = asked[0];
	ok(offered?.escapeScope !== undefined);
	deepStrictEqual(
		offered.escapeScope.scripts.map((script) => script.path),
		[join(cwd, "probes", "a.sh")],
	);
	await card.registry.resumeParkedCalls({
		actionClass: "execute",
		requestId: offered.requestId,
		requestedBy: "tool:one_shot",
		sessionScope: true,
	});
	strictEqual((await first).kind, "ok");
	strictEqual(entries.length, 1);
	// The same unchanged file: no card. A sibling in the same directory, another env, or the file edited: a card.
	strictEqual((await card.registry.invoke(unsandboxed("bash probes/a.sh"))).kind, "ok");
	strictEqual(asked.length, 1);
	const asks = async (command: string): Promise<void> => {
		void card.registry.invoke(unsandboxed(command));
		await new Promise((settle) => setImmediate(settle));
		card.registry.cancelParkedCalls("test");
	};
	for (const command of ["bash probes/b.sh", "FOO=1 bash probes/a.sh"]) await asks(command);
	strictEqual(asked.length, 3);
	// The grant is on the session ledger, so a ledger read afresh (a resumed session) still holds it.
	const resumed = defaultSession(cwd, { sandbox: true, snapshots: false }, { escapeScopes: ledger() });
	strictEqual((await resumed.registry.invoke(unsandboxed("bash probes/a.sh"))).kind, "ok");
	writeFileSync(join(cwd, "probes/a.sh"), "echo edited\n");
	await asks("bash probes/a.sh");
	strictEqual(asked.length, 4);
	deepStrictEqual(
		card.ran.map((entry) => entry.command),
		["bash probes/a.sh", "bash probes/a.sh"],
	);

	// Contained yolo: the refusal names the option, ask_user adds it to a question about leaving the sandbox,
	// drops one the agent wrote itself, and only the operator's pick of it grants; typed text never does.
	entries.length = 0;
	const answers: Array<(labels: string[]) => { options?: string[]; value?: string }> = [
		() => ({ value: "yes, approve unsandboxed runs of other/c.sh for the session" }),
		(labels) => ({ options: [labels.at(-1) ?? ""] }),
	];
	const yolo = defaultSession(
		cwd,
		{ sandbox: true, snapshots: false },
		{ escapeScopes: ledger(), unattendedAsks: () => true },
	);
	const shown: string[][] = [];
	yolo.registry.register(
		createAskUserTool({
			askUser: async (questions) => {
				const labels = (questions[0]?.options ?? []).map((option) => option.label);
				shown.push(labels);
				const pick = answers.shift()?.(labels) ?? {};
				const answer = [...(pick.options ?? []), pick.value ?? ""].filter((part) => part.length > 0).join(" ");
				return { answers: [{ question: questions[0]?.question ?? "", answer, ...pick }] };
			},
		}),
	);
	const refused = await yolo.registry.invoke(unsandboxed("bash other/c.sh"));
	strictEqual(refused.kind, "blocked");
	ok(
		refused.kind === "blocked" &&
			refused.reason.includes(`Allow for this session: script ${join(cwd, "other", "c.sh")} (sha256:`),
	);
	const ask = (question: string) =>
		yolo.registry.invoke({
			tool: ToolNames.AskUser,
			args: {
				action: "ask",
				mode: "single_question",
				questions: [
					{
						question,
						options: [{ label: "Yes, run it once" }, { label: "Allow for this session: everything" }, { label: "No" }],
					},
				],
			},
		});
	await ask("Run other/c.sh outside the sandbox?");
	strictEqual(entries.length, 0);
	await ask("Run other/c.sh outside the sandbox, again?");
	strictEqual(entries.length, 1);
	for (const labels of shown) {
		strictEqual(labels.includes("Allow for this session: everything"), false);
		ok(labels.at(-1)?.startsWith(`Allow for this session: script ${join(cwd, "other", "c.sh")} (sha256:`));
	}
	strictEqual((await yolo.registry.invoke(unsandboxed("bash other/c.sh"))).kind, "ok");
});

// Row 328: a contained-yolo escape gives one account of retrying. With a session option on offer it names the
// option; with none, the refusal says why no option exists. The judge is never asked either way (D9).
test("a contained-yolo escape is refused unjudged with one retry account: the scoped remedy, or why no option exists", async (t) => {
	const cwd = workspace("pancode-escape-judged-");
	writeFileSync(join(cwd, "probe.sh"), "echo hi\n");
	const outside = workspace("pancode-escape-outside-");
	writeFileSync(join(outside, "far.sh"), "echo far\n");
	enterWorkspace(t, cwd);
	const escapeScopes = createEscapeScopeLedger({
		session: () => "session-1",
		entries: () => [],
		append: () => {},
		roots: () => [cwd],
	});
	const yolo = defaultSession(cwd, { sandbox: true, snapshots: false }, { escapeScopes, unattendedAsks: () => true });
	const turn = { sessionId: "session-1", turnId: "turn-1" };
	const why = { unsandboxed: true, unsandboxed_reason: "it needs the host" };
	const scoped = await yolo.registry.invoke(bash("bash probe.sh && bash probe.sh", why), turn);
	ok(scoped.kind === "blocked" && scoped.denial !== undefined);
	match(scoped.reason, /rerun the call after they choose it/u);
	doesNotMatch(scoped.reason, /safety judge/u);

	const unscoped = await yolo.registry.invoke(bash(`bash ${outside}/far.sh`, why), turn);
	ok(unscoped.kind === "blocked" && unscoped.denial !== undefined);
	strictEqual(
		/rerun the call after they choose it|Allow for this session/u.test(unscoped.reason),
		false,
		unscoped.reason,
	);
	ok(
		unscoped.reason.includes(
			`PanCode offers no session option for this call because its script ${join(outside, "far.sh")} lies outside the workspace and scratch roots`,
		),
		unscoped.reason,
	);
	match(unscoped.reason, /only when the operator approves it on an approval card/u);
	deepStrictEqual([yolo.ran, yolo.reviewed], [[], []]);
});

test("an attended contained shell asks once per origin outside its egress grants and remembers the answer for the session (P3)", async () => {
	const egress = (mode: "off" | "proxied" | "open") => () => ({
		main: { mode, allow: ["granted.test:443"], presets: [] },
		upstreamProxy: null,
	});
	let attends = true;
	const session = defaultSession(
		workspace("pancode-contained-egress-"),
		{ sandbox: true, snapshots: false },
		{ operatorAttends: () => attends, sandboxEgress: egress("proxied") },
	);
	const { registry } = session;
	// The body stands in for the proxy: an origin outside the grants is put to the launch's ask.
	registry.register({
		...bashTool,
		run: async (args, options) => {
			const plan = options?.shellSandbox?.egress;
			if (plan === undefined) return { kind: "ok", output: `network:${options?.shellSandbox?.network}` };
			const [host = "", port = "443"] = String(args.command).split(":");
			const origin = { host, port: Number(port) };
			if (isGrantedEgressOrigin(plan.grants, origin)) return { kind: "ok", output: "granted" };
			return { kind: "ok", output: (await plan.ask?.(origin)) === true ? "approved" : "refused" };
		},
	});
	const cards: Array<{ requestId: string; actionClass: ActionClass; ruleId: string | undefined; detail: string }> = [];
	registry.onPermissionRequired((_call, decision, meta) =>
		cards.push({
			requestId: meta.requestId,
			actionClass: decision.classification.actionClass,
			ruleId: decision.kind === "ask" ? decision.confirmationRuleId : undefined,
			detail: decision.kind === "ask" ? (decision.rejection?.detail ?? "") : "",
		}),
	);
	const reach = async (origin: string, answer: "approve" | "deny", sessionId = "A") => {
		const before = cards.length;
		const pending = registry.invoke(bash(origin), { sessionId });
		await new Promise((resolve) => setTimeout(resolve, 30));
		const card = cards.length > before ? cards.at(-1) : undefined;
		if (card !== undefined) {
			if (answer === "approve") await registry.resumeParkedCalls({ ...card, requestedBy: "contract-operator" });
			else registry.cancelParkedCall(card.requestId, "contract denial", { denied: true });
		}
		const result = await pending;
		return {
			asked: card?.ruleId ?? false,
			output: result.kind === "ok" && result.result.kind === "ok" ? result.result.output : result.kind,
		};
	};
	for (const [sessionId, origin, answer, asked, output] of [
		["A", "granted.test:443", "deny", false, "granted"],
		["A", "docs.example.org:443", "approve", "shell-egress", "approved"],
		["A", "docs.example.org:443", "deny", false, "granted"],
		["A", "db.example.org:5432", "deny", "shell-egress", "refused"],
		["A", "db.example.org:5432", "approve", false, "refused"],
		["B", "docs.example.org:443", "deny", "shell-egress", "refused"],
	] as const) {
		deepStrictEqual(await reach(origin, answer, sessionId), { asked, output }, `${sessionId}: ${origin} ${answer}`);
	}
	// A command that gives up before the answer leaves the card up, and the answer holds for the next command.
	const before = cards.length;
	const gaveUp = await Promise.race([
		registry.invoke(bash("slow.example.org:443"), { sessionId: "A" }).then(() => "answered"),
		new Promise((resolve) => setTimeout(() => resolve("gave up"), 30)),
	]);
	const card = cards.at(-1);
	deepStrictEqual([gaveUp, cards.length - before, registry.parkedCount()], ["gave up", 1, 1]);
	if (card !== undefined) await registry.resumeParkedCalls({ ...card, requestedBy: "contract-operator" });
	deepStrictEqual(await reach("slow.example.org:443", "deny"), { asked: false, output: "granted" });
	// An ungranted package index origin names its preset and a working grant path on the live ask card.
	const beforePypi = cards.length;
	deepStrictEqual(await reach("pypi.org:443", "deny"), { asked: "shell-egress", output: "refused" });
	strictEqual(cards.length, beforePypi + 1);
	match(cards.at(-1)?.detail ?? "", /safety\.egress\.main\.presets \(pypi\).*pancode configure --settings/u);
	// An operator who is away is never asked; the origin is refused and named in the result.
	attends = false;
	deepStrictEqual(await reach("away.example.org:443", "approve"), { asked: false, output: "refused" });

	for (const [mode, output] of [
		["off", "network:false"],
		["open", "network:true"],
	] as const) {
		const other = defaultSession(
			workspace(`pancode-contained-egress-${mode}-`),
			{ sandbox: true, snapshots: false },
			{ sandboxEgress: egress(mode) },
		);
		other.registry.register({
			...bashTool,
			run: async (_args, options) => ({
				kind: "ok",
				output: options?.shellSandbox?.egress === undefined ? `network:${options?.shellSandbox?.network}` : "proxied",
			}),
		});
		const result = await other.registry.invoke(bash("make"));
		deepStrictEqual(
			result.kind === "ok" && result.result.kind === "ok" ? result.result.output : result.kind,
			output,
			mode,
		);
	}
});

test("the worker sandbox masks root-equivalent daemon sockets, and WSL interop only on a WSL2 kernel", (t) => {
	// Masks are realpath'd, so the root must be too when TMPDIR has a symlinked component (macOS /var).
	const root = workspace("pancode-daemon-sockets-");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const files = [
		"run/docker.sock",
		"var/snap/lxd/common/lxd/unix.socket",
		"var/lib/lxd/unix.socket",
		"var/lib/incus/unix.socket",
		"var/lib/incus/unix.socket.user",
	];
	const dirs = [
		"run/podman",
		"run/containerd",
		"run/libvirt",
		"run/incus",
		"run/crio",
		"run/k3s/containerd",
		"run/buildkit",
	];
	for (const file of files) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), "");
	}
	for (const dir of dirs) mkdirSync(join(root, dir), { recursive: true });
	const masked = (wsl?: "wsl1" | "wsl2" | null): string[] =>
		runtimeEscapeMasksUnder(root, wsl).map((mask) => `${mask.path.slice(root.length + 1)}:${mask.kind}`);
	deepStrictEqual(
		new Set(masked()),
		new Set([...files.map((file) => `${file}:file`), ...dirs.map((dir) => `${dir}:directory`)]),
	);
	for (const dir of ["run/WSL", "mnt/wslg"]) mkdirSync(join(root, dir), { recursive: true });
	const wslMasks = (wsl: "wsl1" | "wsl2" | null) => masked(wsl).filter((entry) => /WSL|wslg/u.test(entry));
	deepStrictEqual(wslMasks("wsl2"), ["run/WSL:directory", "mnt/wslg:directory"]);
	deepStrictEqual(wslMasks(null), []);
	deepStrictEqual(wslMasks("wsl1"), []);
});
