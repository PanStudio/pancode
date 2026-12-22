// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { createCliWorkerHooks } from "../../cli/worker-extension-hooks.js";
import type { PancodeSettings } from "../../core/config.js";
import { type LoadResult, loadDomains } from "../../core/domain-loader.js";
import type { CallRouteFlags } from "../../core/route-layers.js";
import { effectiveSettings } from "../../core/settings-layers.js";
import { createAgentsDomainModule } from "../../domains/agents/module.js";
import { createConfigDomainModule } from "../../domains/config/module.js";
import type { ContextBundleOptions } from "../../domains/context/extension.js";
import { createContextDomainModule } from "../../domains/context/module.js";
import type { DispatchContract } from "../../domains/dispatch/contract.js";
import type { DispatchBundleOptions } from "../../domains/dispatch/extension.js";
import { renderFleetInventory, renderFleetObservations } from "../../domains/dispatch/fleet-inventory.js";
import { createDispatchDomainModule } from "../../domains/dispatch/module.js";
import { configureRunEventJournal } from "../../domains/dispatch/run-event-journal.js";
import { createExtensionsDomainModule } from "../../domains/extensions/module.js";
import { HubDomainModule } from "../../domains/hub/module.js";
import { loadSkills } from "../../domains/hub/skills/loader.js";
import { ensurePancodeState } from "../../domains/install/index.js";
import { InteropDomainModule } from "../../domains/interop/module.js";
import { memoryRecordCount } from "../../domains/memory/index.js";
import { readServedPlugins } from "../../domains/plugins/index.js";
import { PluginsDomainModule } from "../../domains/plugins/module.js";
import { createPromptsDomainModule } from "../../domains/prompts/module.js";
import { ProvidersDomainModule } from "../../domains/providers/module.js";
import { EMPTY_INFORMATION_FLOW_POLICY, type FlowRestrictionSet } from "../../domains/safety/index.js";
import { workerFlowPolicyInput } from "../../domains/safety/information-flow.js";
import { SafetyDomainModule } from "../../domains/safety/module.js";
import { protectedArtifactStateFromSessionEntries } from "../../domains/safety/protected-artifact-history.js";
import type { ProtectedArtifactState } from "../../domains/safety/protected-artifacts.js";
import { createProtectedArtifactsRegistration } from "../../domains/safety/protected-artifacts-registration.js";
import { SchedulingDomainModule } from "../../domains/scheduling/module.js";
import { SessionDomainModule } from "../../domains/session/module.js";
import {
	appendProtectedArtifactRegistryEvent,
	protectedArtifactEntriesForCurrentSession,
} from "../../domains/session/protected-artifact-recording.js";
import { createTelemetryDomainModule } from "../../domains/telemetry/module.js";
import { retentionPruners } from "../retention-pruners.js";

export interface BootDispatchHostOptions {
	/** Command name for worker extension hook diagnostics (e.g. "run", "fleet", "context wiki"). */
	command: string;
	/** The command's route flags. Every domain reads them from the config snapshot, so none falls back to a saved route. */
	callRoutes?: CallRouteFlags;
	/** Ensure PanCode state directories exist before loading domains (default: false). */
	ensureState?: boolean;
	/** Context domain: skip loading project context files (default: false). */
	noContextFiles?: boolean;
	/** Prompts domain: skip project context files (default: true). */
	promptsNoContextFiles?: boolean;
	/** Context domain startup hint host (used by `run --agent`). */
	startupHintHost?: ContextBundleOptions["startupHintHost"];
	/** Pass retention pruners to the telemetry domain (default: true). */
	telemetryRetention?: boolean;
	/** Forwarded to `createDispatchDomainModule(...)`. */
	getSettings?: DispatchBundleOptions["getSettings"];
	journalRunEvents?: boolean;
	workerSteering?: boolean;
	noMcp?: boolean;
	/**
	 * Configure `fleet.history.journal` from loaded settings after domains load.
	 * Defaults to `journalRunEvents === true`.
	 */
	configureJournal?: boolean;
	/** Optional overrides for protected-artifact state or inherited flow restrictions. */
	getProtectedArtifactState?: () => ProtectedArtifactState;
	getFlowRestrictions?: () => FlowRestrictionSet | null;
}

export interface BootDispatchHostResult {
	loaded: LoadResult;
	dispatch: DispatchContract | undefined;
	settings: PancodeSettings;
	workerHooks: ReturnType<typeof createCliWorkerHooks>;
	/**
	 * Starts the CLI worker extension hook host once preflight checks have passed.
	 * Returns null on success or a refusal string when a blocking hook cannot run.
	 */
	startWorkerHooks(): Promise<string | null>;
	/**
	 * Drains and disposes worker hooks, optionally records telemetry exit status, and stops domains.
	 */
	stop(options?: { exitCode?: number }): Promise<void>;
}

