// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import path from "node:path";
import {
	canonicalizePath,
	freeComputers,
	isOutOfSight,
	judgeByText,
	resolveOperand,
	wayToAnother,
} from "../../core/path-canonical.js";
import { isHarnessExtensionToolName, ToolNames } from "../../core/tool-names.js";
import type { ToolCallLanding } from "../../domains/middleware/types.js";
import type { ClassifierCall } from "../../domains/safety/action-classifier.js";
import type { SafetyDecision } from "../../domains/safety/contract.js";
import { expandPath } from "../path-utils.js";
import type { ToolResultDisposition } from "../result-disposition.js";
import { DEFAULT_TOOL_RESULT_MAX_BYTES } from "../result-shaping.js";
import { movedLanding, pathToolLanding } from "../tool-landing.js";
import type { ToolSpec } from "../tool-spec.js";
import type { OutboundFile } from "./contract.js";

/**
 * Run a tool's optional `prepareArguments` normalizer before its body. A
 * throwing or non-object result is discarded so a buggy normalizer can never
 * abort admission; the raw args pass through unchanged.
 */
export function prepareToolArgs(spec: ToolSpec, args: Record<string, unknown>): Record<string, unknown> {
	if (!spec.prepareArguments) return args;
	try {
		const prepared = spec.prepareArguments(args);
		return prepared !== null && typeof prepared === "object" && !Array.isArray(prepared) ? prepared : args;
	} catch {
		return args;
	}
}

/**
 * Resolve the argument-sensitive disposition, failing closed. A throwing
 * resolver cannot fall back to the declared disposition: the caller may have
 * asked for a narrower context than the tool declares, and silently restoring
 * the declared mode would widen model context while recording the declared mode
 * as the requested one. The failure keeps the declared presentation and applies
 * the narrowest context instead, so the applied and recorded modes stay honest.
 */
export function resolveToolResultDisposition(
	spec: ToolSpec,
	args: Record<string, unknown>,
): ToolResultDisposition | undefined {
	const declared = spec.metadata?.resultDisposition;
	if (!spec.resolveResultDisposition) return declared;
	try {
		return spec.resolveResultDisposition(args, declared);
	} catch (error) {
		const maxBytes =
			declared !== undefined && declared.context.maxBytes !== undefined
				? declared.context.maxBytes
				: DEFAULT_TOOL_RESULT_MAX_BYTES;
		return {
			presentation: declared?.presentation ?? { foldDefault: "folded", showDiffWhenFolded: false, failureExcerpt: true },
			context: { mode: "metadata-only", maxBytes },
			// The narrowing is recorded with the result, so a resolver bug shows up
			// on the transcript row and in the model's header instead of reading as
			// a deliberate metadata-only request.
			fallback: { reason: "resolver-error", message: error instanceof Error ? error.message : String(error) },
		};
	}
}

export function disposeAdmissionArgs(spec: ToolSpec | undefined, args: Record<string, unknown>): void {
	try {
		spec?.disposeAdmissionArguments?.(args);
	} catch {
		// Cleanup is best-effort here; durable reservation expiry is the backstop.
	}
}

/** A landing the hook cannot have is no landing: the call is judged on its arguments, as before. */
export function hookLanding(spec: ToolSpec, call: ClassifierCall): ToolCallLanding | null {
	try {
		return spec.describeHookLanding?.(call.args ?? {}) ?? pathToolLanding(spec.name, call.args);
	} catch {
		// Resolution only reads the filesystem; a failure leaves the hook its raw arguments.
		return null;
	}
}

/**
 * The physical path landing judged at admission for a path-taking tool, or null
 * for tools that do not land a path (such as dispatch, whose hook landing is
 * built only when an awaited extension hook matches it).
 */
export function admittedPathLanding(spec: ToolSpec | undefined, call: ClassifierCall): ToolCallLanding | null {
	if (spec === undefined) return null;
	try {
		if (spec.name === ToolNames.Artifact) return spec.describeHookLanding?.(call.args ?? {}) ?? null;
		return pathToolLanding(spec.name, call.args);
	} catch {
		return null;
	}
}

/**
 * Where the `path` of a call leads on another computer, or null when it stays
 * on this one. Before the operator has answered, a landing there would contact
 * that computer, so the place is taken by the text of the path and its links.
 */
