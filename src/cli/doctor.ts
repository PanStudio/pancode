// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { tmpdir } from "node:os";
import path from "node:path";
import { type PancodeSettings, readSettings } from "../core/config.js";
import {
	DEFAULT_SETTINGS,
	type EgressSettings,
	type HomeReadsSettings,
	type SafetySettings,
} from "../core/defaults.js";
import { parseDuration } from "../core/duration.js";
import type { FrameClock } from "../core/frame-clock.js";
import { GLYPH } from "../core/glyphs.js";
import { canonicalizePath } from "../core/path-canonical.js";
import { pancodeWorkspaceRoot } from "../core/project-root.js";
import { proxyEnvSummary } from "../core/proxy-env.js";
import { mainRoute } from "../core/route-layers.js";
import {
	sandboxAvailability,
	sandboxAvailabilityNextStep,
	sandboxNetworkIsolation,
} from "../core/sandbox/availability.js";
import { egressGrants, redactedUpstreamProxy } from "../core/sandbox/egress/policy.js";
import { homeReadList } from "../core/sandbox/home-read-roots.js";
import { homeReadsLine, planHomeReads } from "../core/sandbox/home-reads.js";
import {
	documentReaderSandboxProblem,
	type MainSandboxEgressFacts,
	mainSandboxLine,
	mainSandboxModuleCacheMasks,
	mainSandboxPolicy,
	mainSandboxWritableRoots,
	mainShellContained,
	secretFilesWarn,
} from "../core/sandbox/main-session.js";
import { hostResourceStatus, resourceStatusLine, resourceStatusRefuses } from "../core/sandbox/resource-limits.js";
import { discoverSecretMasks } from "../core/sandbox/secret-files.js";
import { hostSandboxStatus, sandboxStatusLine } from "../core/sandbox/status.js";
import type { SandboxMode } from "../core/sandbox/types.js";
import { unixSocketHostState } from "../core/sandbox/unix-sockets.js";
import { physicalSandboxPath } from "../core/sandbox/worker-process.js";
import { safetyKeyRemedy } from "../core/settings-issues.js";
import { formatSettingsLayerIssue, skippedLayerIssues } from "../core/settings-layer-diagnostics.js";
import {
	type LayeredSettings,
	layeredConfineList,
	projectSettingsPath,
	readLayeredSettings,
	readStrictLayeredSettings,
	settingsSourceFor,
} from "../core/settings-layers.js";
import {
	listUnknownSettingsKeys,
	removeUnknownProjectSettingsKeys,
	removeUnknownSettingsKeys,
	type UnknownSettingsKeyEntry,
	type UnknownSettingsKeyRepairResult,
} from "../core/settings-repair.js";
import { probeTerminalHost } from "../core/terminal-background.js";
import { hostInterfaceValues, terminalHost, terminalRefreshMilliHertz } from "../core/terminal-host.js";
import { detectTerminalKeyHost } from "../core/terminal-keys.js";
import { MAX_TIMER_DELAY_MS } from "../core/timers.js";
import { withFrontmatterCacheReadOnly } from "../domains/agents/frontmatter-cache.js";
import { reportInvalidInstallRecordsAsRows } from "../domains/extensions/index.js";
import { runDoctorModelChecks, runDoctorRuntimeChecks } from "../domains/install/doctor/connections.js";
import { runDoctorFleetChecks } from "../domains/install/doctor/fleet.js";
import { runDoctorHarnessChecks } from "../domains/install/doctor/harness.js";
import { runDoctorInteropChecks } from "../domains/install/doctor/interop.js";
import {
	type DoctorFinding,
	formatDoctorReport,
	isUninitializedHome,
	runDoctor,
	withDoctorCommand,
} from "../domains/install/doctor.js";
import { describeMissing } from "../domains/install/setup-status.js";
import { resolveOnPath } from "../domains/interop/detect.js";
import { recordedRouteFacts } from "../domains/providers/connection-check-record.js";
import { readConnectionModelSnapshot } from "../domains/providers/connection-model-cache.js";
import type { ProvidersContract } from "../domains/providers/contract.js";
import { copilotContextTierLabel, copilotContextTierOf } from "../domains/providers/types/connection-descriptor.js";
import { SCHEDULER_CLIS } from "../domains/safety/containment.js";
import {
	describeHostCapacity,
	observeHostCapacityFacts,
	resolveLocalConcurrency,
} from "../domains/scheduling/local-capacity.js";
import { workspaceSnapshotRepositoryPresent } from "../domains/workspace-snapshots/store.js";
import { type AutonomyLevel, effectiveYoloConfinement } from "../lib/autonomy/autonomy.js";
import { droppedScratchRoots, effectiveScratchRoots } from "../lib/scratch-roots/scratch-roots.js";
import {
	classifyDefaultConnection,
	describeVerdict,
	firstMissing,
	type RuntimeComponentInspector,
	unsavedChatRoute,
} from "./default-connection.js";
import { copilotSignInReport } from "./doctor-copilot.js";
import { dispatchAdmissionFindings } from "./doctor-dispatch-admission.js";
import { hpcToolchainFindings } from "./doctor-hpc.js";
import { installRecordFindings } from "./doctor-install-records.js";
import { installationFindings } from "./doctor-installation.js";
import { pdfAttachmentFinding, programFindings, shellAndGitFinding } from "./doctor-programs.js";
import {
	homeStorageFinding,
	installRootFinding,
	sandboxCacheFinding,
	stateStorageFinding,
} from "./doctor-state-size.js";
import { storeFindings } from "./doctor-store.js";
import { taskWorktreeFindings } from "./doctor-task-worktrees.js";
import { validationContractFinding } from "./doctor-validation-contract.js";
import { createInstallPresenter } from "./install-presenter.js";
import { writeCliFailure } from "./lib/json-out.js";

