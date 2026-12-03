// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { type ToolName, ToolNames } from "../../src/core/tool-names.js";
import { compile } from "../../src/domains/prompts/compiler.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { loadFragments } from "../../src/lib/fragments/fragment-loader.js";
import { resolveAgentTools, wireParameterSchema } from "../../src/tools/agent-tools.js";
import { registerAllTools } from "../../src/tools/bootstrap.js";
import { createRegistry } from "../../src/tools/registry.js";
import { makeDispatchBundle } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

/**
 * The session prompt after the placement change: the `Direct tools:` line is
 * the attached surface (gateway and run_script present; artifact, web_fetch,
 * git absent), the usage sentence points at the gateway, and the attached
 * schema bytes per turn are measured the way the v0.4.9 handoff measured them
 * (wire schema, `JSON.stringify({name, description, parameters})`).
 */

/** The attached-schema total the handoff measured before this change, panes included. */
const HANDOFF_TOTAL_BYTES = 33_195;

/**
 * Bytes the gateway's `server` and `refresh` inputs add to that surface,
 * measured as this test measures everything else. They are the entire attached
 * cost of offline MCP discovery, which stops an unrestricted find from
 * launching every trusted server to answer a query it may then filter out.
 * The remedy sentence for a missing catalog rides in the find payload instead
 * of in this schema, so it is paid for only when a find asks for it.
 */
const MCP_DISCOVERY_INPUT_BYTES = 142;

const ATTACHED_BUDGET_BYTES = HANDOFF_TOTAL_BYTES + MCP_DISCOVERY_INPUT_BYTES;

