// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DomainBundle, DomainModule } from "../../core/domain-loader.js";
import type { HookBudgetTracker } from "./budget.js";
import type { MiddlewareContract, MiddlewareRegistrar } from "./contract.js";
import { recordFiredRules } from "./fired-record.js";
import { MiddlewareManifest } from "./manifest.js";
import { listMiddlewareRuleDefinitions } from "./rules.js";
import {
	type MiddlewareDiagnosticSink,
	type MiddlewareHookRegistration,
	type MiddlewareRuleDefinition,
	runMiddlewareAsyncRegistrations,
} from "./runtime.js";
import { createSisterRepositoryReminderRegistration } from "./sister-repository-reminder.js";
import { createMiddlewareHost } from "./snapshot.js";

export interface MiddlewareBundleOptions {
	/**
	 * In-process rule definitions registered by the composition root, appended
	 * after the builtin definitions. A definition whose rule id collides with
	 * an earlier one is dropped so `ruleIds` stays unambiguous.
	 */
	ruleDefinitions?: ReadonlyArray<MiddlewareRuleDefinition>;
	/**
	 * Coded hook registrations, evaluated after every declarative rule, in
	 * array order. Ids share one namespace with rule ids; a registration whose
	 * id collides with an earlier rule or registration is dropped.
	 */
	registrations?: ReadonlyArray<MiddlewareHookRegistration>;
	/**
	 * Receives isolation and budget diagnostics from hook evaluation. Defaults
	 * to the stderr writer in runtime.ts.
	 */
	onDiagnostic?: MiddlewareDiagnosticSink;
	/**
	 * Budget tracker override. Defaults to an env-seeded session-scoped tracker;
	 * tests inject a deterministic one to drive warmup/rolling-window behaviour.
	 */
	budgetTracker?: HookBudgetTracker;
}

/**
 * The loader publishes `contract` alone; `registrar` stays with the caller that
 * built the bundle, which is how the composition root keeps the right to add
 * and replace hooks to itself.
 */
export type MiddlewareBundle = DomainBundle<MiddlewareContract> & { registrar: MiddlewareRegistrar };

export function createMiddlewareBundle(options: MiddlewareBundleOptions = {}): MiddlewareBundle {
	const ruleDefinitions = combineRuleDefinitions(listMiddlewareRuleDefinitions(), options.ruleDefinitions ?? []);
	// Declarative rules are the fixed tier; construction-time coded
	// registrations are the first host entries, deduplicated first-wins across
	// the shared id namespace.
	const { contract, registrar, listRegistrations, diagnosticSink } = createMiddlewareHost({
		definitions: ruleDefinitions,
		...(options.onDiagnostic !== undefined ? { onDiagnostic: options.onDiagnostic } : {}),
		...(options.budgetTracker !== undefined ? { budgetTracker: options.budgetTracker } : {}),
	});
	for (const registration of options.registrations ?? []) registrar.registerHook(registration);
	// Built in, after the caller's entries so a caller can replace it by id.
	registrar.registerHook(createSisterRepositoryReminderRegistration());
	const bundleContract: MiddlewareContract = {
		...contract,
		async runAsyncHook(input, priorEffects = []) {
			return recordFiredRules(
				await runMiddlewareAsyncRegistrations(input, listRegistrations(), priorEffects, {
					onDiagnostic: diagnosticSink(),
				}),
				"async",
			);
		},
	};
	return {
		extension: {
			start() {
				return undefined;
			},
		},
		contract: Object.freeze(bundleContract),
		registrar,
	};
}

/** A middleware domain module plus the registration capability of the instance it creates. */
export interface MiddlewareDomain {
	readonly module: DomainModule<"middleware">;
	/** Undefined until the loader has created the domain. */
	registrar(): MiddlewareRegistrar | undefined;
}

/**
 * For a composition root: list `module` in `loadDomains` and keep the handle,
 * because the loader publishes only the query contract.
 */
export function createMiddlewareDomain(options: MiddlewareBundleOptions = {}): MiddlewareDomain {
	let registrar: MiddlewareRegistrar | undefined;
	return {
		module: {
			manifest: MiddlewareManifest,
			createExtension: () => {
				const bundle = createMiddlewareBundle(options);
				registrar = bundle.registrar;
				return { extension: bundle.extension, contract: bundle.contract };
			},
		},
		registrar: () => registrar,
	};
}

function combineRuleDefinitions(
	builtin: ReadonlyArray<MiddlewareRuleDefinition>,
	registered: ReadonlyArray<MiddlewareRuleDefinition>,
): MiddlewareRuleDefinition[] {
	const seen = new Set<string>();
	const combined: MiddlewareRuleDefinition[] = [];
	for (const definition of [...builtin, ...registered]) {
		if (seen.has(definition.rule.id)) continue;
		seen.add(definition.rule.id);
		combined.push(definition);
	}
	return combined;
}
