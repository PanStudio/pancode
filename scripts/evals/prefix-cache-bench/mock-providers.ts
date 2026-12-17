// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Deterministic loopback HTTP/SSE mock provider cluster for `fixture` mode.
 *
 * Honesty notice (Red-Team Blocker 4):
 * `127.0.0.1` loopback mocks exercise SSE/HTTP Anthropic Messages (`anthropic-compat`),
 * OpenAI Responses (`openai`), OpenAI Chat Completions / P3 local engines (`llamacpp`, `vllm`, `sglang`),
 * and `/v1/systemone`. They do NOT claim to exercise OpenAI WebSocket continuation,
 * `prompt_cache_diagnostics`, or Anthropic `cache-diagnosis-2026-04-07`, which PanCode restricts
 * to `api.openai.com` / `api.anthropic.com`.
 */

import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { BENCH_MOCK_API_KEY_ENV } from "./isolation.js";
import type { MockEngineKind, MockRouteProfile } from "./types.js";

export const FIXTURE_HONESTY_NOTICE =
	"Fixture mode runs loopback 127.0.0.1 SSE/HTTP mocks for Anthropic Messages (anthropic-compat), OpenAI Responses (openai), OpenAI Chat Completions (llamacpp/vllm/sglang/llama-swap), and /v1/systemone with exact prefix-hash + TTL + granularity simulation from docs/architecture/provider-cache-matrix.md. OpenAI WS continuation, prompt_cache_diagnostics, and Anthropic cache-diagnosis-2026-04-07 are restricted by PanCode to production hosts and are exercised only in live mode.";

export const DEFAULT_FIXTURE_ROUTES = [
	"anthropic-mock/claude-sonnet-5.5",
	"openai-mock/gpt-6.2-sol",
	"vllm-mock/apc-16",
] as const;

export function resolveMockRouteProfile(route: string, overrides?: { contextWindow?: number }): MockRouteProfile {
	const [connRaw, ...rest] = route.split("/");
	const connectionId = connRaw && connRaw.length > 0 ? connRaw : "anthropic-mock";
	const modelId = rest.join("/") || "default-model";
	const lower = connectionId.toLowerCase();

	let engine: MockEngineKind = "anthropic";
	let runtime: MockRouteProfile["runtime"] = "anthropic-compat";
	let minCacheTokens = 512;
	let granularityTokens = 1;
	let pricing = { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 };

	if (lower.includes("openai-legacy")) {
		engine = "openai-legacy";
		runtime = "openai";
		minCacheTokens = 1024;
		granularityTokens = 128;
		pricing = { input: 2.5, output: 10.0, cacheRead: 1.25, cacheWrite: 2.5 };
	} else if (lower.includes("openai")) {
		engine = "openai";
		runtime = "openai";
		minCacheTokens = 1024;
		granularityTokens = 1;
		pricing = { input: 2.5, output: 10.0, cacheRead: 0.625, cacheWrite: 2.5 };
	} else if (lower.includes("llama-swap")) {
		engine = "llama-swap";
		runtime = "llamacpp";
		minCacheTokens = 64;
		granularityTokens = 1;
		pricing = { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.1 };
	} else if (lower.includes("llamacpp")) {
		engine = "llamacpp";
		runtime = "llamacpp";
		minCacheTokens = 64;
		granularityTokens = 1;
		pricing = { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.1 };
	} else if (lower.includes("vllm") || lower.includes("local-mock")) {
		engine = "vllm";
		runtime = "vllm";
		minCacheTokens = 16;
		granularityTokens = 16;
		pricing = { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.1 };
	} else if (lower.includes("sglang")) {
		engine = "sglang";
		runtime = "sglang";
		minCacheTokens = 16;
		granularityTokens = 1;
		pricing = { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.1 };
	} else {
		engine = "anthropic";
		runtime = "anthropic-compat";
		const mLower = modelId.toLowerCase();
		minCacheTokens = mLower.includes("opus") ? 4096 : mLower.includes("haiku") ? 2048 : 512;
		granularityTokens = 1;
		pricing = { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 };
	}

	return {
		route: `${connectionId}/${modelId}`,
		connectionId,
		modelId,
		engine,
		runtime,
		minCacheTokens,
		granularityTokens,
		pricing,
		contextWindow: overrides?.contextWindow ?? 200_000,
	};
}

/** Deterministic word/punctuation tokenizer (~4 chars/token) shared across all mock engines. */
export function tokenizeDeterministic(text: string): string[] {
	if (!text) return [];
	const chunks = text.match(/[A-Za-z0-9_]{1,6}|[^\sA-Za-z0-9_]{1,3}|\s+/gu);
	return chunks ?? [];
}

function sha256(input: string): string {
	return createHash("sha256").update(input).digest("hex");
}

interface CacheEntry {
	tokens: string[];
	blockHashes: string[];
	lastTouchedMs: number;
	ttlMs: number;
	modelId: string;
}

interface CacheOutcome {
	promptTokens: number;
	cachedTokens: number;
	cacheWriteTokens: number;
	uncachedInputTokens: number;
}

/**
 * Exact prefix-cache simulator implementing provider-cache-matrix.md physics:
 * - Strict prefix token matching
 * - Min token floor (`minCacheTokens`)
 * - Rounding granularity (`granularityTokens`: 1, 16 for vLLM APC, 128 for OpenAI legacy)
 * - TTL expiry (`ttlMs`)
 * - Slot LRU eviction (`maxSlots`)
 * - Single-model residency flush (`llama-swap`)
 */
class PrefixCacheSimulator {
	private readonly entries = new Map<string, CacheEntry>();
	private activeModelId: string | null = null;
	private readonly maxSlots: number;

	constructor(
		private readonly engine: MockEngineKind,
		private readonly minCacheTokens: number,
		private readonly granularityTokens: number,
		private readonly defaultTtlMs: number,
		maxSlots = 16,
	) {
		this.maxSlots = maxSlots;
	}

	reset(): void {
		this.entries.clear();
		this.activeModelId = null;
	}

