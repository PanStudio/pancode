// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Opening a Copilot conversation: the SDK session config (declared tools, pinned system blocks, reasoning
 * effort, context tier), a fresh session or the resume of a persisted one, and the canceled-open error.
 */

import { randomUUID } from "node:crypto";
import type { Api, Model, SimpleStreamOptions, Tool } from "@earendil-works/pi-ai";
import type { Tool as CopilotTool, CreateSessionOptions } from "@microsoft/copilot-sdk";
import { sha256Hex } from "../../../core/hash.js";
import type { PinnedPromptPrefix } from "../../apis/anthropic-system-split.js";
import { modelRoute } from "../../apis/route.js";
import {
	COPILOT_CLIENT_NAME,
	cachedCopilotModelBilling,
	copilotAccount,
	copilotClient,
	holdCopilotClient,
	listCopilotModels,
	listHeldCopilotModels,
} from "../client.js";
import { copilotAccountScope } from "../quota.js";
import { type CopilotConversationRecord, createCopilotSessionFs, removeCopilotSessionRecords } from "../session-fs.js";
import { type ContextTier, Conversation, settleMetrics } from "./conversation.js";
import { hash, systemBlocksDigest, toolsSignature } from "./transcript.js";

export type ReasoningEffort = NonNullable<NonNullable<CreateSessionOptions["inference"]>["reasoningEffort"]>;

/** The tier a copilot-sdk connection runs on, stamped on its synthesized model. */
export function copilotContextTierFor(model: Model<Api>): ContextTier {
	return (model as { copilotContextTier?: unknown }).copilotContextTier === "long_context" ? "long_context" : "default";
}

/**
 * The `reasoningEffort` for the resolved thinking level. The level was already mapped onto the listed set, so
 * each passes through by name, minimal as itself where the listing names it. Off sends `none` only where the listing
 * offers it; elsewhere the effort is omitted, and a caller that wants the least reasoning names that level (the
 * memory route does, C-2).
 */
export function reasoningEffortFor(model: Model<Api>, options: SimpleStreamOptions | undefined): string | undefined {
	if (!model.reasoning) return undefined;
	const level = options?.reasoning;
	if (level === "low" || level === "medium" || level === "high" || level === "xhigh" || level === "max") return level;
	const listed: ReadonlyArray<string> | undefined = modelRoute(model)?.probed?.reasoningLevels;
	if (level === "minimal") return listed?.includes("minimal") ? "minimal" : "low";
	return listed?.includes("off") ? "none" : undefined;
}

export function copilotTools(tools: ReadonlyArray<Tool>, handler: NonNullable<CopilotTool["handler"]>): CopilotTool[] {
	return tools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		parameters: JSON.parse(JSON.stringify(tool.parameters ?? { type: "object", properties: {} })) as Record<
			string,
			unknown
		>,
		// Every name may shadow a Copilot built-in; all built-ins are excluded, so PanCode's tool is the only one.
		overridesBuiltInTool: true,
		// PanCode's loop runs this call under PanCode's permission policy before the result comes back.
		skipPermission: true,
		defer: "never" as const,
		handler,
	}));
}

export function declareTools(conversationRef: () => Conversation | null, tools: ReadonlyArray<Tool>): CopilotTool[] {
	return copilotTools(tools, (_args, invocation) => {
		const conversation = conversationRef();
		if (!conversation) return Promise.reject(new Error("PanCode's Copilot conversation is not available"));
		return conversation.park(invocation.toolCallId, invocation.signal);
	});
}

export class CopilotOpenCanceled extends Error {
	constructor() {
		super("Opening the Copilot session was canceled");
		this.name = "CopilotOpenCanceled";
	}
}

/**
 * Open a conversation under a runtime hold. Cancellation does not wait for the SDK: on abort the hold is released
 * at once and the caller sees CopilotOpenCanceled, even when createSession never answers. A session that
 * arrives after the cancel is disposed (dispose is idempotent) and never used; a creation that later fails
 * needs nothing.
 */