const HELP = `pancode doctor [--fix [--yes|-y]] [--json] [--verbose] [--deep [--tools-timeout <duration>]]

Diagnose PanCode state without creating files. The first row says whether
chat can run and what to run when it cannot. On a home PanCode has never
written to, or one with no chat connection, doctor says so and exits 0; a chat
connection its route cannot reach exits 1. Use --fix to repair structure:
missing directories, missing template files, and credential permissions.
--fix also repairs YAML 1.1 on/off booleans, preserving comments and
formatting. It repairs GUI ownership
and launchers, and rebuilds incomplete source checkouts. Unknown settings keys
and model IDs are changed only after confirmation: a terminal asks, and
--fix --yes applies them without asking; sign-ins still require the operator.
Plain doctor reports the proposed repairs and running builds that need a restart.
--fix also records the fleet preflight, which is what admits an SSH host to
dispatch for the current project root; plain doctor only reports it.
--fix also prunes the sandbox cache to safety.sandboxCacheMaxGiB, least recently
used tool directory first, unless a running session may use it.
--fix also drops plugin and extension install records this build does not
accept, with their files when those match the record; reinstall each with
pancode hub install <kind>:<id>.
Settings are validated directly against the current schema.
Pass --json to emit a machine-readable report on stdout.
The text report shows the chat row, the version and every row that needs
attention, then counts the rest; --verbose prints every row.
--deep adds a live tool-call probe on every configured connection, which can load
a cold local model and releases it afterwards, and a dry run of the workspace
validation contract that resolves each validator command and reports whether
it would run without an approval ask at the configured autonomy. The dry run
executes nothing. --tools-timeout bounds each tool probe (default 120s; bare number: seconds).
`;

interface DoctorDeepOptions {
	/** The providers contract to probe with; the CLI loads its own when absent. */
	providers?: ProvidersContract;
	/** Tool-probe generation timeout in ms. */
	toolsTimeoutMs?: number;
	/** Autonomy the dry run judges against; the configured level when absent. */
	autonomy?: AutonomyLevel;
}

interface DoctorCollectOptions {
	fix?: boolean;
	confirm?: (question: string) => Promise<boolean>;
	/** Run the deep checks as well. */
	deep?: DoctorDeepOptions | false;
	workspaceRoot?: string;
	/** The running TUI's frame clock, so `/doctor` reports the rate it renders at rather than the configured one. */
	render?: DoctorRenderRate;
}

type DoctorRenderRate = Pick<FrameClock, "rate" | "peakRate" | "overrunCount">;

function readUserSettings(): PancodeSettings | null {
	try {
		return readSettings();
	} catch {
		// An unreadable settings file has its own doctor row; callers fall back to defaults.
		return null;
	}
}

/**
 * One info row per copilot-sdk connection running on the long-context tier whose active or default model publishes a
 * `long_context` tier, so the larger prompt budget and its prices are visible. Connections that opt out with
 * `contextTier: default`, or whose model lists no `long_context` tier, add no row.
 */
function copilotTierFindings(settings: PancodeSettings | null): DoctorFinding[] {
	if (settings === null) return [];
	const main = mainRoute(settings);
	return settings.connections.flatMap((connection) => {
		if (copilotContextTierOf(connection) !== "long_context") return [];
		const modelId = main?.connection === connection.id && main.model ? main.model : connection.defaultModel;
		const snapshot = readConnectionModelSnapshot(connection);
		const label = copilotContextTierLabel(connection, {
			modelId,
			modelContextWindows: snapshot?.modelContextWindows,
		});
		return label
			? [
					{
						ok: true,
						level: "info" as const,
						name: `copilot tier ${connection.id}`,
						detail: `${label} (default for copilot-sdk; set contextTier: default to opt out): the model's long-context prompt budget and prices apply`,
					},
				]
			: [];
	});
}

/**
 * Configured scratch roots the operator's yolo leaves out in this workspace:
 * one that contains the workspace, or resolves through a link to a place that
 * cannot be one. Validation rejects the rest; these depend on where the
 * session runs, so doctor names them instead of letting them drop silently (#419).
 */
export function scratchRootFindings(
	workspaceRoot: string,
	configured: ReadonlyArray<string> | undefined = readUserSettings()?.safety.scratchRoots,
): DoctorFinding[] {
	if (configured === undefined) return [];
	return droppedScratchRoots(configured, workspaceRoot).map(({ root, reason }) => {
		const fix = reason.startsWith("contains the workspace")
			? "narrow safety.scratchRoots in user settings to a directory outside the workspace"
			: reason.startsWith("cannot be checked because workspace")
				? "verify the workspace path exists or review safety.scratchRoots in user settings"
				: "remove or replace it in safety.scratchRoots";
		return {
			ok: true,
			name: "safety.scratchRoots",
			level: "warn",
			detail: `${root} is not a scratch root in this workspace: it ${reason}; ${fix} with \`pancode configure --settings\``,
		};
	});
}

/**
 * The host's OS sandbox as `pancode version --sandbox` reports it: the setting, the backend found, the seccomp
 * baseline and what the main shell and a local worker do with them, each on its own.
 */
function sandboxStatusFinding(safety: SafetySettings): DoctorFinding {
	const status = hostSandboxStatus(safety);
	const detail = sandboxStatusLine(status);
	const next =
		status.outcome === "missing" || status.outcome === "lost" ? sandboxAvailabilityNextStep(status.reason) : null;
	return {
		ok: true,
		name: "OS sandbox",
		level:
			status.outcome === "available" &&
			status.main !== "refused" &&
			status.localWorker === "contained" &&
			status.workerIsolation !== "refused"
				? "ok"
				: status.outcome === "off"
					? "info"
					: "warn",
		detail: next === null ? detail : `${detail}; next: ${next}`,
	};
}

/**
 * The resource ceilings (`safety.resources`, D13): what this host can enforce per command, what is set, and that a
 * set limit it cannot enforce refuses its commands. Disk is never bounded.
 */
function resourceLimitsFinding(safety: SafetySettings): DoctorFinding {
	const status = hostResourceStatus(safety.resources);
	const set = status.main !== null || status.workers !== null;
	return {
		ok: true,
		name: "resource limits",
		level: resourceStatusRefuses(status) ? "warn" : set ? "ok" : "info",
		detail: resourceStatusLine(status),
	};
}

/**
 * How the main session's shell calls run on this host: contained in the
 * main-session sandbox at autonomy default when a backend exists, and where a
 * contained call may write; and how yolo runs them: contained yolo as default
 * does, unconfined yolo unsandboxed whatever safety.sandbox says.
 */
