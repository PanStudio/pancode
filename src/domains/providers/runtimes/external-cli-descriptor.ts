// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { boundedExternalDiagnostic } from "../../../core/external-diagnostic.js";
import { UNMEDIATED_ENFORCEMENT } from "../../../core/runtime-enforcement.js";
import { runCommandVector } from "../../../core/safe-exec.js";
import type { Api, Model } from "../../../engine/types.js";
import { synthesizeCatalogBackedModel } from "../catalog.js";
import type { CapabilityFlags } from "../types/capability-flags.js";
import type { ConnectionDescriptor } from "../types/connection-descriptor.js";
import type { KnowledgeBaseHit } from "../types/knowledge-base.js";
import type {
	ProbeContext,
	ProbeResult,
	RepositoryInstructionFiles,
	RuntimeDescriptor,
} from "../types/runtime-descriptor.js";

const opaqueCliCapabilities: CapabilityFlags = {
	chat: true,
	tools: false,
	reasoning: false,
	vision: false,
	audio: false,
	embeddings: false,
	rerank: false,
	fim: false,
	contextWindow: 0,
	maxTokens: 0,
};

interface CliRuntimeRecipe {
	id: string;
	displayName: string;
	binaryName: string;
	defaultModel: string;
	headlessCommand: string;
	outputParser: string;
	authNotice: string;
	provider: string;
	/** The CLI's read-only mode is an OS sandbox (see RuntimeDescriptor.readOnlySandbox). */
	readOnlySandbox?: "os";
	repositoryInstructions?: RepositoryInstructionFiles;
	probe?: (connection: ConnectionDescriptor, ctx: ProbeContext) => Promise<ProbeResult>;
}

/** Small PanCode descriptor factory; each CLI still owns its parser and authority mapping. */
export function createExternalCliRuntime(recipe: CliRuntimeRecipe): RuntimeDescriptor {
	const probe =
		recipe.probe ??
		(async (_connection: ConnectionDescriptor, ctx: ProbeContext): Promise<ProbeResult> => {
			const cwd = process.cwd();
			const result = await runCommandVector(recipe.binaryName, ["--version"], {
				cwd,
				workspaceRoot: cwd,
				timeoutMs: Math.max(1, ctx.httpTimeoutMs),
				maxOutputBytes: 4096,
				projectCommand: true,
				...(ctx.signal ? { signal: ctx.signal } : {}),
			});
			if (result.exitCode !== 0) {
				return {
					ok: false,
					latencyMs: result.durationMs,
					failureKind: result.aborted ? "cancelled" : result.stderr.includes("ENOENT") ? "missing" : "generic",
					error: boundedExternalDiagnostic(result.stderr || `${recipe.binaryName} is unavailable`),
				};
			}
			return {
				ok: true,
				latencyMs: result.durationMs,
				serverVersion: result.stdout.trim(),
			};
		});
	return {
		id: recipe.id,
		displayName: recipe.displayName,
		kind: "subprocess",
		tier: "subscription",
		apiFamily: "external-agent-subprocess",
		auth: "none",
		authNotice: recipe.authNotice,
		knownModels: [recipe.defaultModel],
		defaultModel: recipe.defaultModel,
		binaryName: recipe.binaryName,
		headlessCommand: recipe.headlessCommand,
		outputParser: recipe.outputParser,
		defaultCapabilities: opaqueCliCapabilities,
		// Codex, Pi and OpenCode run their own tools; their sandbox or read-only
		// modes are the CLI's authority, not PanCode per-call mediation.
		enforcement: UNMEDIATED_ENFORCEMENT,
		...(recipe.readOnlySandbox !== undefined ? { readOnlySandbox: recipe.readOnlySandbox } : {}),
		...(recipe.repositoryInstructions !== undefined ? { repositoryInstructions: recipe.repositoryInstructions } : {}),
		externalAgentLoop: {
			tools: "externally-governed-unobserved",
			network: "externally-governed-unobserved",
			budget: "external-one-shot",
			generatingRetry: "forbidden",
		},
		probe,
		synthesizeModel(connection: ConnectionDescriptor, wireModelId: string, kb: KnowledgeBaseHit | null): Model<Api> {
			return synthesizeCatalogBackedModel({
				connection,
				wireModelId,
				kb,
				defaultCapabilities: opaqueCliCapabilities,
				runtimeId: recipe.id,
				api: "external-agent-subprocess",
				provider: recipe.provider,
				defaultBaseUrl: `${recipe.id}://local`,
			});
		},
	};
}
