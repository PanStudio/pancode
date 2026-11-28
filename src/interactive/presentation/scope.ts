// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The state one `createInteractivePresentation` call shares across its stages. Fields are read where
 * they are used, never copied, so every stage sees the current value; a binding a stage reads before
 * the stage that builds it runs is a getter, read at call time, and each stage's output is a getter.
 */

import type { JobRecord } from "../../core/job-types.js";
import type { TelemetryContract } from "../../domains/telemetry/index.js";
import type { FooterDashboardPanel } from "../footer/dashboard.js";
import type { FleetBand } from "../footer/fleet-band.js";
import type { NotificationCenter } from "../footer/notifications.js";
import type { ToolTallySnapshot } from "../footer/widgets.js";
import type { InteractivePresentationDeps, InteractivePresentationFactories } from "../interactive-presentation.js";
import type { TurnSummary } from "../status/index.js";
import type { createPresentationLoops } from "./loops.js";
import type { createPresentationPanels } from "./panels.js";

export interface PresentationScope {
	readonly deps: InteractivePresentationDeps;
	readonly factories: InteractivePresentationFactories;
	readonly getCwd: () => string;
	readonly now: () => number;
	readonly requestRender: () => void;
	readonly sessionId: () => string | null;

	bumpFacts: (() => void) | undefined;
	loopSnapshot: readonly JobRecord[];
	fleetBandRef: FleetBand | undefined;
	tickersStopped: boolean;
	footerToolErrors: number;
	footerToolTruncatedResults: number;
	cachedToolCounts: ToolTallySnapshot | null;
	lastTurnSummary: TurnSummary | null;
	liveGeneration: boolean;

	footer: FooterDashboardPanel;
	telemetrySnapshot: ReturnType<TelemetryContract["snapshot"]>;
	readonly notifications: NotificationCenter;

	readonly loopsStage: ReturnType<typeof createPresentationLoops>;
	readonly panelsStage: ReturnType<typeof createPresentationPanels>;
}
