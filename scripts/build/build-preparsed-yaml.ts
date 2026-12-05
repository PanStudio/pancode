#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Build step: run the package's own YAML loaders once and write what they parsed to
 * dist/assets/preparsed-yaml.json (Astra r8-3), so a CLI start or a worker start skips the YAML parser for
 * package-owned bytes. The loaders themselves name the texts, so the asset cannot drift from what they read:
 * prompt fragment frontmatter, the damage-control rules, the packaged model profiles, the bundled hub index and
 * the builtin playbooks' frontmatter. Operator and project overlays are never loaded here and always parse at
 * runtime.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PREPARSED_YAML_ASSET, parsePackagedYaml, preparsePackagedYaml } from "../../src/core/packaged-yaml.js";
import { parsePlaybook } from "../../src/domains/agents/playbook.js";
import { bundledPluginCatalog } from "../../src/domains/plugins/catalog.js";
import { loadModelProfiles } from "../../src/domains/providers/model-profiles.js";
import { getCachedBaseRuleset } from "../../src/domains/safety/rule-pack-loader.js";
import { loadFragments } from "../../src/lib/fragments/fragment-loader.js";
import { reportBuildStage } from "./build-output.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const target = join(root, PREPARSED_YAML_ASSET);
const startedAt = performance.now();

const body = preparsePackagedYaml(() => {
	loadFragments();
	getCachedBaseRuleset();
	// The operator's profile file is theirs and never belongs in the package; point the overlay at nothing.
	loadModelProfiles({ userPath: join(root, "models", "operator-profiles-not-read.yaml") });
	// The same bytes back src/core/hub-revocations.ts, whose bundled read then hits this entry too.
	bundledPluginCatalog([]);
	// The same call playbook.ts readPlaybookFile makes for a builtin, so its frontmatter hits this entry.
	const playbooks = join(root, "src", "domains", "agents", "playbooks");
	for (const file of readdirSync(playbooks).filter((name) => name.endsWith(".md"))) {
		const path = join(playbooks, file);
		try {
			parsePlaybook(readFileSync(path, "utf8"), path, parsePackagedYaml);
		} catch {
			// A builtin that fails validation fails its own tests; its YAML is recorded before validation runs.
		}
	}
});
mkdirSync(dirname(target), { recursive: true });
// Written beside and renamed over, so a process starting during the build reads the old asset or the new one.
writeFileSync(`${target}.next`, body);
renameSync(`${target}.next`, target);
reportBuildStage("Preparsed YAML", startedAt, Buffer.byteLength(body));
