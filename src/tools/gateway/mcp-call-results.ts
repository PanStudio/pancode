// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { performance } from "node:perf_hooks";
import { neutralizeFraming } from "../../core/reminder-framing.js";
import { errorText } from "../../core/type-guards.js";
import type {
	McpContentBlock,
	McpElicitationOutcome,
	McpProgressUpdate,
	McpToolCallResult,
	McpToolDescriptor,
	McpTrustActionClass,
} from "../../domains/mcp/index.js";
import {
	DEFAULT_RESULT_TEXT_BYTES,
	JSON_RPC_INVALID_PARAMS,
	JSON_RPC_METHOD_NOT_FOUND,
	MCP_MISSING_REQUIRED_CLIENT_CAPABILITY,
	MCP_RESOURCE_NOT_FOUND,
	McpError,
	renderMcpContent,
} from "../../domains/mcp/index.js";
import { acceptsImageInput } from "../../domains/providers/image-input.js";
import type { SafetyDecision } from "../../domains/safety/contract.js";
import { mcpServerPolicyRefusal } from "../../domains/safety/denial.js";
import type { ImageContent } from "../../engine/types.js";
import { prepareBoundedImage } from "../file-references.js";
import {
	commitObservationReservation,
	finalizeObservation,
	registerMixedMediaCeiling,
	releaseObservation,
	reserveObservation,
} from "../observation.js";
import { readMaxBytes } from "../read.js";
import type { ToolInvokeOptions } from "../registry/contract.js";
import { nestedBlockedResult } from "../registry/nested-calls.js";
import {
	imageOmissionNotice,
	invocationToolResultMaxBytes,
	markSourceTruncatedResult,
	offloadPointer,
	retainedOffloadPointer,
	writeToolOffload,
	writeToolOffloadWithError,
} from "../result-shaping.js";
import type { ToolResult } from "../tool-spec.js";
import { formatSize } from "../truncate.js";
import { byteLength, utf8Prefix } from "../truncate-utf8.js";
import type { GatewayMcpServer, ServerState } from "./mcp-capability-types.js";
import { catalogRemedy } from "./mcp-catalog-change.js";

/** Shortest gap between two progress redraws of one call, however often its server reports. */
const MCP_PROGRESS_INTERVAL_MS = 250;

/** Base64 of one audio or binary resource block written whole to the offload directory; a larger one is only described. */
const MCP_BINARY_OFFLOAD_BYTES = 10 * 1024 * 1024;

/** Reserved margin for base64/JSON framing inside a mixed text+image MCP payload (#66). */
const MIXED_IMAGE_ENCODING_MARGIN_BYTES = 512;

const MCP_TRUNCATION_MARKER = "\n[tool result truncated]";

function mcpSourceTruncatedNotice(): string {
	return `[mcp source text truncated at ${DEFAULT_RESULT_TEXT_BYTES} bytes (${formatSize(DEFAULT_RESULT_TEXT_BYTES)} renderer limit); bytes beyond the retained rendering were not stored.]`;
}

/**
 * Fit MCP text whose upstream 1 MiB rendering was already truncated strictly inside `maxBytes` (#66).
 * Reserves a trusted source-truncation notice inside the bound so head-cutting never hides upstream
 * data loss, and words any scratch pointer as retained output only rather than a full offload.
 */
