// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Idle side-route wiki auto-updater.
 *
 * Refreshes out-of-date `.pancode/wiki` pages in bounded batches while the
 * session is idle, and yields immediately when foreground work starts.
 */

import { readWikiMeta } from "./meta.js";
import { MAX_PAGE_ATTEMPTS } from "./plan-store.js";
import { readWikiSnapshot, type WikiSnapshot } from "./reader.js";

export const WIKI_IDLE_BATCH_PAGES = 3;
const DEFAULT_IDLE_DELAY_MS = 15_000;

export interface WikiIdleUpdaterDeps {
	cwd: string;
	enabled: () => boolean;
	isForegroundActive: () => boolean;
	isInteractiveWikiActive: () => boolean;
	hasSideRoute: () => boolean;
	runBatch: (signal: AbortSignal, maxPages: number) => Promise<void>;
	idleDelayMs?: number;
	readSnapshot?: (cwd: string) => Promise<WikiSnapshot>;
	onError?: (error: unknown) => void;
}

export interface WikiIdleUpdater {
	wake(): void;
	notifyForegroundStart(): void;
	stop(): void;
}

export function createWikiIdleUpdater(deps: WikiIdleUpdaterDeps): WikiIdleUpdater {
	const delayMs = deps.idleDelayMs ?? DEFAULT_IDLE_DELAY_MS;
	const readSnapshot = deps.readSnapshot ?? readWikiSnapshot;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let activeAbort: AbortController | null = null;
	let stopped = false;

	const clearTimer = (): void => {
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
	};

	const abortActive = (): void => {
		if (activeAbort !== null) {
			activeAbort.abort();
			activeAbort = null;
		}
	};

	const canRun = (): boolean =>
		!stopped &&
		deps.enabled() &&
		!deps.isForegroundActive() &&
		!deps.isInteractiveWikiActive() &&
		deps.hasSideRoute() &&
		readWikiMeta(deps.cwd) !== null;

	const tick = async (): Promise<void> => {
		if (activeAbort !== null || !canRun()) return;
		let snapshot: WikiSnapshot;
		try {
			snapshot = await readSnapshot(deps.cwd);
		} catch (error) {
			deps.onError?.(error);
			return;
		}
		if (activeAbort !== null || !canRun()) return;
		const meta = readWikiMeta(deps.cwd);
		const planByPath = new Map((meta?.plan?.pages ?? []).map((p) => [p.path, p]));
		const contentPages = snapshot.pages.filter((page) => !page.generated);
		const hasWork = contentPages.some((page) => {
			const planPage = planByPath.get(page.path);
			if (planPage && planPage.status !== "written" && !planPage.refreshPending) {
				return false;
			}
			if (planPage && planPage.status !== "written" && planPage.attempts >= MAX_PAGE_ATTEMPTS) {
				return false;
			}
			return page.status === "changed" || (page.status === "pending" && planPage?.refreshPending === true);
		});
		if (!hasWork) return;

		const controller = new AbortController();
		activeAbort = controller;
		try {
			await deps.runBatch(controller.signal, WIKI_IDLE_BATCH_PAGES);
		} catch (error) {
			if (!controller.signal.aborted) deps.onError?.(error);
		} finally {
			if (activeAbort === controller) activeAbort = null;
		}
	};

	return {
		wake(): void {
			if (stopped || !deps.enabled()) return;
			if (activeAbort !== null) return;
			clearTimer();
			timer = setTimeout(() => {
				timer = null;
				void tick();
			}, delayMs);
			timer.unref();
		},
		notifyForegroundStart(): void {
			clearTimer();
			abortActive();
		},
		stop(): void {
			stopped = true;
			clearTimer();
			abortActive();
		},
	};
}
