// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Domain loader.
 *
 * Every domain module exports:
 *   { name, createExtension: (ctx) => { extension, contract } }
 *
 * The loader:
 *   1. Checks that the list is a duplicate-free subsequence of `DOMAIN_START_ORDER`.
 *   2. Instantiates each module in list order, calling createExtension(ctx).
 *   3. Calls extension.start() and stores the contract under the domain name.
 *   4. Passes a DomainContext to each subsequent module that exposes getContract(name),
 *      which returns ONLY the published contract, never the full extension.
 *
 * Extensions are process-local. Contracts are the cross-domain surface. The
 * type of each contract comes from `DomainContractMap`, never from the caller.
 */

import { DOMAIN_START_ORDER, type DomainContractMap, type DomainName } from "./domain-contracts.js";
import type { TelemetryHub } from "./telemetry/hub.js";
import { telemetryHub } from "./telemetry/hub.js";
import { resolveShutdownHookBudgetMs, runWithBudget, writeShutdownNotice } from "./termination.js";
import { MAX_TIMER_DELAY_MS } from "./timers.js";

export type { DomainContractMap, DomainName } from "./domain-contracts.js";

/**
 * Internal lifecycle surface. Not exposed to other domains.
 */
export interface DomainExtension {
	start(): Promise<void> | void;
	/** The loader passes its stop signal; a direct caller with nothing to cancel may omit it. */
	stop?(signal?: AbortSignal): Promise<void> | void;
	/**
	 * Time beyond the shared hook budget that stop() needs. Durable writes now
	 * yield to libuv, so a slow filesystem can outlast the flat budget and an
	 * abandoned stop would leak a lease or leave a row running (#428).
	 */
	stopAllowanceMs?(): number;
}

/**
 * The surface a domain publishes to other domains. Each domain defines its own
 * concrete contract type and `DomainContractMap` names it.
 */
export type DomainContract = object;

export interface DomainBundle<TContract = DomainContract> {
	extension: DomainExtension;
	contract: TContract;
}

type NameIn<M> = keyof M & string;

export interface DomainContext<M = DomainContractMap> {
	bus: TelemetryHub;
	getContract<N extends NameIn<M>>(name: N): M[N] | undefined;
}

/** A module named `N` whose bundle publishes `M[N]`. */
interface NamedDomainModule<N extends NameIn<M>, M = DomainContractMap> {
	name: N;
	createExtension(context: DomainContext<M>): DomainBundle<M[N]> | Promise<DomainBundle<M[N]>>;
}

/**
 * Any module of the map, as a union discriminated by name, so a list
 * entry is checked against the contract its own name declares.
 */
export type DomainModule<N extends DomainName = DomainName> = { [K in N]: NamedDomainModule<K> }[N];

type AnyDomainModule<M> = { [K in NameIn<M>]: NamedDomainModule<K, M> }[NameIn<M>];

export interface LoadResult<M = DomainContractMap> {
	loaded: ReadonlyArray<string>;
	getContract<N extends NameIn<M>>(name: N): M[N] | undefined;
	stop(signal?: AbortSignal): Promise<void>;
}

interface LoadDomainsOptions {
	diagnostic?: (text: string) => void;
	/**
	 * Awaited before each domain is created. Interactive boot turns the event
	 * loop here so the Stage 0 shell answers input between domain starts. A
	 * rejection is a cancellation, not a domain failure: every domain already
	 * started is stopped and the rejection propagates unchanged.
	 */
	beforeEach?: () => Promise<void>;
}

