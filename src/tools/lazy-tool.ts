// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { incompleteInstallationAdvice } from "../core/incomplete-installation.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import type { ToolResult } from "./tool-spec.js";

export type ToolSurface = Omit<BuiltinToolSurface, "run">;
type ToolLoader = () => Promise<BuiltinToolSurface>;

function surfaceSnapshot(spec: ToolSurface | BuiltinToolSurface): string {
	return JSON.stringify({
		name: spec.name,
		description: spec.description,
		parameters: spec.parameters,
		prepareArguments: Boolean(spec.prepareArguments),
		prepareAdmissionArguments: Boolean(spec.prepareAdmissionArguments),
		disposeAdmissionArguments: Boolean(spec.disposeAdmissionArguments),
		describeDispatchPlan: Boolean(spec.describeDispatchPlan),
		hostEffectCalls: Boolean(spec.hostEffectCalls),
		rewriteNarrows: Boolean(spec.rewriteNarrows),
	});
}

function lazyLoadFailure(name: string, error: unknown): ToolResult {
	const advice = incompleteInstallationAdvice(error);
	return {
		kind: "error",
		message: advice ?? `${name}: implementation unavailable: ${error instanceof Error ? error.message : String(error)}`,
	};
}

/**
 * Register a complete immutable tool surface while deferring only its runner.
 * One promise owns first-use loading so parallel calls never evaluate a chunk
 * twice. A mismatched implementation is rejected before it can run: schemas and
 * admission-hook posture may not drift from the surface the model and policy
 * engine already observed.
 */
export function lazyTool(surface: ToolSurface, load: ToolLoader): BuiltinToolSurface {
	const expected = surfaceSnapshot(surface);
	let loaded: Promise<BuiltinToolSurface> | null = null;
	const resolveImplementation = (): Promise<BuiltinToolSurface> => {
		loaded ??= load().then((spec) => {
			if (surfaceSnapshot(spec) !== expected) {
				throw new Error(`lazy tool surface drift for ${surface.name}`);
			}
			return spec;
		});
		return loaded;
	};
	return {
		...surface,
		async run(args, options): Promise<ToolResult> {
			let implementation: BuiltinToolSurface;
			try {
				implementation = await resolveImplementation();
			} catch (error) {
				return lazyLoadFailure(surface.name, error);
			}
			return implementation.run(args, options);
		},
	};
}