export function fitSourceTruncatedMcpText(input: {
	text: string;
	maxBytes: number;
	options: ToolInvokeOptions | undefined;
	followUpHint: string;
	leadingPrefix?: string;
}): { text: string; resultSize?: Record<string, unknown> } {
	const { text, maxBytes, options, followUpHint } = input;
	const leadingPrefix = input.leadingPrefix ?? "";
	if (maxBytes <= 0) return { text: "" };
	const sourceNotice = mcpSourceTruncatedNotice();
	const compactSourceNotice = `[mcp source truncated at ${DEFAULT_RESULT_TEXT_BYTES} bytes]`;
	const prefix = `${leadingPrefix}${sourceNotice}\n`;
	const fullCandidate = `${prefix}${text}`;
	if (byteLength(fullCandidate) <= maxBytes) {
		return { text: fullCandidate };
	}
	const rawBytes = byteLength(text);
	const offload = writeToolOffloadWithError(text, options, DEFAULT_RESULT_TEXT_BYTES);
	const receiptBody = offload.ok
		? retainedOffloadPointer(offload.path)
		: `Could not save retained output: ${offload.error}.`;
	const fullHint = offload.ok
		? `${followUpHint} ${retainedOffloadPointer(offload.path)}; read it with offset and limit to inspect the retained rendering.`
		: `${followUpHint} Could not save retained output: ${offload.error}.`;
	const suffixes = [
		`${MCP_TRUNCATION_MARKER}\n\n[${fullHint}]`,
		`${MCP_TRUNCATION_MARKER}\n\n[${receiptBody}]`,
		`\n[truncated; ${receiptBody}]`,
		offload.ok ? `\n[truncated; retained: ${offload.path}]` : "\n[truncated]",
	];
	const prefixBytes = byteLength(prefix);
	let fitted: string | null = null;
	for (const suffix of suffixes) {
		const suffixBytes = byteLength(suffix);
		if (prefixBytes + suffixBytes <= maxBytes) {
			const bodyBudget = maxBytes - prefixBytes - suffixBytes;
			const body = bodyBudget > 0 ? utf8Prefix(text, bodyBudget) : "";
			if (body.length === 0) {
				const trimmedSuffix = suffix.replace(/^\n+/u, "");
				const joined = `${prefix}${trimmedSuffix}`;
				if (byteLength(joined) <= maxBytes) {
					fitted = joined;
					break;
				}
			}
			fitted = `${prefix}${body}${suffix}`;
			break;
		}
	}
	if (fitted === null) {
		const fallbacks = [
			`[mcp source truncated at ${DEFAULT_RESULT_TEXT_BYTES} bytes; ${receiptBody}]`,
			...(offload.ok ? [`[mcp source truncated at ${DEFAULT_RESULT_TEXT_BYTES} bytes; retained: ${offload.path}]`] : []),
			compactSourceNotice,
		];
		for (const candidate of fallbacks) {
			if (byteLength(candidate) <= maxBytes) {
				fitted = candidate;
				break;
			}
		}
		fitted ??= utf8Prefix(compactSourceNotice, maxBytes);
	}
	return {
		text: fitted,
		resultSize: {
			bytes: rawBytes,
			shownBytes: byteLength(fitted),
			maxBytes,
			truncated: true,
			policy: "bounded",
			followUpHint,
			sourceTruncated: true,
			...(offload.ok ? { offloadPath: offload.path } : { offloadError: offload.error }),
		},
	};
}

/** The server's own read-only or destructive annotation, which PanCode reports but never enforces. */
export function serverHintOf(
	tool: Partial<Pick<McpToolDescriptor, "annotations">>,
): "read-only" | "destructive" | undefined {
	if (tool.annotations?.readOnlyHint === true) return "read-only";
	if (tool.annotations?.destructiveHint === true) return "destructive";
	return undefined;
}

/**
 * A call the server refused under its own policy, settled as a refusal rather
 * than a tool error: the server answered with a structured non-retryable
 * denial, so the identical call cannot succeed, and no PanCode trust record or
 * approval reaches the server's policy. The registry refuses an identical
 * repeat in the same turn without calling the server again.
 */
