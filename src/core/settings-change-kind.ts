// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The effect bucket of a version-2 settings path:
 *   - hotReload: a live reader observes the value without rebuilding runtime state.
 *   - nextTurn: the next request, dispatch, or explicit open observes the value.
 *   - restartRequired: process or pane-host setup must be rebuilt.
 */
export type ChangeKind = "hotReload" | "nextTurn" | "restartRequired";

const HOT_RELOAD_FIELDS = new Set<string>([
	// Every settings surface adds or removes the login entry as it saves (gui launcher sync).
	"interface.openAtLogin",
	// The side rail rereads the user file on every FOLDERS refresh; the Start menu takes it at its next launcher write.
	"interface.linkedFolders",
	// C1 / #422: pressure checkpoints and /context read the economic ceiling live.
	"context.compaction.maxTokens",
	// Native checkpoint selection is read at each compaction and replay (#423).
	"context.compaction.provider",
	"interface.exitSummary",
	"interface.keybindings",
	"safety.autonomy",
	// The parked request re-reads the ceiling every 250 ms, and dispatch admission
	// reads it per call, so a raise lifts a live wait (#424).
	"safety.limits.sessionCostUsd",
	// The main session reads it on every foreground bash call, so the next one observes a change (FX-32).
	"safety.limits.bashIdleTimeoutMs",
	"chat.modelPicker",
	// The keepalive reads it before every refresh, so a change applies to the next one (#423).
	"chat.cacheKeepalive",
	// The job host reads it at each create.
	"chat.loopsUntilStopped",
	"interface.outputDetail",
	// The offer watcher and the report tool read it each time they decide.
	"report.offers",
	"interface.smoothStreaming",
	// FrameClock updates its exact period live on config reload and re-anchors its deadline grid.
	"interface.frameRate",
	// The update monitor reads it before each background install (#436).
	"interface.autoUpdate",
	"integrations.git.commitAttribution",
	"integrations.git.commitAuthor",
	// The watchdog registration reads its settings live on every trigger, so
	// enabling it, changing its connection, or changing its cadence takes effect on the
	// next turn boundary without a restart or a session-routing patch.
	"safety.review",
	// The main registry reads it at every admission, so the next tool call
	// observes a change (#419).
	"safety.scratchRoots",
	// The main registry reads it for every contained call; dispatch copies it
	// into each new WorkerSpec, so a running worker keeps the list it started with.
	"safety.sandboxPassEnv",
	// Read per contained call in the main session; workers never read it.
	"safety.liveCheckConnections",
	// Read the same way: per contained call in the main session, into each
	// new WorkerSpec for workers.
	"safety.sandboxUnixSockets",
	// Main-session commands read `main` per call; dispatch seals `workers` into each new WorkerSpec, so a running
	// worker keeps the ceilings it started with.
	"safety.resources",
	// Read at every dispatch admission, so the next dispatch observes a change; a running worker keeps its spec.
	"safety.sandboxUnconfinedLocalWorkers",
	// Read at every dispatch admission, so the next dispatch observes a change; a running worker keeps its route.
	"safety.workerIsolation",
	// Read at each host launch: an MCP server or pane already running keeps the confinement it started with.
	"safety.confine",
	// The startup prune reads it from the live snapshot when it runs and doctor reads the file, so neither keeps an old
	// value; it takes effect at the next prune.
	"safety.sandboxCacheMaxGiB",
	// The main registry asks on every mutating call whether to snapshot.
	"safety.snapshots",
	// The safety domain's shell reader reads it from the live snapshot at every check reading, so the next one observes
	// a change; a running worker keeps the list it started with.
	"safety.validationWrappers",
	// Each permission card and ask_user round reads it when it starts waiting,
	// so the next one observes a change; a running countdown keeps its window.
	"safety.unattendedAfterMs",
	// Read at each interactive yolo activation, so the next toggle observes it (#407).
	"safety.yoloAccepted",
	// The main registry and dispatch read it at every admission and permit, so
	// the next call observes a change; the prompt follows on the next turn.
	"safety.yoloConfinement",
	"safety.yoloUnconfinedAccepted",
	// The judge reads its settings at every review, so the next parked call
	// observes a change.
	"safety.judge",
	// Background memory flow admission reads connections[].data live on every call (#50).
	"connections[].data",
]);

