// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The state one `createInteractivePresentation` call shares across its stages. Fields are read where
 * they are used, never copied, so every stage sees the current value; a binding a stage reads before
 * the stage that builds it runs is a getter, read at call time, and each stage's output is a getter.
 */

import type { JobRecord } from "../../core/job-types.js";
import type { TelemetryContract } from "../../domains/telemetry/index.js";
import type { ScrollView } from "../../engine/tui.js";
import type { FooterDashboardPanel } from "../footer/dashboard.js";
import type { FleetBand } from "../footer/fleet-band.js";
import type { NotificationCenter } from "../footer/notifications.js";
import type { ShellSettlement, ToolTallySnapshot } from "../footer/widgets.js";
import type { InteractivePresentationDeps, InteractivePresentationFactories } from "../interactive-presentation.js";
import type { PancodeEditor } from "../pancode-editor.js";
import type { TurnSummary } from "../status/index.js";
import type { createPresentationAutocomplete } from "./autocomplete.js";
import type { createPresentationEditor } from "./editor.js";
import type { createPresentationFacts } from "./facts.js";
import type { createPresentationFooter } from "./footer.js";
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
	localBashStartedAt: number | null;
	// The footer composes once before the editor exists; until then no list can be open.
	composerEditor: PancodeEditor | null;
	localBashCommand: string | null;
	localBashCancelledAt: number | null;
	/** The last direct shell line, until a model turn settles after it; idle leads with it while it is the newest event. */
	lastShell: ShellSettlement | null;
	/** A compaction that stopped or failed since the last turn or shell line; the rail leads with it until either. */
	lastCompactionStop: "cancelled" | "failed" | null;
	dropCheck: NodeJS.Timeout | undefined;
	transcriptView: ScrollView | undefined;

	footer: FooterDashboardPanel;
	telemetrySnapshot: ReturnType<TelemetryContract["snapshot"]>;
	readonly notifications: NotificationCenter;

	readonly loopsStage: ReturnType<typeof createPresentationLoops>;
	readonly panelsStage: ReturnType<typeof createPresentationPanels>;
	readonly factsStage: ReturnType<typeof createPresentationFacts>;
	readonly footerStage: ReturnType<typeof createPresentationFooter>;
	readonly editorStage: ReturnType<typeof createPresentationEditor>;
	readonly autocompleteStage: ReturnType<typeof createPresentationAutocomplete>;
}
