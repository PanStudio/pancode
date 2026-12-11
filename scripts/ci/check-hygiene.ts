#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Source and doc drift checks, run from `pnpm run lint`.
 *
 * Runs source and package checks with local validators. No model requests
 * or real user installations belong in this gate.
 */

import { PANCODE_KEYBINDINGS } from "../../src/domains/config/keybindings.js";
import { PANTERM_KEY_ALLOWLIST } from "../../src/lib/panterm/config.js";
import {
	checkBoundaries,
	checkCasePortablePaths,
	checkExportHygiene,
	checkGlyphDiscipline,
	checkRecursiveMkdir,
	checkThemeDiscipline,
	checkTierDiscipline,
} from "../hygiene/code-contracts.js";
import { errors, fail } from "../hygiene/context.js";
import {
	checkDocumentationLinks,
	checkEnvironmentVariableInventory,
	checkPromptPreconditions,
	checkPromptsDocLinks,
	checkReadmeInstallBlock,
	checkSettingsInventory,
	checkStateRootInventory,
} from "../hygiene/docs-and-inventories.js";
import { checkHubSpec } from "../hygiene/hub-spec.js";
import { checkPackaging } from "../hygiene/packaging.js";
import {
	checkCiScripts,
	checkGitignoredReference,
	checkHubPin,
	checkLicenseHeaders,
	checkRuntimeRegistration,
	checkSiteDocsSnapshot,
	checkThirdPartyNotices,
	checkTrackedIgnored,
} from "../hygiene/repo-and-ci.js";

const MODIFIER_ORDER = ["ctrl", "alt", "shift", "super"] as const;

function canonicalWindowKey(key: string): string {
	const lower = key.toLowerCase();
	const prefix = /^(?:(?:ctrl|alt|shift|super)\+)+/u.exec(lower)?.[0] ?? "";
	const mods = new Set(prefix ? prefix.slice(0, -1).split("+") : []);
	let base = lower.slice(prefix.length);
	if (base === "esc") base = "escape";
	if (base === "return") base = "enter";
	return [...MODIFIER_ORDER.filter((mod) => mods.has(mod)), base].join("+");
}

function checkWindowKeybindings(): void {
	const tuiDefaults = new Map<string, string[]>();
	for (const [id, definition] of Object.entries(PANCODE_KEYBINDINGS)) {
		const keys = Array.isArray(definition.defaultKeys) ? definition.defaultKeys : [definition.defaultKeys];
		for (const key of keys) {
			const canonical = canonicalWindowKey(key);
			const ids = tuiDefaults.get(canonical) ?? [];
			ids.push(id);
			tuiDefaults.set(canonical, ids);
		}
	}
	for (const [windowAction, entry] of Object.entries(PANTERM_KEY_ALLOWLIST)) {
		for (const [os, keys] of Object.entries(entry.keys)) {
			for (const key of keys) {
				const colliding = tuiDefaults.get(canonicalWindowKey(key));
				if (colliding !== undefined) {
					fail("window-keybindings", `${os}: window ${windowAction} (${key}) collides with TUI ${colliding.join(", ")}`);
				}
			}
		}
	}
}

// Checks that wait on a worker or a child process come first: they start, then
// overlap the synchronous checks after them.
const checks: ReadonlyArray<[string, () => void | Promise<void>]> = [
	["boundaries", checkBoundaries],
	["window-keybindings", checkWindowKeybindings],
	["hub-pin", checkHubPin],
	["hub-spec", checkHubSpec],
	["third-party-notices", checkThirdPartyNotices],
	["license-headers", checkLicenseHeaders],
	["runtime-registration", checkRuntimeRegistration],
	["site-docs-snapshot", checkSiteDocsSnapshot],
	["readme-install-block", checkReadmeInstallBlock],
	["documentation-links", checkDocumentationLinks],
	["case-portable-paths", checkCasePortablePaths],
	["export-hygiene", checkExportHygiene],
	["ci-scripts", checkCiScripts],
	["settings-inventory", checkSettingsInventory],
	["environment-variable-inventory", checkEnvironmentVariableInventory],
	["state-root-inventory", checkStateRootInventory],
	["theme-discipline", checkThemeDiscipline],
	["tier-discipline", checkTierDiscipline],
	["glyph-discipline", checkGlyphDiscipline],
	["recursive-mkdir", checkRecursiveMkdir],
	["packaging", checkPackaging],
	["gitignored-reference", checkGitignoredReference],
	["tracked-ignored", checkTrackedIgnored],
	["prompts", checkPromptsDocLinks],
	["prompt-preconditions", checkPromptPreconditions],
];

const startedAt = performance.now();
const settled: Promise<void>[] = [];
for (const [name, check] of checks) {
	const t0 = performance.now();
	const report = () => {
		if (process.env.CHECK_HYGIENE_PROFILE) console.error(`${name}: ${(performance.now() - t0).toFixed(0)}ms`);
	};
	const failed = (error: unknown) => fail(name, error instanceof Error ? error.message : String(error));
	try {
		const pending = check();
		if (pending instanceof Promise) settled.push(pending.catch(failed).finally(report));
		else report();
	} catch (error) {
		failed(error);
		report();
	}
}
await Promise.all(settled);
const elapsedMs = performance.now() - startedAt;

if (errors.length > 0) {
	for (const error of errors) process.stderr.write(`check-hygiene: ${error}\n`);
	process.stderr.write(`check-hygiene: ${errors.length} drift condition(s) found\n`);
	process.exit(1);
}
process.stdout.write(`check-hygiene: ok (${checks.length} checks, ${elapsedMs.toFixed(0)}ms)\n`);
