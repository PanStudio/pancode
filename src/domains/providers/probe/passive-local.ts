// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Passive, read-only loopback model-server reader (#66).
 *
 * Reads candidate model IDs from unconfigured fixed loopback origins under one
 * shared deadline, with no redirects, no credentials, and strict body/row/ID
 * bounds. Never saves, caches, adopts, prompts, or starts anything.
 */
import { canonicalEndpointUrl } from "../../../core/endpoint-key.js";
import { timeoutAbortReason } from "../../../core/timeout-reason.js";
import { offeredAsChatModel } from "../model-discovery.js";
import type { CapabilityFlags } from "../types/capability-flags.js";
import { probeJson } from "./http.js";

export type PassiveLocalRuntimeId =
	| "llamacpp"
	| "vllm"
	| "sglang"
	| "ollama"
	| "lmstudio"
	| "litellm"
	| "openai-compat";

/** One unconfigured loopback candidate ID returned by passive discovery (#66). */
export interface PassiveLocalCandidate {
	readonly url: string;
	readonly runtimeId: PassiveLocalRuntimeId;
	readonly modelId: string;
}

export interface PassiveLocalScanOptions {
	/** Shared deadline in ms covering every request and body read (default 400 ms). */
	readonly timeoutMs?: number;
	/** Custom fetch implementation for tests; wrapped with redirect, credential, and body guards. */
	readonly fetch?: typeof globalThis.fetch;
	/** Optional loopback port allowlist override (always fixed to http://127.0.0.1, deduplicated and sorted). */
	readonly ports?: ReadonlyArray<number>;
}

/**
 * Fixed loopback ports for passive unconfigured-server discovery (#66):
 * existing DEFAULT_PORTS ports (1234, 4000, 8000, 8080, 11434, 30000) plus
 * 1337 and 5001, deduplicated and sorted in numeric port order.
 */
export const PASSIVE_LOCAL_PORTS: readonly number[] = [1234, 1337, 4000, 5001, 8000, 8080, 11434, 30000];

const OLLAMA_PORT = 11434;
const PASSIVE_LOCAL_TIMEOUT_MS = 400;

/** A local model list is a few kilobytes; cap passive responses at 1 MiB (#66). */
const PASSIVE_BODY_LIMIT = 1024 * 1024;

/** Per-origin row inspection cap so an adversarial listener cannot stall passive scans (#66). */
const MAX_ROWS_PER_ORIGIN = 4096;

/** Maximum accepted wire ID length; longer IDs are rejected rather than truncated into another ID (#66). */
const MAX_MODEL_ID_LENGTH = 1024;

/** Maximum `owned_by` length inspected before discarding oversize owner strings (#66). */
const MAX_OWNER_LENGTH = 128;

/** Bounds for per-row modality metadata inspection (#66). */
const MAX_MODALITY_STRING_LENGTH = 64;
const MAX_MODALITY_LIST_LENGTH = 32;

/**
 * Control, format (bidi, zero-width), and line/paragraph separator characters.
 * A probed loopback listener may belong to another local user, so candidate IDs
 * carrying unshowable characters are rejected (#66).
 */
const UNSHOWABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * Positive native runtime evidence carried on a `/v1/models` row's own `owned_by` (#66).
 * Without positive evidence (or Ollama's `/api/tags` shape), a listing stays generic `openai-compat`.
 */
const NATIVE_OWNED_BY_RUNTIMES: ReadonlyMap<string, PassiveLocalRuntimeId> = new Map([
	["llamacpp", "llamacpp"],
	["vllm", "vllm"],
	["sglang", "sglang"],
	["ollama", "ollama"],
	["lmstudio", "lmstudio"],
	["litellm", "litellm"],
]);

const NON_CHAT_MODES = new Set([
	"audio",
	"audio_speech",
	"audio_transcription",
	"diffusion",
	"image",
	"image_generation",
	"image-generation",
	"moderation",
	"ocr",
	"speech",
	"stt",
	"text-to-image",
	"text-to-speech",
	"automatic-speech-recognition",
	"audio-classification",
	"transcription",
	"tts",
	"whisper",
]);

const EMBEDDING_TAGS = new Set(["embed", "embedding", "embeddings", "feature-extraction", "sentence-similarity"]);
const RERANK_TAGS = new Set(["rerank", "reranker", "score", "text-classification"]);
const EXPLICIT_CHAT_MODES = new Set(["chat", "llm", "vlm"]);

interface PassiveOrigin {
	readonly url: string;
	readonly path: "/api/tags" | "/v1/models";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize a configured connection URL for pre-probe loopback exclusion (#66).
 * Collapses `localhost`, `127.0.0.1`, and `::1`, default ports, and a trailing `/v1` mount.
 */
export function normalizePassiveOriginKey(raw: string | null | undefined): string | null {
	const canonical = canonicalEndpointUrl(raw);
	if (canonical === null) return null;
	const url = new URL(canonical);
	const bareHost = url.hostname.replace(/\.$/u, "");
	const host =
		bareHost === "localhost" || bareHost === "127.0.0.1" || bareHost === "[::1]" || bareHost === "::1"
			? "127.0.0.1"
			: url.hostname;
	const path = url.pathname === "/" ? "" : url.pathname;
	return `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}${path}`;
}

function normalizedPorts(ports: ReadonlyArray<number> | undefined): number[] {
	const source = ports ?? PASSIVE_LOCAL_PORTS;
	const unique = new Set<number>();
	for (const port of source) {
		if (Number.isInteger(port) && port >= 1 && port <= 65535) unique.add(port);
	}
	return [...unique].sort((a, b) => a - b);
}

function validateCandidateModelId(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	if (raw.length === 0 || raw.length > MAX_MODEL_ID_LENGTH) return null;
	if (raw.trim().length === 0) return null;
	if (UNSHOWABLE.test(raw)) return null;
	return raw;
}

function normalizeOwnedBy(raw: unknown): string | undefined {
	if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_OWNER_LENGTH) return undefined;
	if (UNSHOWABLE.test(raw)) return undefined;
	const normalized = raw.trim().toLowerCase();
	return normalized.length > 0 ? normalized : undefined;
}

function boundedTag(raw: unknown): string | undefined {
	if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_MODALITY_STRING_LENGTH) return undefined;
	const normalized = raw.trim().toLowerCase();
	return normalized.length > 0 ? normalized : undefined;
}

function boundedTagList(raw: unknown): string[] | null {
	if (!Array.isArray(raw) || raw.length === 0) return null;
	const out: string[] = [];
	const limit = Math.min(raw.length, MAX_MODALITY_LIST_LENGTH);
	for (let i = 0; i < limit; i += 1) {
		const tag = boundedTag(raw[i]);
		if (tag !== undefined) out.push(tag);
	}
	return out.length > 0 ? out : null;
}

function applyModeOrTypeTag(tag: string | undefined, caps: Partial<CapabilityFlags>): void {
	if (tag === undefined) return;
	if (EMBEDDING_TAGS.has(tag)) {
		caps.chat = false;
		caps.embeddings = true;
	} else if (RERANK_TAGS.has(tag)) {
		caps.chat = false;
		caps.rerank = true;
	} else if (NON_CHAT_MODES.has(tag)) {
		caps.chat = false;
	} else if (EXPLICIT_CHAT_MODES.has(tag) && caps.chat === undefined) {
		caps.chat = true;
	}
}

function applyModalityList(list: ReadonlyArray<string> | null, caps: Partial<CapabilityFlags>): void {
	if (!list) return;
	const hasText = list.includes("text");
	const hasEmbedding = list.some((entry) => EMBEDDING_TAGS.has(entry));
	const hasRerank = list.some((entry) => RERANK_TAGS.has(entry));
	if (hasEmbedding && !hasText) {
		caps.chat = false;
		caps.embeddings = true;
	} else if (hasRerank && !hasText) {
		caps.chat = false;
		caps.rerank = true;
	} else if (!hasText) {
		// Non-text-only modality lists (e.g. image/audio) are not chat candidates.
		caps.chat = false;
	}
}

/**
 * Extract per-row modality/type evidence from a model-list row when present (#66).
 * Only positive evidence sets flags; absence leaves `offeredAsChatModel`'s name heuristic in charge.
 */
function rowModalityCapabilities(row: Record<string, unknown>): Partial<CapabilityFlags> | undefined {
	const caps: Partial<CapabilityFlags> = {};
	applyModeOrTypeTag(boundedTag(row.mode), caps);
	applyModeOrTypeTag(boundedTag(row.type), caps);
	applyModeOrTypeTag(boundedTag(row.task), caps);
	applyModeOrTypeTag(boundedTag(row.pipeline_tag), caps);

	const architecture = isRecord(row.architecture) ? row.architecture : null;
	applyModalityList(boundedTagList(row.output_modalities), caps);
	applyModalityList(boundedTagList(architecture?.output_modalities), caps);
	applyModalityList(boundedTagList(row.modalities), caps);

	if (isRecord(row.capabilities)) {
		if (row.capabilities.embeddings === true || row.capabilities.embedding === true) {
			caps.embeddings = true;
			caps.chat = false;
		}
		if (row.capabilities.rerank === true) {
			caps.rerank = true;
			caps.chat = false;
		}
		if (row.capabilities.chat === false) caps.chat = false;
		else if (row.capabilities.chat === true && caps.chat === undefined) caps.chat = true;
	} else {
		const capList = boundedTagList(row.capabilities);
		if (capList) {
			const hasChatOrCompletion = capList.includes("chat") || capList.includes("completion");
			if (capList.some((entry) => EMBEDDING_TAGS.has(entry)) && !hasChatOrCompletion) {
				caps.embeddings = true;
				caps.chat = false;
			}
			if (capList.some((entry) => RERANK_TAGS.has(entry)) && !hasChatOrCompletion) {
				caps.rerank = true;
				caps.chat = false;
			}
			if (capList.includes("chat") && caps.chat === undefined) caps.chat = true;
		}
	}

	return Object.keys(caps).length > 0 ? caps : undefined;
}

function isNullBodyStatus(status: number): boolean {
	return status === 204 || status === 205 || status === 304;
}

async function cancelQuietly(
	target: { cancel(reason?: unknown): Promise<void> } | null | undefined,
	reason?: unknown,
): Promise<void> {
	try {
		await target?.cancel(reason);
	} catch {
		// Stream is already closed, errored, or aborted.
	}
}

/** Enforce the 1 MiB body limit and shared abort deadline on a fetched response stream (#66). */
function boundResponseBody(response: Response, maxBytes: number, signal: AbortSignal): Response {
	const declared = Number(response.headers.get("content-length") ?? Number.NaN);
	if (Number.isFinite(declared) && declared > maxBytes) {
		void cancelQuietly(response.body);
		throw new Error(`passive probe body exceeds ${maxBytes} bytes`);
	}
	if (!response.ok || !response.body || isNullBodyStatus(response.status)) {
		return response;
	}
	const upstream = response.body.getReader();
	let total = 0;
	const onAbort = () => {
		void cancelQuietly(upstream);
	};
	if (signal.aborted) {
		onAbort();
		throw new Error("passive probe deadline exceeded");
	}
	signal.addEventListener("abort", onAbort, { once: true });
	const bounded = new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				if (signal.aborted) {
					signal.removeEventListener("abort", onAbort);
					await cancelQuietly(upstream);
					controller.error(new Error("passive probe deadline exceeded"));
					return;
				}
				const next = await upstream.read();
				if (signal.aborted) {
					signal.removeEventListener("abort", onAbort);
					controller.error(new Error("passive probe deadline exceeded"));
					return;
				}
				if (next.done) {
					signal.removeEventListener("abort", onAbort);
					controller.close();
					return;
				}
				total += next.value.byteLength;
				if (total > maxBytes) {
					signal.removeEventListener("abort", onAbort);
					await cancelQuietly(upstream);
					controller.error(new Error(`passive probe body exceeds ${maxBytes} bytes`));
					return;
				}
				controller.enqueue(next.value);
			} catch (err) {
				signal.removeEventListener("abort", onAbort);
				await cancelQuietly(upstream);
				controller.error(err);
			}
		},
		async cancel(reason) {
			signal.removeEventListener("abort", onAbort);
			await cancelQuietly(upstream, reason);
		},
	});
	return new Response(bounded, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

/** Wrap fetch for `probeJson` with GET-only, no redirects, no credentials, and the 1 MiB cap (#66). */
function passiveFetchWithGuards(
	baseFetch: typeof globalThis.fetch,
	deadlineSignal: AbortSignal,
): typeof globalThis.fetch {
	return async (input, init) => {
		const requestInit: RequestInit = {
			method: "GET",
			redirect: "error",
			credentials: "omit",
			signal: init?.signal ?? deadlineSignal,
		};
		const response = await baseFetch(input, requestInit);
		return boundResponseBody(response, PASSIVE_BODY_LIMIT, deadlineSignal);
	};
}

function parseOriginCandidates(origin: PassiveOrigin, body: unknown): PassiveLocalCandidate[] {
	if (!isRecord(body)) return [];
	const rawRows = origin.path === "/api/tags" ? body.models : body.data;
	if (!Array.isArray(rawRows)) return [];

	const seen = new Set<string>();
	const candidates: PassiveLocalCandidate[] = [];
	const limit = Math.min(rawRows.length, MAX_ROWS_PER_ORIGIN);

	for (let index = 0; index < limit; index += 1) {
		const row = rawRows[index];
		if (!isRecord(row)) continue;
		const modelId = validateCandidateModelId(origin.path === "/api/tags" ? row.name : row.id);
		if (modelId === null || seen.has(modelId)) continue;
		const caps = rowModalityCapabilities(row);
		if (!offeredAsChatModel(modelId, caps)) continue;
		const ownedBy = origin.path === "/api/tags" ? undefined : normalizeOwnedBy(row.owned_by);
		const runtimeId: PassiveLocalRuntimeId =
			origin.path === "/api/tags"
				? "ollama"
				: ((ownedBy !== undefined ? NATIVE_OWNED_BY_RUNTIMES.get(ownedBy) : undefined) ?? "openai-compat");
		seen.add(modelId);
		candidates.push({ url: origin.url, runtimeId, modelId });
	}
	return candidates;
}

/**
 * Passively read candidate model IDs from unconfigured fixed loopback origins (#66).
 *
 * Excludes configured origins before probing, queries all remaining origins in
 * parallel under one shared 400 ms deadline via `probeJson`, and returns
 * deduplicated candidate IDs in numeric port order then server order.
 */
export async function readPassiveLocalModels(
	configuredUrls: ReadonlyArray<string | null | undefined>,
	options: PassiveLocalScanOptions = {},
): Promise<PassiveLocalCandidate[]> {
	const excluded = new Set<string>();
	for (const url of configuredUrls) {
		const key = normalizePassiveOriginKey(url);
		if (key !== null) excluded.add(key);
	}

	const origins: PassiveOrigin[] = [];
	for (const port of normalizedPorts(options.ports)) {
		const url = `http://127.0.0.1:${port}`;
		const key = normalizePassiveOriginKey(url);
		if (key !== null && excluded.has(key)) continue;
		origins.push({
			url,
			path: port === OLLAMA_PORT ? "/api/tags" : "/v1/models",
		});
	}
	if (origins.length === 0) return [];

	const timeoutMs =
		typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
			? Math.floor(options.timeoutMs)
			: PASSIVE_LOCAL_TIMEOUT_MS;

	const controller = new AbortController();
	const perOrigin: PassiveLocalCandidate[][] = origins.map(() => []);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<void>((resolve) => {
		timer = setTimeout(() => {
			controller.abort(timeoutAbortReason("passive local model discovery", timeoutMs));
			resolve();
		}, timeoutMs);
	});
	const guardedFetch = passiveFetchWithGuards(options.fetch ?? globalThis.fetch, controller.signal);

	try {
		await Promise.race([
			deadline,
			Promise.all(
				origins.map(async (origin, index) => {
					const result = await probeJson<unknown>({
						url: `${origin.url}${origin.path}`,
						fetch: guardedFetch,
						timeoutMs,
						signal: controller.signal,
					});
					if (controller.signal.aborted || !result.ok) return;
					perOrigin[index] = parseOriginCandidates(origin, result.data);
				}),
			),
		]);
	} finally {
		clearTimeout(timer);
		controller.abort();
	}

	return perOrigin.flat();
}