export function serverPolicyRefusalResult(
	state: ServerState,
	tool: McpToolDescriptor,
	name: string,
	trustClass: McpTrustActionClass,
	result: McpToolCallResult,
): ToolResult | null {
	const refusal = mcpServerPolicyRefusal(result.structuredContent ?? jsonObjectText(result.text));
	if (refusal === null) return null;
	const { id } = state.declaration;
	state.refused.set(tool.name, refusal.code);
	const reason = `${name} refused by MCP server ${id}: ${neutralizeFraming(refusal.message)}`;
	const decision: SafetyDecision = {
		kind: "block",
		classification: { actionClass: trustClass, reasons: [refusal.message] },
		rejection: {
			short: reason,
			detail: `The server's own policy refused ${tool.name} (${refusal.code}). PanCode admitted the call; approving it again in PanCode does not change the server's answer.`,
			hints: ["Report the refusal and what would allow it; do not substitute another tool or target for the refused one."],
		},
	};
	const hint = serverHintOf(tool);
	return nestedBlockedResult({
		kind: "blocked",
		reason,
		decision,
		denial: {
			layer: "mcp_server_policy",
			actionClass: trustClass,
			retryable: false,
			allowedBy: `the MCP server ${id} must be configured to permit ${tool.name}${refusal.profile !== undefined ? `; its ${refusal.profile} profile excludes it` : ""}.`,
			code: refusal.code,
			server: id,
			...(hint !== undefined ? { serverHint: hint } : {}),
		},
	});
}

/** A text block that is one JSON object, for a server that reports structure only as text. */
function jsonObjectText(text: string): unknown {
	const trimmed = text.trim();
	if (!trimmed.startsWith("{") || trimmed.length > 16_384) return undefined;
	try {
		return JSON.parse(trimmed);
	} catch {
		// Prose that merely starts with a brace is not a structured refusal.
		return undefined;
	}
}

function progressLine(name: string, update: McpProgressUpdate): string {
	const { progress, total } = update;
	const amount =
		total !== undefined && total > 0
			? `${progress}/${total} (${Math.min(100, Math.round((progress / total) * 100))}%)`
			: `${progress}`;
	return `${name}: progress ${amount}${update.message !== undefined ? `: ${update.message}` : ""}`;
}

/**
 * A call's progress notifications as display-only partial results. The
 * latest update wins and redraws come at most every MCP_PROGRESS_INTERVAL_MS,
 * so a server reporting every byte cannot flood the operator's card. Nothing
 * here touches the call's own timeout.
 */
export function mcpProgressReporter(
	name: string,
	onUpdate: (partial: ToolResult) => void,
): { onProgress(update: McpProgressUpdate): void; stop(): void } {
	let lastAt = Number.NEGATIVE_INFINITY;
	let latest: McpProgressUpdate | null = null;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let stopped = false;
	const emit = (): void => {
		timer = null;
		if (stopped || latest === null) return;
		const update = latest;
		latest = null;
		lastAt = performance.now();
		try {
			onUpdate({ kind: "ok", output: progressLine(name, update) });
		} catch {
			// A display failure never fails the call.
		}
	};
	return {
		onProgress(update) {
			if (stopped) return;
			latest = update;
			if (timer !== null) return;
			const wait = lastAt + MCP_PROGRESS_INTERVAL_MS - performance.now();
			if (wait <= 0) emit();
			else timer = setTimeout(emit, wait);
		},
		stop() {
			stopped = true;
			if (timer !== null) clearTimeout(timer);
			timer = null;
		},
	};
}

/**
 * A failed call as its cause and the next step, for the model's tool result
 * and the operator's card. The cause is the client's message, which carries a
 * server's own explanation of an error answer and a crashed server's last
 * stderr lines; `stopped` says whether PanCode ended the server over it.
 */
