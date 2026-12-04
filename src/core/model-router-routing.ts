// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Durable routing facts reported by a model router for one upstream response.
 *
 * The router is authoritative for the physical deployment that served an
 * alias. PanCode deliberately records only the host portion of an upstream API
 * base: LiteLLM deployments may embed paths, query credentials, or user-info
 * in the configured URL, none of which belongs in a session or sealed receipt.
 */
export interface ModelRoutingObservation {
	gateway: "litellm";
	callId?: string;
	modelGroup?: string;
	modelName?: string;
	apiBaseHost?: string;
	deploymentId?: string;
	attemptedFallbacks?: number;
	attemptedRetries?: number;
	overheadMs?: number;
	responseDurationMs?: number;
	version?: string;
}

/**
 * Preserve the provider's diagnostic while making PanCode's failure policy
 * explicit and actionable. A dropped client connection before any output can
 * use the visible retry ladder on the same route, and so can a failure that
 * states its wait. Whether either ran is the ladder's to say, so this text only
 * rules out substitution: a named route never authorizes another model.
 */
export function liteLLMRouteFailureMessage(
	errorMessage: string | null | undefined,
	connectionId: string,
	modelId: string,
	hasPartialResponse = false,
): string {
	const providerMessage = errorMessage?.trim() || "LiteLLM request failed.";
	if (!hasPartialResponse && isLiteLLMConnectionFailure(providerMessage)) return providerMessage;
	const advice =
		`LiteLLM route '${modelId}' on connection '${connectionId}' failed. ` +
		"PanCode did not substitute another model; select a different route with /model, then resend.";
	return providerMessage.includes(advice) ? providerMessage : `${providerMessage}\n\n${advice}`;
}