const NEXT_TURN_FIELDS = new Set<string>([
	// The first tab of each new window and the launcher read these when a window opens (src/core/window-settings.ts).
	"interface.launchTarget",
	"interface.windowStartState",
	// The main prompt is recompiled at the next turn, so its prefix is read again once; a worker reads it per dispatch.
	"prompts.profile",
	"context.memory.surfaces.observe",
	// Reminders read it at each decision point; a running session's `# Memory` section stays as it was compiled, so a
	// new session (or a resumed one recompiling its prompt) is the first to carry a changed section.
	"context.memory.surfaces.delivery",
	// Rules capture, the side pass and memory_note's refusal read it at each call; whether memory_note is attached at
	// all is fixed when the session's tools are registered, so turning `agent` on reaches the tool after a restart.
	"context.memory.surfaces.lessons",
	// The memory middleware and route read these at each trigger and each call; the next turn observes a change.
	"context.memory.surfaces.correct",
	"context.memory.surfaces.bank",
	"context.memory.sideShare",
	// The guardian reads it on every idle step and a settings change wakes it, so the next idle step mines or parks.
	"context.memory.surfaces.history",
	// An engine resolves per call; the use that registers consult at startup is restart-required.
	"systemOne",
	"connections",
	"funding",
	"chat",
	// Read by ensureSessionPrompt on the next turn; the main prompt recompiles once when changed.
	"chat.replyLanguage",
	"routes",
	"routeSets",
	"fleet.rosters",
	"fleet.hosts",
	"fleet.permissions",
	"fleet.retry",
	"fleet.worktrees",
	"fleet.limits",
	"fleet.history",
	"fleet.staggerSharedPrefix",
	"fleet.keepPeerInstructionFiles",
	"context",
	"safety.limits",
	"safety.limits.workerResponseTimeoutMs",
	// Dispatch reads both into each new WorkerSpec; a running worker keeps the
	// policy it was spawned with.
	"safety.sandbox",
	// The main registry reads the session shell's egress at each call; dispatch seals the workers' into each new
	// WorkerSpec. A running command keeps the grants it launched with.
	"safety.egress",
	// The main registry reads the session's mode and list for each contained call; dispatch seals the workers' into
	// each new WorkerSpec. A running command keeps what it launched with.
	"safety.homeReads",
	"interface.terminalProgress",
	"interface.desktopNotifications",
	// The graphical app applies a change made in its settings to the next turn it admits; a change
	// written elsewhere applies when the GUI server next starts.
	"interface.guiTurnCapacity",
	"integrations.externalAgents",
	"integrations.hub",
	// Session journal writers read the capture before each batch and open a new
	// segment on a change; a running worker keeps the mode it started with (#434).
	"telemetry",
]);

const RESTART_REQUIRED_FIELDS = new Set<string>([
	// A model's tier settles once per process, so hooks and template variants
	// never change under a running session (WTF-P 0.8.3 C1).
	"models",
	"fleet.concurrency",
	"interface.mode",
	"interface.fullscreenScrollbar",
	// Read when PanCode launches, before any session boots, so the next window observes a change.
	"interface.home",
	// PanTerm writes it into the window config at launch; the graphical app rereads it on its next settings refresh.
	"interface.optionAsAlt",
	"integrations.providerPackages",
	// Store paths read the roots once per process, so admission, grants and the write agree for a whole session.
	"store",
]);

function matchesPrefix(path: string, fields: Set<string>): boolean {
	if (fields.has(path)) return true;
	for (const field of fields) {
		if (path.startsWith(`${field}.`)) return true;
	}
	return false;
}

/** Shared effect timing for settings editors and the runtime reload path. */
export function settingsChangeKind(path: string): ChangeKind {
	if (matchesPrefix(path, HOT_RELOAD_FIELDS)) return "hotReload";
	if (matchesPrefix(path, RESTART_REQUIRED_FIELDS)) return "restartRequired";
	if (matchesPrefix(path, NEXT_TURN_FIELDS)) return "nextTurn";
	return "restartRequired";
}
