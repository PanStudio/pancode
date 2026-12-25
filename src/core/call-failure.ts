// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { releaseFrames } from "./frame-clock.js";
import { rememberedCallFailure } from "./oauth-retry.js";
import { formatRateLimitResetHeader, isProviderQuotaExhausted } from "./quota-exhaustion.js";

/** Shared, content-free failure evidence for model-call accounting (#430). */
export interface CallFailureRecord {
	invoked: boolean;
	/** `harness` is a stop PanCode made itself; its errorClass is the harness's failure cause, never a route's (bt-26 N2a). */
	stage: "auth" | "admission" | "transport" | "provider" | "harness";
	httpStatus: number | null;
	errorClass: string;
	retryAttempts?: number;
}

export interface CallObservation {
	/** Present when the owned call journal already recorded this attempt (#434). */
	callId?: string;
	attemptId?: string;
	callOutcome: "success" | "error" | "aborted";
	failure?: CallFailureRecord;
	/**
	 * The settlement stamps the adapter wrote on its message (`settlementStamps`, src/domains/telemetry/call-facts.ts),
	 * for a settlement that rebuilds the message from its usage (#434).
	 */
	stamps?: Readonly<Record<string, unknown>>;
}

// Only these adapters prove that an absent fetch means no send (#430).
const FETCH_OBSERVED_APIS = new Set([
	"anthropic-messages",
	"google-generative-ai",
	"google-vertex",
	"openai-completions",
	"openai-responses",
	"ollama-native",
]);

function failureStatus(error: unknown, depth = 0): number | null {
	if (depth > 3) return null;
	if (typeof error === "object" && error !== null) {
		const record = error as Record<string, unknown>;
		for (const key of ["httpStatus", "status", "statusCode", "httpStatusCode"]) {
			const status = record[key];
			if (
				typeof status === "number" &&
				Number.isInteger(status) &&
				status >= 100 &&
				status <= 599 &&
				(status < 200 || status >= 300)
			)
				return status;
		}
		for (const key of ["cause", "$metadata"]) {
			const status = failureStatus(record[key], depth + 1);
			if (status !== null) return status;
		}
	}
	const match = /(?:\bHTTP(?:\s+error)?|\bstatus(?:Code)?|\bUnexpected server response)\s*[:=]?\s*([1-5]\d{2})\b/iu.exec(
		failureText(error),
	);
	const status = match === null ? null : Number(match[1]);
	return status !== null && (status < 200 || status >= 300) ? status : null;
}

function failureText(error: unknown): string {
	if (error instanceof Error) return `${error.name} ${error.message}`;
	if (typeof error === "object" && error !== null && "errorMessage" in error) return String(error.errorMessage);
	return String(error);
}

const coldRouteFailures = new WeakSet<object>();

/** Mark PanCode's own refusal to send to a side role's slot, so the role's cold-route decision applies. Returns the error. */
export function markColdRouteFailure<T>(error: T): T {
	if (typeof error === "object" && error !== null) coldRouteFailures.add(error);
	return error;
}

/**
 * A side role's route cannot serve the requested model: PanCode refused a slot a role stopped on, a residency guard
 * answered 409 `model_not_resident:` or 503 `residency_unknown`, or the gateway rejected the model name as unknown.
 * What the role does then is `walkSideRouteChain` / `coldRouteDecision`'s (src/domains/providers/cold-route.ts).
 */
export function isColdRouteFailure(error: unknown): boolean {
	if (typeof error === "object" && error !== null && coldRouteFailures.has(error)) return true;
	return /model_not_resident:|residency_unknown|unknown model:|invalid model name|model[ _-]?not[ _-]?found/iu.test(
		failureText(error),
	);
}

const routeRefusals = new WeakSet<object>();

/**
 * Mark PanCode's own refusal to send to one target of a side role's chain (the flow policy, a credential, a runtime
 * that cannot resolve), so the role walks on to its next target. Unlike a cold slot, nothing stops. Returns the error.
 */
export function markRouteRefusal<T>(error: T): T {
	if (typeof error === "object" && error !== null) routeRefusals.add(error);
	return error;
}