export function openConversation(
	input: Parameters<typeof openConversationHeld>[0],
	signal: AbortSignal | undefined,
): Promise<Conversation> {
	const release = holdCopilotClient();
	const opening = openConversationHeld(input);
	return new Promise<Conversation>((resolve, reject) => {
		let settled = false;
		const claim = (detach: boolean): boolean => {
			if (settled) return false;
			settled = true;
			if (detach) signal?.removeEventListener("abort", onAbort);
			release();
			return true;
		};
		const onAbort = () => {
			if (!claim(false)) return;
			reject(new CopilotOpenCanceled());
			void opening.then(
				(late) => late.dispose("The Copilot step was cancelled before its session was used."),
				() => {
					// A creation that fails after the cancel left nothing to clean up.
				},
			);
		};
		if (signal?.aborted) {
			onAbort();
			return;
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		opening.then(
			(conversation) => {
				if (claim(true)) resolve(conversation);
			},
			(error: unknown) => {
				if (claim(true)) reject(error);
			},
		);
	});
}

export async function openConversationHeld(input: {
	key: string;
	model: Model<Api>;
	systemPrompt: string;
	/** The prompt cut at its pinned boundary, when a main call named one that still leads the prompt. */
	systemBlocks?: ReadonlyArray<SystemBlock>;
	tools: ReadonlyArray<Tool>;
	reasoningEffort: string | undefined;
	contextTier: ContextTier;
	/** An earlier process's conversation (or a provisional leaf-fork clone) to continue instead of creating one. */
	resume?: Pick<CopilotConversationRecord, "sessionId" | "synced" | "policies" | "sdkMetaDigest" | "systemBlocksHash">;
	/** Explicit opt-out for provisional clones so the runtime never fabricates a recovered transcript. */
	allowTranscriptRecovery?: boolean;
	/** Account scope required on the actual opening client before resuming a leaf-fork clone. */
	expectedAccountScope?: string;
}): Promise<Conversation> {
	// The signed-in account is the authorization; a missing login fails here with `copilot login` named.
	const client = await copilotClient();
	const auth = input.expectedAccountScope === undefined ? null : await client.getAuthStatus();
	const accountScope = auth
		? auth.isAuthenticated && auth.login
			? copilotAccountScope({ login: auth.login, host: auth.host ?? "https://github.com" })
			: ""
		: copilotAccountScope(await copilotAccount());
	if (input.expectedAccountScope !== undefined && accountScope !== input.expectedAccountScope)
		throw new Error("Copilot account changed before resuming leaf-fork clone");
	let conversation: Conversation | null = null;
	const sessionId = input.resume?.sessionId ?? randomUUID();
	const config = copilotSessionConfig(
		sessionId,
		input.model.id,
		input,
		declareTools(() => conversation, input.tools),
		"PanCode governs every tool call; Copilot built-in tools are disabled in this session.",
	);
	const session = await (input.resume
		? client.resumeSession(sessionId, {
				...config,
				...(input.allowTranscriptRecovery === false ? { allowTranscriptRecovery: false } : {}),
			})
		: client.createSession({ sessionId, ...config })
	).catch(async (error: unknown) => {
		await removeCopilotSessionRecords(sessionId).catch(() => {});
		throw await withListedModels(error, input.model.id);
	});
	const openBlocksHash = systemBlocksDigest(input.systemBlocks) ?? undefined;
	const systemBlocksHash =
		!input.resume || input.resume.systemBlocksHash === openBlocksHash ? openBlocksHash : undefined;
	const opened = new Conversation({
		key: input.key,
		session,
		client,
		systemHash: hash(input.systemPrompt),
		systemPrompt: input.systemPrompt,
		...(systemBlocksHash !== undefined ? { systemBlocksHash } : {}),
		toolsHash: toolsSignature(input.tools),
		tools: input.tools,
		model: input.model.id,
		provider: input.model.provider,
		baseUrlHash: hash(input.model.baseUrl ?? ""),
		reasoningEffort: input.reasoningEffort,
		contextTier: input.contextTier,
		accountScope,
	});
	conversation = opened;
	if (input.resume) {
		opened.synced = [...input.resume.synced];
		opened.sdkMetaDigest = input.resume.sdkMetaDigest;
		for (const id of input.resume.policies) opened.policiesSent.add(id);
	}
	await settleMetrics(opened, false);
	// Warm the in-memory billing cache from the already-connected runtime when a disk-cached probe skipped listModels.
	if (cachedCopilotModelBilling(input.model.id) === undefined) void listHeldCopilotModels().catch(() => undefined);
	return opened;
}

export function copilotSessionConfig(
	sessionId: string,
	model: string,
	input: {
		systemPrompt: string;
		systemBlocks?: ReadonlyArray<SystemBlock> | undefined;
		reasoningEffort: string | undefined;
		contextTier: ContextTier;
	},
	tools: CopilotTool[],
	feedback: string,
): CreateSessionOptions {
	return {
		model,
		clientName: COPILOT_CLIENT_NAME,
		events: { streaming: true },
		// Replace, not append: PanCode's compiled prompt carries its identity, safety rules and tool contract, and
		// Copilot's default sections describe built-in tools that are excluded here.
		systemMessage: {
			mode: "replace" as const,
			content: input.systemPrompt,
			...(input.systemBlocks !== undefined ? { contentBlocks: input.systemBlocks } : {}),
		},
		tools: {
			definitions: tools,
			availableTools: ["custom:*"],
			// PanCode's registry already capped every result and offloaded the rest to a real path the model can read.
			// The runtime's own spill (at 50 KB, under PanCode's 64 KB cap) names a sessionFs path that exists nowhere.
			largeOutput: { enabled: false },
		},
		state: {
			infiniteSessions: { enabled: false },
			enableCrossSessionStore: false,
			createSessionFsProvider: () => createCopilotSessionFs(sessionId),
		},
		skills: { enabled: false },
		enableConfigDiscovery: false,
		workingDirectory: process.cwd(),
		inference: {
			...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort as ReasoningEffort } : {}),
			// Request long_context when active; omitting it keeps the runtime's standard tier.
			...(input.contextTier === "long_context" ? { contextTier: input.contextTier } : {}),
		},
		// No Copilot built-in runs, so any permission request is outside PanCode's surface and is refused.
		permissions: { onRequest: () => ({ kind: "reject", feedback }) },
	};
}

