// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { ToolNames } from "../../core/tool-names.js";
import { isSettingsConfirmationRule } from "../../domains/safety/routing-settings.js";
import {
	permissionCardWindowMs,
	UNATTENDED_DECIDED_BY,
	unattendedPermissionReason,
} from "../../domains/safety/unattended.js";
import { resolvePermission } from "../../session-control/index.js";
import type { PermissionRequiredMeta } from "../../tools/registry/contract.js";
import type { PermissionCountdownReader, PermissionWindowReader } from "../permission-overlay.js";
import { startUnattendedCountdown, type UnattendedCountdown } from "../unattended-countdown.js";
import type { PermissionLifecycleScope, UnattendedPark } from "./scope.js";

export interface MainCountdowns {
	arm(meta: PermissionRequiredMeta, tool: string, actionClass: string): void;
	drop(requestId: string | undefined): void;
	dropAll(): void;
	reader(requestId: string): PermissionCountdownReader;
	/** The whole window the ask was given, which the card's timer drains against. */
	window(requestId: string): PermissionWindowReader;
	denyUnattended(requestId: string, entry: UnattendedPark): void;
	notePresence(): boolean;
}

export function createMainCountdowns(
	scope: Pick<PermissionLifecycleScope, "deps" | "state" | "onScreenRequestId">,
): MainCountdowns {
	const { deps, state, onScreenRequestId } = scope;
	/** Unattended countdowns of parked main-agent calls, by approval request id. */
	const countdowns = new Map<string, UnattendedPark & { countdown: UnattendedCountdown; windowMs: number }>();
	/** Set after a card lapses with no operator answer; cleared on operator presence or card answer. */
	let away = false;
	/** Request id whose on-screen timeout is closing the overlay, so drop() keeps the away latch set. */
	let timedOutId: string | null = null;

	const cancelEntry = (requestId: string): void => {
		countdowns.get(requestId)?.countdown.cancel();
		countdowns.delete(requestId);
	};

	const drop = (requestId: string | undefined): void => {
		if (requestId === undefined) return;
		if (requestId === timedOutId) timedOutId = null;
		else away = false;
		cancelEntry(requestId);
	};

	const dropAll = (): void => {
		for (const entry of countdowns.values()) entry.countdown.cancel();
		countdowns.clear();
	};

	/**
	 * Deny one parked call nobody answered. It goes back to the model as an
	 * ordinary denial, so the turn continues; a timeout never approves and never
	 * stops the turn. A call already settled some other way (an abort, a
	 * shutdown) is left alone, so nothing is counted for it.
	 */
	const denyUnattended = (requestId: string, entry: UnattendedPark): void => {
		if (deps.toolRegistry?.isParked(requestId) !== true) return;
		void resolvePermission(
			{ bus: deps.bus, registry: deps.toolRegistry },
			{
				action: "deny",
				reason: unattendedPermissionReason(entry.tool, entry.seconds),
				payload: {
					status: "denied",
					requestId,
					...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
					...(entry.turnId !== undefined ? { turnId: entry.turnId } : {}),
					origin: "main",
					decidedBy: UNATTENDED_DECIDED_BY,
					tool: entry.tool,
					actionClass: entry.actionClass,
					reason: `no operator answer within ${entry.seconds} s`,
					requestedBy: "tool",
					at: Date.now(),
				},
			},
		);
		deps.appendNotice(
			"warn",
			`No answer within ${entry.seconds} s: PanCode denied ${entry.tool}, which did not run, and the turn continued.`,
		);
	};

	const expireUnattended = (requestId: string): void => {
		const entry = countdowns.get(requestId);
		countdowns.delete(requestId);
		if (entry === undefined) return;
		away = true;
		if (onScreenRequestId() === requestId) {
			// The close answers through onPermissionOverlayClosed, the same path
			// an operator's key takes, so the next parked call is presented after.
			timedOutId = requestId;
			state.timedOut = entry;
			deps.closeOverlay();
			return;
		}
		denyUnattended(requestId, entry);
	};

	const arm = (meta: PermissionRequiredMeta, tool: string, actionClass: string): void => {
		const { requestId } = meta;
		// Requests settled without this lifecycle (an abort, a cancelled turn)
		// leave their countdowns behind; the next park is the moment to drop them.
		for (const known of [...countdowns.keys()]) {
			if (deps.toolRegistry?.isParked(known) !== true) cancelEntry(known);
		}
		if (countdowns.has(requestId)) return;
		const axisRule = meta.axis.startsWith("net:") ? meta.axis.slice("net:".length) : undefined;
		const settingsChange = isSettingsConfirmationRule(axisRule) || tool === ToolNames.ConfigurePancode;
		const windowMs = permissionCardWindowMs(deps.getUnattendedWindowMs?.(), {
			yolo: deps.getAutonomy() === "yolo",
			away,
			settingsChange,
		});
		if (!(windowMs > 0)) return;
		const countdown = startUnattendedCountdown({
			windowMs,
			...(deps.unattendedTimers !== undefined ? { timers: deps.unattendedTimers } : {}),
			...(deps.motion !== undefined ? { motion: deps.motion } : {}),
			onExpire: () => expireUnattended(requestId),
			onTick: () => {
				if (onScreenRequestId() === requestId) deps.requestRender();
			},
		});
		countdowns.set(requestId, {
			countdown,
			windowMs,
			tool,
			actionClass,
			seconds: Math.round(windowMs / 1000),
			...(meta.sessionId !== undefined ? { sessionId: meta.sessionId } : {}),
			...(meta.turnId !== undefined ? { turnId: meta.turnId } : {}),
		});
	};

	const reader =
		(requestId: string): PermissionCountdownReader =>
		() => {
			const countdown = countdowns.get(requestId)?.countdown;
			if (countdown === undefined) return null;
			return countdown.state() === "held" ? "held" : countdown.remainingMs();
		};

	const window =
		(requestId: string): PermissionWindowReader =>
		() =>
			countdowns.get(requestId)?.windowMs ?? null;

	const notePresence = (): boolean => {
		away = false;
		const onScreen = onScreenRequestId();
		if (onScreen === undefined && state.pendingWorker === null) return false;
		// The operator can read only one card at a time (#421). Give the asks
		// behind it a fresh window even if the visible card was already held.
		for (const [id, entry] of countdowns) if (id !== onScreen) entry.countdown.restart();
		if (onScreen === undefined) return false;
		const entry = countdowns.get(onScreen);
		if (entry === undefined || entry.countdown.state() !== "running") return false;
		entry.countdown.hold();
		return true;
	};

	return {
		arm,
		drop,
		dropAll,
		reader,
		window,
		denyUnattended,
		notePresence,
	};
}