describe("gateway in the session prompt", () => {
	let env: IsolatedPancodeEnv;
	beforeEach(async () => {
		env = await isolatePancodeEnv("pancode-gateway-prompt-");
	});
	afterEach(() => env.restore());

	it("every tool schema means what it says as plain JSON Schema, which is all pi-ai validates (C333)", async () => {
		const bundle = makeDispatchBundle(dispatchStubContext());
		await bundle.extension.start();
		try {
			const registry = createRegistry({ safety: createWorkerSafety({ cwd: env.dir }) });
			registerAllTools(registry, { mcpCapabilities: false, dispatch: bundle.contract, includeLedgerTools: true });
			const jsonTypes = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);
			const typeBoxOnly: string[] = [];
			const walk = (node: unknown, at: string): void => {
				if (typeof node !== "object" || node === null) return;
				if (Array.isArray(node)) {
					for (const [index, entry] of node.entries()) walk(entry, `${at}/${index}`);
					return;
				}
				const record = node as Record<string, unknown>;
				// TypeBox keeps refinements and codecs as non-enumerable keys a JSON Schema validator never sees.
				for (const key of ["~refine", "~codec"]) if (Object.hasOwn(record, key)) typeBoxOnly.push(`${at} ${key}`);
				for (const type of [record.type].flat())
					if (typeof type === "string" && !jsonTypes.has(type)) typeBoxOnly.push(`${at} type ${type}`);
				for (const key of Object.keys(record)) walk(record[key], `${at}/${key}`);
			};
			const specs = registry.listAll();
			ok(specs.length > 20, "the whole tool surface is registered");
			for (const spec of specs) {
				for (const schema of [spec.parameters, spec.modelParameters]) {
					if (schema === undefined) continue;
					walk(schema, spec.name);
					const parameters = wireParameterSchema(schema);
					try {
						validateToolArguments({ name: spec.name, description: "", parameters } as never, {
							type: "toolCall",
							id: "c333",
							name: spec.name,
							arguments: {},
						});
					} catch (err) {
						match((err as Error).message, /^Validation failed for tool /, `${spec.name} compiles under pi-ai`);
					}
				}
			}
			deepStrictEqual(typeBoxOnly, []);
		} finally {
			await bundle.extension.stop?.();
		}
	});

	// Which surfaces render the docs and skill catalog guidance is pinned in prompt-section-matrix.test.ts.
	it("lists the direct surface, points tool usage at the gateway, and shrinks the attached schema bytes", async () => {
		const bundle = makeDispatchBundle(dispatchStubContext());
		await bundle.extension.start();
		try {
			const registry = createRegistry({ safety: createWorkerSafety({ cwd: env.dir }) });
			registerAllTools(registry, { mcpCapabilities: false, dispatch: bundle.contract, includeLedgerTools: true });
			strictEqual(registry.get(ToolNames.Ledger)?.placement, "gateway");
			strictEqual(registry.get(ToolNames.Ledger)?.metadata?.startupPrompt, false);
			const tools = resolveAgentTools({ registry });
			const names = tools.map((tool) => tool.name as ToolName).sort();
			for (const present of [
				ToolNames.Gateway,
				ToolNames.Read,
				ToolNames.Write,
				ToolNames.Edit,
				ToolNames.Grep,
				ToolNames.CodeNav,
				ToolNames.Dispatch,
				ToolNames.Context,
			]) {
				ok(names.includes(present), `${present} is attached`);
			}
			for (const absent of [
				ToolNames.Ledger,
				ToolNames.Artifact,
				ToolNames.WebFetch,
				ToolNames.WebRead,
				ToolNames.Git,
				ToolNames.Data,
				ToolNames.RunScript,
			]) {
				ok(!names.includes(absent), `${absent} is not attached`);
			}

			const compiled = compile(loadFragments(), {
				identity: "identity.pancode",
				operatingContract: "operating.contract",
				safety: "safety.default",
				sessionInputs: {
					provider: "local",
					model: "stable-model",
					contextWindow: 32_768,
					providerSupportsTools: true,
					toolNames: names,
					coordinatorCapabilities: registry.listAll().map((spec) => spec.name),
				},
			});
			const lines = compiled.systemPrompt.split("\n");
			ok(
				compiled.systemPrompt.includes(
					'Questions about PanCode itself: gateway(op="call", capability="pancode_docs", args={query:"<the question>"}) first',
				),
				"The compiled prompt routes documented PanCode behavior through gateway before answering or searching the workspace.",
			);
			doesNotMatch(
				compiled.systemPrompt,
				/\bcontext\s*\(\s*scope\s*=\s*["']docs["']/,
				"The compiled prompt must not instruct the retired context docs call.",
			);
			const direct = lines.find((line) => line.startsWith("Direct tools:"));
			ok(direct !== undefined);
			ok(direct.includes("`gateway`") && direct.includes("`dispatch`"), direct);
			for (const absent of ["`artifact`", "`web_fetch`", "`git`"]) ok(!direct.includes(absent), direct);
			ok(
				lines.some((line) => line.includes('gateway(op="call", capability="pancode_docs"')),
				"the usage sentence points at the gateway",
			);
			ok(lines.some((line) => line.includes('gateway(op="describe", capability="<name>") first')));
			ok(
				lines.some((line) => line.includes('gateway(op="find", query="<two to four words>")')),
				"the gateway hint renders",
			);

			// Attached schema bytes, measured as the handoff did. Every direct tool
			// this registry attaches is counted; panes needs a pane host and ask_user
			// an interactive bridge, so neither is on this surface.
			const sizes = tools
				.map((tool) => ({
					name: tool.name,
					bytes: Buffer.byteLength(
						JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }),
						"utf8",
					),
				}))
				.sort((left, right) => right.bytes - left.bytes);
			const total = sizes.reduce((sum, entry) => sum + entry.bytes, 0);
			console.log(
				`attached schema bytes: total ${total}\n${sizes.map((entry) => `  ${entry.name}: ${entry.bytes}`).join("\n")}`,
			);
			// 13,127 (fleet DESIGN open question 10): grep and code_nav (row 145) and dispatch's job table, plus the 751-byte finish
			// declaration, whose measured description (CLI-P49) says the reply text comes first; it was 648 bytes and 13,024.
			// 13,441: read takes several paths in one call (maintainer 2026-11-22 15:34Z) and its description says so;
			// schema size is not a lab constraint (maintainer 13:10Z), so the ceiling follows the ruled description.
			// 13,628: finish states when it applies first (a text-only reply never calls it), 751 -> 938 bytes (15:27Z ruling).
			// 13,646: the product name PanCode is three bytes longer than the old name in six tool descriptions.
			// 13,962: bash and verify declare unsandboxed_reason, the operator-shown reason an escape now requires (sandbox D9).
			// 13,966: dispatch names its route field connection, four bytes longer than target.
			// 14,621: edit takes notebook cell operations (lead23 APPROVE 2026-11-29 18:17Z), instead of a new tool.
			// 15,945: context attaches directly on the coordinator (+1,324 bytes, full description kept; maintainer 2026-12-01).
			// 15,968: dispatch's mode description names select, envelope and team for gateway describe (+24 bytes, 0e9ca29d5b).
			// 16,193: gateway chain steps carry typed items (+225 bytes), since a Gemini route nulled untyped step args (306).
			// 22,402: monitor, steer and tasks attach (1,251, 2,897 and 2,061 bytes): behind the gateway 53 of 54 overnight
			// dispatches blocked on their workers and 13 of 35 sessions opened a board.
			// 22,430: the tasks description teaches step-grain use of the board (+28 bytes, taskboard).
			ok(total <= 22_430, `fourteen attached tools must stay within 22,430 bytes, down from ${ATTACHED_BUDGET_BYTES}`);
			const gateway = sizes.find((entry) => entry.name === ToolNames.Gateway);
			ok(gateway !== undefined && gateway.bytes < 2_048, `the gateway schema stays small: ${gateway?.bytes}`);
			doesNotMatch(
				compiled.systemPrompt,
				/\bcontext\s*\(\s*scope\s*=\s*["']library["']/,
				"The compiled prompt must not instruct the retired context library call, including across line breaks.",
			);
		} finally {
			await bundle.extension.stop?.();
		}
	});
});
