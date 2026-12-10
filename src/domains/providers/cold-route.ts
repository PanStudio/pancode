// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What a side role does when its slot's model cannot be served (maintainer, 2026-12-10). PanCode sends to a model a
 * probe saw absent or loading, since the gateway loads it on request; a residency guard that answers 409
 * `model_not_resident:` or 503 `residency_unknown` (`isColdRouteFailure`) is saying that load failed.
 *
 * Memory and triage run beside the main turn, so a failed load stops them. Each raises one error naming itself, the
 * slot, the gateway's answer and how it resumes, then sends nothing to that slot and never falls back to the chat route.
 * The stop is held per connection and model until a residency probe of that connection reports the model resident, and
 * the resume is announced once. The safety judge and compaction hold the main turn, so each asks the chat route once
 * instead, announced once per session. No role changes route in silence.
 */
import { markColdRouteFailure } from "../../core/call-failure.js";
import { declareRuntimeNoticeProducer } from "../../engine/apis/residency.js";
import { redactSecretString } from "../../lib/secrets/redaction.js";
import type { ConnectionStatus, ProvidersContract } from "./contract.js";
import { modelResidencyForStatus } from "./model-discovery.js";

type ColdRouteRole = "memory" | "triage" | "judge" | "compaction";

const ROLE_NAMES: Readonly<Record<ColdRouteRole, string>> = {
	memory: "Memory",
	triage: "Triage",
	judge: "Safety judge",
	compaction: "Compaction",
};

/** The roles the main turn waits on. Every other role runs beside it and stops. */
const FALLBACK_ROLES: ReadonlySet<ColdRouteRole> = new Set(["judge", "compaction"]);

interface StoppedSlot {
	connectionId: string;
	runtimeId: string;
	modelId: string;
	cause: string;
	/** The roles stopped on this slot, each announced once. */
	roles: Set<ColdRouteRole>;
}

const stoppedSlots = new Map<string, StoppedSlot>();
/** `connection\0model\0session\0role` for each fallback already announced. */
const announcedFallbacks = new Set<string>();
const reprobing = new Set<string>();

const emitColdRouteNotice = declareRuntimeNoticeProducer("cold-route", [
	"route-stopped",
	"route-resumed",
	"route-fallback",
]);

type ColdRouteProviders = Pick<ProvidersContract, "list" | "probeConnection">;

const slotKey = (connectionId: string, modelId: string): string => `${connectionId}\u0000${modelId}`;

/** The longest a gateway that loads a model on request may hold that request before forwarding it (maintainer, 2026-12-10). */
const MODEL_LOAD_ALLOWANCE_MS = 60_000;

/**
 * What a side call adds to its deadline because the gateway may load its model for it: a minute when the connection's
 * latest probe saw the model absent or loading, none when it saw it loaded or reports no residency for it.
 */
export function modelLoadAllowanceMs(
	providers: Pick<ProvidersContract, "list">,
	connectionId: string,
	modelId: string,
): number {
	const status = providers.list().find((entry) => entry.connection.id === connectionId);
	const residency = modelResidencyForStatus(status, modelId);
	return residency === "absent" || residency === "loading" ? MODEL_LOAD_ALLOWANCE_MS : 0;
}

/** The refusal's first line; a gateway's text can carry credentials or terminal controls. */
function coldCause(error: unknown): string {
	const raw =
		error instanceof Error
			? error.message
			: typeof error === "object" && error !== null && "errorMessage" in error
				? String(error.errorMessage)
				: String(error);
	const text = redactSecretString(raw).split("\n", 1)[0] ?? "";
	return text.replace(/\p{Cc}/gu, "?").slice(0, 240) || "model not resident";
}

/** Re-read the connection in the background, metadata only and one read at a time, so a model loaded since is seen. */
function reprobe(providers: ColdRouteProviders, connectionId: string): void {
	if (reprobing.has(connectionId)) return;
	reprobing.add(connectionId);
	void providers
		.probeConnection(connectionId, { reasoning: false, fresh: true })
		.catch(() => null)
		.finally(() => reprobing.delete(connectionId));
}