	evaluate(input: {
		modelId: string;
		tokens: string[];
		ttlMs?: number;
		cachePrompt?: boolean;
		routingKey?: string;
	}): CacheOutcome {
		const now = Date.now();
		const total = input.tokens.length;
		const ttlMs = input.ttlMs ?? this.defaultTtlMs;

		// llama-swap single-active-model residency: switching model flushes entire KV cache.
		if (this.engine === "llama-swap") {
			if (this.activeModelId !== null && this.activeModelId !== input.modelId) {
				this.entries.clear();
			}
			this.activeModelId = input.modelId;
		}

		// Evict expired entries.
		for (const [k, e] of this.entries) {
			if (now - e.lastTouchedMs > e.ttlMs) {
				this.entries.delete(k);
			}
		}

		if (input.cachePrompt === false || total < this.minCacheTokens) {
			return {
				promptTokens: total,
				cachedTokens: 0,
				cacheWriteTokens: 0,
				uncachedInputTokens: total,
			};
		}

		// Find best matching prefix across active slots (matching modelId and optional routingKey).
		let bestMatchedTokens = 0;
		let bestKey: string | null = null;

		for (const [key, entry] of this.entries) {
			if (entry.modelId !== input.modelId) continue;
			if (input.routingKey && !key.startsWith(`${input.routingKey}:`)) continue;

			const maxLen = Math.min(entry.tokens.length, total);
			let matched = 0;
			if (this.granularityTokens > 1) {
				const blocks = Math.floor(maxLen / this.granularityTokens);
				for (let b = 0; b < blocks; b += 1) {
					const start = b * this.granularityTokens;
					const curHash = sha256(input.tokens.slice(start, start + this.granularityTokens).join("\u0000"));
					if (entry.blockHashes[b] !== curHash) break;
					matched += this.granularityTokens;
				}
			} else {
				while (matched < maxLen && entry.tokens[matched] === input.tokens[matched]) {
					matched += 1;
				}
			}
			if (matched > bestMatchedTokens) {
				bestMatchedTokens = matched;
				bestKey = key;
			}
		}

		// Enforce minimum cacheable threshold & granularity rounding.
		let cachedTokens = bestMatchedTokens >= this.minCacheTokens ? bestMatchedTokens : 0;
		if (this.granularityTokens > 1 && cachedTokens > 0) {
			cachedTokens = Math.floor(cachedTokens / this.granularityTokens) * this.granularityTokens;
		}
		if (cachedTokens < this.minCacheTokens) cachedTokens = 0;

		// Refresh matched entry touch timestamp.
		if (bestKey !== null) {
			const hit = this.entries.get(bestKey);
			if (hit) hit.lastTouchedMs = now;
		}

		// Store new prefix entry (with LRU eviction when exceeding slot count).
		const blockHashes: string[] = [];
		if (this.granularityTokens > 1) {
			const blocks = Math.floor(total / this.granularityTokens);
			for (let b = 0; b < blocks; b += 1) {
				const start = b * this.granularityTokens;
				blockHashes.push(sha256(input.tokens.slice(start, start + this.granularityTokens).join("\u0000")));
			}
		}
		const slotKey = `${input.routingKey ?? "default"}:${sha256(input.tokens.join("\u0000")).slice(0, 16)}`;
		this.entries.delete(slotKey);
		this.entries.set(slotKey, {
			tokens: input.tokens,
			blockHashes,
			lastTouchedMs: now,
			ttlMs,
			modelId: input.modelId,
		});
		while (this.entries.size > this.maxSlots) {
			const oldest = this.entries.keys().next();
			if (oldest.done) break;
			this.entries.delete(oldest.value);
		}

		const remaining = Math.max(0, total - cachedTokens);
		if (this.engine === "anthropic") {
			// Anthropic bills written prefix as cache_creation_input_tokens and tail as input_tokens.
			const cacheWriteTokens = remaining > 0 ? Math.max(0, remaining - Math.min(remaining, 32)) : 0;
			const uncachedInputTokens = Math.max(0, remaining - cacheWriteTokens);
			return {
				promptTokens: total,
				cachedTokens,
				cacheWriteTokens,
				uncachedInputTokens,
			};
		}

		return {
			promptTokens: total,
			cachedTokens,
			cacheWriteTokens: 0,
			uncachedInputTokens: remaining,
		};
	}
}

export interface ScriptedToolCall {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
}

export interface ScriptedTurnAction {
	text?: string;
	toolCalls?: ScriptedToolCall[];
}

interface ParsedConversation {
	systemText: string;
	toolNames: Set<string>;
	userMessages: string[];
	lastUserText: string;
	toolResultsThisTurn: Array<{ name?: string; content: string }>;
	toolResultsAfterAssignment: Array<{ name?: string; content: string }>;
	hasWorkerAssignment: boolean;
	allText: string;
	cacheSegments: string[];
}

function isWorkerAssignmentText(text: string): boolean {
	return (
		text.includes("# Your worker assignment") ||
		text.includes("End of inherited parent history.") ||
		text.includes("Inherited conversation context ends above") ||
		text.includes("# Your task")
	);
}

function stripCacheControl(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stripCacheControl);
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			if (k === "cache_control") continue;
			out[k] = stripCacheControl(v);
		}
		return out;
	}
	return value;
}

function buildCacheSegments(tools: unknown, system: unknown, items: readonly unknown[]): string[] {
	const segments: string[] = [];
	if (Array.isArray(tools)) {
		for (const t of tools) segments.push(`tool:${JSON.stringify(stripCacheControl(t))}`);
	}
	segments.push(`sys:${JSON.stringify(stripCacheControl(system ?? ""))}`);
	for (const item of items) {
		segments.push(`msg:${JSON.stringify(stripCacheControl(item))}`);
	}
	return segments;
}

function extractTextFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const rec = block as Record<string, unknown>;
		if (typeof rec.text === "string") parts.push(rec.text);
		else if (typeof rec.content === "string") parts.push(rec.content);
		else if (Array.isArray(rec.content)) parts.push(extractTextFromContent(rec.content));
	}
	return parts.join("\n");
}

function parseAnthropicRequest(body: Record<string, unknown>): ParsedConversation {
	const systemText = extractTextFromContent(body.system);
	const toolNames = new Set<string>();
	if (Array.isArray(body.tools)) {
		for (const t of body.tools) {
			if (t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string") {
				toolNames.add((t as { name: string }).name);
			}
		}
	}
	const userMessages: string[] = [];
	let toolResultsThisTurn: Array<{ name?: string; content: string }> = [];
	let toolResultsAfterAssignment: Array<{ name?: string; content: string }> = [];
	let hasWorkerAssignment = false;
	const messages = Array.isArray(body.messages) ? body.messages : [];

	const pushUserText = (txt: string): void => {
		if (txt.trim().length === 0) return;
		userMessages.push(txt);
		toolResultsThisTurn = [];
		if (isWorkerAssignmentText(txt)) {
			hasWorkerAssignment = true;
			toolResultsAfterAssignment = [];
		}
	};

	for (const rawMsg of messages) {
		const msg = rawMsg as { role?: string; content?: unknown } | undefined;
		if (msg?.role !== "user") continue;
		if (typeof msg.content === "string") {
			pushUserText(msg.content);
			continue;
		}
		if (!Array.isArray(msg.content)) continue;
		const textBuf: string[] = [];
		const flushTextBuf = (): void => {
			if (textBuf.length === 0) return;
			pushUserText(textBuf.join("\n"));
			textBuf.length = 0;
		};
		for (const block of msg.content) {
			if (!block || typeof block !== "object") continue;
			const rec = block as Record<string, unknown>;
			if (rec.type === "tool_result") {
				flushTextBuf();
				const result = { content: extractTextFromContent(rec.content) };
				toolResultsThisTurn.push(result);
				if (hasWorkerAssignment) toolResultsAfterAssignment.push(result);
			} else {
				const txt = extractTextFromContent([rec]);
				if (txt.trim().length > 0) textBuf.push(txt);
			}
		}
		flushTextBuf();
	}

	const allText = JSON.stringify({ tools: body.tools ?? [], system: body.system ?? "", messages });
	const cacheSegments = buildCacheSegments(body.tools, body.system, messages);
	return {
		systemText,
		toolNames,
		userMessages,
		lastUserText: userMessages.at(-1) ?? "",
		toolResultsThisTurn,
		toolResultsAfterAssignment,
		hasWorkerAssignment,
		allText,
		cacheSegments,
	};
}

