// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { ownerTelemetryContext } from "../../core/telemetry/context.js";
import type { MiddlewareEffect, MiddlewareHookInput, MiddlewareHookResult } from "../../domains/middleware/index.js";
import type { TurnMiddlewareScope } from "./scope.js";

/** Each effect of a settling firing, mapped to that firing's id, by the order the runtime records them in. */
function firingsOf(result: MiddlewareHookResult): Map<MiddlewareEffect, string> {
	const owners = new Map<MiddlewareEffect, string>();
	let offset = 0;
	for (const rule of result.fired ?? []) {
		if (rule.firingId !== undefined)
			for (const effect of result.effects.slice(offset, offset + rule.effects.length)) owners.set(effect, rule.firingId);
		offset += rule.effects.length;
	}
	return owners;
}

export const NO_HOOK_RESULT = {
	effects: [] as ReadonlyArray<MiddlewareEffect>,
	firings: new Map<MiddlewareEffect, string>(),
};

/** Runs the middleware hooks of the turn, reporting a failure that escaped the runtime. */
export function createHookRunners(scope: Pick<TurnMiddlewareScope, "deps">) {
	const { deps } = scope;

	// Per-registration throws are already isolated inside the runtime; anything escaping it is a runtime bug that
	// must not break the turn, so the turn continues without the hook's effects and the failure is reported the way
	// an isolated registration failure is: a journaled middleware.hook_failed and a warning notice.
	const reportHookFailure = (hook: MiddlewareHookInput["hook"], error: unknown): void => {
		const registrationId = "middleware.runtime";
		const message = error instanceof Error ? error.message : String(error);
		const sessionId = deps.session?.current()?.id;
		deps.bus?.emit(
			"middleware.hook_failed",
			{ kind: "hook_failed", registrationId, hook, at: Date.now(), message },
			...(sessionId === undefined ? [] : [ownerTelemetryContext({ sessionId })]),
		);
		deps.emitFooterNotice(
			"warning",
			`[middleware] Hook evaluation failed on ${hook}: ${message}. Its effects were skipped; the turn continued.`,
			`middleware:${registrationId}:${hook}:hook_failed`,
		);
	};

	const runMiddlewareTurnHook = (input: MiddlewareHookInput): typeof NO_HOOK_RESULT => {
		if (!deps.middleware) return NO_HOOK_RESULT;
		try {
			const result = deps.middleware.runHook(input);
			return { effects: result.effects, firings: firingsOf(result) };
		} catch (error) {
			reportHookFailure(input.hook, error);
			return NO_HOOK_RESULT;
		}
	};

	/** The host's own async registrations, or with `declared` the hooks a user or an extension declared. */
	const runMiddlewareTurnHookAsync = async (
		input: MiddlewareHookInput,
		priorEffects: ReadonlyArray<MiddlewareEffect>,
		declared = false,
	): Promise<typeof NO_HOOK_RESULT> => {
		try {
			const result = declared
				? await deps.middleware?.runAwaitedHook?.(input, priorEffects)
				: await deps.middleware?.runAsyncHook?.(input, priorEffects, true);
			return result === undefined ? NO_HOOK_RESULT : { effects: result.effects, firings: firingsOf(result) };
		} catch (error) {
			reportHookFailure(input.hook, error);
			return NO_HOOK_RESULT;
		}
	};

	return { runMiddlewareTurnHook, runMiddlewareTurnHookAsync };
}
