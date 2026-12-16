// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Ecosystem-agnostic discovery and tiering of operational repository files
 * (manifests, CI/CD workflows, release automation, root docs, and tooling
 * configs) for wiki planning.
 */

export interface ClassifiedOperationalFiles {
	overviewFiles: string[];
	opsFiles: string[];
	allOpsFiles: string[];
}

const EXCLUDED_SECRET_PATTERNS: readonly RegExp[] = [
	/(?:^|\/)\.env(?:\.|$)/i,
	/\.(?:pem|key|p12|pfx|jks|keystore)$/i,
	/(?:^|\/)(?:id_rsa|id_ed25519)(?:\.|$)/i,
];

const EXCLUDED_LOCKFILES = new Set([
	"pnpm-lock.yaml",
	"package-lock.json",
	"yarn.lock",
	"Cargo.lock",
	"poetry.lock",
	"uv.lock",
	"pdm.lock",
	"go.sum",
	"Gemfile.lock",
	"composer.lock",
	"flake.lock",
	"Pipfile.lock",
]);

const EXCLUDED_BINARY_EXTENSION =
	/\.(?:png|jpe?g|gif|webp|ico|bmp|tiff?|svg|mp3|mp4|wav|ogg|webm|mov|avi|flac|m4a|woff2?|ttf|otf|eot|zip|tar|gz|tgz|bz2|xz|7z|rar|zst|pdf|exe|dll|so|dylib|a|o|obj|wasm|bin|dat|class|jar|war|pyc|pyo|whl|egg|dmg|iso|deb|rpm|msi|sqlite|db)$/i;

const TIER0_ROOT_FILES: readonly string[] = [
	"pyproject.toml",
	"package.json",
	"Cargo.toml",
	"go.mod",
	"setup.py",
	"setup.cfg",
	"pom.xml",
	"build.gradle",
	"build.gradle.kts",
	"CMakeLists.txt",
	"Gemfile",
	"composer.json",
	"mix.exs",
	"Package.swift",
	"Makefile",
	"Justfile",
	"Taskfile.yml",
	"Dockerfile",
	"flake.nix",
];

const TIER0_ORDER = new Map(TIER0_ROOT_FILES.map((name, index) => [name, index] as const));

const TIER1_PATTERNS: readonly RegExp[] = [
	/^\.github\/workflows\/[^/]+\.ya?ml$/i,
	/^\.gitlab-ci\.yml$/,
	/^\.circleci\/config\.yml$/,
	/^Jenkinsfile$/,
	/^\.travis\.yml$/,
	/^azure-pipelines\.yml$/,
	/^\.buildkite\/pipeline\.ya?ml$/i,
	/^\.goreleaser[^/]*\.ya?ml$/i,
	/^scripts\/[^/]*release[^/]*$/i,
	/^scripts\/release\/(?:README(?:\.[^/]+)?|(?:release|publish|main|build|cut|tag|run)[^/]*|[^/]+\.(?:sh|bash|ts|js|mjs|cjs|py|rb))$/i,
	/^scripts\/[^/]*publish[^/]*$/i,
	/^Formula\/[^/]+\.rb$/,
];

const TIER1_PRIMARY_BASENAME = /(?:ci|test|release|publish|build)/i;
const TIER1_SECONDARY_BASENAME = /(?:stale|labeler|dependabot)/i;

const TIER2_ROOT_FILES: readonly string[] = [
	"README.md",
	"README.rst",
	"README.txt",
	"README",
	"CONTRIBUTING.md",
	"CHANGELOG.md",
	"SECURITY.md",
];

const TIER2_ORDER = new Map(TIER2_ROOT_FILES.map((name, index) => [name, index] as const));
const ROOT_README_PATTERN = /^README(?:\.(?:md|rst|txt))?$/i;

const TIER3_ROOT_PATTERNS: readonly RegExp[] = [
	/^pnpm-workspace\.yaml$/,
	/^requirements\.txt$/,
	/^requirements-dev\.txt$/,
	/^docker-compose[^/]*\.ya?ml$/i,
	/^compose[^/]*\.ya?ml$/i,
	/^Dockerfile\.[^/]+$/,
	/^pytest\.ini$/,
	/^ruff\.toml$/,
	/^\.ruff\.toml$/,
	/^tsconfig\.json$/,
	/^biome\.json$/,
	/^\.pre-commit-config\.yaml$/,
	/^vitest\.config\.[^/]+$/,
	/^jest\.config\.[^/]+$/,
	/^fly\.toml$/,
	/^vercel\.json$/,
	/^Procfile$/,
];