const ROUTE_FAILURE_TAIL =
	/\n\nLiteLLM route '([^'\n]*)' on connection '([^'\n]*)' failed\. PanCode did not substitute another model; select a different route with \/model, then resend\.$/;

function jsonMessage(value: unknown): string | undefined {
	if (typeof value === "string") return value.trim() || undefined;
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	return jsonMessage(record.message) ?? jsonMessage(record.detail) ?? jsonMessage(record.error);
}

/**
 * Headless rendering of a failure built by liteLLMRouteFailureMessage. The
 * stored text keeps the `/model` remedy because the TUI shows it, but a
 * headless run has no such command, and LiteLLM's JSON body repeats its
 * message under `provider_specific_fields`. Returns null for any other text so
 * the caller prints it unchanged.
 */
export function headlessRouteFailureText(message: string): string | null {
	const tail = ROUTE_FAILURE_TAIL.exec(message);
	if (tail === null) return null;
	const body = message.slice(0, tail.index).trim();
	const jsonStart = body.indexOf("{");
	let provider = body;
	if (jsonStart >= 0) {
		try {
			const parsed: unknown = JSON.parse(body.slice(jsonStart));
			const text = jsonMessage(parsed);
			if (text !== undefined) provider = `${body.slice(0, jsonStart)}${text}`.trim();
		} catch {
			// Not a JSON body; the provider text is printed as the router sent it.
		}
	}
	return (
		`${provider} (model '${tail[1]}' on connection '${tail[2]}'; PanCode did not substitute another model; ` +
		"run `pancode models` to list routes or pass a different --model)"
	);
}

/**
 * OpenAI SDK transport failure, distinct from an HTTP gateway/backend error, with the proxy note S-39 may add and
 * the transport cause Pi appends since 1.5.1 (`Connection error.: connect ECONNREFUSED 127.0.0.1:4000`).
 */
export function isLiteLLMConnectionFailure(message: string | null | undefined): boolean {
	return /^Connection error\.(?: \(through proxy [^)\n]*\))?(?:: [^\n]+)?$/.test(message?.trim() ?? "");
}

interface HeaderReader {
	get(name: string): string | null;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function nonnegativeNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
	if (typeof value !== "string" || value.trim().length === 0) return undefined;
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function nonnegativeInteger(value: unknown): number | undefined {
	const parsed = nonnegativeNumber(value);
	return parsed === undefined ? undefined : Math.floor(parsed);
}

function apiBaseHost(value: unknown): string | undefined {
	const raw = nonEmptyString(value);
	if (raw === undefined) return undefined;
	try {
		return new URL(raw).host || undefined;
	} catch {
		return undefined;
	}
}

function storedApiBaseHost(value: unknown): string | undefined {
	const raw = nonEmptyString(value);
	if (raw === undefined) return undefined;
	try {
		return new URL(raw.includes("://") ? raw : `http://${raw}`).host || undefined;
	} catch {
		return undefined;
	}
}

/** Read LiteLLM's response headers without retaining sensitive API-base data. */
function buildLiteLLMRoutingObservation(
	read: (field: string) => unknown,
	readHost: () => string | undefined,
): ModelRoutingObservation | null {
	const callId = nonEmptyString(read("callId"));
	const modelGroup = nonEmptyString(read("modelGroup"));
	const modelName = nonEmptyString(read("modelName"));
	const host = readHost();
	const deploymentId = nonEmptyString(read("deploymentId"));
	const attemptedFallbacks = nonnegativeInteger(read("attemptedFallbacks"));
	const attemptedRetries = nonnegativeInteger(read("attemptedRetries"));
	const overheadMs = nonnegativeNumber(read("overheadMs"));
	const responseDurationMs = nonnegativeNumber(read("responseDurationMs"));
	const version = nonEmptyString(read("version"));
	const observation: ModelRoutingObservation = {
		gateway: "litellm",
		...(callId !== undefined ? { callId } : {}),
		...(modelGroup !== undefined ? { modelGroup } : {}),
		...(modelName !== undefined ? { modelName } : {}),
		...(host !== undefined ? { apiBaseHost: host } : {}),
		...(deploymentId !== undefined ? { deploymentId } : {}),
		...(attemptedFallbacks !== undefined ? { attemptedFallbacks } : {}),
		...(attemptedRetries !== undefined ? { attemptedRetries } : {}),
		...(overheadMs !== undefined ? { overheadMs } : {}),
		...(responseDurationMs !== undefined ? { responseDurationMs } : {}),
		...(version !== undefined ? { version } : {}),
	};
	return Object.keys(observation).length > 1 ? observation : null;
}

const LITELLM_HEADER_FIELD: Readonly<Record<string, string>> = {
	callId: "x-litellm-call-id",
	modelGroup: "x-litellm-model-group",
	modelName: "x-litellm-model-name",
	deploymentId: "x-litellm-model-id",
	attemptedFallbacks: "x-litellm-attempted-fallbacks",
	attemptedRetries: "x-litellm-attempted-retries",
	overheadMs: "x-litellm-overhead-duration-ms",
	responseDurationMs: "x-litellm-response-duration-ms",
	version: "x-litellm-version",
};

export function liteLLMRoutingFromHeaders(headers: HeaderReader): ModelRoutingObservation | null {
	return buildLiteLLMRoutingObservation(
		(field) => headers.get(LITELLM_HEADER_FIELD[field] ?? ""),
		() => apiBaseHost(headers.get("x-litellm-model-api-base")),
	);
}

/** Parse a live message, persisted session row, or receipt response defensively. */
export function modelRoutingObservationFromRecord(
	record: Readonly<Record<string, unknown>>,
): ModelRoutingObservation | null {
	const value = record.gatewayRouting;
	if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
	const raw = value as Record<string, unknown>;
	if (raw.gateway !== "litellm") return null;
	return buildLiteLLMRoutingObservation(
		(field) => raw[field],
		() => storedApiBaseHost(raw.apiBaseHost),
	);
}

/** Compact human projection for receipts and operator notices. */
export function modelRoutingObservationLabel(observation: ModelRoutingObservation): string {
	const route = [observation.modelGroup, observation.modelName].filter(Boolean).join("->");
	const destination = [route, observation.apiBaseHost ? `@${observation.apiBaseHost}` : ""].filter(Boolean).join("");
	const parts = [
		"gateway=litellm",
		...(destination ? [`route=${destination}`] : []),
		...(observation.attemptedFallbacks !== undefined ? [`fallbacks=${observation.attemptedFallbacks}`] : []),
		...(observation.attemptedRetries !== undefined ? [`retries=${observation.attemptedRetries}`] : []),
		...(observation.overheadMs !== undefined ? [`overhead_ms=${observation.overheadMs}`] : []),
	];
	return parts.join(" ");
}
