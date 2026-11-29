// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { LifecycleContext } from "../../core/hub-receipts.js";
import type { PackIdentity } from "../../core/pack-identity.js";

export type PluginScope = "user" | "project";
export type PluginResourceKind = "skills" | "prompts" | "agents" | "playbooks";
export type PluginComponentKind = "prompt" | "agent" | "skill" | "playbook" | "script" | "resource" | "tool";
export type PluginResources = Partial<Record<PluginResourceKind, string>>;

export interface PluginDiagnostic {
	type: "warning" | "error";
	message: string;
	path?: string;
	/** Machine-readable reason for writer refusals; message text is unchanged. */
	code?: PluginDiagnosticCode;
	/** The reviewed fact that changed, for `stale_plan`. */
	changed?: { scope: PluginScope; id: string; fact: keyof PluginExpectedCopy; expected: unknown; observed: unknown };
}
export type PluginDiagnosticCode = "stale_plan" | "locked" | "dependents";

/**
 * One reviewed copy fact. Every field present is rechecked inside the writer's
 * lock before any write; a mismatch refuses with `stale_plan`.
 */
export interface PluginExpectedCopy {
	scope: PluginScope;
	id: string;
	/**
	 * A full snapshot (default) also fails when a fact appears or disappears.
	 * `partial` checks only the facts listed; reserved for the digest-only
	 * update path that never reviewed the other facts.
	 */
	partial?: boolean;
	/** Install record present in that scope's state.json. */
	recorded: boolean;
	/** Observed full-tree digest, or absent. */
	tree: "absent" | string;
	enabled?: boolean;
	recordedDigest?: string;
	kind?: HubEntryKind;
	trust?: PackTrust;
	/** Compared JSON-equal, so identical bytes with a different origin still stale a plan. */
	origin?: PluginOrigin;
}
export interface PluginExpectedState {
	copies: PluginExpectedCopy[];
}

export interface PluginComponent {
	kind: PluginComponentKind;
	id: string;
	path: string;
	requires?: string[];
}

export interface PancodePluginConfiguration {
	manifestVersion: 1;
	/** Absent in portable bundles means plugin. All kinds share the package lifecycle. */
	kind?: HubEntryKind;
	requires?: HubRequirementRef[];
	compatibility?: { pancode?: string };
	/**
	 * A top-level folder that is a project template, not part of the installed
	 * package: an install leaves it out, `hub new` copies it into a new project,
	 * and `sha256` (its exact-tree digest) pins it through this manifest.
	 * `pancode` names a folder inside it whose `settings.yaml` and `safety.yaml`
	 * `hub new` also writes to the new project's `.pancode/`, untrusted until /trust.
	 */
	project?: { path: string; sha256: string; pancode?: string };
	/** Views this plugin adds to the board; each command prints one `pancode.board.view/v1` document. */
	board?: { views: PluginBoardView[] };
	/**
	 * Extra trigger phrases for skills of packs this one requires, keyed
	 * `<kind>:<pack>/<skill>`. They apply only while this pack loads; the target
	 * skill's own text and catalog row never change.
	 */
	skillTriggers?: Record<SkillTriggerTarget, string[]>;
	resources: PluginResources;
	components: PluginComponent[];
}

export interface PluginBoardView {
	id: string;
	title: string;
	/** argv run from the workspace root; `argv[0]` is a program on PATH or a workspace-relative path. */
	command: string[];
	/** `turn` (the default) reruns after a turn that changed workspace files; `manual` only on the refresh key. */
	refresh: "turn" | "manual";
}

/** Standard identity stays canonical; `pancode` is the validated runtime projection. */
export interface PluginManifest {
	$schema: string;
	name: string;
	version?: string;
	description?: string;
	author?: { name?: string; email?: string; url?: string };
	homepage?: string;
	repository?: string;
	license?: string;
	keywords?: string[];
	extensions?: Record<string, Record<string, unknown>>;
	pancode: PancodePluginConfiguration;
}

export interface PluginCandidate {
	path: string;
	manifestPath?: string;
	manifest?: PluginManifest;
	valid: boolean;
	diagnostics: PluginDiagnostic[];
	contentDigest?: string;
	manifestDigest?: string;
}

/** Format of a foreign package as it was found on disk; author labels never set this. */
export const FOREIGN_PACKAGE_FORMATS = ["portable", "claude-code", "codex", "agent-skill"] as const;
export type ForeignPackFormat = (typeof FOREIGN_PACKAGE_FORMATS)[number];
/**
 * `interop` is a package imported from an installed local agent; `import` is an
 * explicit source path or GitHub tree. Both always carry foreign trust.
 */