export function shellSandboxFinding(
	workspaceRoot: string,
	safety: SafetySettings | null = readUserSettings()?.safety ?? null,
): DoctorFinding {
	const effectiveSafety = safety ?? DEFAULT_SETTINGS.safety;
	const availability = sandboxAvailability();
	const mode: SandboxMode = effectiveSafety.sandbox;
	const confinement = effectiveYoloConfinement(safety ?? undefined);
	const workspace = canonicalizePath(workspaceRoot) ?? workspaceRoot;
	const scratchRoots = effectiveScratchRoots(effectiveSafety.scratchRoots, workspaceRoot);
	const roots = mainSandboxPolicy({ workspace, scratchRoots }).writableRoots;
	const uncontained = !mainShellContained(mode, availability);
	// Match planMainSandboxLaunch: host temp module caches are already masked with an empty tmpfs under bwrap, so
	// passing them as existing masks skips walking them without omitting those names inside workspaces.
	const moduleCacheMasks =
		!uncontained && availability.backend === "bwrap"
			? mainSandboxModuleCacheMasks(["/tmp", "/var/tmp", tmpdir(), ...scratchRoots], roots)
			: [];
	const secrets = uncontained
		? null
		: discoverSecretMasks({ workspaceRoots: [workspace], scratchRoots }, moduleCacheMasks);
	const unixSockets = effectiveSafety.sandboxUnixSockets;
	// Masks stand in for a filter bubblewrap could not load, and abstract sockets stay reachable.
	const socketFallback = !uncontained && unixSocketHostState(unixSockets, availability).kind === "masks";
	const secretFiles =
		secrets === null
			? undefined
			: {
					count: secrets.masks.length,
					capped: secrets.capped,
					cappedRoots: secrets.cappedRoots,
					cappedWorkspaceRoots: secrets.cappedWorkspaceRoots,
					maskLimitHit: secrets.maskLimitHit,
					workspace,
				};
	const secretsWarn = secretFilesWarn(secretFiles);
	const secretsScratchOnlyCap = secrets?.capped === true && !secretsWarn;
	const detail = mainSandboxLine(
		mode,
		availability,
		roots,
		confinement,
		secretFiles,
		unixSockets,
		mainEgressFacts(availability, effectiveSafety.egress),
	);
	const next = mode !== "off" && !availability.available ? sandboxAvailabilityNextStep(availability.reason) : null;
	return {
		ok: true,
		name: "shell sandbox",
		level:
			uncontained || secretsWarn || socketFallback || availability.degraded !== undefined
				? "warn"
				: secretsScratchOnlyCap
					? "info"
					: "ok",
		detail: next === null ? detail : `${detail}; next: ${next}`,
	};
}

/**
 * `safety.homeReads` on this host: each caller's mode and, when the main
 * session's is listed, what its contained commands in this workspace would
 * see. A plan that would refuse every command warns.
 */
function homeReadsFinding(workspaceRoot: string, safety: SafetySettings): DoctorFinding {
	let setting: HomeReadsSettings;
	try {
		setting = readLayeredSettings(workspaceRoot).settings.safety.homeReads;
	} catch {
		// An unreadable settings file has its own doctor row; judge with the default.
		setting = DEFAULT_SETTINGS.safety.homeReads;
	}
	const availability = sandboxAvailability();
	const list = homeReadList(setting, "main");
	const backend = mainShellContained(safety.sandbox, availability) ? availability.backend : null;
	const workspace = physicalSandboxPath(canonicalizePath(workspaceRoot) ?? workspaceRoot);
	const scratchRoots = effectiveScratchRoots(safety.scratchRoots, workspaceRoot);
	const plan =
		list === undefined || backend === null
			? null
			: planHomeReads({
					list,
					backend,
					admitted: [...new Set([workspace, ...mainSandboxWritableRoots(workspace, scratchRoots).map(physicalSandboxPath)])],
					cwd: workspace,
				});
	return {
		ok: true,
		name: "home reads",
		level: plan instanceof Error || (list !== undefined && backend === null) ? "warn" : "ok",
		detail:
			list !== undefined && backend === null
				? `${homeReadsLine(setting, null)}; the main session's commands are not contained here, so nothing is hidden from them`
				: homeReadsLine(setting, plan),
	};
}

/** The operator's `safety.egress.main` and upstream proxy as the doctor shows them, credentials redacted. */
function mainEgressFacts(
	availability: ReturnType<typeof sandboxAvailability>,
	egress: EgressSettings,
): MainSandboxEgressFacts {
	return {
		mode: egress.main.mode,
		granted: egressGrants(egress.main.allow, egress.main.presets).origins.size,
		upstreamProxy: egress.upstreamProxy === null ? null : redactedUpstreamProxy(egress.upstreamProxy),
		isolationFailure: egress.main.mode === "open" ? null : sandboxNetworkIsolation(availability),
	};
}

/**
 * Where the main session's host-launched tools run (P8, D11): the readers
 * PanCode confines by default, the integrations `safety.confine` opts in, and
 * the operator's own work that runs on the host. A confined entry this host
 * cannot sandbox warns, since that integration then refuses to start.
 */
function hostLaunchersFinding(workspaceRoot: string, safety: SafetySettings): DoctorFinding {
	const confine = layeredConfineList(workspaceRoot);
	const backend = sandboxAvailability();
	const refused = confine.length > 0 && !backend.available;
	const readerProblem = safety.sandbox === "off" ? "safety.sandbox is off" : documentReaderSandboxProblem(backend);
	const readerLine =
		readerProblem === null
			? "sqlite and PDF readers: read-only sandbox, no network"
			: `sqlite and PDF readers: unconfined (${readerProblem})`;
	const confinedLine =
		confine.length === 0
			? "MCP stdio servers, extension programs, project and extension hooks, typed git and jobs: unconfined on the host (safety.confine is empty)"
			: `safety.confine: ${confine.join(", ")}${refused ? ` (no sandbox backend: ${backend.reason ?? "none found"}; these refuse to start)` : " run in the sandbox"}; the rest of MCP stdio servers, extension programs, project and extension hooks, typed git and jobs: unconfined on the host`;
	return {
		ok: true,
		name: "host launchers",
		level: refused ? "warn" : "info",
		detail: `grep and find: a worker's sandbox in workers, the host in the main session; ${readerLine}; ${confinedLine}; user hooks, code steps and run --verify: host (operator authority)`,
	};
}

/** Scheduler clients need a daemon socket the sandbox blocks, so they leave it with approval. */
function schedulerClientFindings(safety: SafetySettings): DoctorFinding[] {
	if (!mainShellContained(safety.sandbox, sandboxAvailability())) return [];
	const found = resolveOnPath([...SCHEDULER_CLIS]).binary;
	if (found === undefined) return [];
	return [
		{
			ok: true,
			name: "scheduler commands",
			level: "info",
			detail: `${path.basename(found)} is on PATH: scheduler commands run outside the shell sandbox with approval`,
		},
	];
}

