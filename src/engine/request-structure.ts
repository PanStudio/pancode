// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Api, Context, Message, Model, SystemMessage } from "@earendil-works/pi-ai";
import { getSystemMessageText, normalizeContext, resolveTranscript } from "@earendil-works/pi-ai";
import type { CacheRequestStructure } from "../core/cache-telemetry.js";
import { sha256Hex } from "../core/hash.js";
import { providerCheckpointFromMessage } from "../core/provider-checkpoint-handle.js";
import { createTracedList } from "../core/value-trace.js";
import { toolDeclaration } from "./live-declarations.js";

const digest = (value: unknown): string => sha256Hex(JSON.stringify(value) ?? "");

/**
 * Only the fields a provider serializes enter an entry's digest. PanCode annotates messages after they settle (call ids,
 * accounting, failures), and those annotations never reach the wire, so they must not read as a changed prefix.
 */
export function wireFields(message: Message | SystemMessage): Record<string, unknown> {
	if (message.role === "system") {
		return {
			role: message.role,
			content: message.content,
			sections: message.sections,
			toolsAdded: message.toolsAdded?.map(toolDeclaration),
			toolsRemoved: message.toolsRemoved,
		};
	}
	const fields = message as Partial<Record<string, unknown>>;
	// A native checkpoint handle reaches the wire as the provider's opaque state, so a different handle is a different
	// element. Only a message that carries one gains the field, so every other digest is unchanged (F14).
	const checkpoint = providerCheckpointFromMessage(message)?.digest;
	return {
		...(checkpoint ? { checkpoint } : {}),
		role: message.role,
		content: message.content,
		toolCallId: fields.toolCallId,
		toolName: fields.toolName,
		isError: fields.isError,
		// Pi replays a reply's thinking and signatures only to the model that produced it, and skips a failed reply.
		api: fields.api,
		provider: fields.provider,
		model: fields.model,
		stopReason: fields.stopReason,
		// Pi's Anthropic serializer places a reply's recorded effort before it as a mid-conversation system message.
		providerThinkingLevel: fields.providerThinkingLevel,
	};
}

type CompiledPrompt = { systemPrompt: string; sections: ReadonlyArray<{ id: string; contentHash?: string }> };

/**
 * One runtime's request structures. Each wire entry keeps the trace of the fields it hashed, by position, so the next
 * request rehashes only an entry whose wire fields differ by key or leaf: an appended tool result no longer serializes
 * and hashes every entry before it, nor the prompt and the tool set.
 *
 * The transcript is resolved the way the provider resolves it before serializing. PanCode adds a mid-conversation
 * system message only for a model whose compat flag is set (`supportsPolicyUpdates` in turn-context.ts), and Pi folds
 * every other later system message into the leading one, so the flag alone decides the shape (#423, #434).
 */
export function createRequestStructures(): (
	model: Model<Api>,
	context: Context,
	compiled?: CompiledPrompt | null,
) => CacheRequestStructure {
	const headDigests = createTracedList(digest);
	const entryDigests = createTracedList(digest);
	return (model, context, compiled) => {
		const midConversation = (model.compat as { supportsMidConvoSystemMessages?: boolean } | undefined)
			?.supportsMidConvoSystemMessages;
		const { messages } = resolveTranscript(normalizeContext(context), midConversation === true);
		const first = messages[0];
		const head = first?.role === "system" ? first : undefined;
		const rest = head ? messages.slice(1) : messages;
		const system = head ? getSystemMessageText(head) : "";
		const [systemDigest = "", toolsDigest = ""] = headDigests([system, (head?.toolsAdded ?? []).map(toolDeclaration)]);
		return {
			system: systemDigest,
			...(compiled && compiled.systemPrompt === system
				? { sections: compiled.sections.map(({ id, contentHash }) => ({ id, ...(contentHash ? { contentHash } : {}) })) }
				: {}),
			tools: toolsDigest,
			entries: entryDigests(rest.map(wireFields)),
			roles: rest.map((message) => message.role),
			answered: rest.some((message) => message.role === "assistant"),
		};
	};
}
