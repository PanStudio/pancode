// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** What the two views that draw one run in a PanTerm lane tab share: `fleet view` and the worker view. */
import { isPantermControlAvailable, listPantermWindow, PANTERM_PANE_ENV, PANTERM_TAB_ENV } from "./control.js";

/** How long a lane tab stays after its run ended, and how often it then looks whether the person has left it. */
const LANE_AUTO_CLOSE_GRACE_MS = 5_000;

export interface LaneMode {
	readonly selfId: string;
	readonly parentTabId: string | null;
	/** Panos opened this tab, so it closes itself after the run (#68); one the person opened stays. */
	readonly closeAfterRun: boolean;
}

export function resolveLaneMode(
	args: { readonly pantermLane: boolean; readonly parentTabId?: string | null; readonly closeAfterRun: boolean },
	env: NodeJS.ProcessEnv,
): LaneMode | null {
	if (!args.pantermLane) return null;
	if (!isPantermControlAvailable(env)) return null;
	const selfId = env[PANTERM_PANE_ENV]?.trim() || env[PANTERM_TAB_ENV]?.trim();
	if (!selfId) return null;
	const parentTabId = args.parentTabId?.trim() ?? "";
	return {
		selfId,
		parentTabId: parentTabId.length > 0 ? parentTabId : null,
		closeAfterRun: args.closeAfterRun,
	};
}

export async function laneSelected(id: string, activePane = true): Promise<boolean | null> {
	const listed = await listPantermWindow();
	if (!listed.ok) return null;
	const self = listed.surfaces.find((surface) => surface.id === id);
	if (!self) return null;
	return (
		!self.hidden && (!activePane || self.focused) && listed.surfaces.some((tab) => tab.id === self.tabId && tab.focused)
	);
}

/**
 * #68: the tab closes once the run has ended, clean or not, and the person is not looking at it. A tab being viewed is
 * asked again each grace period, so it closes after the person leaves it, not never.
 */
export function createLaneAutoClose(lane: LaneMode | null, runEnded: () => boolean, close: () => void) {
	let timer: ReturnType<typeof setTimeout> | null = null;
	let stopped = false;
	const cancel = (): void => {
		if (timer !== null) clearTimeout(timer);
		timer = null;
	};
	const schedule = (): void => {
		if (lane?.closeAfterRun !== true || timer !== null || stopped) return;
		timer = setTimeout(() => {
			timer = null;
			void laneSelected(lane.selfId, false)
				.then((selected) => {
					if (stopped || !runEnded()) return;
					if (selected === false) close();
					else schedule();
				})
				.catch(() => {
					// The window did not answer; ask again after the next grace period.
					schedule();
				});
		}, LANE_AUTO_CLOSE_GRACE_MS);
		timer.unref?.();
	};
	return {
		schedule,
		cancel,
		/** The view closed: nothing is scheduled again. */
		stop(): void {
			stopped = true;
			cancel();
		},
	};
}