function parseOpenAiResponsesRequest(body: Record<string, unknown>): ParsedConversation {
	const systemParts: string[] = [];
	if (typeof body.instructions === "string" && body.instructions.length > 0) {
		systemParts.push(body.instructions);
	}
	const toolNames = new Set<string>();
	if (Array.isArray(body.tools)) {
		for (const t of body.tools) {
			if (t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string") {
				toolNames.add((t as { name: string }).name);
			}
		}
	}
	const inputItems = Array.isArray(body.input)
		? body.input
		: typeof body.input === "string"
			? [{ role: "user", content: body.input }]
			: [];

	// Forward pass: reconstruct system/developer prompt text, incremental tool additions/removals,
	// and call_id -> tool name mapping from body.input.
	const callIdToName = new Map<string, string>();
	for (const rawItem of inputItems) {
		const item = rawItem as Record<string, unknown> | undefined;
		if (!item) continue;
		if ((item.type === "additional_tools" || item.type === "tool_search_output") && Array.isArray(item.tools)) {
			for (const t of item.tools) {
				if (t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string") {
					toolNames.add((t as { name: string }).name);
				}
			}
		} else if (
			(item.type === "function_call" || item.type === "custom_tool_call") &&
			typeof item.call_id === "string" &&
			typeof item.name === "string"
		) {
			callIdToName.set(item.call_id, item.name);
		} else if (item.role === "system" || item.role === "developer") {
			const txt = extractTextFromContent(item.content);
			if (txt.length > 0) {
				systemParts.push(txt);
				const removalMarker = "The following tools are no longer available. Do not call them:\n";
				const markerIdx = txt.indexOf(removalMarker);
				if (markerIdx !== -1) {
					const lines = txt.slice(markerIdx + removalMarker.length).split("\n");
					for (const line of lines) {
						const m = line.match(/^-\s+([A-Za-z0-9_.:-]+)\s*$/u);
						if (!m?.[1]) break;
						toolNames.delete(m[1]);
					}
				}
			}
		}
	}

	const systemText = systemParts.join("\n");
	const userMessages: string[] = [];
	let toolResultsThisTurn: Array<{ name?: string; content: string }> = [];
	let toolResultsAfterAssignment: Array<{ name?: string; content: string }> = [];
	let hasWorkerAssignment = false;

	for (const rawItem of inputItems) {
		const item = rawItem as Record<string, unknown> | undefined;
		if (!item) continue;
		if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
			const content =
				typeof item.output === "string"
					? item.output
					: Array.isArray(item.output)
						? extractTextFromContent(item.output)
						: JSON.stringify(item.output ?? "");
			const name = typeof item.call_id === "string" ? callIdToName.get(item.call_id) : undefined;
			const result = {
				...(name ? { name } : {}),
				content,
			};
			toolResultsThisTurn.push(result);
			if (hasWorkerAssignment) toolResultsAfterAssignment.push(result);
		} else if (item.role === "user") {
			const txt = extractTextFromContent(item.content);
			if (txt.trim().length > 0) {
				userMessages.push(txt);
				toolResultsThisTurn = [];
				if (isWorkerAssignmentText(txt)) {
					hasWorkerAssignment = true;
					toolResultsAfterAssignment = [];
				}
			}
		}
	}

	const rawInstructions = typeof body.instructions === "string" ? body.instructions : "";
	const allText = JSON.stringify({ tools: body.tools ?? [], instructions: rawInstructions, input: inputItems });
	const cacheSegments = buildCacheSegments(body.tools, rawInstructions, inputItems);
	return {
		systemText,
		toolNames,
		userMessages,
		lastUserText: userMessages.at(-1) ?? "",
		toolResultsThisTurn,
		toolResultsAfterAssignment,
		hasWorkerAssignment,
		allText,
		cacheSegments,
	};
}

function parseOpenAiCompletionsRequest(body: Record<string, unknown>): ParsedConversation {
	const messages = Array.isArray(body.messages) ? body.messages : [];
	let systemText = "";
	const toolNames = new Set<string>();
	if (Array.isArray(body.tools)) {
		for (const t of body.tools) {
			const fn = (t as { function?: { name?: unknown } } | undefined)?.function;
			if (fn && typeof fn.name === "string") toolNames.add(fn.name);
		}
	}
	const userMessages: string[] = [];
	let toolResultsThisTurn: Array<{ name?: string; content: string }> = [];
	let toolResultsAfterAssignment: Array<{ name?: string; content: string }> = [];
	let hasWorkerAssignment = false;

	for (const msg of messages) {
		const m = msg as { role?: string; content?: unknown; name?: string } | undefined;
		if (!m) continue;
		if (m.role === "system" || m.role === "developer") {
			systemText += `${extractTextFromContent(m.content)}\n`;
		} else if (m.role === "tool") {
			const result = {
				...(m.name ? { name: m.name } : {}),
				content: extractTextFromContent(m.content),
			};
			toolResultsThisTurn.push(result);
			if (hasWorkerAssignment) toolResultsAfterAssignment.push(result);
		} else if (m.role === "user") {
			const txt = extractTextFromContent(m.content);
			if (txt.trim().length > 0) {
				userMessages.push(txt);
				toolResultsThisTurn = [];
				if (isWorkerAssignmentText(txt)) {
					hasWorkerAssignment = true;
					toolResultsAfterAssignment = [];
				}
			}
		}
	}

	const allText = JSON.stringify({ tools: body.tools ?? [], messages });
	const cacheSegments = buildCacheSegments(body.tools, "", messages);
	return {
		systemText,
		toolNames,
		userMessages,
		lastUserText: userMessages.at(-1) ?? "",
		toolResultsThisTurn,
		toolResultsAfterAssignment,
		hasWorkerAssignment,
		allText,
		cacheSegments,
	};
}

let callSeq = 1;
function nextToolId(): string {
	return `call_bench_${callSeq++}`;
}

/**
 * Extract the worker's own assignment text, ignoring trailing dynamic messages
 * (such as the shared agent ledger board that lists peer assignments in `fork` mode,
 * where PanCode places `FORK_SEED_BOUNDARY + # Your worker assignment` before
 * dynamic prompt messages).
 */
function extractWorkerTaskText(conv: ParsedConversation): string {
	const stripLedgerTail = (text: string): string => {
		const ledgerIdx = text.indexOf("A shared agent ledger is available");
		return ledgerIdx !== -1 ? text.slice(0, ledgerIdx) : text;
	};
	for (let i = conv.userMessages.length - 1; i >= 0; i -= 1) {
		const msg = conv.userMessages[i] ?? "";
		const assignIdx = msg.lastIndexOf("# Your worker assignment");
		if (assignIdx !== -1) return stripLedgerTail(msg.slice(assignIdx));
		const taskIdx = msg.lastIndexOf("# Your task");
		if (taskIdx !== -1) return stripLedgerTail(msg.slice(taskIdx));
	}
	return stripLedgerTail(conv.lastUserText);
}

function isWorkerRequest(conv: ParsedConversation): boolean {
	if (conv.systemText.includes("You are a PanCode worker")) return true;
	return conv.userMessages.some(
		(msg) =>
			msg.includes("# Your worker assignment") ||
			msg.includes("Inherited conversation context ends above") ||
			msg.includes("End of inherited parent history."),
	);
}