const turnedAway = (status: number | null): boolean =>
	status === 401 || status === 403 || status === 429 || (status !== null && status >= 500);

/**
 * One target of a side role's chain could not take the call and the next still might: PanCode refused to send to it
 * (`markRouteRefusal`), the request never reached an answer (transport, admission), or the target turned the caller
 * away (auth, a rate or usage limit, 5xx). An abort, a stop PanCode made itself and a provider's complaint about the
 * request are not: they would repeat on every target.
 */
export function isRouteFailure(error: unknown): boolean {
	if (typeof error === "object" && error !== null && routeRefusals.has(error)) return true;
	const failure = rememberedCallFailure(error);
	if (failure !== undefined) {
		if (failure.errorClass === "aborted") return false;
		return (
			failure.stage === "transport" ||
			failure.stage === "auth" ||
			failure.stage === "admission" ||
			failure.errorClass === "usage_limit_reached" ||
			turnedAway(failure.httpStatus)
		);
	}
	// An error no engine call classified (a tool's own fetch): only what names the network or a refusing status.
	const status = failureStatus(error);
	if (status !== null) return turnedAway(status);
	return /fetch failed|ECONN[A-Z]+|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ETIMEDOUT|socket hang up/u.test(
		failureText(error),
	);
}

/**
 * The wait a refused response names, from `retry-after-ms` or `retry-after` (seconds or an HTTP date). A provider's
 * error text usually drops these headers, and this fetch is the one place every adapter's response passes through.
 */
