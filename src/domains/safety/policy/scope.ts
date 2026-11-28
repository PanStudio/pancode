// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { SourcedRule } from "../policy-engine.js";
import type { PancodeOwnedTrees } from "../policy-pancode-trees.js";
import type { createGitControlChecker, createStartupPathChecker } from "../policy-write-landing.js";
import type { LoadedProjectSafetyPolicy } from "../project-policy.js";
import type { ReadScopeExemptRoot } from "../read-scope.js";
import type { SettingsHomeScope } from "../settings-authority.js";
import type { activePancodeSkillRoots } from "../skill-authority.js";

/** What {@link OperatorDefaultScope} resolves to for one evaluation. */
export interface DefaultResort {
	/** Canonical: the built-in temp roots plus the operator's valid scratch roots. */
	scratchRoots: ReadonlyArray<string>;
	/** The call runs in the main-session sandbox. */
	contained: boolean;
	/** A workspace snapshot precedes a destructive call. */
	snapshots: boolean;
	/** The contained call runs in the read-only sandbox. */
	readOnly?: true;
	/** The call would run contained but asks to leave the sandbox with `unsandboxed: true`. */
	leavesSandbox?: true;
}

/** Fixed construction-time bindings shared across the policy engine's factories. */
export interface PolicyEngineScope {
	readonly cwd: string;
	readonly writeRootCwd: string;
	readonly writeRoots: ReadonlyArray<string>;
	readonly writeRootsOsConfined: boolean;
	readonly workerSandboxContained: boolean;
	readonly gitControls: ReturnType<typeof createGitControlChecker>;
	readonly startupPathHit: ReturnType<typeof createStartupPathChecker>;
	readonly skillRoots: ReturnType<typeof activePancodeSkillRoots>;
	readonly ownedTrees: PancodeOwnedTrees;
	readonly settingsHomes: (scratchRoots: ReadonlyArray<string>) => SettingsHomeScope;
	readonly readExemptRoots: ReadonlyArray<ReadScopeExemptRoot>;
	readonly projectPolicy: LoadedProjectSafetyPolicy;
	readonly projectPolicyRoot: string;
	readonly sourcedRules: ReadonlyArray<SourcedRule>;
}