/**
 * Deterministic Scenario Responder.
 *
 * Reads structured `[BENCH:<tag>]` directives from prompts (plus system-prompt role cues
 * for safety judge, compaction summarizer, memory extractor, and worker subagents) so that
 * PanCode's REAL agent loop, REAL tool execution, REAL worker dispatch, REAL compaction,
 * REAL skill activation, REAL gateway calls, and REAL side traffic execute deterministically.
 */
function decideAction(conv: ParsedConversation): ScriptedTurnAction {
	const sysLower = conv.systemText.toLowerCase();
	const user = conv.lastUserText;
	const results = conv.toolResultsThisTurn;
	const step = results.length;

	const isWorkerAgent = isWorkerRequest(conv);
	const isMainAgent =
		!isWorkerAgent && (conv.systemText.includes("# Panos") || conv.systemText.includes("You are Panos"));
	const isMainOrWorker = isMainAgent || isWorkerAgent;
	const workerTask = isWorkerAgent ? extractWorkerTaskText(conv) : user;
	const workerResults = isWorkerAgent && conv.hasWorkerAssignment ? conv.toolResultsAfterAssignment : results;
	const workerStep = workerResults.length;
	const isScoutWorker =
		isWorkerAgent &&
		(conv.systemText.includes("# Scout") ||
			conv.systemText.includes("You are Scout") ||
			workerTask.includes("dispatched scout worker") ||
			conv.userMessages.some((msg) => msg.includes("Agent: scout") || msg.includes("[result contract: scout-report]")));
	const isReviewerWorker =
		isWorkerAgent &&
		(conv.systemText.includes("You are Reviewer") ||
			conv.systemText.includes("# Reviewer") ||
			workerTask.includes("dispatched reviewer worker") ||
			conv.userMessages.some(
				(msg) => msg.includes("Agent: reviewer") || msg.includes("[result contract: review-verdict]"),
			));
	const isVerifierWorker =
		isWorkerAgent &&
		(conv.systemText.includes("# Verifier") ||
			workerTask.includes("dispatched verifier worker") ||
			conv.userMessages.some((msg) => msg.includes("Agent: verifier")) ||
			(conv.allText.includes("PLAYBOOK_CANDIDATE") && conv.allText.includes('"winner"')));

	// 0. Live-prefix compaction (runs on the main agent's prefix with a trailing <compaction-request> user message)
	if (user.includes("<compaction-request>") && user.includes("PanCode's context engine")) {
		const needles = ["NEEDLE_A_7419", "NEEDLE_B_8832"].filter((n) => conv.allText.includes(n));
		const needleLine = needles.length > 0 ? `- Exact facts preserved: ${needles.join(", ")}` : "- (none)";
		return {
			text: [
				"## Goal",
				"Complete deterministic prefix-cache benchmark tasks.",
				"",
				"## Constraints & Preferences",
				"- Preserve all exact literal identifiers.",
				"",
				"## Progress",
				"### Done",
				"- [x] Inspected workspace files and telemetry shards.",
				"",
				"### In Progress",
				"- [ ] Continuing remaining benchmark turns.",
				"",
				"### Blocked",
				"- (none)",
				"",
				"## Key Decisions",
				"- **Checkpoint**: Summarized earlier shard reads to free context window.",
				"",
				"## Next Steps",
				"1. Continue with next user instruction.",
				"",
				"## Critical Context",
				needleLine,
			].join("\n"),
		};
	}

	// 1. Side-role: Safety Judge (NEVER matches main/worker agent prompts)
	if (!isMainOrWorker && conv.systemText.includes("You are the safety judge inside PanCode")) {
		return {
			text: JSON.stringify({
				verdict: "allow",
				rule: "operator-named",
				reason: "Deterministic benchmark safety judge approved the operator-named read/echo command.",
			}),
		};
	}

	// 2. Side-role: Portable Compaction Summarizer (NEVER matches main/worker agent prompts)
	if (
		!isMainOrWorker &&
		(conv.systemText.includes("You are a context summarization assistant.") ||
			user.includes("Create a structured context checkpoint"))
	) {
		const needles = ["NEEDLE_A_7419", "NEEDLE_B_8832"].filter((n) => conv.allText.includes(n));
		const needleLine = needles.length > 0 ? `- Exact facts preserved: ${needles.join(", ")}` : "- (none)";
		return {
			text: [
				"## Goal",
				"Complete deterministic prefix-cache benchmark tasks.",
				"",
				"## Constraints & Preferences",
				"- Preserve all exact literal identifiers.",
				"",
				"## Progress",
				"### Done",
				"- [x] Inspected workspace files and telemetry shards.",
				"",
				"### In Progress",
				"- [ ] Continuing remaining benchmark turns.",
				"",
				"### Blocked",
				"- (none)",
				"",
				"## Key Decisions",
				"- **Checkpoint**: Summarized earlier shard reads to free context window.",
				"",
				"## Next Steps",
				"1. Continue with next user instruction.",
				"",
				"## Critical Context",
				needleLine,
			].join("\n"),
		};
	}

	// 3. Side-role: Semantic title / next-prompt suggestions / memory side-calls (NEVER matches main/worker prompts)
	if (!isMainOrWorker && conv.systemText.includes("You write ultra-concise live titles")) {
		return {
			text: JSON.stringify({ title: "Benchmark session", state: "running" }),
		};
	}

	if (!isMainOrWorker && conv.systemText.includes("You suggest four ultra-concise")) {
		return {
			text: JSON.stringify({ suggestions: ["Continue benchmark"] }),
		};
	}

	if (!isMainOrWorker && sysLower.includes("memory")) {
		return {
			text: JSON.stringify({
				memories: [
					{
						kind: "fact",
						summary: "Benchmark repository uses deterministic test fixtures.",
						confidence: 0.9,
					},
				],
			}),
		};
	}

	// 4. Worker subagents (S2 markers, S9 reviewer/builder/compete-judge/council)
	if (workerTask.includes("MARKER_FILE:")) {
		const match = workerTask.match(/MARKER_FILE:([A-Za-z0-9_./-]+)/u);
		const filePath = match?.[1] ?? "alpha.txt";
		if (workerStep === 0 && conv.toolNames.has("read")) {
			return { toolCalls: [{ id: nextToolId(), name: "read", arguments: { path: filePath, line_numbers: true } }] };
		}
		const content = workerResults.map((r) => r.content).join("\n");
		const tokMatch = content.match(/TOKEN_[A-Z]+_[0-9]+/u);
		const token = tokMatch?.[0] ?? "TOKEN_MISSING";
		if (isScoutWorker) {
			return {
				text: JSON.stringify({
					findings: [{ claim: `Read ${filePath}: ${token}`, path: filePath, line: 1 }],
					needsSplit: false,
					proposedSubtasks: [],
				}),
			};
		}
		return {
			text: JSON.stringify({
				mutatedPaths: [],
				validations: [],
				summary: `Read ${filePath}: ${token}`,
				completion: { state: "done", limitations: [], unverified: [] },
			}),
		};
	}

	if (isReviewerWorker) {
		if (workerStep === 0 && conv.toolNames.has("read")) {
			return { toolCalls: [{ id: nextToolId(), name: "read", arguments: { path: "src/calc.ts", line_numbers: true } }] };
		}
		const packetCites = [...new Set([...user.matchAll(/\bs[0-9]+\.(?:handback|diff)\b/gu)].map((m) => m[0]))].slice(0, 2);
		return {
			text: JSON.stringify({
				verdict: "pass",
				checks: [
					{
						name: "inspect calc",
						passed: true,
						evidence: "Read src/calc.ts line 1-3: compute(x) returns x * 2 + 1 cleanly.",
						...(packetCites.length > 0 ? { cites: packetCites } : {}),
					},
				],
			}),
		};
	}

	if (isVerifierWorker) {
		if (workerStep === 0 && conv.toolNames.has("read")) {
			return { toolCalls: [{ id: nextToolId(), name: "read", arguments: { path: "src/calc.ts", line_numbers: true } }] };
		}
		const packetCites = [...new Set([...user.matchAll(/\bs[0-9]+\.(?:handback|diff)\b/gu)].map((m) => m[0]))].slice(0, 2);
		return {
			text: JSON.stringify({
				winner: 1,
				checks: [
					{
						name: "inspect candidate 1",
						passed: true,
						evidence: "Candidate 1 inspected src/calc.ts and confirmed compute(x) returns x * 2 + 1.",
						...(packetCites.length > 0 ? { cites: packetCites } : {}),
					},
				],
			}),
		};
	}

	if (workerTask.includes("PLAYBOOK_COUNCIL_SEAT")) {
		if (workerStep === 0 && conv.toolNames.has("read")) {
			return { toolCalls: [{ id: nextToolId(), name: "read", arguments: { path: "src/calc.ts", line_numbers: true } }] };
		}
		if (isScoutWorker) {
			return {
				text: JSON.stringify({
					findings: [{ claim: "compute(x) in src/calc.ts returns x * 2 + 1", path: "src/calc.ts", line: 1 }],
					needsSplit: false,
					proposedSubtasks: [],
				}),
			};
		}
		return {
			text: JSON.stringify({
				mutatedPaths: [],
				validations: [],
				summary: "Analyzed src/calc.ts and confirmed compute(x) returns x * 2 + 1.",
				completion: { state: "done", limitations: [], unverified: [] },
			}),
		};
	}

	if (workerTask.includes("PLAYBOOK_REVIEW_BUILDER") || workerTask.includes("PLAYBOOK_CANDIDATE")) {
		if (workerStep === 0 && conv.toolNames.has("read")) {
			return { toolCalls: [{ id: nextToolId(), name: "read", arguments: { path: "src/calc.ts", line_numbers: true } }] };
		}
		return {
			text: JSON.stringify({
				mutatedPaths: [],
				validations: [],
				summary: "Inspected src/calc.ts and confirmed compute(x) returns x * 2 + 1.",
				completion: { state: "done", limitations: [], unverified: [] },
			}),
		};
	}

	// 5. Explicit benchmark directives: `[BENCH:READ:<path>]`
	const readMatches = [...user.matchAll(/\[BENCH:READ:([^\]]+)\]/gu)].map((m) => m[1] ?? "");
	if (readMatches.length > 0 && conv.toolNames.has("read")) {
		if (step < readMatches.length) {
			return {
				toolCalls: [{ id: nextToolId(), name: "read", arguments: { path: readMatches[step] } }],
			};
		}
		const summary = results.map((r) => r.content.slice(0, 120)).join(" | ");
		return { text: `Completed reading ${readMatches.join(", ")}. Summary: ${summary}` };
	}

	// 6. `[BENCH:EDIT:<path>|<old>|<new>]`
	const editMatch = user.match(/\[BENCH:EDIT:([^|]+)\|([^|]+)\|([^\]]+)\]/u);
	if (editMatch) {
		const [, path, oldText, newText] = editMatch;
		if (step === 0 && conv.toolNames.has("edit") && path && oldText !== undefined && newText !== undefined) {
			return {
				toolCalls: [
					{
						id: nextToolId(),
						name: "edit",
						arguments: { path, edits: [{ oldText, newText }] },
					},
				],
			};
		}
		if (!conv.toolNames.has("edit")) {
			return { text: `Edit skipped because edit tool is not admitted in this turn's ceiling.` };
		}
		return { text: `Edited ${path} successfully.` };
	}

	// 7. `[BENCH:BASH:<command>]`
	const bashMatch = user.match(/\[BENCH:BASH:([^\]]+)\]/u);
	if (bashMatch) {
		const cmd = bashMatch[1] ?? "true";
		if (step === 0 && conv.toolNames.has("bash")) {
			return {
				toolCalls: [{ id: nextToolId(), name: "bash", arguments: { command: cmd } }],
			};
		}
		const out = results[0]?.content ?? "";
		return { text: `Command completed: ${out.slice(0, 200)}` };
	}

	// 8. `[BENCH:SKILL:<name>]`
	const skillMatch = user.match(/\[BENCH:SKILL:([^\]]+)\]/u);
	if (skillMatch) {
		const skillName = skillMatch[1] ?? "bench-marker";
		if (step === 0 && conv.toolNames.has("context")) {
			return {
				toolCalls: [{ id: nextToolId(), name: "context", arguments: { scope: "skills", name: skillName } }],
			};
		}
		return { text: `[BENCH-MARKER:OK] Activated skill ${skillName} and applied header rule.` };
	}

	// 9. `[BENCH:GATEWAY]`
	if (user.includes("[BENCH:GATEWAY]")) {
		if (step === 0 && conv.toolNames.has("gateway")) {
			return {
				toolCalls: [{ id: nextToolId(), name: "gateway", arguments: { op: "find", query: "ls" } }],
			};
		}
		if (step === 1 && conv.toolNames.has("gateway")) {
			return {
				toolCalls: [
					{ id: nextToolId(), name: "gateway", arguments: { op: "call", capability: "ls", args: { path: "." } } },
				],
			};
		}
		return { text: `Gateway discovery and ls capability executed: ${(results[1]?.content ?? "").slice(0, 200)}` };
	}

	// 10. `[BENCH:DISPATCH:<mode>]` (S2: isolated, splice, fork — 3 parallel read-only scouts)
	const dispatchMatch = user.match(/\[BENCH:DISPATCH:(isolated|splice|fork)\]/u);
	if (dispatchMatch) {
		const mode = dispatchMatch[1] ?? "isolated";
		if (step === 0 && conv.toolNames.has("dispatch")) {
			return {
				toolCalls: [
					{
						id: nextToolId(),
						name: "dispatch",
						arguments: {
							mode: "parallel",
							context: { mode },
							tasks: [
								{
									agent: "scout",
									task: "MARKER_FILE:alpha.txt Read alpha.txt and report its exact TOKEN.",
									intent: { read_roots: ["."] },
									context: { mode },
								},
								{
									agent: "scout",
									task: "MARKER_FILE:beta.txt Read beta.txt and report its exact TOKEN.",
									intent: { read_roots: ["."] },
									context: { mode },
								},
								{
									agent: "scout",
									task: "MARKER_FILE:gamma.txt Read gamma.txt and report its exact TOKEN.",
									intent: { read_roots: ["."] },
									context: { mode },
								},
							],
						},
					},
				],
			};
		}
		const combined = results.map((r) => r.content).join("\n");
		const tokens = [...new Set([...combined.matchAll(/TOKEN_[A-Z]+_[0-9]+/gu)].map((m) => m[0]))];
		return {
			text: `Dispatched 3 ${mode} subagents. Collected tokens: ${tokens.join(", ")}.`,
		};
	}

	// 11. `[BENCH:PLAYBOOK:<review|compete|council>]` (S9)
	const playbookMatch = user.match(/\[BENCH:PLAYBOOK:(review|compete|council)\]/u);
	if (playbookMatch) {
		const kind = playbookMatch[1] ?? "review";
		if (step === 0 && conv.toolNames.has("dispatch")) {
			if (kind === "review") {
				return {
					toolCalls: [
						{
							id: nextToolId(),
							name: "dispatch",
							arguments: {
								agent: "coder",
								task:
									"PLAYBOOK_REVIEW_BUILDER Review and verify src/calc.ts compute(x) implementation and report its invariants.",
								review: { reviewer: "reviewer", max_cycles: 1 },
							},
						},
					],
				};
			}
			if (kind === "compete") {
				return {
					toolCalls: [
						{
							id: nextToolId(),
							name: "dispatch",
							arguments: {
								mode: "compete",
								candidates: 2,
								agent: "coder",
								task: "PLAYBOOK_CANDIDATE Inspect src/calc.ts and confirm compute(x) returns x * 2 + 1.",
							},
						},
					],
				};
			}
			return {
				toolCalls: [
					{
						id: nextToolId(),
						name: "dispatch",
						arguments: {
							mode: "council",
							members: [
								{ label: "seat_1", agent: "scout" },
								{ label: "seat_2", agent: "scout" },
							],
							synthesis: "none",
							rounds: 1,
							task: "PLAYBOOK_COUNCIL_SEAT Inspect src/calc.ts and report compute(x) behavior.",
						},
					},
				],
			};
		}
		return {
			text: `Playbook ${kind} settled with valid verdict (${kind === "review" ? "review-verdict" : kind === "compete" ? "judge-verdict" : "council-report"}).`,
		};
	}

	// 12. `[BENCH:CONSULT]` (S10 System One)
	if (user.includes("[BENCH:CONSULT]")) {
		if (step === 0 && conv.toolNames.has("consult")) {
			return {
				toolCalls: [
					{
						id: nextToolId(),
						name: "consult",
						arguments: {
							question: "Should we proceed with the deterministic benchmark step?",
							options: ["proceed", "defer"],
						},
					},
				],
			};
		}
		return { text: `Consult completed: ${(results[0]?.content ?? "proceed").slice(0, 200)}` };
	}

	// 13. `[BENCH:RECALL:<token1,token2>]`
	const recallMatch = user.match(/\[BENCH:RECALL:([^\]]+)\]/u);
	if (recallMatch) {
		const requested = (recallMatch[1] ?? "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
		const priorText = conv.cacheSegments.slice(0, -1).join("\n");
		const found = requested.filter((tok) => priorText.includes(tok));
		return {
			text: `Recalled facts: ${found.length > 0 ? found.join(", ") : "(none found in context)"}.`,
		};
	}

	// 14. `[BENCH:SLEEP:<ms>|<secret>]` (S6 in-turn pause via bash sleep)
	const sleepMatch = user.match(/\[BENCH:SLEEP:(\d+)\|([^\]]+)\]/u);
	if (sleepMatch) {
		const ms = Number(sleepMatch[1] ?? "2750");
		const secret = sleepMatch[2] ?? "PAUSE_TOKEN";
		const sec = (ms / 1000).toFixed(2);
		if (step === 0 && conv.toolNames.has("bash")) {
			return {
				toolCalls: [{ id: nextToolId(), name: "bash", arguments: { command: `sleep ${sec} && echo SLEPT_${ms}` } }],
			};
		}
		return { text: `In-turn pause (${ms}ms) finished. Secret preserved: ${secret}.` };
	}

	// Default deterministic acknowledgement.
	return { text: `Acknowledged: ${user.slice(0, 160)}` };
}