export function placeElsewhere(call: ClassifierCall): string | null {
	const named = call.args?.path;
	if (process.platform !== "win32" || typeof named !== "string") return null;
	const cwd = process.cwd();
	return judgeByText(() => {
		const target = resolveOperand(cwd, expandPath(named));
		const way = wayToAnother(target, cwd, freeComputers(cwd));
		if (typeof way?.at !== "string" || (way.computer === undefined && !isOutOfSight(target))) return null;
		// A drive's letter can be given to another computer, so the place is named by the share behind it.
		const { root } = path.parse(way.at);
		return path.join(canonicalizePath(root) ?? root, way.at.slice(root.length));
	});
}

/**
 * Why an allowed call is refused after all, or null: a link on its way was
 * swapped since the operator was asked about `judged`. This is found before
 * anything is looked up at the new place, whose computer nobody has allowed.
 */
export function movedElsewhere(spec: ToolSpec, call: ClassifierCall, judged: string): string | null {
	const now = placeElsewhere(call);
	if (now === judged) return null;
	return movedLanding(spec.name, now ?? admittedPathLanding(spec, call)?.path?.path ?? String(call.args?.path), judged);
}

export function prepareAdmissionCall(spec: ToolSpec | undefined, call: ClassifierCall): ClassifierCall {
	if (!spec?.prepareAdmissionArguments) return call;
	try {
		const prepared = spec.prepareAdmissionArguments(call.args ?? {});
		if (prepared === null || typeof prepared !== "object" || Array.isArray(prepared)) return call;
		return { ...call, args: prepared };
	} catch {
		return call;
	}
}

/** The approval card's line on where the call's host process runs, or null; a throwing spec shows none. */
function hostLaunchNoteOf(spec: ToolSpec | undefined): string | null {
	try {
		return spec?.hostLaunchNote?.() ?? null;
	} catch {
		return null;
	}
}

/** The approval card's consequence lines: each file the call sends off the host, then where its process runs. */
export function approvalConsequencesOf(
	spec: ToolSpec | undefined,
	args: Record<string, unknown> | undefined,
): string[] {
	const launchNote = hostLaunchNoteOf(spec);
	return [...outboundFilesOf(spec, args).map((file) => file.consequence), ...(launchNote !== null ? [launchNote] : [])];
}

/** The files a call sends off the host; a spec that cannot read its arguments names none. */
export function outboundFilesOf(spec: ToolSpec | undefined, args: Record<string, unknown> | undefined): OutboundFile[] {
	if (spec?.outboundFiles === undefined) return [];
	try {
		return [...spec.outboundFiles(args ?? {})];
	} catch {
		return [];
	}
}

/**
 * The registered class of a call the classifier could not class. A call that
 * sends files off the host is outward, and never read: a read-trusted tool is
 * raised to execute for that call, so read-only refuses it and default and yolo
 * send it to the safety judge as an outward action.
 */
export function applyRegisteredToolClassification(
	decision: SafetyDecision,
	spec: ToolSpec,
	readOnly = false,
	args?: Record<string, unknown>,
): SafetyDecision {
	const registered =
		decision.classification.actionClass !== "unknown" && !declaredRuntimeExtensionTool(decision, spec)
			? decision
			: {
					...decision,
					classification: {
						actionClass: readOnly ? (spec.readOnlyActionClass ?? spec.baseActionClass) : spec.baseActionClass,
						reasons: [`registered tool: ${spec.name}`],
					},
				};
	const sends = args === undefined ? 0 : outboundFilesOf(spec, args).length;
	if (sends === 0) return registered;
	const { classification } = registered;
	return {
		...registered,
		classification: {
			...classification,
			actionClass: classification.actionClass === "read" ? "execute" : classification.actionClass,
			reasons: [...classification.reasons, `sends ${sends === 1 ? "a file" : `${sends} files`} off the host`],
			exposure: "outward",
		},
	};
}

/**
 * An extension runtime tool (no `safetyCall` projection) whose name the
 * classifier floored to execute. Its install-approved manifest declares the
 * class, which the runtime schema limits to what its permissions allow.
 */
function declaredRuntimeExtensionTool(decision: SafetyDecision, spec: ToolSpec): boolean {
	return (
		decision.classification.actionClass === "execute" &&
		spec.safetyCall === undefined &&
		spec.sourceInfo?.extension !== undefined &&
		isHarnessExtensionToolName(spec.name)
	);
}