async function deepFindings(
	untouched: boolean,
	workspaceRoot: string,
	deep: DoctorDeepOptions,
	safety: SafetySettings,
): Promise<DoctorFinding[]> {
	// Loaded on demand, as the model sweep loads the runtimes: plain doctor
	// never pays for the providers domain or the policy engine.
	const { contractDryRunFindings, deepReasoningProbeFindings, deepToolProbeFindings } = await import("./doctor-deep.js");
	const probeOptions = deep.toolsTimeoutMs !== undefined ? { toolsTimeoutMs: deep.toolsTimeoutMs } : {};
	let toolRows: DoctorFinding[] = [];
	let reasoningRows: DoctorFinding[] = [];
	if (deep.providers) {
		toolRows = await deepToolProbeFindings(deep.providers, probeOptions);
		reasoningRows = await deepReasoningProbeFindings(deep.providers, {
			...(deep.toolsTimeoutMs !== undefined ? { timeoutMs: deep.toolsTimeoutMs } : {}),
		});
	} else if (!untouched) {
		// The providers domain is loaded only when there is a connection to probe:
		// loading it on a home with no connections would cost a domain boot for
		// nothing, and on an untouched home there are no settings to read.
		let connectionCount = 0;
		try {
			connectionCount = readStrictLayeredSettings(process.cwd()).settings.connections.length;
		} catch {
			// The settings row already reports a document that does not load, and the config domain would refuse it.
		}
		if (connectionCount > 0) {
			const [{ loadDomains }, { ConfigDomainModule }, { ProvidersDomainModule }] = await Promise.all([
				import("../core/domain-loader.js"),
				import("../domains/config/module.js"),
				import("../domains/providers/module.js"),
			]);
			const loaded = await loadDomains([ConfigDomainModule, ProvidersDomainModule]);
			try {
				const providers = loaded.getContract("providers");
				if (providers) {
					toolRows = await deepToolProbeFindings(providers, probeOptions);
					reasoningRows = await deepReasoningProbeFindings(providers, {
						...(deep.toolsTimeoutMs !== undefined ? { timeoutMs: deep.toolsTimeoutMs } : {}),
					});
				}
			} finally {
				await loaded.stop();
			}
		}
	}
	const contractRows = contractDryRunFindings({
		workspaceRoot,
		autonomy: deep.autonomy ?? safety.autonomy,
		scratchRoots: safety.scratchRoots,
		containment: {
			sandbox: mainShellContained(safety.sandbox, sandboxAvailability()),
			snapshots: safety.snapshots !== "off" && workspaceSnapshotRepositoryPresent(workspaceRoot),
		},
	});
	return [...toolRows, ...reasoningRows, ...contractRows];
}

const SETUP_COMMAND = "run `pancode configure` to choose one";
const UNCONFIGURED = `cannot run yet: no model connection is configured; ${SETUP_COMMAND}`;
const UNROUTED_MAIN =
	"cannot run yet: no main route is configured; run `pancode routes plan --apply` or `pancode configure`";

/**
 * Whether chat can run: a connection, a model, and a credential where one is
 * needed. It leads the report because a fresh home read healthy from top to
 * bottom while `pancode run` could not answer; no row named the missing
 * connection. The verdict is the one the bare launch acts on (default-connection.ts),
 * so doctor and startup never disagree about what is missing. An unconfigured
 * home gets a WARN, because it is not a broken one and `doctor --fix` on a fresh
 * home still exits 0. A home that names a chat connection its route cannot reach
 * gets an error, so a script sees exit 1.
 */
export function chatReadinessFinding(
	untouched: boolean,
	connectionRows: ReadonlyArray<DoctorFinding>,
	inspectComponent?: RuntimeComponentInspector,
	unsaved: Awaited<ReturnType<typeof unsavedChatRoute>> = null,
): DoctorFinding {
	const warn = (detail: string): DoctorFinding => ({ ok: true, level: "warn", name: "chat", detail });
	const broken = (detail: string): DoctorFinding => ({ ok: false, level: "error", name: "chat", detail });
	if (unsaved !== null && "refusal" in unsaved)
		return warn(`\`pancode run\` stops: ${unsaved.refusal}, or save one with \`pancode routes plan --apply\``);
	// No settings to read, and reading them through the ensuring accessors
	// would create the home doctor promised to leave alone.
	if (untouched && unsaved === null) return warn(UNCONFIGURED);
	let layered: LayeredSettings;
	try {
		// The chat route a session here runs: a trusted project's route and connections count, an untrusted one's do not.
		layered = readStrictLayeredSettings(process.cwd());
	} catch {
		return warn(
			"cannot run until settings.yaml loads; repair it as the settings.yaml row says, then run `pancode doctor` again",
		);
	}
	const settings = unsaved?.settings ?? layered.settings;
	const verdict = classifyDefaultConnection(settings, inspectComponent);
	if (verdict.kind === "no-connection") return warn(settings.connections.length > 0 ? UNROUTED_MAIN : UNCONFIGURED);
	if (verdict.kind === "ineligible-runtime") {
		return broken(`cannot run: ${describeVerdict(verdict)} Run \`pancode configure\` to choose a chat connection.`);
	}
	const main = mainRoute(settings);
	const connectionId = main?.connection ?? "";
	const model = main?.model?.trim();
	if (verdict.kind === "missing-component") {
		const route = model ? `connection '${connectionId}', model '${model}'` : `connection '${connectionId}'`;
		return broken(`${route}; ${describeVerdict(verdict)}`);
	}
	if (!model) return broken(`cannot run yet: ${describeMissing({ kind: "model", connection: connectionId }).sentence}`);
	const route = `connection '${connectionId}', model '${model}'${
		unsaved === null ? "" : `, taken from ${unsaved.source} for each run because no chat route is saved`
	}`;
	if (verdict.kind === "missing-credential") {
		const missing = firstMissing(settings) ?? { kind: "credential", connection: connectionId, provider: verdict.store };
		// A key variable a project connection names is fixed in the shell or in that project file, never by configure.
		const connectionsOrigin = settingsSourceFor(layered.sources, "connections");
		const projectFile =
			missing.kind === "env" && (connectionsOrigin === "project" || connectionsOrigin === "project.local")
				? layered.layers.find((layer) => layer.origin === connectionsOrigin)?.path
				: undefined;
		return broken(
			`${route}; ${describeMissing(missing.kind === "env" && projectFile !== undefined ? { ...missing, projectFile } : missing).sentence}`,
		);
	}
	const failing = connectionRows.filter(
		(row) =>
			(row.name === `connection ${connectionId}` || row.name === `model ${connectionId}`) &&
			(!row.ok || row.level === "warn"),
	);
	const url = settings.connections.find((entry) => entry.id === connectionId)?.url;
	const unanswered = failing
		.map((row) =>
			row.name === `connection ${connectionId}` ? /was not verified: (.+?)\. /u.exec(row.detail)?.[1] : null,
		)
		.find((detail) => detail != null && !/\bHTTP \d{3}\b|\b40[13]\b|auth|credential|key/iu.test(detail));
	if (url !== undefined && unanswered != null) {
		return broken(
			`${route}; ${describeMissing({ kind: "unreachable", connection: connectionId, url, detail: unanswered }).sentence}`,
		);
	}
	const unlisted = describeMissing({ kind: "model", connection: connectionId, model }).sentence;
	if (failing.some((row) => row.detail.includes(unlisted))) return broken(`${route}; ${unlisted}`);
	if (failing.length > 0) {
		const checks = failing.map((row) => `\`${row.name}\``).join(" and ");
		const detail = `${route}; configured, but ${checks} below did not pass`;
		return failing.some((row) => !row.ok) ? broken(detail) : warn(detail);
	}
	const connection = connectionRows.find((row) => row.name === `connection ${connectionId}`);
	const reachable = connection !== undefined && (connection.level === undefined || connection.level === "ok");
	const saved = settings.connections.find((entry) => entry.id === connectionId);
	const untested = saved !== undefined && recordedRouteFacts(saved, model).answered === false;
	return {
		ok: true,
		name: "chat",
		detail: `${route}; ${reachable ? "endpoint reachable" : "reachability is checked on the first request"}${
			untested ? `; ${describeMissing({ kind: "untested", connection: connectionId }).sentence}` : ""
		}`,
	};
}