function writeAnthropicSse(
	res: ServerResponse,
	modelId: string,
	outcome: CacheOutcome,
	action: ScriptedTurnAction,
): void {
	const msgId = `msg_bench_${callSeq++}`;
	const outputTokens = Math.max(8, tokenizeDeterministic(action.text ?? JSON.stringify(action.toolCalls ?? [])).length);
	const writeEvent = (event: string, data: unknown) => {
		res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
	};

	res.writeHead(200, {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-cache",
		"x-pancode-bench-mock": "anthropic-messages-sse",
	});

	writeEvent("message_start", {
		type: "message_start",
		message: {
			id: msgId,
			type: "message",
			role: "assistant",
			model: modelId,
			content: [],
			stop_reason: null,
			stop_sequence: null,
			usage: {
				input_tokens: outcome.uncachedInputTokens,
				cache_creation_input_tokens: outcome.cacheWriteTokens,
				cache_read_input_tokens: outcome.cachedTokens,
				cache_creation: {
					ephemeral_5m_input_tokens: outcome.cacheWriteTokens,
					ephemeral_1h_input_tokens: 0,
				},
				output_tokens: 1,
			},
		},
	});

	let blockIndex = 0;
	if (action.text && action.text.length > 0) {
		writeEvent("content_block_start", {
			type: "content_block_start",
			index: blockIndex,
			content_block: { type: "text", text: "" },
		});
		writeEvent("content_block_delta", {
			type: "content_block_delta",
			index: blockIndex,
			delta: { type: "text_delta", text: action.text },
		});
		writeEvent("content_block_stop", { type: "content_block_stop", index: blockIndex });
		blockIndex += 1;
	}

	const toolCalls = action.toolCalls ?? [];
	for (const tc of toolCalls) {
		writeEvent("content_block_start", {
			type: "content_block_start",
			index: blockIndex,
			content_block: { type: "tool_use", id: tc.id, name: tc.name, input: {} },
		});
		writeEvent("content_block_delta", {
			type: "content_block_delta",
			index: blockIndex,
			delta: { type: "input_json_delta", partial_json: JSON.stringify(tc.arguments) },
		});
		writeEvent("content_block_stop", { type: "content_block_stop", index: blockIndex });
		blockIndex += 1;
	}

	writeEvent("message_delta", {
		type: "message_delta",
		delta: { stop_reason: toolCalls.length > 0 ? "tool_use" : "end_turn", stop_sequence: null },
		usage: { output_tokens: outputTokens },
	});
	writeEvent("message_stop", { type: "message_stop" });
	res.end();
}

