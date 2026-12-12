// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { resolvePackageRoot } from "../../src/core/package-root.js";
import { resolvePancodeDirs } from "../../src/core/xdg.js";
import { parseFrontmatter } from "../../src/domains/agents/frontmatter.js";
import type { CompileInputs, WorkerPromptInputs } from "../../src/domains/prompts/compiler.js";
import {
	compile,
	compileWorker,
	PROMPT_BUDGET_CHARS,
	workerSafetyOneLiner,
} from "../../src/domains/prompts/compiler.js";
import type { SessionEntry } from "../../src/domains/session/entries.js";
import type { FragmentTable } from "../../src/lib/fragments/fragment-loader.js";
import { loadFragments } from "../../src/lib/fragments/fragment-loader.js";
import type { MainPromptCacheIdentityInput } from "../../src/session-control/prompt-cache-identity.js";
import { mainPromptCacheIdentity } from "../../src/session-control/prompt-cache-identity.js";
import { buildReplayAgentMessagesFromTurns } from "../../src/session-control/session-replay-messages.js";

describe("prompt cache correctness", () => {
	function identityInput(): MainPromptCacheIdentityInput {
		return {
			connectionId: "local",
			runtimeId: "llama.cpp",
			wireModelId: "stable-model",
			autonomy: "default",
			sessionId: "session-1",
			cwd: "/workspace",
			workingContextPaths: ["src/b.ts", "src/a.ts"],
			contextWindowSource: "loaded",
			promptInputEpoch: "1:1",
			sessionInputs: {
				provider: "local",
				model: "stable-model",
				contextWindow: 32_768,
				providerSupportsTools: true,
				thinkingGuidance: "Use the runtime envelope.",
				toolNames: ["read"],
				coordinatorCapabilities: ["read"],
				memorySection: "# Memory\n\n- stable",
			},
			attachedToolSchemas: [
				{
					name: "read",
					description: "Read one file.",
					parameters: { type: "object", properties: { path: { type: "string" } } },
				},
			],
		};
	}

	describe("main compiled-prompt cache identity", () => {
		it("is deterministic and changes for every live byte-affecting input class", () => {
			const base = identityInput();
			const baseSchema = base.attachedToolSchemas[0];
			if (!baseSchema) throw new Error("test fixture requires one attached tool schema");
			const baseKey = mainPromptCacheIdentity(base);
			strictEqual(
				baseKey,
				mainPromptCacheIdentity({ ...identityInput(), workingContextPaths: ["src/a.ts", "src/b.ts"] }),
				"working-context set order must not churn the cache",
			);

			const variants: Array<[string, MainPromptCacheIdentityInput]> = [
				[
					"turn constraints",
					{
						...identityInput(),
						sessionInputs: { ...identityInput().sessionInputs, turnConstraints: { mode: "answer", allowedTools: [] } },
					},
				],
				[
					"ready skill inventory",
					{ ...identityInput(), sessionInputs: { ...identityInput().sessionInputs, readySkillCount: 0 } },
				],
				["prompt input epoch", { ...identityInput(), promptInputEpoch: "2:1" }],
				["connection", { ...identityInput(), connectionId: "remote" }],
				["runtime", { ...identityInput(), runtimeId: "ollama" }],
				["wire model", { ...identityInput(), wireModelId: "changed-model" }],
				["autonomy", { ...identityInput(), autonomy: "yolo" }],
				["session", { ...identityInput(), sessionId: "session-2" }],
				["cwd", { ...identityInput(), cwd: "/other-workspace" }],
				["working-context membership", { ...identityInput(), workingContextPaths: ["src/a.ts"] }],
				[
					"context window",
					{ ...identityInput(), sessionInputs: { ...identityInput().sessionInputs, contextWindow: 16_384 } },
				],
				["context source", { ...identityInput(), contextWindowSource: "probe" }],
				[
					"tool support",
					{ ...identityInput(), sessionInputs: { ...identityInput().sessionInputs, providerSupportsTools: false } },
				],
				[
					"thinking guidance",
					{ ...identityInput(), sessionInputs: { ...identityInput().sessionInputs, thinkingGuidance: "Changed." } },
				],
				[
					"tool names",
					{ ...identityInput(), sessionInputs: { ...identityInput().sessionInputs, toolNames: ["read", "grep"] } },
				],
				[
					"memory",
					{
						...identityInput(),
						sessionInputs: { ...identityInput().sessionInputs, memorySection: "# Memory\n\n- changed" },
					},
				],
				[
					"schema name",
					{
						...identityInput(),
						attachedToolSchemas: [{ ...baseSchema, name: "read_file" }],
					},
				],
				[
					"schema description",
					{
						...identityInput(),
						attachedToolSchemas: [{ ...baseSchema, description: "Changed." }],
					},
				],
				[
					"schema parameters",
					{
						...identityInput(),
						attachedToolSchemas: [{ ...baseSchema, parameters: { type: "object", properties: {} } }],
					},
				],
				[
					"nested schema property order",
					{
						...identityInput(),
						attachedToolSchemas: [
							{
								...baseSchema,
								parameters: {
									type: "object",
									properties: { offset: { type: "number" }, path: { type: "string" } },
								},
							},
						],
					},
				],
				[
					"schema required order",
					{
						...identityInput(),
						attachedToolSchemas: [
							{
								...baseSchema,
								parameters: {
									type: "object",
									properties: { path: { type: "string" }, offset: { type: "number" } },
									required: ["offset", "path"],
								},
							},
						],
					},
				],
			];
			for (const [label, variant] of variants) {
				notStrictEqual(mainPromptCacheIdentity(variant), baseKey, `${label} must invalidate reuse`);
			}
		});
	});

	function ledgerEntry(seq: number, role: string, payload: unknown): SessionEntry {
		return {
			kind: "message",
			role,
			turnId: `t${seq}`,
			parentTurnId: seq === 0 ? null : `t${seq - 1}`,
			timestamp: `2026-09-02T00:00:${String(seq).padStart(2, "0")}.000Z`,
			payload,
		} as SessionEntry;
	}

	function toolCall(id: string, path: string): unknown {
		return { type: "toolCall", id, name: "read", arguments: { path } };
	}

	function toolResult(id: string, text: string): unknown {
		return { role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text }], isError: false };
	}

	function toolCallIds(messages: ReadonlyArray<unknown>): string[] {
		return messages.flatMap((message) => {
			const record = message as { role?: string; toolCallId?: string };
			return record.role === "toolResult" && typeof record.toolCallId === "string" ? [record.toolCallId] : [];
		});
	}

	describe("session replay prefix stability", () => {
		it("replays a parallel batch's tool results in call order, not ledger completion order", () => {
			// The ledger appends a result when its tool finishes; the live loop sent
			// the batch in the assistant's call order. A resume that followed the
			// ledger swapped two messages and the provider prefix cache missed from
			// there for the rest of the session.
			const entries: SessionEntry[] = [
				ledgerEntry(0, "user", { role: "user", content: [{ type: "text", text: "read both" }] }),
				ledgerEntry(1, "assistant", {
					role: "assistant",
					content: [toolCall("call-a", "a.ts"), toolCall("call-b", "b.ts"), toolCall("call-c", "c.ts")],
					stopReason: "toolUse",
				}),
				ledgerEntry(2, "tool_result", toolResult("call-c", "c body")),
				ledgerEntry(3, "tool_result", toolResult("call-a", "a body")),
				ledgerEntry(4, "tool_result", toolResult("call-b", "b body")),
				ledgerEntry(5, "assistant", { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }),
			];
			const messages = buildReplayAgentMessagesFromTurns(entries);
			deepStrictEqual(
				messages.map((message) => message.role),
				["user", "assistant", "toolResult", "toolResult", "toolResult", "assistant"],
			);
			deepStrictEqual(toolCallIds(messages), ["call-a", "call-b", "call-c"]);
			// Finding 5: a result the batch never issued has no provider call to pair
			// with. Drop it while preserving each batch's known result order.
			const orphaned: SessionEntry[] = [
				entries[0] as SessionEntry,
				entries[1] as SessionEntry,
				ledgerEntry(2, "tool_result", toolResult("call-x", "stray")),
				ledgerEntry(3, "tool_result", toolResult("call-b", "b body")),
				ledgerEntry(4, "tool_result", toolResult("call-a", "a body")),
				ledgerEntry(5, "tool_result", toolResult("call-c", "c body")),
				ledgerEntry(6, "user", { role: "user", content: [{ type: "text", text: "next" }] }),
				ledgerEntry(7, "assistant", { role: "assistant", content: [toolCall("call-d", "d.ts")], stopReason: "toolUse" }),
				ledgerEntry(8, "tool_result", toolResult("call-d", "d body")),
			];
			deepStrictEqual(toolCallIds(buildReplayAgentMessagesFromTurns(orphaned)), ["call-a", "call-b", "call-c", "call-d"]);
		});
	});
});