/** One block of a replace-mode system message, in the runtime's experimental wire shape (SDK 2.0.8 rpc.d.ts). */
interface SystemBlock {
	content: string;
	isStatic?: boolean;
	cacheBreakpoint?: boolean;
}

/**
 * The install-wide pinned layer as a static block with a cache breakpoint after it, and the session layer (handbook,
 * workspace) as a dynamic block, so a fresh session in another repository can read the same head from cache (row 335).
 * The blocks concatenate to the prompt. None when the boundary is absent, empty, the whole prompt, or its hash no
 * longer matches the prompt's head.
 */
export function pinnedSystemBlocks(
	systemPrompt: string,
	prefix: PinnedPromptPrefix | undefined,
	modelId: string,
): ReadonlyArray<SystemBlock> | undefined {
	if (prefix === undefined || !Number.isSafeInteger(prefix.chars) || prefix.chars <= 0) return undefined;
	if (systemPrompt.length <= prefix.chars) return undefined;
	const pinned = systemPrompt.slice(0, prefix.chars);
	if (sha256Hex(pinned) !== prefix.hash) return undefined;
	// Scope the second breakpoint to Claude models on Copilot SDK, matching Anthropic direct split breakpoints.
	const markSessionBlock = modelId.toLowerCase().startsWith("claude");
	return [
		{ content: pinned, isStatic: true, cacheBreakpoint: true },
		{ content: systemPrompt.slice(prefix.chars), ...(markSessionBlock ? { cacheBreakpoint: true } : {}) },
	];
}

/** A model the runtime does not serve fails with the account's listed models named, so the fix is one copy away. */
async function withListedModels(error: unknown, modelId: string): Promise<unknown> {
	const message = error instanceof Error ? error.message : String(error);
	if (!message.includes(`Model "${modelId}" is not available`)) return error;
	const ids = await listCopilotModels().then(
		(rows) => rows.map((row) => row.id),
		() => [],
	);
	if (ids.length === 0) return error;
	return new Error(`${message} GitHub Copilot lists these models for this account: ${ids.join(", ")}.`);
}