function retryAfterHeaderMs(headers: Pick<Headers, "get">, now = Date.now()): number | null {
	const exact = Number(headers.get("retry-after-ms"));
	if (Number.isFinite(exact) && exact > 0) return exact;
	const value = headers.get("retry-after")?.trim();
	if (!value) return null;
	const seconds = Number(value);
	if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : null;
	const at = Date.parse(value);
	return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/** Observe the caller's fetch without replacing provider or caller behavior (#430). */
export function trackCallFetch(fetchImpl: typeof globalThis.fetch = (url, init) => globalThis.fetch(url, init)) {
	let attempts = 0;
	let status: number | null = null;
	let retryAfterMs: number | null = null;
	let rateLimitResetAt: string | null = null;
	let transportError: unknown;
	let unobservedTransportStarted = false;
	const fetch: typeof globalThis.fetch = async (url, init) => {
		const signal = init?.signal ?? (url instanceof Request ? url.signal : undefined);
		signal?.throwIfAborted();
		attempts += 1;
		status = null;
		retryAfterMs = null;
		rateLimitResetAt = null;
		transportError = undefined;
		try {
			const sending = fetchImpl(url, init);
			releaseFrames();
			const response = await sending;
			status = response.status;
			if (status < 200 || status >= 300) {
				retryAfterMs = retryAfterHeaderMs(response.headers);
				rateLimitResetAt = formatRateLimitResetHeader(
					response.headers.get("x-ratelimit-reset") ?? response.headers.get("ratelimit-reset"),
				);
			}
			return response;
		} catch (error) {
			transportError = error;
			throw error;
		}
	};
	return {
		fetch,
		httpStatus: (): number | null => status,
		retryAfterMs: (): number | null => retryAfterMs,
		rateLimitResetAt: (): string | null => rateLimitResetAt,
		observesResponses: (): boolean => !unobservedTransportStarted,
		start(api?: string, transport?: string): void {
			// WebSocket, AWS SDK and plugin transports can send without fetch (#429, #430).
			unobservedTransportStarted =
				!FETCH_OBSERVED_APIS.has(api ?? "") && !(api === "openai-codex-responses" && transport === "sse");
		},
		failure(error: unknown, aborted = false, usageObserved = false): CallFailureRecord {
			return classifyCallFailure(transportError ?? error, {
				invoked: attempts > 0 || usageObserved || unobservedTransportStarted,
				httpStatus: status !== null && (status < 200 || status >= 300) ? status : failureStatus(transportError ?? error),
				retryAttempts: Math.max(0, attempts - 1),
				aborted,
				transportFailed: transportError !== undefined,
			});
		},
	};
}

/** Match known causes, but never persist provider text or arbitrary error names (#430). */
export function classifyCallFailure(
	error: unknown,
	evidence: {
		invoked: boolean;
		httpStatus?: number | null;
		retryAttempts?: number;
		aborted?: boolean;
		transportFailed?: boolean;
	},
): CallFailureRecord {
	const message = failureText(error);
	const httpStatus = evidence.httpStatus ?? null;
	let stage: CallFailureRecord["stage"];
	let errorClass: string;
	if (httpStatus === 401 || httpStatus === 403) {
		stage = "auth";
		errorClass = `http_${httpStatus}`;
	} else if (
		(httpStatus === 429 ||
			httpStatus === 402 ||
			(httpStatus === null && evidence.invoked && !evidence.aborted && !evidence.transportFailed)) &&
		isProviderQuotaExhausted(message)
	) {
		stage = "provider";
		errorClass = "usage_limit_reached";
	} else if (httpStatus !== null) {
		stage = "provider";
		errorClass = `http_${httpStatus}`;
	} else if (!evidence.invoked && /credential|authentication|api.?key|oauth|token.*expired/iu.test(message)) {
		stage = "auth";
		// A refusal is PanCode withholding a credential it holds; storing another one would not change it.
		errorClass =
			/stored credentials? (?:attach(?:es)? only to connections|your user settings name for it attaches only)|PanCode does not send your stored/u.test(
				message,
			)
				? "credential_refused"
				: /expir/iu.test(message)
					? "credential_expired"
					: "credential_unavailable";
	} else {
		// Copilot's runtime restarts itself on the next call; its mid-call exit is a dropped stream, not a provider error.
		const copilotRuntimeExited = /The GitHub Copilot runtime exited; its sessions were lost\./u.test(message);
		stage = evidence.invoked ? "transport" : "admission";
		errorClass = /timeout|timed out|deadline/iu.test(message)
			? "timeout"
			: evidence.aborted || /abort/iu.test(message)
				? "aborted"
				: copilotRuntimeExited || /stream.*(?:drop|end|clos)|terminated|socket|ECONNRESET/iu.test(message)
					? "stream_dropped"
					: evidence.invoked
						? "network_error"
						: "admission_refused";
		if (
			evidence.invoked &&
			!evidence.aborted &&
			!evidence.transportFailed &&
			!copilotRuntimeExited &&
			!/fetch|network|socket|connect|ECONN|stream|abort|timeout|timed out|deadline|terminated/iu.test(message)
		) {
			stage = "provider";
			errorClass = "provider_error";
		}
	}
	return {
		invoked: evidence.invoked,
		stage,
		httpStatus,
		errorClass,
		...(evidence.retryAttempts === undefined ? {} : { retryAttempts: evidence.retryAttempts }),
	};
}

/** Validate optional evidence while retaining the ability to read older rows (#430). */
export function readCallFailure(value: unknown): CallFailureRecord | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	if (
		typeof record.invoked !== "boolean" ||
		(record.stage !== "auth" &&
			record.stage !== "admission" &&
			record.stage !== "transport" &&
			record.stage !== "provider" &&
			record.stage !== "harness") ||
		(record.httpStatus !== null &&
			!(
				typeof record.httpStatus === "number" &&
				Number.isInteger(record.httpStatus) &&
				record.httpStatus >= 100 &&
				record.httpStatus <= 599
			)) ||
		typeof record.errorClass !== "string" ||
		!/^[a-z][a-z0-9_]{0,63}$/u.test(record.errorClass)
	)
		return undefined;
	return {
		invoked: record.invoked,
		stage: record.stage,
		httpStatus: record.httpStatus as number | null,
		errorClass: record.errorClass,
		...(typeof record.retryAttempts === "number" && Number.isInteger(record.retryAttempts) && record.retryAttempts >= 0
			? { retryAttempts: record.retryAttempts }
			: {}),
	};
}