/** The answer `pancode run` in this directory acts on when no chat route is saved. Reading it creates nothing. */
async function unsavedRouteHere(): ReturnType<typeof unsavedChatRoute> {
	try {
		return await unsavedChatRoute(readStrictLayeredSettings(process.cwd()));
	} catch {
		// Settings that do not load have their own row.
		return null;
	}
}

/** What an approved project settings file sets that PanCode cannot use. Its unknown keys and its version have own rows. */
function projectSettingsFindings(workspaceRoot: string): DoctorFinding[] {
	try {
		const layered = readLayeredSettings(workspaceRoot);
		return skippedLayerIssues(layered)
			.filter((issue) => !issue.notice && issue.path !== "version" && !issue.message.startsWith("unknown key"))
			.map((issue) => ({
				ok: true,
				level: "warn",
				name: "project settings.yaml",
				detail: `${formatSettingsLayerIssue(layered, issue)}. PanCode ignores it: fix it, then approve the file again with \`pancode config trust settings\``,
			}));
	} catch {
		// Unreadable user settings have their own row.
		return [];
	}
}

const FIX_SCOPE =
	"local state: dirs, permissions, YAML booleans, stores, sandbox cache, stale claims, GUI launchers, checkout build, fleet preflight recording, and confirmed unknown-key removals and model IDs";

function isAttentionFinding(row: DoctorFinding): boolean {
	return !row.ok || row.level === "warn" || row.level === "error";
}

function fixOutcomeLine(findings: ReadonlyArray<DoctorFinding>, remainingAttention: number): string {
	const repaired = findings.filter((row) => row.repaired === true).length;
	const itemCount = `${repaired} ${repaired === 1 ? "item" : "items"}`;
	const remainingText = `${remainingAttention} remaining ${remainingAttention === 1 ? "row needs" : "rows need"} operator action; run the command named on each row`;
	if (repaired > 0) {
		return remainingAttention > 0
			? `doctor --fix repaired ${itemCount}; ${remainingText}`
			: `doctor --fix repaired ${itemCount}; nothing else needs attention`;
	}
	return remainingAttention > 0
		? `doctor --fix made no changes (it repairs ${FIX_SCOPE}); ${remainingText}`
		: "doctor --fix made no changes; nothing needed repair";
}

/**
 * The plain text report: the chat verdict, the version, every row that needs
 * attention (plus any row `--fix` repaired), then the outcome and counts. A
 * configured home prints ~60 rows in full; `--verbose` and `--json` keep every row.
 */
function attentionReport(findings: ReadonlyArray<DoctorFinding>, fix = false): string {
	const shown = findings.filter(
		(row) =>
			row.name === "chat" ||
			row.name === "PanCode version" ||
			row.name === "terminal" ||
			isAttentionFinding(row) ||
			(fix && row.repaired === true),
	);
	const passed = findings.filter((row) => row.ok && (row.level === undefined || row.level === "ok")).length;
	const notes = findings.filter((row) => row.ok && row.level === "info").length;
	const needs = shown.filter(isAttentionFinding).length;
	const summary = [
		needs === 0 ? "nothing needs attention" : `${needs} ${needs === 1 ? "row needs" : "rows need"} attention`,
		`${passed} ${passed === 1 ? "check" : "checks"} passed`,
		...(notes > 0 ? [`${notes} ${notes === 1 ? "note" : "notes"}`] : []),
	].join(", ");
	const setup = findings.some((row) => row.name === "chat" && row.detail === UNCONFIGURED)
		? "chat is not set up: run `pancode configure`\n"
		: findings.some((row) => row.name === "chat" && row.detail === UNROUTED_MAIN)
			? "main route is not set: run `pancode routes plan --apply` or `pancode configure`\n"
			: "";
	const fixSummary = fix ? `${fixOutcomeLine(findings, needs)}\n` : "";
	return `${formatDoctorReport([...shown])}\n${fixSummary}${setup}${summary}; \`pancode doctor --verbose\` prints every row\n`;
}