function writeOpenAiResponsesSse(
	res: ServerResponse,
	modelId: string,
	outcome: CacheOutcome,
	action: ScriptedTurnAction,
): void {
	const respId = `resp_bench_${callSeq++}`;
	const outputTokens = Math.max(8, tokenizeDeterministic(action.text ?? JSON.stringify(action.toolCalls ?? [])).length);
	const writeEvent = (event: string, data: unknown) => {
		res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
	};

	res.writeHead(200, {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-cache",
		"x-pancode-bench-mock": "openai-responses-sse",
	});

	writeEvent("response.created", {
		type: "response.created",
		response: { id: respId, object: "response", status: "in_progress", model: modelId, output: [] },
	});

	const outputItems: unknown[] = [];
	let outputIndex = 0;

	if (action.text && action.text.length > 0) {
		const itemId = `msg_item_${callSeq++}`;
		const msgItem = {
			id: itemId,
			type: "message",
			status: "completed",
			role: "assistant",
			content: [{ type: "output_text", text: action.text, annotations: [] }],
		};
		writeEvent("response.output_item.added", {
			type: "response.output_item.added",
			output_index: outputIndex,
			item: { id: itemId, type: "message", status: "in_progress", role: "assistant", content: [] },
		});
		writeEvent("response.content_part.added", {
			type: "response.content_part.added",
			item_id: itemId,
			output_index: outputIndex,
			content_index: 0,
			part: { type: "output_text", text: "", annotations: [] },
		});
		writeEvent("response.output_text.delta", {
			type: "response.output_text.delta",
			item_id: itemId,
			output_index: outputIndex,
			content_index: 0,
			delta: action.text,
		});
		writeEvent("response.output_text.done", {
			type: "response.output_text.done",
			item_id: itemId,
			output_index: outputIndex,
			content_index: 0,
			text: action.text,
		});
		writeEvent("response.content_part.done", {
			type: "response.content_part.done",
			item_id: itemId,
			output_index: outputIndex,
			content_index: 0,
			part: { type: "output_text", text: action.text, annotations: [] },
		});
		writeEvent("response.output_item.done", {
			type: "response.output_item.done",
			output_index: outputIndex,
			item: msgItem,
		});
		outputItems.push(msgItem);
		outputIndex += 1;
	}

	for (const tc of action.toolCalls ?? []) {
		const itemId = `fc_${callSeq++}`;
		const argsJson = JSON.stringify(tc.arguments);
		const fcItem = {
			id: itemId,
			type: "function_call",
			status: "completed",
			call_id: tc.id,
			name: tc.name,
			arguments: argsJson,
		};
		writeEvent("response.output_item.added", {
			type: "response.output_item.added",
			output_index: outputIndex,
			item: { id: itemId, type: "function_call", status: "in_progress", call_id: tc.id, name: tc.name, arguments: "" },
		});
		writeEvent("response.function_call_arguments.delta", {
			type: "response.function_call_arguments.delta",
			item_id: itemId,
			output_index: outputIndex,
			delta: argsJson,
		});
		writeEvent("response.function_call_arguments.done", {
			type: "response.function_call_arguments.done",
			item_id: itemId,
			output_index: outputIndex,
			arguments: argsJson,
		});
		writeEvent("response.output_item.done", {
			type: "response.output_item.done",
			output_index: outputIndex,
			item: fcItem,
		});
		outputItems.push(fcItem);
		outputIndex += 1;
	}

	writeEvent("response.completed", {
		type: "response.completed",
		response: {
			id: respId,
			object: "response",
			status: "completed",
			model: modelId,
			output: outputItems,
			usage: {
				input_tokens: outcome.promptTokens,
				input_tokens_details: {
					cached_tokens: outcome.cachedTokens,
					cache_write_tokens: 0,
				},
				output_tokens: outputTokens,
				output_tokens_details: { reasoning_tokens: 0 },
				total_tokens: outcome.promptTokens + outputTokens,
			},
		},
	});
	res.end();
}