describe("prompt tier inputs", () => {
	/**
	 * Compile inputs captured off live sessions for the attended, headless, ACP and worker tiers. A worker persona
	 * is read from its shipped recipe; the fixture keeps only the bound-skill block dispatch appends.
	 */
	const dir = fileURLToPath(new URL("../fixtures/prompt-tiers/", import.meta.url));

	type Tier = { kind: "session"; inputs: CompileInputs } | { kind: "worker"; inputs: WorkerPromptInputs };
	type PersonaFixture = Omit<NonNullable<WorkerPromptInputs["persona"]>, "body" | "contentHash"> & {
		boundSkillBlock?: string;
	};

	function loadTier(name: string): Tier {
		const tier = JSON.parse(readFileSync(join(dir, `${name}.inputs.json`), "utf8")) as
			| { kind: "session"; inputs: CompileInputs }
			| { kind: "worker"; inputs: Omit<WorkerPromptInputs, "persona"> & { persona: PersonaFixture } };
		if (tier.kind === "session") return tier;
		const { boundSkillBlock = "", ...persona } = tier.inputs.persona;
		const source = join(resolvePackageRoot(), persona.relPath.replace(/^\/pancode\//u, ""));
		const recipe = parseFrontmatter(readFileSync(source, "utf8"), source).body;
		const body = [recipe, boundSkillBlock].filter((part) => part.trim().length > 0).join("\n\n");
		const contentHash = createHash("sha256").update(body).digest("hex");
		return { kind: "worker", inputs: { ...tier.inputs, persona: { ...persona, body, contentHash } } };
	}

	describe("prompts.profile v2 (S-82)", () => {
		// The prompt names the package root and the live PanCode home, which vary with the checkout and the test's
		// TMPDIR. Sizes are measured as if installed at fixed paths so the bounds check the prompt, not the host.
		const installedSize = (text: string) => {
			const dirs = resolvePancodeDirs();
			const paths: Array<[string, string]> = [
				[dirs.config, "/home/user/.config/pancode"],
				[dirs.state, "/home/user/.local/state/pancode"],
				[resolvePackageRoot(), "/usr/local/lib/node_modules/pancode"],
			];
			return paths.reduce((acc, [host, fixed]) => acc.split(host).join(fixed), text).length;
		};

		// ACP is the attended surface without the TUI: no operator interviews unless the client offers them.
		const budgets = [
			["attended-default", PROMPT_BUDGET_CHARS.attended],
			["attended-yolo", PROMPT_BUDGET_CHARS.attended],
			["acp", PROMPT_BUDGET_CHARS.acp],
			["headless-default", PROMPT_BUDGET_CHARS.headless],
			["headless-yolo", PROMPT_BUDGET_CHARS.headlessYolo],
			["worker-coder", PROMPT_BUDGET_CHARS.worker],
			["worker-scout", PROMPT_BUDGET_CHARS.worker],
		] as const;
		const budgetCompile = (table: FragmentTable, name: string) => {
			const tier = loadTier(name === "acp" ? "attended-default" : name);
			if (tier.kind === "worker") return compileWorker(table, { ...tier.inputs, promptProfile: "v2" });
			const { operatorInterviews: _interviews, terminal: _terminal, ...sessionInputs } = tier.inputs.sessionInputs;
			return compile(table, {
				...tier.inputs,
				sessionInputs: { ...(name === "acp" ? sessionInputs : tier.inputs.sessionInputs), promptProfile: "v2" },
			});
		};
		const overBudget = (table: FragmentTable) =>
			budgets.flatMap(([name, budget]) => {
				const compiled = budgetCompile(table, name);
				const size = installedSize(compiled.systemPrompt);
				const breakdown = compiled.sections.map((section) => `${section.id}~${section.tokenEstimate}t`).join(", ");
				return size > budget ? [`${name} ${size} > ${budget}: ${breakdown}`] : [];
			});

		it("stays within PROMPT_BUDGET_CHARS per tier", () => {
			deepStrictEqual(overBudget(loadFragments()), []);
		});
	});

	describe("read-only worker authority line (D-C)", () => {
		const promise = /workspace edits and recognized commands run/;
		const worker = (name: string, extra: Partial<WorkerPromptInputs> = {}) => {
			const tier = loadTier(name);
			if (tier.kind !== "worker") throw new Error(`${name} is not a worker tier`);
			return compileWorker(loadFragments(), { ...tier.inputs, ...extra }).systemPrompt;
		};

		it("a read-only run is not promised workspace edits; any other worker's line is unchanged", () => {
			const readOnly = worker("worker-scout");
			ok(readOnly.includes("# Read-only run"));
			ok(!promise.test(readOnly), "a read-only run must not be told workspace edits run");
			match(
				readOnly,
				/workspace edits are not permitted in this run; read-only inspection runs; other commands require approval\./,
			);
			ok(promise.test(worker("worker-scout", { readOnly: false })));
			ok(promise.test(worker("worker-coder")));
			strictEqual(
				workerSafetyOneLiner("deny"),
				"workspace edits and recognized commands run; other commands require approval. Approval-required calls are denied immediately; they are not parked for an operator.",
			);
		});
	});
});