function terminalHostFinding(
	workspaceRoot: string,
	userSettings: PancodeSettings | null,
	render: DoctorRenderRate | undefined,
): DoctorFinding | null {
	const host = terminalHost();
	if (host.panterm === null && render === undefined) return null;
	let sources: Record<string, unknown> = {};
	let settings = userSettings ?? DEFAULT_SETTINGS;
	try {
		const layered = readLayeredSettings(workspaceRoot);
		settings = layered.settings;
		sources = layered.sources;
	} catch {
		// An unreadable settings file has its own doctor row; report defaults with PanTerm overrides.
	}
	const hostValues = hostInterfaceValues((key) => sources[key] !== undefined);
	const effectiveMode = hostValues["interface.mode"] ?? settings.interface.mode;
	const effectiveFrameRate = render?.rate ?? hostValues["interface.frameRate"] ?? settings.interface.frameRate;
	const modeOrigin =
		hostValues["interface.mode"] !== undefined
			? "terminal"
			: sources["interface.mode"] !== undefined
				? "settings"
				: "default";
	const rateOrigin =
		hostValues["interface.frameRate"] !== undefined
			? "terminal"
			: sources["interface.frameRate"] !== undefined
				? "settings"
				: "default";
	const refreshMhz = terminalRefreshMilliHertz();
	const pantermLabels =
		host.panterm === null
			? []
			: [
					"embedded terminal",
					refreshMhz === null
						? "monitor refresh not reported"
						: `monitor ${(refreshMhz / 1000).toFixed(refreshMhz % 1000 === 0 ? 0 : 2)} Hz`,
				];
	return {
		ok: true,
		level: "info",
		name: "terminal",
		detail: [
			...pantermLabels,
			`interface.mode=${effectiveMode} (${modeOrigin})`,
			`interface.frameRate=${effectiveFrameRate} fps (${rateOrigin})`,
			...(render !== undefined ? [`peak ${render.peakRate} fps, ${render.overrunCount} frames dropped`] : []),
		].join(` ${GLYPH.sep} `),
	};
}

function keysFinding(): DoctorFinding {
	const host = detectTerminalKeyHost();
	const leader = host.leaderKeys[0] === "ctrl+\\" ? "Ctrl+\\" : "Ctrl+G";
	const alt =
		host.menuLetters.size === 0
			? "native"
			: host.menuLetters.size >= 26
				? "menu for all"
				: `menu for ${[...host.menuLetters].map((letter) => letter.toUpperCase()).join(", ")}`;
	const hints = [
		...(host.hint !== null ? [host.hint] : []),
		...(host.layers.some((layer) => layer.id === "tmux") ? ["tmux: set -s extended-keys on"] : []),
	];
	const parts = [
		host.name,
		`leader ${leader}`,
		`Alt ${alt}`,
		`CSI-u ${host.supportsCsiU ? "yes" : "no"}`,
		...(hints.length > 0 ? [hints.join("; ")] : []),
	];
	const adjusted = host.leaderKeys[0] !== "ctrl+g" || host.menuLetters.size > 0 || hints.length > 0;
	return {
		ok: true,
		...(adjusted ? { level: "info" as const } : {}),
		name: "keys",
		detail: parts.join(` ${GLYPH.sep} `),
	};
}

/**
 * Every doctor check in report order. The CLI prints these; the TUI's
 * `/doctor` renders the same list in-session and passes its own providers
 * contract so the deep probe runs against the session's connections.
 */
export async function collectDoctorFindings(options: DoctorCollectOptions = {}): Promise<DoctorFinding[]> {
	if (options.fix === true) return collectFindings(options);
	return withFrontmatterCacheReadOnly(() => collectFindings(options));
}

function formatUnknownKeyEntry(entry: UnknownSettingsKeyEntry): string {
	const key =
		entry.value !== undefined && entry.suggestedKey === undefined ? `${entry.path}: ${entry.value}` : entry.path;
	const base = entry.line !== undefined ? `${key} (line ${entry.line})` : key;
	return entry.suggestedKey !== undefined ? `${base} -> ${entry.suggestedKey}` : base;
}

async function repairUnknownKeysInFile(
	name: string,
	listed: { file: string; keys: UnknownSettingsKeyEntry[] },
	confirm: DoctorCollectOptions["confirm"],
	apply: (paths: ReadonlySet<string>) => UnknownSettingsKeyRepairResult,
): Promise<DoctorFinding[]> {
	if (listed.keys.length === 0) return [];
	const toRename = listed.keys.filter((entry) => entry.suggestedKey !== undefined);
	const toRemove = listed.keys.filter((entry) => entry.suggestedKey === undefined);
	const renameSummary = toRename.map(formatUnknownKeyEntry).join(", ");
	const removeSummary = toRemove.map(formatUnknownKeyEntry).join("; ");
	const actionPhrase =
		toRename.length > 0 && toRemove.length > 0
			? `rename ${renameSummary} and remove ${removeSummary} in ${listed.file}`
			: toRename.length > 0
				? `rename ${toRename.length === 1 ? "unknown key" : "unknown keys"} in ${listed.file}: ${renameSummary}`
				: `remove ${toRemove.length === 1 ? "unknown key" : "unknown keys"} from ${listed.file}: ${removeSummary}`;
	if (!confirm) {
		return [
			{
				ok: true,
				level: "warn",
				name,
				detail: `confirmation required to ${actionPhrase}; run \`pancode doctor --fix --yes\``,
			},
		];
	}
	const question = `${actionPhrase.charAt(0).toUpperCase()}${actionPhrase.slice(1)}?`;
	if (!(await confirm(question))) return [];
	const result = apply(new Set(listed.keys.map((entry) => entry.path)));
	const out: DoctorFinding[] = [];
	const renamed = result.renamed ?? [];
	if (renamed.length > 0) {
		out.push({
			ok: true,
			name,
			detail: `renamed ${renamed.map((entry) => `${entry.from}${entry.line !== undefined ? ` (line ${entry.line})` : ""} -> ${entry.to}`).join(", ")}`,
			repaired: true,
		});
	}
	if (result.removed.length > 0) {
		out.push({
			ok: true,
			name,
			detail: `removed from ${listed.file}: ${result.removed.map(formatUnknownKeyEntry).join("; ")}`,
			repaired: true,
		});
	}
	if (result.skipped.length > 0) {
		out.push({
			ok: true,
			level: "warn",
			name: `${name} skipped`,
			detail: `could not safely repair ${result.skipped.join(", ")} in ${listed.file}; edit the file directly`,
		});
	}
	if (result.trustNotice !== undefined) {
		out.push({
			ok: true,
			level: "warn",
			name: `${name} trust`,
			detail: result.trustNotice,
		});
	}
	return out;
}

