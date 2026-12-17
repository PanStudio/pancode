// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Api, Model, StreamOptions } from "@earendil-works/pi-ai";
import type { PinnedPromptPrefix } from "./apis/anthropic-system-split.js";
import { splitAnthropicSystem } from "./apis/anthropic-system-split.js";
import { splitCodexInstructions } from "./apis/codex-instructions-split.js";
import { splitOpenAISystem } from "./apis/openai-system-split.js";
import { modelRoute } from "./apis/route.js";
import { findEngineEnvKeys } from "./env-api-keys.js";
import type { RelayStage } from "./stream-relay.js";

/** GPT-5.6 and later on the public Responses API: cache lookup at breakpoints, explicit marks accepted (PV-3). */
function explicitPromptCacheMode(model: Model<Api>): boolean {
	return (
		(model.compat as { supportsExplicitPromptCacheMode?: boolean } | undefined)?.supportsExplicitPromptCacheMode === true
	);
}

/**
 * Which caller a provider call serves. A subscription runtime may give the
 * session's own turn requests a longer cache lifetime; workers and side calls
 * (compaction, memory, judges, side questions) keep the provider default, as
 * Claude Code does for its subagents and side requests (#422).
 */
export type ProviderCallScope = "main" | "side";

/**
 * The cache retention a request takes once the request, the connection, the Anthropic environment override and the
 * main-thread default have spoken, in that order (#422). The cache keepalive reads the same answer (#423).
 */
export function effectiveCacheRetention(
	model: Model<Api>,
	options: StreamOptions | undefined,
	scope: ProviderCallScope,
): StreamOptions["cacheRetention"] {
	const metadata = modelRoute(model);
	const requested = options?.cacheRetention ?? metadata?.cache?.retention;
	if (requested !== undefined || model.api !== "anthropic-messages") return requested;
	const retention = process.env.PANCODE_ANTHROPIC_CACHE_RETENTION;
	if (retention !== undefined && retention !== "") {
		if (retention !== "none" && retention !== "short" && retention !== "long") {
			throw new Error("PANCODE_ANTHROPIC_CACHE_RETENTION must be none, short, or long");
		}
		return retention;
	}
	return scope === "main" ? metadata?.mainThreadCacheRetention : undefined;
}

/** Non-billable send intent for Copilot SDK: `false` (best-effort fresh side call) or `"host-summary"` (strict fail-closed idle delta). */
export type CopilotBillableOption = false | "host-summary";

function isValidCopilotBillableOption(value: unknown): value is CopilotBillableOption {
	return value === false || value === "host-summary";
}

/** Process-owned opt-in reaches every native engine call, including prewarm and workers. */
export function providerCallStage(model: Model<Api>, scope: ProviderCallScope = "side"): RelayStage {
	let finish: ((terminal: { response: unknown } | { error: string }) => void) | undefined;
	let closeDump: (() => void) | undefined;
	return {
		name: "provider-diagnostics",
		options(options) {
			const retention = effectiveCacheRetention(model, options, scope);
			let effective: StreamOptions | undefined =
				options?.cacheRetention !== undefined || retention === undefined
					? options
					: { ...options, cacheRetention: retention };
			if (effective !== undefined) {
				const { pancodePinnedPrefix, pancodeCopilotBillable, pancodeCallScope, ...rest } = effective as StreamOptions & {
					pancodePinnedPrefix?: PinnedPromptPrefix;
					pancodeCopilotBillable?: unknown;
					pancodeCallScope?: "worker";
				};
				const keepBillable = model.api === "copilot-sdk" && isValidCopilotBillableOption(pancodeCopilotBillable);
				const providerOptions = keepBillable ? { ...rest, pancodeCopilotBillable } : rest;
				const splitAllowed = scope === "main" || pancodeCallScope === "worker";
				if (pancodePinnedPrefix !== undefined) {
					// PanCode's compiler metadata never reaches Pi or a provider option surface (#423). PanCode's own Copilot adapter
					// builds the session's system message itself, so main and worker calls hand it the boundary (row 335).
					const pinned: StreamOptions & { pancodeCopilotPinnedPrefix?: PinnedPromptPrefix } =
						splitAllowed && model.api === "copilot-sdk"
							? { ...providerOptions, pancodeCopilotPinnedPrefix: pancodePinnedPrefix }
							: providerOptions;
					effective = pinned;
					const longRetention = pinned.cacheRetention === "long";
					// Main and worker calls split their pinned prefix; other side calls keep the request Pi built.
					const split = !splitAllowed
						? undefined
						: model.api === "anthropic-messages"
							? splitAnthropicSystem
							: model.api === "openai-codex-responses"
								? splitCodexInstructions
								: model.api === "openai-responses" && explicitPromptCacheMode(model)
									? (payload: unknown, prefix: PinnedPromptPrefix) => splitOpenAISystem(payload, prefix, longRetention)
									: undefined;
					if (split !== undefined) {
						const onPayload = pinned.onPayload;
						effective = {
							...pinned,
							onPayload: async (payload: unknown, currentModel: Model<Api>) => {
								const replacement = await onPayload?.(payload, currentModel);
								return split(replacement === undefined ? payload : replacement, pancodePinnedPrefix);
							},
						};
					}
				} else if (
					("pancodeCopilotBillable" in effective && !keepBillable) ||
					"pancodeCallScope" in effective ||
					"pancodePinnedPrefix" in effective
				) {
					effective = providerOptions;
				}
			}
			const path = process.env.PANCODE_PROVIDER_DUMP_PATH;
			if (!path) return effective;
			let sink: number;
			try {
				sink = openDump(path);
			} catch (error) {
				// A dump that cannot be opened (a directory, a refused file) never fails the call it would have recorded.
				if (!unopenableDumpPaths.has(path)) {
					unopenableDumpPaths.add(path);
					process.emitWarning(
						`Provider diagnostic dump could not be opened: ${error instanceof Error ? error.message : String(error)}`,
						{ code: "PANCODE_PROVIDER_DUMP_FAILED" },
					);
				}
				return effective;
			}
			const payloads: unknown[] = [];
			const redact = diagnosticSerializer(model, effective);
			const callId = randomUUID();
			const onPayload = effective?.onPayload;
			let finished = false;
			closeDump = () => {
				if (finished) return;
				finished = true;
				try {
					closeSync(sink);
				} catch {
					process.emitWarning("Provider diagnostic dump could not be closed", {
						code: "PANCODE_PROVIDER_DUMP_FAILED",
					});
				}
			};
			finish = (terminal: { response: unknown } | { error: string }) => {
				if (finished) return;
				finished = true;
				try {
					writeFileSync(sink, `${redact({ callId, api: model.api, model: model.id, payloads, ...terminal })}\n`, "utf8");
				} catch {
					// Diagnostics must not turn a completed provider call into a retry or
					// inject content into the ledger. Report only the sink failure category.
					process.emitWarning("Provider diagnostic dump could not be written", {
						code: "PANCODE_PROVIDER_DUMP_FAILED",
					});
				} finally {
					try {
						closeSync(sink);
					} catch {
						process.emitWarning("Provider diagnostic dump could not be closed", {
							code: "PANCODE_PROVIDER_DUMP_FAILED",
						});
					}
				}
			};
			return {
				...effective,
				onPayload: async (payload: unknown, currentModel: Model<Api>) => {
					// Caller-owned thinking/tool/schema patches finish first. Snapshot now:
					// providers and callbacks can retain or mutate their objects afterward.
					const replacement = await onPayload?.(payload, currentModel);
					try {
						payloads.push(JSON.parse(redact(replacement === undefined ? payload : replacement)));
					} catch {
						payloads.push({ diagnosticError: "payload could not be serialized" });
					}
					return replacement;
				},
			};
		},
		terminal(message) {
			// Covers normal completion ("event"), result-only end ("result"), and early outer-stage settlement ("settled").
			finish?.({ response: message });
			return undefined;
		},
		thrown(base, phase) {
			// Today a dispatch throw wrote the dump and rethrew; a stream throw passes outward untouched.
			if (phase === "open") finish?.({ error: base.errorMessage ?? "" });
			return false;
		},
		dispose() {
			// Close the fd if the call ended before any terminal reached this stage.
			closeDump?.();
		},
	};
}