/**
 * Shared standalone dispatch host for CLI paths outside `bootOrchestrator`
 * (`run --agent`, `fleet run`, `context wiki`, `context init`, `playbook graph`).
 * Loads the dispatch domain set and wires the project's information-flow policy
 * and protected-artifact state identically to `entry/boot/domains.ts` and
 * `entry/boot/guards.ts`.
 */
export async function bootDispatchHost(options: BootDispatchHostOptions): Promise<BootDispatchHostResult> {
	if (options.ensureState === true) ensurePancodeState();
	const workerHooks = createCliWorkerHooks(options.command);
	let loaded: LoadResult | undefined;
	let protectedArtifactStateForDispatch: (() => ProtectedArtifactState) | null = null;

	const dispatchOptions: DispatchBundleOptions = {
		workerHooks: workerHooks.workerHooks,
		...(options.getSettings !== undefined ? { getSettings: options.getSettings } : {}),
		...(options.journalRunEvents === true ? { journalRunEvents: true } : {}),
		...(options.workerSteering !== undefined ? { workerSteering: options.workerSteering } : {}),
		...(options.noMcp === true ? { noMcp: true } : {}),
		getProtectedArtifactState: () =>
			options.getProtectedArtifactState?.() ?? protectedArtifactStateForDispatch?.() ?? { artifacts: [] },
		getFlowRestrictions: () => options.getFlowRestrictions?.() ?? null,
		getFlowPolicy: () =>
			workerFlowPolicyInput(loaded?.getContract("safety")?.policy?.informationFlow?.() ?? EMPTY_INFORMATION_FLOW_POLICY),
	};

	const contextOptions: ContextBundleOptions = {
		memoryCount: memoryRecordCount,
		...(options.noContextFiles === true ? { noContextFiles: true } : {}),
		...(options.startupHintHost !== undefined ? { startupHintHost: options.startupHintHost } : {}),
	};

	loaded = await loadDomains([
		createConfigDomainModule(undefined, options.callRoutes !== undefined ? { callRoutes: options.callRoutes } : {}),
		SafetyDomainModule,
		createExtensionsDomainModule({ servedPlugins: readServedPlugins }),
		PluginsDomainModule,
		createAgentsDomainModule({ loadSkills }),
		HubDomainModule,
		ProvidersDomainModule,
		createTelemetryDomainModule(options.telemetryRetention === false ? {} : { retention: retentionPruners }),
		SessionDomainModule,
		createContextDomainModule(contextOptions),
		workerHooks.middlewareModule,
		InteropDomainModule,
		createPromptsDomainModule({
			fleetInventory: renderFleetInventory,
			fleetObservations: renderFleetObservations,
			noContextFiles: options.promptsNoContextFiles ?? true,
		}),
		SchedulingDomainModule,
		createDispatchDomainModule(dispatchOptions),
	]);

	const session = loaded.getContract("session");
	let initialProtectedArtifactState: ProtectedArtifactState | undefined;
	let initialProtectionReadError: string | null = null;
	if (session) {
		try {
			initialProtectedArtifactState = protectedArtifactStateFromSessionEntries(
				protectedArtifactEntriesForCurrentSession(session),
			);
		} catch (error) {
			initialProtectionReadError = error instanceof Error ? error.message : String(error);
		}
	}
	const protectedArtifactsGuard = createProtectedArtifactsRegistration({
		...(initialProtectedArtifactState !== undefined ? { initialState: initialProtectedArtifactState } : {}),
		...(session
			? {
					onProtect: (event) => {
						if (session.current()) appendProtectedArtifactRegistryEvent(session, event);
					},
				}
			: {}),
	});
	if (initialProtectionReadError !== null) {
		protectedArtifactsGuard.markDegraded(
			`initial session protection history could not be read: ${initialProtectionReadError}`,
		);
	}
	protectedArtifactStateForDispatch = () => {
		const health = protectedArtifactsGuard.health();
		if (health.kind === "degraded") {
			throw new Error(`dispatch: protected artifact durability degraded: ${health.reason}`);
		}
		return protectedArtifactsGuard.state();
	};

	const settings = effectiveSettings(loaded.getContract("config"));
	if (options.configureJournal ?? options.journalRunEvents === true) {
		configureRunEventJournal(settings.fleet.history.journal);
	}

	const hostLoaded = loaded;
	const stop = async (stopOptions?: { exitCode?: number }): Promise<void> => {
		try {
			await workerHooks.drain();
			await workerHooks.dispose();
		} finally {
			if (stopOptions?.exitCode !== undefined) {
				hostLoaded.getContract("telemetry")?.setExitStatus?.(stopOptions.exitCode);
			}
			await hostLoaded.stop();
		}
	};

	return {
		loaded: hostLoaded,
		dispatch: hostLoaded.getContract("dispatch"),
		settings,
		workerHooks,
		startWorkerHooks: () => workerHooks.start(hostLoaded),
		stop,
	};
}