async function repairUnknownKeysForDoctor(
	options: Pick<DoctorCollectOptions, "fix" | "confirm">,
	workspaceRoot: string,
): Promise<DoctorFinding[]> {
	// Without --fix the settings.yaml row names the user file's keys; no other row names the project's.
	const userFindings =
		options.fix === true
			? await repairUnknownKeysInFile("settings.yaml unknown keys", listUnknownSettingsKeys(), options.confirm, (paths) =>
					removeUnknownSettingsKeys(paths),
				)
			: [];
	const projectRow = "project settings.yaml unknown keys";
	const project = listUnknownSettingsKeys(projectSettingsPath(workspaceRoot));
	const confirm = options.fix === true ? options.confirm : undefined;
	const projectFindings = await repairUnknownKeysInFile(projectRow, project, confirm, (paths) =>
		removeUnknownProjectSettingsKeys(workspaceRoot, paths, { renameSuggested: true }),
	);
	// The user file's own row names its version and its unknown safety keys, since they keep that file refused.
	if (project.version !== undefined)
		projectFindings.push({
			ok: true,
			level: "warn",
			name: "project settings.yaml",
			detail: `${project.file}:${project.version.line}: version: ${project.version.message}`,
		});
	if (project.safetyKeys.length > 0)
		projectFindings.push({
			ok: true,
			level: "warn",
			name: projectRow,
			detail: `${project.file}: ${safetyKeyRemedy(project.safetyKeys)}`,
		});
	return [...userFindings, ...projectFindings];
}

async function collectFindings(options: DoctorCollectOptions): Promise<DoctorFinding[]> {
	const fix = options.fix === true;
	const workspaceRoot = options.workspaceRoot ?? process.cwd();
	reportInvalidInstallRecordsAsRows();
	// Decided before runDoctor so a --fix run, which initializes the home, still
	// gets every check on the home it just built.
	const untouched = !fix && isUninitializedHome();
	const unknownKeyFindings = await repairUnknownKeysForDoctor(options, workspaceRoot);
	const findings = runDoctor({ fix });
	if (unknownKeyFindings.length > 0) {
		const settingsRow = findings.findIndex((row) => row.name === "settings.yaml");
		if (settingsRow >= 0) findings.splice(settingsRow + 1, 0, ...unknownKeyFindings);
		else findings.push(...unknownKeyFindings);
	}
	findings.push(...projectSettingsFindings(workspaceRoot));
	const userSettings = untouched ? null : readUserSettings();
	const safety = userSettings?.safety ?? DEFAULT_SETTINGS.safety;
	const hostFacts = observeHostCapacityFacts();
	const localCapacity: DoctorFinding = {
		ok: true,
		name: "local worker capacity",
		detail: describeHostCapacity(hostFacts, resolveLocalConcurrency("auto", hostFacts)),
	};
	const proxy = proxyEnvSummary();
	const proxyChecks: DoctorFinding[] = proxy === null ? [] : [{ ok: true, level: "info", name: "proxy", detail: proxy }];
	const projectRoot = pancodeWorkspaceRoot(workspaceRoot);
	const projectRootChecks: DoctorFinding[] =
		projectRoot === path.resolve(workspaceRoot)
			? []
			: [{ ok: true, level: "info", name: "project root", detail: `${projectRoot} (from ${workspaceRoot})` }];
	const installRoot = untouched ? null : installRootFinding();
	const storageChecks = untouched
		? []
		: [
				stateStorageFinding(),
				homeStorageFinding(),
				...(installRoot === null ? [] : [installRoot]),
				await sandboxCacheFinding({ fix }),
			];
	// Compilers, MPI, build systems, the scheduler and poppler. Each probe resolves PATH and runs a bounded version query
	// in a scratch directory, so it creates nothing and runs on an untouched home too. They start after the storage
	// checks, which measure folders without yielding and would run the probes' timers out.
	const [runtimeChecks, pdfCheck, hpcChecks] = await Promise.all([
		runDoctorRuntimeChecks(),
		pdfAttachmentFinding(),
		hpcToolchainFindings({ workspaceRoot }),
	]);
	// Every model pointer is checked against what its connection advertises, so a
	// placeholder id saved by configure is reported here and not on the first turn.
	// A copilot-sdk connection's login lives in the official runtime, so only that runtime can say which one it sees.
	// It runs first: a login only the keychain holds turns the Copilot connection row into the same warning.
	const copilot = untouched ? null : await copilotSignInReport();
	const unsaved = await unsavedRouteHere();
	const modelChecks = await runDoctorModelChecks({
		fix,
		...(!untouched && unsaved !== null && "settings" in unsaved ? { settings: unsaved.settings } : {}),
		...(options.confirm ? { confirm: options.confirm } : {}),
		...(copilot?.check.kind === "keychain-only" ? { copilotKeychainLogin: copilot.check.login } : {}),
	});
	const copilotChecks: DoctorFinding[] = copilot ? [copilot.finding, ...copilotTierFindings(userSettings)] : [];
	// The interop and fleet sweeps read the state and config roots through
	// accessors that create them, and there is no fleet or interop
	// state to inspect before PanCode has ever written anything. On a home PanCode has
	// never touched, doctor keeps its promise to create nothing.
	const interopChecks = untouched ? [] : await runDoctorInteropChecks();
	// Fleet preflight probes each configured host over SSH and persists the
	// per-host eligibility verdicts dispatch placement enforces.
	const fleetChecks = untouched ? [] : await runDoctorFleetChecks(workspaceRoot, { fix });
	// The harness sweep reads the workspace's recipes, skills and local settings
	// and the catalog they bind against; it creates nothing, but discovery
	// resolves the config root, so it waits for a home PanCode has written.
	const harnessChecks = untouched ? [] : runDoctorHarnessChecks(workspaceRoot);
	// Resolution reads PATH and the vendor root and creates nothing, but on an
	// untouched home there is no vendor root to look at and the answer would be
	// "none" for every row regardless, so the sweep stays with the others.
	const toolChecks = [shellAndGitFinding(), ...(untouched ? [] : programFindings()), pdfCheck];
	// The store roots and their free space, and tags placed on a root no longer
	// configured. It reads statfs and placement.json and creates nothing, so it
	// runs on an untouched home too.
	const storeChecks = storeFindings(workspaceRoot);
	const terminalCheck = terminalHostFinding(workspaceRoot, userSettings, options.render);
	const keyChecks = [...(terminalCheck === null ? [] : [terminalCheck]), keysFinding()];
	// The validation contract lives in the workspace, not the home, so it is
	// checked on every run: a broken contract is why rigor stayed normal.
	const contractChecks = [validationContractFinding(workspaceRoot)];
	const scratchChecks = untouched
		? []
		: [
				...scratchRootFindings(workspaceRoot, userSettings?.safety.scratchRoots),
				sandboxStatusFinding(safety),
				resourceLimitsFinding(safety),
				shellSandboxFinding(workspaceRoot, userSettings?.safety ?? null),
				hostLaunchersFinding(workspaceRoot, safety),
				homeReadsFinding(workspaceRoot, safety),
				...schedulerClientFindings(safety),
			];
	// Task worktrees live in the workspace too. The sweep reads claims and asks
	// git; it removes nothing.
	const worktreeChecks = taskWorktreeFindings(workspaceRoot, { fix });
	// The admission store reads one state file; --fix drops records no reader accepts.
	const admissionChecks = untouched ? [] : dispatchAdmissionFindings({ fix });
	// Plugin and extension state files: --fix drops install records this build does not accept.
	const installRecordChecks = installRecordFindings({ fix });
	const deepChecks = options.deep ? await deepFindings(untouched, workspaceRoot, options.deep, safety) : [];
	// A checkout repair replaces lazy chunks. Finish every other dynamic check before rebuilding disk.
	const installChecks = await installationFindings(fix);
	return [
		chatReadinessFinding(untouched, modelChecks, undefined, unsaved),
		...findings,
		...installChecks,
		localCapacity,
		...projectRootChecks,
		...proxyChecks,
		...storageChecks,
		...runtimeChecks,
		...modelChecks,
		...copilotChecks,
		...interopChecks,
		...fleetChecks,
		...harnessChecks,
		...toolChecks,
		...hpcChecks,
		...storeChecks,
		...keyChecks,
		...contractChecks,
		...scratchChecks,
		...worktreeChecks,
		...admissionChecks,
		...installRecordChecks,
		...deepChecks,
	].map(withDoctorCommand);
}