/** Dump paths that failed to open, so a misconfigured path warns once per process rather than on every call. */
const unopenableDumpPaths = new Set<string>();

/** Refuse insecure existing files instead of silently changing their permissions. */
function openDump(path: string): number {
	if (!isAbsolute(path)) throw new Error("PANCODE_PROVIDER_DUMP_PATH must be an absolute file path");
	const fd = openSync(
		path,
		constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		0o600,
	);
	try {
		const stat = fstatSync(fd);
		if (
			!stat.isFile() ||
			(stat.mode & 0o777) !== 0o600 ||
			(process.getuid !== undefined && stat.uid !== process.getuid())
		) {
			throw new Error("PANCODE_PROVIDER_DUMP_PATH must be an operator-owned regular file with mode 0600");
		}
		return fd;
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

function diagnosticSerializer(model: Model<Api>, options: StreamOptions | undefined): (value: unknown) => string {
	const secrets = new Set<string>();
	const ambientKeys = (findEngineEnvKeys(model.provider, options?.env) ?? []).map(
		(name) => options?.env?.[name] || process.env[name],
	);
	for (const key of [options?.apiKey, ...ambientKeys]) {
		if (key && key !== "<authenticated>") secrets.add(key);
	}
	for (const headers of [options?.headers, model.headers]) {
		for (const [key, value] of Object.entries(headers ?? {})) {
			if (typeof value === "string" && value.length > 0 && /auth|api[-_]?key|cookie|token|secret/iu.test(key)) {
				secrets.add(value);
				const token = value.match(/^(?:Bearer|Basic)\s+(.+)$/iu)?.[1];
				if (token) secrets.add(token);
			}
		}
	}
	return (value) => {
		// This is a body-level diagnostic, never an HTTP/auth/options dump. Keep
		// nested tool schemas intact, including tools with a parameter named headers.
		const body =
			typeof value === "object" && value !== null && !Array.isArray(value)
				? Object.fromEntries(
						Object.entries(value).filter(([key]) => !/^(?:headers|env|apiKey|api_key|authorization)$/iu.test(key)),
					)
				: value;
		// Encrypted provider state is usable context, never diagnostic text (#423).
		let serialized = JSON.stringify(body, (_key, value: unknown) =>
			value !== null && typeof value === "object" && "type" in value && value.type === "compaction"
				? { type: "compaction", encrypted_content: "[REDACTED]" }
				: value,
		);
		if (serialized === undefined) serialized = "null";
		for (const secret of secrets) serialized = serialized.replaceAll(JSON.stringify(secret).slice(1, -1), "[REDACTED]");
		return serialized;
	};
}