export type PluginOrigin =
	| string
	| { kind: "local" | "catalog" | "github"; source: string; commit?: string }
	| { kind: "interop"; host: string; source: string; format?: ForeignPackFormat; marketplace?: string }
	| {
			kind: "import";
			source: string;
			transport: "local" | "github";
			format: ForeignPackFormat;
			/** The exact commit a GitHub import was fetched at. */
			commit?: string;
			host?: string;
			marketplace?: string;
	  };
export function isForeignPluginOrigin(origin: PluginOrigin | undefined): boolean {
	return typeof origin === "object" && (origin.kind === "interop" || origin.kind === "import");
}
export type PackTrust = "trusted" | "foreign";

export interface PluginProvenance {
	id: string;
	scope: PluginScope;
	sourcePath?: string;
	canonicalRoot: string;
	manifestDigest: string;
	contentDigest: string;
}

export interface InstalledPlugin {
	id: string;
	kind?: HubEntryKind;
	trust?: PackTrust;
	/** Where the install record says the package came from. */
	origin?: PluginOrigin;
	name: string;
	version: string;
	description: string;
	scope: PluginScope;
	rootPath: string;
	manifestPath: string;
	enabled: boolean;
	valid: boolean;
	compatible: boolean;
	effective: boolean;
	/** Set on a project copy in a workspace whose project plugins the operator has not approved. */
	trustBlocked?: true;
	loadable: boolean;
	resources: PluginResources;
	manifest?: PluginManifest;
	provenance?: PluginProvenance;
	observedContentDigest?: string;
	overriddenBy?: PluginScope;
	diagnostics: PluginDiagnostic[];
}

export interface PluginResourceRoot {
	owner?: PackIdentity;
	id: string;
	scope: PluginScope;
	path: string;
	rootPath: string;
	source: string;
	provenance: PluginProvenance;
	generation: number;
	trust?: PackTrust;
}

export interface PluginListOptions {
	cwd?: string;
	scope?: PluginScope;
	all?: boolean;
}

export interface PluginMutationOptions extends PluginListOptions {
	lifecycle?: LifecycleContext;
	expect?: PluginExpectedState;
}

export interface PluginInstallOptions extends PluginMutationOptions {
	force?: boolean;
	expectedDigest?: string;
	expectedId?: string;
	expectedVersion?: string;
	origin?: PluginOrigin;
	trust?: PackTrust;
	expectedKind?: HubEntryKind;
	/** Who answers for the package; defaults to the GitHub owner of the origin, else local. */
	publisher?: string;
	/** The packs whose `requires` brought this one into the same install. */
	requiredBy?: HubRequirementRef[];
}

/** One kind-aware publication seam for the hub and interop adapters. */
export interface HubPackInstallInput extends Omit<PluginInstallOptions, "expectedKind"> {
	kind: HubEntryKind;
	sourcePath: string;
	scope: PluginScope;
	origin: PluginOrigin;
	trust: PackTrust;
}

export interface PluginMutationResult {
	plugin?: InstalledPlugin;
	/** The content digest an install wrote into its record, for approving exactly that record. */
	contentDigest?: string;
	removed?: { id: string; scope: PluginScope; path: string };
	recovery?: { stateBackup?: string; packageBackup?: string };
	diagnostics: PluginDiagnostic[];
}

interface PluginInstallFacts {
	installedAt: string;
	source: string;
	origin?: PluginOrigin;
	contentDigest: string;
	trust?: PackTrust;
	publisher: string;
	/** The packs whose `requires` brought this copy in; descriptive, outside the workspace-trust identity. */
	requiredBy?: HubRequirementRef[];
}

export type PluginInstallRecord = PluginInstallFacts & { kind?: HubEntryKind };

export interface PluginState {
	version: 1;
	disabled: string[];
	installed: Record<string, PluginInstallRecord>;
}

export interface PluginSnapshot {
	version: 1;
	generation: number;
	cwd: string;
	digest: string;
	packages: ReadonlyArray<InstalledPlugin>;
	resourceRoots: Readonly<Record<PluginResourceKind, ReadonlyArray<PluginResourceRoot>>>;
}

import type { HubEntryKind, HubRequirementRef, SkillTriggerTarget } from "./hub-types.js";