export function mcpCallFailureText(declaration: GatewayMcpServer, error: unknown, stopped: boolean): string {
	if (!(error instanceof McpError)) return errorText(error);
	const { id } = declaration;
	const restart = stopped ? "; PanCode stopped the server and the next call starts it again" : "";
	switch (error.code) {
		case "server": {
			const answer = error.data as { code?: unknown; message?: unknown } | undefined;
			const rpc = answer?.code;
			// Not-found is -32002 in the legacy revisions and -32602 naming the tool in 2026-07-28 (server/tools).
			const notFound =
				rpc === JSON_RPC_METHOD_NOT_FOUND ||
				rpc === MCP_RESOURCE_NOT_FOUND ||
				(rpc === JSON_RPC_INVALID_PARAMS &&
					typeof answer?.message === "string" &&
					/unknown tool|not found/iu.test(answer.message));
			const next = notFound
				? `it does not serve this; list its tools again with ${catalogRemedy(id)}`
				: rpc === MCP_MISSING_REQUIRED_CLIENT_CAPABILITY
					? "the same call needs the same capability, so report it rather than retrying"
					: rpc === JSON_RPC_INVALID_PARAMS
						? "correct the arguments it names (describe the capability for its schema) before calling again"
						: "the same call gets the same answer, so change it or report the answer";
			return `mcp server ${id} refused ${error.message}; ${next}`;
		}
		case "timeout": {
			const raise =
				declaration.scope === "user" || declaration.scope === "project" || declaration.scope === "plugin"
					? `, or the operator raises timeoutMs for ${id} in ${declaration.path}`
					: "";
			return `mcp server ${id} did not answer in time: ${error.message}${restart}. Narrow the request${raise}`;
		}
		case "protocol":
			return `mcp server ${id} broke the MCP protocol: ${error.message}${restart}. The same call fails the same way; report it rather than retrying`;
		case "closed":
			return `${error.message}; the next call starts it again`;
		case "spawn":
		case "overload":
			return `${error.message}${restart}`;
		case "aborted":
			return error.message;
		case "auth":
			return `${error.message}; the same call fails until then, so report it rather than retrying`;
	}
}

/**
 * The result text with every audio block and binary resource offloaded: the
 * base64 is written to the session's offload directory and the block's line
 * names its type, size and that file; with `linkLine`, each resource link
 * names how to read it. Null when neither applies, so the client's own
 * rendering stands.
 */
export function offloadedBinaryText(
	result: McpToolCallResult,
	context: ToolInvokeOptions | undefined,
	linkLine?: (block: Extract<McpContentBlock, { type: "resource_link" }>) => string,
): { text: string; truncated: boolean } | null {
	const pointers = new Map<McpContentBlock, string>();
	for (const block of result.content) {
		const base64 = block.type === "audio" ? block.data : block.type === "resource" ? block.blob : undefined;
		if (base64 === undefined || byteLength(base64) > MCP_BINARY_OFFLOAD_BYTES) continue;
		const written = writeToolOffload(base64, context, MCP_BINARY_OFFLOAD_BYTES);
		if (written !== null) pointers.set(block, offloadPointer(written));
	}
	const links = linkLine !== undefined && result.content.some((block) => block.type === "resource_link");
	if (pointers.size === 0 && !links) return null;
	return renderMcpContent(
		result.content,
		DEFAULT_RESULT_TEXT_BYTES,
		(block) => pointers.get(block) ?? null,
		links ? linkLine : undefined,
	);
}

export function imageBlocks(result: McpToolCallResult): ImageContent[] {
	const images: ImageContent[] = [];
	for (const block of result.content) {
		if (block.type !== "image") continue;
		const { data, mimeType } = block as { data?: unknown; mimeType?: unknown };
		if (typeof data === "string" && typeof mimeType === "string" && mimeType.startsWith("image/")) {
			images.push({ type: "image", data, mimeType });
		}
	}
	return images;
}

/**
 * An MCP image (a browser screenshot) shares one combined cap `min(effective, reservation.callCapBytes)` with its
 * accompanying text and notices, even when every image is omitted, vision is unsupported or the tool returned an
 * error with image blocks (#66). Plain text MCP results stay outside the observation pool; only this image path
 * reserves `min(readMaxBytes(), effective)`, holds the reservation through hooks and shaping, and reconciles once
 * against final delivered bytes.
 */
