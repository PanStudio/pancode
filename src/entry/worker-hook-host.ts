// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { TelemetryHub } from "../core/telemetry/hub.js";
import { createExtensionRuntimeHookBridge, type ExtensionsContract } from "../domains/extensions/index.js";
import type { MiddlewareRegistrar } from "../domains/middleware/index.js";
import { type ExtensionHost, type ExtensionHostOptions, startExtensionHost } from "./extension-host.js";
import { createExtensionReloadCoordinator, extensionHookReceiptSink } from "./extension-reload.js";

interface WorkerHookHostOptions {
	extensions: ExtensionsContract;
	/** The registrar of the middleware this command composed; the host publishes the user-hook generation. */
	middleware: MiddlewareRegistrar;
	bus: TelemetryHub;
	/** The installed packages the host may start: loadable, with an api 2 runtime. */
	list: ExtensionHostOptions["list"];
	notify: (line: string) => void;
	sandboxUnixSockets?: ExtensionHostOptions["sandboxUnixSockets"];
}

export interface WorkerHookHost {
	readonly workerHooks: ReturnType<typeof createExtensionReloadCoordinator>["workerHooks"];
	/** Settles once the startup generation has started its runtimes. */
	readonly ready: ExtensionHost["ready"];
	dispose(): Promise<void>;
}

/**
 * The api 2 extension host of a command that dispatches workers but runs no
 * main session, `pancode fleet run` and `pancode run --agent`. It
 * publishes the hook generation the way a session's boot does and starts the
 * same headless host `pancode run` uses, so a worker these commands
 * dispatch carries the session's tool hooks and its held calls are answered
 * here. With no main turn the host is always idle, and its runtimes see a
 * headless session with no id.
 */
export function startWorkerHookHost(options: WorkerHookHostOptions): WorkerHookHost {
	const runtimeHooks = createExtensionRuntimeHookBridge();
	const reload = createExtensionReloadCoordinator({
		extensions: options.extensions,
		middleware: options.middleware,
		runtimeHooks,
		cwd: () => process.cwd(),
		recordReceipt: extensionHookReceiptSink(() => undefined),
		report: options.notify,
	});
	reload.applyBoot();
	const host = startExtensionHost({
		mode: "headless",
		list: options.list,
		runtimeHooks,
		bus: options.bus,
		chat: {
			turnPhase: () => ({ kind: "idle", submits: 0, held: 0 }),
			onTurnPhase: () => () => {},
			onEvent: () => () => {},
		},
		sessionId: () => null,
		connectionId: () => "",
		// Workers never prune: another process's main session host owns the state of sessions it did not see (C-35).
		pruneOrphanedSessionState: false,
		notify: options.notify,
		...(options.sandboxUnixSockets ? { sandboxUnixSockets: options.sandboxUnixSockets } : {}),
	});
	return {
		workerHooks: reload.workerHooks,
		ready: host.ready,
		async dispose() {
			// A run that ends before startup settles would otherwise report its runtimes' staging as a failed reload.
			await host.ready.catch(() => undefined);
			await host.dispose();
			// No main turn ends here, so the effect-free hook runs of the workers it served are written now.
			reload.flushHookReceipts();
		},
	};
}