/**
 * In-session diagnostics: structured findings for the TUI card, plus the plain
 * report for hosts without a card renderer, at the level of the worst row.
 */
export function doctorNotice(findings: ReadonlyArray<DoctorFinding>): {
	level: "success" | "warn" | "error";
	text: string;
	findings: ReadonlyArray<DoctorFinding>;
} {
	const errors = findings.filter((f) => !f.ok).length;
	const warnings = findings.filter((f) => f.ok && f.level === "warn").length;
	const level = errors > 0 ? "error" : warnings > 0 ? "warn" : "success";
	const head = `doctor: ${findings.length} checks, ${errors} error(s), ${warnings} warning(s)`;
	return { level, text: `${head}\n${formatDoctorReport([...findings])}`, findings };
}

interface DoctorArgs {
	fix: boolean;
	yes: boolean;
	json: boolean;
	verbose: boolean;
	deep: boolean;
	toolsTimeoutMs?: number;
}

function parseDoctorArgs(args: ReadonlyArray<string>): DoctorArgs {
	const parsed: DoctorArgs = { fix: false, yes: false, json: false, verbose: false, deep: false };
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === "--fix") parsed.fix = true;
		else if (arg === "--yes" || arg === "-y") parsed.yes = true;
		else if (arg === "--json") parsed.json = true;
		else if (arg === "--verbose") parsed.verbose = true;
		else if (arg === "--deep") parsed.deep = true;
		else if (arg === "--tools-timeout") {
			const value = args[i + 1];
			if (value === undefined) throw new Error("--tools-timeout requires a duration");
			const duration = parseDuration(value, { bareUnit: "s" });
			if (!duration.ok) throw new Error(`--tools-timeout: ${duration.message}`);
			if (duration.ms > MAX_TIMER_DELAY_MS) {
				throw new Error(`--tools-timeout must be no longer than ${Math.floor(MAX_TIMER_DELAY_MS / 1000)} seconds`);
			}
			parsed.toolsTimeoutMs = duration.ms;
			i += 1;
		} else throw new Error(`unknown flag: ${arg}`);
	}
	if (parsed.toolsTimeoutMs !== undefined && !parsed.deep) throw new Error("--tools-timeout requires --deep");
	if (parsed.yes && !parsed.fix) throw new Error("--yes confirms --fix repairs; pass --fix with it");
	return parsed;
}

export async function runDoctorCommand(args: ReadonlyArray<string> = []): Promise<number> {
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(HELP);
		return 0;
	}
	let parsed: DoctorArgs;
	try {
		parsed = parseDoctorArgs(args);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		writeCliFailure({
			path: ["doctor"],
			slug: message.startsWith("unknown flag") ? "unknown_flag" : "usage",
			message,
			json: args.includes("--json"),
		});
		return 2;
	}
	const { fix, json } = parsed;
	if (!json && process.stdin.isTTY && process.stdout.isTTY) {
		await probeTerminalHost();
	}
	// --yes applies the repairs that need a confirmation (model-id corrections)
	// without asking (C8). A terminal run asks; under --json the question goes to
	// stderr, because --json never changes whether a command acts. Without a
	// terminal and without --yes those repairs are still reported and skipped,
	// with exit codes as before (v1 kept).
	const confirm: ((question: string) => Promise<boolean>) | undefined = parsed.yes
		? async () => true
		: fix && process.stdin.isTTY
			? (question: string) => createInstallPresenter({ json }).confirm(question)
			: undefined;
	const all = await collectDoctorFindings({
		fix,
		...(confirm !== undefined ? { confirm } : {}),
		deep: parsed.deep ? (parsed.toolsTimeoutMs !== undefined ? { toolsTimeoutMs: parsed.toolsTimeoutMs } : {}) : false,
	});
	const ok = all.every((f) => f.ok);
	if (json) {
		process.stdout.write(`${JSON.stringify({ ok, fix, deep: parsed.deep, findings: all }, null, 2)}\n`);
	} else if (parsed.verbose) {
		const fixSummary = fix ? `${fixOutcomeLine(all, all.filter(isAttentionFinding).length)}\n` : "";
		process.stdout.write(`${formatDoctorReport(all)}\n${fixSummary}`);
	} else {
		// One write: a reader such as `| head` that closes the pipe after the
		// first rows would turn a second write into an EPIPE crash.
		process.stdout.write(attentionReport(all, fix));
	}
	return ok ? 0 : 1;
}