/**
 * Refuse a slot a role stopped on before a byte leaves, with an error `isColdRouteFailure` reads. A model a probe saw
 * absent or loading is not refused: the gateway loads it on request, which can take a minute. Each refusal re-reads the
 * connection, so the call after a probe that sees the model loaded goes through.
 */
export function refuseStoppedSlot(providers: ColdRouteProviders, connectionId: string, modelId: string): void {
	const stopped = stoppedSlots.get(slotKey(connectionId, modelId));
	if (stopped === undefined) return;
	reprobe(providers, connectionId);
	throw markColdRouteFailure(new Error(stopped.cause));
}

/**
 * Decide and announce what `role` does about its cold slot. Memory and triage stop: the slot stays refused until a probe
 * reports the model resident, and each role's first stop raises the error. The judge and compaction answer `fallback`
 * and ask the chat route once (`fallbackTo`), announced once per session and slot.
 */
export function coldRouteDecision(input: {
	providers: Pick<ProvidersContract, "list">;
	role: ColdRouteRole;
	connectionId: string;
	modelId: string;
	error: unknown;
	/** The session a fallback is announced to once; null announces once for the process. */
	sessionId?: string | null;
	/** The chat route a fallback role asks instead, as `connection/model`. */
	fallbackTo?: string;
}): "stop" | "fallback" {
	const { role, connectionId, modelId } = input;
	const name = ROLE_NAMES[role];
	const runtimeId =
		input.providers.list().find((entry) => entry.connection.id === connectionId)?.connection.runtime ?? "unknown";
	const key = slotKey(connectionId, modelId);
	const cause = coldCause(input.error);
	const slot = `${connectionId}/${modelId}`;
	if (FALLBACK_ROLES.has(role)) {
		const announced = `${key}\u0000${input.sessionId ?? ""}\u0000${role}`;
		if (!announcedFallbacks.has(announced)) {
			announcedFallbacks.add(announced);
			const each = role === "judge" ? "review" : "summary";
			emitColdRouteNotice({
				kind: "route-fallback",
				level: "warning",
				message: `${name} falls back from ${slot}: ${cause}. Each ${each} asks the chat route ${input.fallbackTo ?? "instead"} once until a residency probe of ${connectionId} reports the model loaded.`,
				connectionId,
				runtimeId,
				model: modelId,
			});
		}
		return "fallback";
	}
	let stopped = stoppedSlots.get(key);
	if (stopped === undefined) {
		stopped = { connectionId, runtimeId, modelId, cause, roles: new Set() };
		stoppedSlots.set(key, stopped);
	}
	if (!stopped.roles.has(role)) {
		stopped.roles.add(role);
		emitColdRouteNotice({
			kind: "route-stopped",
			level: "error",
			message: `${name} stopped on ${slot}: ${stopped.cause}. ${name} sends nothing to that slot and does not fall back to the chat route; it resumes once a residency probe of ${connectionId} reports the model loaded, and each skipped ${role} step asks for one.`,
			connectionId,
			runtimeId,
			model: modelId,
		});
	}
	return "stop";
}

/**
 * Release what a live probe of a connection reports resident: the roles stopped on each such slot resume with one notice,
 * and a fallback onto the chat route is announced again if the slot goes cold again.
 */
export function releaseResidentColdRoutes(
	status: Pick<ConnectionStatus, "connection" | "discoveredModelStates">,
): void {
	const connectionId = status.connection.id;
	const resident = (modelId: string): boolean => modelResidencyForStatus(status, modelId) === "resident";
	for (const announced of announcedFallbacks) {
		const [connection, modelId] = announced.split("\u0000");
		if (connection === connectionId && modelId !== undefined && resident(modelId)) announcedFallbacks.delete(announced);
	}
	for (const [key, stopped] of stoppedSlots) {
		if (stopped.connectionId !== connectionId || !resident(stopped.modelId)) continue;
		stoppedSlots.delete(key);
		const names = [...stopped.roles].map((role, index) =>
			index === 0 ? ROLE_NAMES[role] : ROLE_NAMES[role].toLowerCase(),
		);
		emitColdRouteNotice({
			kind: "route-resumed",
			level: "info",
			message: `${names.join(" and ")} resumed: ${connectionId}/${stopped.modelId} is resident again.`,
			connectionId,
			runtimeId: stopped.runtimeId,
			model: stopped.modelId,
		});
	}
}
