// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { TERMINAL_SURFACE_RULE_ID } from "../core/views/approval-words.js";
import { credentialedCallKind } from "../domains/safety/call-consequence.js";
import { SANDBOX_ESCAPE_RULE_ID } from "../domains/safety/sandbox-escape.js";
import { redactApprovalText } from "./approval-request-facts.js";
import type { ApprovalRequestView } from "./approval-request-view.js";

const HISTORY_LIMIT = 200;
const TARGET_LIMIT = 512;

interface ApprovalRiskInputs {
	actionClass: ApprovalRequestView["actionClass"];
	escapes: boolean;
	outward: boolean;
	credentialed: boolean;
	contained: boolean;
}

export function approvalRiskInputs(view: ApprovalRequestView): ApprovalRiskInputs {
	// A read-class terminal ask still acts on a surface another session or the operator owns.
	const terminalAsk = view.axis.kind === "net" && view.axis.ruleId === TERMINAL_SURFACE_RULE_ID;
	return {
		actionClass: view.actionClass,
		escapes: view.escapeReason !== undefined || (view.axis.kind === "net" && view.axis.ruleId === SANDBOX_ESCAPE_RULE_ID),
		outward: view.exposure === "outward",
		credentialed: credentialedCallKind(view.consequence) !== null,
		contained:
			(view.actionClass === "read" && !terminalAsk) ||
			(view.actionClass === "execute" && view.sandboxed === true) ||
			(view.actionClass === "write" && view.reach === "workspace" && view.mutation !== undefined),
	};
}

export function approvalRisk(inputs: ApprovalRiskInputs): "info" | "warning" | "error" {
	const destructive = !["read", "write", "execute", "dispatch"].includes(inputs.actionClass);
	if (destructive || inputs.escapes || inputs.outward || inputs.credentialed) return "error";
	return inputs.contained ? "info" : "warning";
}

interface AllowedPermission {
	sessionId: string;
	requestId: string;
	at: number;
	origin: ApprovalRequestView["origin"];
	tool: string;
	axis: ApprovalRequestView["axis"];
	artifactKind?: NonNullable<ApprovalRequestView["artifact"]>["kind"];
	target: string;
	risk: ApprovalRiskInputs;
	by?: string;
	lifetime?: "once" | "session";
}

export interface PermissionHistoryGrant {
	sessionId: string;
	view: ApprovalRequestView;
	by?: string;
	lifetime?: "once" | "session";
}

// Unlike the audit journal, this history can show a redacted target. It never leaves this process.
const allowed: AllowedPermission[] = [];

export function rememberAllowedPermission(grant: PermissionHistoryGrant, at: number): void {
	const { view, sessionId, by, lifetime } = grant;
	if (!view.target) return;
	const clean = redactApprovalText(view.target);
	if (
		clean.length === 0 ||
		allowed.some((entry) => entry.sessionId === sessionId && entry.requestId === view.requestId)
	) {
		return;
	}
	const chars = Array.from(clean);
	const target = chars.length > TARGET_LIMIT ? `${chars.slice(0, TARGET_LIMIT - 1).join("")}…` : clean;
	allowed.push({
		sessionId,
		requestId: view.requestId,
		at,
		origin: view.origin,
		tool: redactApprovalText(view.tool),
		axis: view.axis,
		...(view.artifact === undefined ? {} : { artifactKind: view.artifact.kind }),
		target,
		risk: approvalRiskInputs(view),
		...(by === undefined ? {} : { by: redactApprovalText(by) }),
		...(lifetime === undefined ? {} : { lifetime }),
	});
	if (allowed.length > HISTORY_LIMIT) allowed.shift();
}

export function allowedPermissions(sessionId: string): ReadonlyArray<AllowedPermission> {
	return allowed.filter((entry) => entry.sessionId === sessionId).reverse();
}