export async function loadDomains<M extends object = DomainContractMap>(
	modules: ReadonlyArray<AnyDomainModule<NoInfer<M>>>,
	options: LoadDomainsOptions = {},
): Promise<LoadResult<M>> {
	const snapshot = [...modules];
	checkStartOrder(snapshot.map((mod) => mod.name));
	// Written only under the module's own name with the bundle its
	// NamedDomainModule type fixes to M[name], which is what makes the read cast sound.
	const contracts = new Map<string, unknown>();
	const lookup = <N extends NameIn<M>>(name: N): M[N] | undefined => contracts.get(name) as M[N] | undefined;
	const extensions = new Map<string, DomainExtension>();
	const loaded: string[] = [];
	const bus = telemetryHub();

	const context: DomainContext<M> = { bus, getContract: lookup };

	const stopAll = async (signal?: AbortSignal): Promise<void> => {
		const debug = process.env.PANCODE_DEBUG_SHUTDOWN === "1";
		const baseBudgetMs = resolveShutdownHookBudgetMs();
		for (const [name, ext] of [...extensions].reverse()) {
			if (!ext.stop) continue;
			const budgetMs = Math.min(MAX_TIMER_DELAY_MS, baseBudgetMs + (ext.stopAllowanceMs?.() ?? 0));
			const stopFn = ext.stop.bind(ext);
			const t0 = debug ? process.hrtime.bigint() : 0n;
			const completed = await runWithBudget(
				stopFn,
				budgetMs,
				(err) => {
					const message = err instanceof Error ? err.message : String(err);
					writeShutdownNotice(`[pancode:domain-loader] ${name}.stop() failed: ${message}`);
					if (debug && err instanceof Error && err.stack) process.stderr.write(`${err.stack}\n`);
				},
				signal,
			);
			if (!completed) {
				writeShutdownNotice(`[pancode:domain-loader] ${name}.stop() exceeded ${budgetMs}ms budget; abandoning`);
			}
			if (debug) {
				const dt = Number(process.hrtime.bigint() - t0) / 1e6;
				process.stderr.write(`[pancode:shutdown]   domain.${name} ${dt.toFixed(1)}ms${completed ? "" : " (timed out)"}\n`);
			}
		}
		extensions.clear();
		contracts.clear();
	};
	let stopping: Promise<void> | undefined;
	const stop = (signal?: AbortSignal): Promise<void> => (stopping ??= stopAll(signal));

	for (const mod of snapshot) {
		const name = mod.name;
		if (options.beforeEach) {
			try {
				await options.beforeEach();
			} catch (cancellation) {
				await stop();
				throw cancellation;
			}
		}
		try {
			const bundle = await mod.createExtension(context);
			// A rejected start may already own listeners or other resources.
			extensions.set(name, bundle.extension);
			await bundle.extension.start();
			contracts.set(name, bundle.contract);
			loaded.push(name);
		} catch (error) {
			bus.emit("domain.failed", { name, error });
			await stop();
			// The startup caller reports fatal configuration errors with their file, key and line.
			// Do not print the same diagnostic here before the terminal has been restored.
			if (name === "config") throw new DomainLoadError(name, error);
			const message = error instanceof Error ? error.message : String(error);
			(options.diagnostic ?? ((text: string) => process.stderr.write(text)))(
				`[pancode:domain] load failed: ${name}: ${message}\n`,
			);
			// The default diagnostic already put the cause on stderr; a CLI that prints
			// the thrown error uses the short form instead of repeating it.
			throw new DomainLoadError(name, error, options.diagnostic === undefined);
		}
	}

	return { loaded, getContract: lookup, stop };
}

/** Throws before anything starts unless `names` is a duplicate-free subsequence of `DOMAIN_START_ORDER`. */
function checkStartOrder(names: ReadonlyArray<string>): void {
	const order: ReadonlyArray<string> = DOMAIN_START_ORDER;
	let next = 0;
	for (const name of names) {
		const at = order.indexOf(name);
		if (at >= next) {
			next = at + 1;
			continue;
		}
		const reason =
			at < 0
				? "is not a domain"
				: names.indexOf(name) !== names.lastIndexOf(name)
					? "is listed twice"
					: `must start before ${order[next - 1]}`;
		throw new DomainLoadError("order", new Error(`${name} ${reason}; the start order is ${order.join(", ")}`));
	}
}

class DomainLoadError extends Error {
	constructor(
		public readonly domain: string,
		public override readonly cause: unknown,
		reported = false,
	) {
		super(`Domain '${domain}' failed to load: ${cause instanceof Error ? cause.message : String(cause)}`);
		this.name = "DomainLoadError";
		if (reported) this.reportedSummary = `Domain '${domain}' failed to load; the cause is printed above`;
	}

	/** Set when the cause already reached stderr, so the CLI prints this line instead of the whole message. */
	readonly reportedSummary?: string;
}