function writeOpenAiCompletionsSse(
	res: ServerResponse,
	modelId: string,
	engine: MockEngineKind,
	outcome: CacheOutcome,
	action: ScriptedTurnAction,
): void {
	const id = `chatcmpl_bench_${callSeq++}`;
	const created = Math.floor(Date.now() / 1000);
	const outputTokens = Math.max(8, tokenizeDeterministic(action.text ?? JSON.stringify(action.toolCalls ?? [])).length);
	const toolCalls = action.toolCalls ?? [];

	res.writeHead(200, {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-cache",
		"x-pancode-bench-mock": `${engine}-completions-sse`,
	});

	if (action.text && action.text.length > 0) {
		res.write(
			`data: ${JSON.stringify({
				id,
				object: "chat.completion.chunk",
				created,
				model: modelId,
				choices: [{ index: 0, delta: { role: "assistant", content: action.text }, finish_reason: null }],
			})}\n\n`,
		);
	}

	if (toolCalls.length > 0) {
		res.write(
			`data: ${JSON.stringify({
				id,
				object: "chat.completion.chunk",
				created,
				model: modelId,
				choices: [
					{
						index: 0,
						delta: {
							role: "assistant",
							tool_calls: toolCalls.map((tc, index) => ({
								index,
								id: tc.id,
								type: "function",
								function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
							})),
						},
						finish_reason: null,
					},
				],
			})}\n\n`,
		);
	}

	const timings =
		engine === "llamacpp" || engine === "llama-swap"
			? { cache_n: outcome.cachedTokens, prompt_n: outcome.uncachedInputTokens, predicted_n: outputTokens }
			: undefined;

	res.write(
		`data: ${JSON.stringify({
			id,
			object: "chat.completion.chunk",
			created,
			model: modelId,
			choices: [{ index: 0, delta: {}, finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop" }],
			usage: {
				prompt_tokens: outcome.promptTokens,
				completion_tokens: outputTokens,
				total_tokens: outcome.promptTokens + outputTokens,
				prompt_tokens_details: { cached_tokens: outcome.cachedTokens },
			},
			...(timings ? { timings } : {}),
		})}\n\n`,
	);
	res.write("data: [DONE]\n\n");
	res.end();
}

function handleSystemOneRequest(body: Record<string, unknown>, res: ServerResponse): void {
	const questions = (body.questions ?? {}) as Record<
		string,
		{ type?: string; criteria?: Record<string, unknown> | unknown[] }
	>;
	const answers: Record<string, unknown> = {};
	for (const [id, q] of Object.entries(questions)) {
		if (q.type === "choice" && q.criteria && !Array.isArray(q.criteria)) {
			const keys = Object.keys(q.criteria);
			const chosen = keys[0] ?? "proceed";
			const probabilities: Record<string, number> = {};
			for (const k of keys) probabilities[k] = k === chosen ? 0.92 : 0.08 / Math.max(1, keys.length - 1);
			answers[id] = { type: "choice", choice: chosen, probabilities, confidence: 0.92 };
		} else if (q.type === "score" && Array.isArray(q.criteria)) {
			const len = Math.max(1, q.criteria.length);
			const probabilities: Record<string, number> = {};
			for (let i = 0; i < len; i += 1) probabilities[String(i)] = i === len - 1 ? 1 : 0;
			answers[id] = { type: "score", score: len - 1, probabilities, confidence: 0.9 };
		} else {
			answers[id] = { type: "noul", noul: 0.9 };
		}
	}
	res.writeHead(200, {
		"content-type": "application/json",
		"x-pancode-bench-mock": "systemone-v1",
	});
	res.end(
		JSON.stringify({
			model: "systemone-mock-v1",
			answers,
			usage: { input_tokens: 128, output_tokens: 24 },
		}),
	);
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			try {
				const raw = Buffer.concat(chunks).toString("utf8");
				resolve(raw.trim().length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {});
			} catch (err) {
				reject(err);
			}
		});
		req.on("error", reject);
	});
}