export async function boundedImageResult(
	tool: string,
	output: string,
	details: Record<string, unknown>,
	images: ImageContent[],
	options: ToolInvokeOptions | undefined,
	sourceTruncated = false,
	followUpHint = "Call again with a narrower query or read the offloaded file in windows.",
	resultKind: ToolResult["kind"] = "ok",
): Promise<ToolResult> {
	const effectiveMaxBytes = Math.min(DEFAULT_RESULT_TEXT_BYTES, invocationToolResultMaxBytes(options));
	const textBytes = byteLength(output);
	const rawImageBytes = images.reduce((sum, image) => sum + byteLength(image.data), 0);
	// Cap the initial reservation at min(readMaxBytes(), effectiveMaxBytes) so tight budgets never over-hold (#66).
	const reservation =
		effectiveMaxBytes > 0
			? reserveObservation(readMaxBytes(), options, effectiveMaxBytes)
			: reserveObservation(0, options);
	commitObservationReservation(reservation);
	const wrapResult = (finalized: ToolResult, ceiling: { maxBytes: number; withheld?: true }): ToolResult => {
		const shaped: ToolResult =
			resultKind === "error" && finalized.kind === "ok"
				? {
						kind: "error",
						message: finalized.output,
						...(finalized.details !== undefined ? { details: finalized.details } : {}),
					}
				: finalized;
		const registered = registerMixedMediaCeiling(shaped, ceiling);
		return sourceTruncated ? markSourceTruncatedResult(registered) : registered;
	};
	let deferred = false;
	try {
		if (reservation.exhausted || effectiveMaxBytes === 0) {
			const offloadPath = output.length > 0 ? writeToolOffload(output, options, DEFAULT_RESULT_TEXT_BYTES) : null;
			const pointer =
				offloadPath !== null
					? `; ${sourceTruncated ? retainedOffloadPointer(offloadPath) : offloadPointer(offloadPath)}`
					: "";
			const sourceClause = sourceTruncated ? ` (source text was truncated at ${DEFAULT_RESULT_TEXT_BYTES} bytes)` : "";
			const fullNotice =
				`[${tool} already ran; payload (${textBytes} text bytes${sourceClause}, ${images.length} image(s)) withheld because ` +
				`${reservation.exhausted ? `the per-turn observation budget (${formatSize(reservation.limitBytes)}) is exhausted` : "no tool result byte budget remains"}. ` +
				`Do not replay this MCP call${pointer}.]`;
			const compactNotice = `[${tool} already ran; payload withheld${sourceTruncated ? " (source truncated)" : ""} (observation budget exhausted); do not replay${pointer}.]`;
			const notice =
				effectiveMaxBytes <= 0
					? ""
					: byteLength(fullNotice) <= effectiveMaxBytes
						? fullNotice
						: byteLength(compactNotice) <= effectiveMaxBytes
							? compactNotice
							: utf8Prefix(compactNotice, effectiveMaxBytes);
			// Defer charge so finalizeObservation never bumps pool spend or emits delivery events for a
			// withheld payload; the finally block releases any committed hold immediately (#66).
			return wrapResult(
				finalizeObservation({
					tool,
					unit: "results",
					output: notice,
					images: [],
					shownCount: 0,
					totalCount: 1,
					totalBytes: textBytes + rawImageBytes,
					truncated: true,
					omitNotice: true,
					deferSettlement: true,
					details,
					reservation,
					...(options ? { options } : {}),
				}),
				{ maxBytes: effectiveMaxBytes, withheld: true },
			);
		}
		const combinedCap = Math.min(effectiveMaxBytes, reservation.callCapBytes);
		const limitedByPool = reservation.limited && reservation.callCapBytes < effectiveMaxBytes;
		const limitedByReadCap = !limitedByPool && reservation.callCapBytes < effectiveMaxBytes;
		const capNote = limitedByPool
			? `[mixed MCP text+image result bounded to ${combinedCap} bytes by the per-turn observation pool (${formatSize(reservation.limitBytes)} turn limit; smaller than context.toolResultMaxBytes=${effectiveMaxBytes}).]\n`
			: limitedByReadCap
				? `[mixed MCP text+image result bounded to ${combinedCap} bytes by the image/read observation cap (${formatSize(reservation.selfCapBytes)}; smaller than context.toolResultMaxBytes=${effectiveMaxBytes}).]\n`
				: "";
		const visionSupported = acceptsImageInput({ vision: options?.supportsImages });
		// Error results cannot carry image blocks, so skip encoding on error answers and omit every image (#66).
		const encodeImages = resultKind === "ok" && visionSupported;
		const maxOmissionNoticeBytes = byteLength(imageOmissionNotice(images.length));
		const sourceNoticeReserve = sourceTruncated ? byteLength(`${mcpSourceTruncatedNotice()}\n`) : 0;
		const bounded: ImageContent[] = [];
		// Skip image encoding when vision is unsupported or result is an error while still enforcing the mixed cap (#66).
		if (encodeImages) {
			// Charge actual text, notices and the 512-byte encoding margin with no implicit 64 KiB text debit (#66).
			let budget =
				combinedCap -
				textBytes -
				byteLength(capNote) -
				maxOmissionNoticeBytes -
				sourceNoticeReserve -
				MIXED_IMAGE_ENCODING_MARGIN_BYTES;
			for (const image of images) {
				const encoded = budget > 0 ? await prepareBoundedImage(Buffer.from(image.data, "base64"), budget) : null;
				if (encoded === null) continue;
				const encodedBytes = byteLength(encoded.data);
				if (encodedBytes > budget) continue;
				bounded.push(encoded);
				budget -= encodedBytes;
			}
		}
		const omittedImages = images.length - bounded.length;
		const omissionNotice = imageOmissionNotice(omittedImages);
		const includeCapNote =
			capNote.length > 0 &&
			(encodeImages
				? omittedImages > 0 || textBytes + rawImageBytes > combinedCap
				: textBytes + byteLength(omissionNotice) + sourceNoticeReserve > combinedCap);
		const prefix = omissionNotice + (includeCapNote ? capNote : "");
		let finalOutput = prefix + output;
		let finalDetails = details;
		if (sourceTruncated) {
			const survivingImageBytes = bounded.reduce((sum, image) => sum + byteLength(image.data), 0);
			const textAllowance = Math.max(0, combinedCap - survivingImageBytes);
			const fitted = fitSourceTruncatedMcpText({
				text: output,
				maxBytes: textAllowance,
				options,
				followUpHint,
				leadingPrefix: prefix,
			});
			finalOutput = fitted.text;
			if (fitted.resultSize !== undefined) {
				finalDetails = { ...details, resultSize: fitted.resultSize };
			}
		}
		// Hold the committed reservation until final registry settlement after hooks and shaping (#66).
		const finalized = finalizeObservation({
			tool,
			unit: "results",
			output: finalOutput,
			images: bounded,
			shownCount: 1,
			totalCount: 1,
			totalBytes: textBytes + rawImageBytes,
			truncated: omittedImages > 0 || sourceTruncated,
			omitNotice: true,
			deferSettlement: true,
			details: finalDetails,
			reservation,
			...(options ? { options } : {}),
		});
		const registered = wrapResult(finalized, { maxBytes: combinedCap });
		deferred = true;
		return registered;
	} finally {
		if (!deferred) releaseObservation(reservation);
	}
}

/**
 * The lines that tell the model what became of the input a server asked for
 * during a call: who declined or cancelled it, and why when PanCode answered
 * for the operator. An accepted elicitation needs no line, and the values
 * the operator gave are never repeated.
 */
export function elicitationNote(serverId: string, outcomes: readonly McpElicitationOutcome[] | undefined): string {
	return (outcomes ?? [])
		.filter((outcome) => outcome.action !== "accept")
		.map((outcome) => {
			const done = outcome.action === "decline" ? "declined" : "cancelled";
			const asked = `the input MCP server '${serverId}' asked for (${outcome.mode})`;
			return outcome.reason === undefined
				? `the operator ${done} ${asked}`
				: `PanCode ${done} ${asked}: ${outcome.reason}`;
		})
		.join("\n");
}
