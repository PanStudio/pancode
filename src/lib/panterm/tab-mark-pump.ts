// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Serialized status-mark pump for a PanCode window pane or tab (#67), shared by the interactive
 * program-status reporter and the `fleet view --panterm-lane` follower. Keeps one control request
 * in flight (latest status wins), falls back from a refused pane mark to its containing tab, and
 * retries transient transport failures with bounded backoff.
 */

import { listPantermSurfaces, markPantermTab, PANTERM_PANE_ENV } from "./control.js";
import type { PantermTabStatus } from "./control-types.js";

/** Growing retry delays for transient control transport failures (`timeout` or dropped socket). */
const TAB_MARK_RETRY_MS = [250, 500, 1_000] as const;

type PumpMode = "active" | "draining" | "stopped";

export interface TabMarkPump {
	set(status: PantermTabStatus): void;
	stop(): void;
	drain(final: PantermTabStatus): void;
}

export function createTabMarkPump(
	initialTarget: string,
	env: NodeJS.ProcessEnv,
	options: { readonly reassertAfterUncertain?: boolean } = {},
): TabMarkPump {
	let target = initialTarget;
	let wanted: PantermTabStatus | null = null;
	let sent: PantermTabStatus | null = null;
	let sending = false;
	let retries = 0;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;
	let mode: PumpMode = "active";

	const isActive = (): boolean => mode === "active";
	const isStopped = (): boolean => mode === "stopped";

	const clearRetry = (): void => {
		if (retryTimer !== undefined) {
			clearTimeout(retryTimer);
			retryTimer = undefined;
		}
	};

	const pump = async (): Promise<void> => {
		if (sending || isStopped()) return;
		sending = true;
		clearRetry();
		try {
			while (!isStopped() && wanted !== null && sent !== wanted) {
				const next = wanted;
				const marked = await markPantermTab(target, next, { env });
				if (isStopped()) return;
				if (!marked.ok && marked.kind === "refused" && target === env[PANTERM_PANE_ENV]?.trim()) {
					const listed = await listPantermSurfaces({ env });
					if (isStopped()) return;
					const current = listed.ok && listed.surfaces.find((s) => s.kind === "pane" && s.id === target);
					if (current) {
						target = current.tabId;
						continue;
					}
				}
				if (marked.ok) {
					sent = next;
					retries = 0;
					continue;
				}
				if (wanted !== next) {
					if (options.reassertAfterUncertain === true && (marked.kind === "timeout" || marked.kind === "failed")) {
						// The window may have applied the superseded status before its reply was lost, so re-send the latest one.
						sent = null;
					}
					retries = 0;
					continue;
				}
				const transient = marked.kind === "timeout" || marked.kind === "failed";
				const delay = TAB_MARK_RETRY_MS[retries];
				if (!transient || !isActive() || delay === undefined) {
					// Refused, missing window, draining, or retries exhausted: do not retry further.
					sent = next;
					retries = 0;
					continue;
				}
				retries += 1;
				retryTimer = setTimeout(() => {
					retryTimer = undefined;
					void pump();
				}, delay);
				retryTimer.unref?.();
				break;
			}
		} finally {
			sending = false;
		}
	};

	return {
		set: (status: PantermTabStatus): void => {
			if (!isActive() || status === wanted) return;
			wanted = status;
			retries = 0;
			clearRetry();
			void pump();
		},
		stop: (): void => {
			mode = "stopped";
			clearRetry();
		},
		drain: (final: PantermTabStatus): void => {
			if (!isActive()) return;
			mode = "draining";
			clearRetry();
			wanted = final;
			retries = 0;
			void pump();
		},
	};
}