export interface MockClusterHandle {
	baseUrls: Record<string, string>;
	systemOneBaseUrl: string;
	connectionsConfig: Array<Record<string, unknown>>;
	resetCaches: () => void;
	close: () => Promise<void>;
}

/**
 * Starts a local `127.0.0.1:0` loopback HTTP/SSE server for the requested fixture route profiles
 * plus a secondary model/connection for S8 and a `/v1/systemone` endpoint for S10.
 */
export async function startMockProviderCluster(
	profiles: readonly MockRouteProfile[],
	options: {
		ttlMs: number;
		prefillMsPerKtok?: number;
		secondaryModelId?: string;
	},
): Promise<MockClusterHandle> {
	const sims = new Map<string, PrefixCacheSimulator>();
	const profileByConn = new Map<string, MockRouteProfile>();

	for (const p of profiles) {
		profileByConn.set(p.connectionId, p);
		sims.set(p.connectionId, new PrefixCacheSimulator(p.engine, p.minCacheTokens, p.granularityTokens, options.ttlMs));
	}

	const server: Server = createServer(async (req, res) => {
		try {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			const pathname = url.pathname;

			// System One `/v1/systemone`, `/systemone-mock/v1/systemone`, `/systemone-mock/v1/models`, `/systemone-mock/health`
			if (
				pathname === "/v1/systemone" ||
				pathname === "/systemone/v1/systemone" ||
				pathname === "/systemone-mock/v1/systemone"
			) {
				if (req.method === "HEAD") {
					res.writeHead(200);
					res.end();
					return;
				}
				const body = await readJsonBody(req);
				handleSystemOneRequest(body, res);
				return;
			}
			if (req.method === "GET" && pathname === "/systemone-mock/v1/models") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ models: [{ name: "systemone-mock-v1" }] }));
				return;
			}
			if (req.method === "GET" && (pathname === "/systemone-mock/health" || pathname === "/health")) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ status: "ok" }));
				return;
			}

			// Parse `/<connectionId>/...`
			const segments = pathname.split("/").filter(Boolean);
			const connId = segments[0] ?? profiles[0]?.connectionId ?? "anthropic-mock";
			const restPath = `/${segments.slice(1).join("/")}`;
			const profile = profileByConn.get(connId) ?? profiles[0];
			const sim = sims.get(connId) ?? sims.values().next().value;

			if (!profile || !sim) {
				res.writeHead(404, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "Unknown mock connection" }));
				return;
			}

			// Health / probe / model listing / version / props endpoints.
			if (req.method === "HEAD") {
				res.writeHead(200);
				res.end();
				return;
			}

			if (req.method === "GET" && (restPath === "/health" || restPath === "/v1/health")) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ status: "ok" }));
				return;
			}

			if (req.method === "GET" && restPath === "/props") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						total_slots: 16,
						default_generation_settings: { n_ctx: profile.contextWindow },
					}),
				);
				return;
			}

			if (req.method === "GET" && (restPath === "/version" || restPath === "/v1/version")) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ version: profile.engine === "vllm" ? "0.8.5-bench-mock" : "1.0.0-bench-mock" }));
				return;
			}

			if (req.method === "GET" && (restPath === "/models" || restPath === "/v1/models")) {
				const models = [profile.modelId];
				if (options.secondaryModelId && options.secondaryModelId !== profile.modelId) {
					models.push(options.secondaryModelId);
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						object: "list",
						data: models.map((id) => ({ id, object: "model", owned_by: "prefix-cache-bench" })),
					}),
				);
				return;
			}

			if (req.method !== "POST") {
				res.writeHead(405, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "Method not allowed" }));
				return;
			}

			const body = await readJsonBody(req);
			const modelId = typeof body.model === "string" && body.model.length > 0 ? body.model : profile.modelId;

			const isAnthropic = restPath.endsWith("/messages");
			const isOpenAiResponses = restPath.endsWith("/responses");

			const conv = isAnthropic
				? parseAnthropicRequest(body)
				: isOpenAiResponses
					? parseOpenAiResponsesRequest(body)
					: parseOpenAiCompletionsRequest(body);

			const tokens: string[] = [];
			for (const seg of conv.cacheSegments) {
				tokens.push(...tokenizeDeterministic(seg));
			}
			const routingKey =
				typeof body.prompt_cache_key === "string"
					? body.prompt_cache_key
					: typeof req.headers["session-id"] === "string"
						? req.headers["session-id"]
						: undefined;
			const cachePrompt = typeof body.cache_prompt === "boolean" ? body.cache_prompt : true;

			const outcome = sim.evaluate({
				modelId,
				tokens,
				ttlMs: options.ttlMs,
				cachePrompt,
				...(routingKey ? { routingKey } : {}),
			});

			const prefillDelayMs =
				options.prefillMsPerKtok && options.prefillMsPerKtok > 0
					? Math.min(250, Math.round((outcome.uncachedInputTokens / 1000) * options.prefillMsPerKtok))
					: 0;
			if (prefillDelayMs > 0) {
				await new Promise((r) => setTimeout(r, prefillDelayMs));
			}

			const action = decideAction(conv);

			if (isAnthropic) {
				writeAnthropicSse(res, modelId, outcome, action);
			} else if (isOpenAiResponses) {
				writeOpenAiResponsesSse(res, modelId, outcome, action);
			} else {
				writeOpenAiCompletionsSse(res, modelId, profile.engine, outcome, action);
			}
		} catch (error) {
			res.writeHead(500, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
		}
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});

	const addr = server.address() as AddressInfo;
	const rootUrl = `http://127.0.0.1:${addr.port}`;
	const baseUrls: Record<string, string> = {};
	const connectionsConfig: Array<Record<string, unknown>> = [];

	for (const p of profiles) {
		const isOpenAiFamily = p.runtime !== "anthropic-compat";
		const url = isOpenAiFamily ? `${rootUrl}/${p.connectionId}/v1` : `${rootUrl}/${p.connectionId}`;
		baseUrls[p.connectionId] = url;
		const wireModels = [p.modelId];
		if (options.secondaryModelId && options.secondaryModelId !== p.modelId) {
			wireModels.push(options.secondaryModelId);
		}
		connectionsConfig.push({
			id: p.connectionId,
			runtime: p.runtime,
			url,
			auth: { apiKeyEnvVar: BENCH_MOCK_API_KEY_ENV },
			defaultModel: p.modelId,
			wireModels,
			maxConcurrentRequests: 16,
			capabilities: {
				chat: true,
				tools: true,
				contextWindow: p.contextWindow,
				maxTokens: 4096,
			},
			pricing: p.pricing,
		});
	}

	const systemOneBaseUrl = `${rootUrl}/systemone-mock/v1`;
	if (!profiles.some((p) => p.connectionId === "systemone-mock")) {
		connectionsConfig.push({
			id: "systemone-mock",
			runtime: "systemone",
			url: systemOneBaseUrl,
			auth: { apiKeyEnvVar: BENCH_MOCK_API_KEY_ENV },
			defaultModel: "systemone-mock-v1",
			wireModels: ["systemone-mock-v1"],
		});
	}

	return {
		baseUrls,
		systemOneBaseUrl,
		connectionsConfig,
		resetCaches: () => {
			for (const sim of sims.values()) sim.reset();
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
			}),
	};
}
