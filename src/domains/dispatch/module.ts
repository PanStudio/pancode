// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DomainBundle, DomainContext, DomainExtension, DomainModule } from "../../core/domain-loader.js";
import { createDispatchBoot } from "./bundle-boot.js";
import type { DispatchBundleOptions } from "./bundle-types.js";
import type { DispatchContract } from "./contract.js";
import { createDeferredDispatchContract } from "./deferred-contract.js";
import { dispatchDrainAllowanceMs } from "./drain-allowance.js";
import { DispatchManifest } from "./manifest.js";

export interface DispatchDomainModuleMode {
	/**
	 * Publish the deferred contract (deferred-contract.ts) over the boot state and load the engine on loadEngine(),
	 * so binding an ACP session never waits on it. The caller holds the requests that follow on loadEngine().
	 */
	deferEngine?: boolean;
}

export interface DispatchDomainModule extends DomainModule<"dispatch"> {
	/** Loads and starts a deferred engine once and settles when it answers, rejecting with its load failure. */
	loadEngine(): Promise<void>;
}

export function createDispatchDomainModule(
	options: DispatchBundleOptions = {},
	mode: DispatchDomainModuleMode = {},
): DispatchDomainModule {
	let loadEngine: () => Promise<unknown> = async () => {};
	return {
		manifest: DispatchManifest,
		createExtension: async (context) => {
			if (mode.deferEngine !== true) {
				const { createDispatchBundle } = await import("./extension.js");
				return createDispatchBundle(context, options);
			}
			const deferred = deferDispatchEngine(context, options);
			loadEngine = deferred.load;
			return deferred.bundle;
		},
		loadEngine: async () => {
			await loadEngine();
		},
	};
}

/**
 * The dispatch domain with its engine (extension.ts) loaded on first need. Boot starts the boot state as an eager
 * start() does (reservation sweep, ledger, recovery); the engine, built over that same boot state, starts the rest
 * when it loads: the journal bridge, then grant revocation, then the heartbeat watchdog and the endpoint probes.
 * Neither of the first two has anything to observe before then: only the engine runs workers, publishes their
 * progress and terminals, or holds grants, and recovery seals journals directly.
 */
function deferDispatchEngine(
	context: DomainContext,
	options: DispatchBundleOptions,
): { bundle: DomainBundle<DispatchContract>; load(): Promise<Required<DispatchContract>> } {
	const boot = createDispatchBoot(context, options);
	let loaded: Required<DispatchContract> | undefined;
	let failure: { readonly error: unknown } | undefined;
	let loading: Promise<Required<DispatchContract>> | undefined;
	let engineExtension: DomainExtension | undefined;
	let closed = false;
	let stopping: Promise<void> | undefined;
	const waiters: Array<(engine: Required<DispatchContract>) => void> = [];

	const load = (): Promise<Required<DispatchContract>> => {
		loading ??= (async () => {
			if (closed) throw new Error("dispatch stopped before its engine loaded");
			const { createDispatchBundle } = await import("./extension.js");
			const bundle = createDispatchBundle(context, options, boot);
			engineExtension = bundle.extension;
			await bundle.extension.start();
			loaded = bundle.contract;
			for (const then of waiters.splice(0)) then(bundle.contract);
			return bundle.contract;
		})().catch((error: unknown) => {
			failure = { error };
			waiters.length = 0;
			throw error;
		});
		return loading;
	};

	const contract = createDeferredDispatchContract(boot, {
		current: () => loaded,
		load,
		failure: () => failure,
		whenLoaded: (then) => {
			if (loaded !== undefined) then(loaded);
			else if (!closed && failure === undefined) waiters.push(then);
		},
		drain: async () => {
			closed = true;
			waiters.length = 0;
			if (loading === undefined) return;
			const engine = await loading.catch(() => undefined);
			await engine?.drain();
		},
	});

	const extension: DomainExtension = {
		stopAllowanceMs: dispatchDrainAllowanceMs,
		async start() {
			const recovered = boot.start();
			if (!options.bootRecovery) await recovered;
		},
		stop() {
			stopping ??= (async () => {
				closed = true;
				waiters.length = 0;
				await loading?.catch(() => undefined);
				if (engineExtension !== undefined) {
					await engineExtension.stop?.();
					return;
				}
				// Never loaded: a recovery already under way finishes before the final flush, as the engine's stop waits.
				if (options.bootRecovery?.started !== false) await boot.recovery.startupRecovery;
				await boot.flushDurableWrites();
			})();
			return stopping;
		},
	};

	return { bundle: { extension, contract }, load };
}