function normalizePath(raw: string): string {
	return raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function baseName(path: string): string {
	const slash = path.lastIndexOf("/");
	return slash === -1 ? path : path.slice(slash + 1);
}

function isExcluded(path: string): boolean {
	if (path.length === 0 || path === ".pancode" || path.startsWith(".pancode/")) return true;
	if (EXCLUDED_LOCKFILES.has(baseName(path))) return true;
	if (EXCLUDED_BINARY_EXTENSION.test(path)) return true;
	return EXCLUDED_SECRET_PATTERNS.some((pattern) => pattern.test(path));
}

function tier1Priority(path: string): number {
	const name = baseName(path);
	if (TIER1_SECONDARY_BASENAME.test(name)) return 2;
	if (TIER1_PRIMARY_BASENAME.test(name)) return 0;
	return 1;
}

function tier3Rank(path: string): number {
	return TIER3_ROOT_PATTERNS.findIndex((pattern) => pattern.test(path));
}

function addUnique(target: string[], candidates: readonly string[], limit: number): void {
	for (const candidate of candidates) {
		if (target.length >= limit) break;
		if (!target.includes(candidate)) target.push(candidate);
	}
}

export function classifyOperationalFiles(
	workspaceFiles: ReadonlyArray<string>,
	maxAnchors = 8,
): ClassifiedOperationalFiles {
	const unique = new Set<string>();
	for (const raw of workspaceFiles) {
		const path = normalizePath(raw);
		if (!isExcluded(path)) unique.add(path);
	}

	const tier0: string[] = [];
	const tier1: string[] = [];
	const tier2: string[] = [];
	const tier3: string[] = [];

	for (const path of unique) {
		const isRoot = !path.includes("/");
		if (isRoot && TIER0_ORDER.has(path)) {
			tier0.push(path);
			continue;
		}
		if (TIER1_PATTERNS.some((pattern) => pattern.test(path))) {
			tier1.push(path);
			continue;
		}
		if (isRoot && TIER2_ORDER.has(path)) {
			tier2.push(path);
			continue;
		}
		if (isRoot && tier3Rank(path) !== -1) {
			tier3.push(path);
		}
	}

	tier0.sort((a, b) => (TIER0_ORDER.get(a) ?? 0) - (TIER0_ORDER.get(b) ?? 0) || a.localeCompare(b));
	tier1.sort((a, b) => tier1Priority(a) - tier1Priority(b) || a.length - b.length || a.localeCompare(b));
	tier2.sort((a, b) => (TIER2_ORDER.get(a) ?? 0) - (TIER2_ORDER.get(b) ?? 0) || a.localeCompare(b));
	tier3.sort((a, b) => tier3Rank(a) - tier3Rank(b) || a.localeCompare(b));

	const rootReadme = tier2.find((path) => ROOT_README_PATTERN.test(path));
	const overviewFiles: string[] = [];
	if (rootReadme) overviewFiles.push(rootReadme);
	if (tier0[0] && !overviewFiles.includes(tier0[0])) overviewFiles.push(tier0[0]);

	const hasOperationalSignal = tier0.length > 0 || tier1.length > 0 || tier3.length > 0;
	if (!hasOperationalSignal) {
		return { overviewFiles, opsFiles: [], allOpsFiles: [] };
	}

	const allOpsFiles = [...tier0, ...tier1, ...tier2, ...tier3];
	const limit = Math.max(0, maxAnchors);
	const opsFiles: string[] = [];
	addUnique(opsFiles, tier0.slice(0, 3), limit);
	addUnique(opsFiles, tier1.slice(0, 3), limit);
	if (rootReadme) addUnique(opsFiles, [rootReadme], limit);
	addUnique(opsFiles, tier0, limit);
	addUnique(opsFiles, tier1, limit);
	addUnique(opsFiles, tier2, limit);
	addUnique(opsFiles, tier3, limit);

	return { overviewFiles, opsFiles, allOpsFiles };
}
