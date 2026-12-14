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
import { keyName } from "../../src/interactive/theme/labels.js";
import { PANTERM_KEY_ALLOWLIST } from "../../src/lib/panterm/config.js";
import {
	checkBoundaries,
	checkCasePortablePaths,
	checkExportHygiene,
	checkGlyphDiscipline,
	checkRecursiveMkdir,
	checkThemeDiscipline,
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
import { checkPrivateLeaks } from "../hygiene/private-leaks.js";
import {
	checkGitignoredReference,
	checkHubPin,
	checkLicenseHeaders,
	checkRuntimeRegistration,
	checkSiteDocsSnapshot,
	checkThirdPartyNotices,
	checkTrackedIgnored,
} from "../hygiene/repo-and-ci.js";
import { checkCiWorkflow } from "./check-ci-workflow.js";

const RIO_KEY_ALIASES: Readonly<Record<string, string>> = {
	back: "backspace",
	command: "super",
	colon: ":",
};

function canonicalWindowKey(key: string): string {
	const aliased = key
		.trim()
		.split(/\+(?!$)/u)
		.map((part) => RIO_KEY_ALIASES[part.toLowerCase()] ?? part)
		.join("+");
	return keyName(aliased).toLowerCase();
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

const docsOnly = process.argv.includes("--docs-only");

// Checks that wait on a worker or a child process come first: they start, then
// overlap the synchronous checks after them.
const allChecks: ReadonlyArray<[string, () => void | Promise<void>]> = [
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
	["ci-scripts", checkCiWorkflow],
	["settings-inventory", checkSettingsInventory],
	["environment-variable-inventory", checkEnvironmentVariableInventory],
	["state-root-inventory", checkStateRootInventory],
	["theme-discipline", checkThemeDiscipline],
	["glyph-discipline", checkGlyphDiscipline],
	["recursive-mkdir", checkRecursiveMkdir],
	["packaging", checkPackaging],
	["gitignored-reference", checkGitignoredReference],
	["tracked-ignored", checkTrackedIgnored],
	["private-leaks", checkPrivateLeaks],
	["prompts", checkPromptsDocLinks],
	["prompt-preconditions", checkPromptPreconditions],
];

const docsOnlyNames = new Set([
	"site-docs-snapshot",
	"readme-install-block",
	"documentation-links",
	"settings-inventory",
	"environment-variable-inventory",
	"state-root-inventory",
	"prompts",
	"case-portable-paths",
	"tracked-ignored",
]);
const checks = docsOnly ? allChecks.filter(([name]) => docsOnlyNames.has(name)) : allChecks;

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
