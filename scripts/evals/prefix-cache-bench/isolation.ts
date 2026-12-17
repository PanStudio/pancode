// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Fail-closed isolation, safety guards, spend tracking, and scratch home setup.
 *
 * Enforces all Red-Team isolation & budget mitigations:
 * - Fail closed if TMPDIR is unset, inside /tmp or /var/tmp, or inside a git worktree.
 * - Fail closed if --out is inside the git worktree, /tmp, or /var/tmp.
 * - Isolates HOME, XDG_*_HOME, PANCODE_HOME, PANCODE_*_DIR, GIT_CONFIG_GLOBAL=/dev/null,
 *   PANCODE_INTEROP_HOME=none, and scrubs real provider API keys in fixture mode.
 * - Writes `telemetry.mode: "research"` ONLY to scratch user `$PANCODE_CONFIG_DIR/settings.yaml`.
 * - Enforces `--spend-cap-usd` via `safety.limits.sessionCostUsd` in user settings.yaml + cumulative USD tracker.
 * - Gates local / modelRouter / litellm / llamacpp S8 model swaps behind `--allow-local-swap`.
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { gitExecFileSync } from "../../../src/core/internal-git-run.js";
import { validateSettings } from "../../../src/core/settings-validate.js";
import { AUTONOMY_CEILING_ENV, EXTENSION_RUN_DEPTH_ENV } from "../../../src/core/tool-env-controls.js";
import { BUILTIN_RUNTIMES } from "../../../src/domains/providers/runtimes/builtins.js";
import { YOLO_CONFINEMENT_PIN_ENV } from "../../../src/lib/autonomy/autonomy.js";
import type { BenchMode } from "./types.js";

/** Dedicated non-secret env var name used by loopback fixture mock connections. */
export const BENCH_MOCK_API_KEY_ENV = "PANCODE_BENCH_MOCK_API_KEY";
export const BENCH_MOCK_API_KEY_VALUE = "bench-mock-token";

/** Provider credential env vars scrubbed in fixture mode so no real cloud calls or keys leak. */
const SCRUBBED_PROVIDER_ENV_KEYS = [
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_AUTH_TOKEN",
	"ANTHROPIC_BASE_URL",
	"OPENAI_API_KEY",
	"OPENAI_BASE_URL",
	"OPENAI_ORG_ID",
	"OPENROUTER_API_KEY",
	"GOOGLE_API_KEY",
	"GEMINI_API_KEY",
	"GROQ_API_KEY",
	"DEEPSEEK_API_KEY",
	"XAI_API_KEY",
	"MISTRAL_API_KEY",
	"TOGETHER_API_KEY",
	"FIREWORKS_API_KEY",
	"INCEPTION_API_KEY",
	"GITHUB_TOKEN",
	"GH_TOKEN",
	"COPILOT_GITHUB_TOKEN",
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_SESSION_TOKEN",
	"AZURE_OPENAI_API_KEY",
	"CLAUDE_CONFIG_DIR",
	"CODEX_HOME",
] as const;

const SYSTEM_TMP_ROOTS = ["/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp"];

function tryRealpath(target: string): string {
	let cursor = resolve(target);
	const suffix: string[] = [];
	while (!existsSync(cursor)) {
		const parent = dirname(cursor);
		if (parent === cursor) break;
		suffix.unshift(cursor.slice(parent.length).replace(/^[/\\]+/u, ""));
		cursor = parent;
	}
	try {
		cursor = realpathSync(cursor);
	} catch {
		// Fall back to lexical resolution when unreadable.
	}
	return resolve(cursor, ...suffix);
}

function isSameOrDescendant(candidate: string, ancestor: string): boolean {
	const c = tryRealpath(candidate);
	const a = tryRealpath(ancestor);
	if (c === a) return true;
	const prefix = a.endsWith("/") ? a : `${a}/`;
	return c.startsWith(prefix);
}

export function resolveGitWorktreeRoot(cwd: string): string | null {
	try {
		const top = gitExecFileSync(["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" }).trim();
		return top.length > 0 ? tryRealpath(top) : null;
	} catch {
		return null;
	}
}

export function resolveGitSha(cwd: string): string {
	try {
		return gitExecFileSync(["rev-parse", "--short=12", "HEAD"], { cwd, encoding: "utf8" }).trim() || "unknown";
	} catch {
		return "unknown";
	}
}

export function isGitDirty(cwd: string): boolean {
	try {
		const out = gitExecFileSync(["status", "--porcelain"], { cwd, encoding: "utf8" }).trim();
		return out.length > 0;
	} catch {
		return false;
	}
}

/** Fail closed if TMPDIR is unset, relative, inside /tmp or /var/tmp, or inside the git worktree. */
export function assertSafeTmpdir(repoRoot: string): string {
	const raw = process.env.TMPDIR?.trim();
	if (!raw) {
		throw new Error(
			"Refusing to run: TMPDIR is unset. Export TMPDIR to a dedicated scratch directory outside /tmp and outside the git worktree.",
		);
	}
	if (!isAbsolute(raw)) {
		throw new Error(`Refusing to run: TMPDIR must be an absolute path (got ${JSON.stringify(raw)}).`);
	}
	const resolved = tryRealpath(raw);
	for (const sysTmp of SYSTEM_TMP_ROOTS) {
		if (isSameOrDescendant(resolved, sysTmp)) {
			throw new Error(
				`Refusing to run: TMPDIR (${resolved}) lies inside system temp ${sysTmp}. Export TMPDIR to a private scratch directory.`,
			);
		}
	}
	const gitRoot = resolveGitWorktreeRoot(repoRoot) ?? tryRealpath(repoRoot);
	if (isSameOrDescendant(resolved, gitRoot)) {
		throw new Error(
			`Refusing to run: TMPDIR (${resolved}) lies inside the git worktree (${gitRoot}). Export TMPDIR outside the checkout.`,
		);
	}
	mkdirSync(resolved, { recursive: true, mode: 0o700 });
	return resolved;
}

/** Fail closed if --out resolves inside the git worktree, /tmp, or /var/tmp. */
export function assertSafeOutDir(outDir: string, repoRoot: string): string {
	if (!outDir || outDir.trim().length === 0) {
		throw new Error("Refusing to run: --out is required.");
	}
	const resolved = tryRealpath(outDir);
	for (const sysTmp of SYSTEM_TMP_ROOTS) {
		if (isSameOrDescendant(resolved, sysTmp)) {
			throw new Error(`Refusing to run: --out (${resolved}) lies inside system temp ${sysTmp}.`);
		}
	}
	const gitRoot = resolveGitWorktreeRoot(repoRoot) ?? tryRealpath(repoRoot);
	if (isSameOrDescendant(resolved, gitRoot)) {
		throw new Error(
			`Refusing to run: --out (${resolved}) lies inside the git worktree (${gitRoot}). Choose an output path under $TMPDIR.`,
		);
	}
	mkdirSync(resolved, { recursive: true, mode: 0o700 });
	return resolved;
}

/** Returns true when a route looks like a local / model-router / llama-swap / litellm / llamacpp connection. */
export function isLocalOrSwappableRoute(route: string): boolean {
	const lower = route.toLowerCase();
	const conn = lower.split("/")[0] ?? lower;
	return (
		conn.includes("llama") ||
		conn.includes("local") ||
		conn.includes("vllm") ||
		conn.includes("sglang") ||
		conn.includes("ollama") ||
		conn.includes("lmstudio") ||
		conn.includes("litellm") ||
		conn.includes("modelrouter") ||
		conn.includes("model-router") ||
		conn.includes("swap")
	);
}

/** Returns true when a route is subscription/seat-billed or unpriced in USD (e.g. copilot-sdk). */
export function isUnpricedOrSeatRoute(route: string): boolean {
	const conn = (route.split("/")[0] ?? route).toLowerCase();
	return conn.includes("copilot") || conn.includes("antigravity") || conn.includes("claude-code");
}

/** Cumulative spend tracker enforcing `--spend-cap-usd` across all live runs. */
export class SpendTracker {
	readonly capUsd: number;
	private spentUsd = 0;
	private readonly unpricedWarned = new Set<string>();

	constructor(capUsd: number) {
		this.capUsd = Math.max(0, capUsd);
	}

	remainingUsd(): number {
		return Math.max(0, Math.round((this.capUsd - this.spentUsd) * 10_000) / 10_000);
	}

	totalSpentUsd(): number {
		return Math.round(this.spentUsd * 10_000) / 10_000;
	}

	isExceeded(): boolean {
		return this.capUsd > 0 && this.spentUsd >= this.capUsd;
	}

	record(route: string, settledUsd: number, incomplete: boolean): void {
		if (Number.isFinite(settledUsd) && settledUsd > 0) {
			this.spentUsd += settledUsd;
		}
		if (incomplete || isUnpricedOrSeatRoute(route)) {
			this.unpricedWarned.add(route);
		}
	}

	unpricedRoutes(): string[] {
		return [...this.unpricedWarned].sort();
	}
}

export interface BenchHomeOptions {
	tmpRoot: string;
	runId: string;
	mode: BenchMode;
	seedHome?: string;
	/** User-level settings object merged into `$PANCODE_CONFIG_DIR/settings.yaml`. */
	settingsOverlay: Record<string, unknown>;
	/** Remaining dollar budget written to `safety.limits.sessionCostUsd` in user settings. */
	sessionCostUsd?: number;
	keepScratch: boolean;
}

export interface BenchHome {
	rootDir: string;
	homeDir: string;
	pancodeHome: string;
	configDir: string;
	dataDir: string;
	stateDir: string;
	cacheDir: string;
	env: NodeJS.ProcessEnv;
	cleanup: () => void;
}

const VALID_BUILTIN_RUNTIME_IDS: ReadonlySet<string> = new Set(
	BUILTIN_RUNTIMES.flatMap((runtime) => [runtime.id, ...(runtime.aliases ?? [])]),
);

function collectReferencedConnectionIds(routes: unknown): Set<string> {
	const ids = new Set<string>();
	const visit = (node: unknown): void => {
		if (typeof node === "string") {
			const trimmed = node.trim();
			if (trimmed.length === 0 || trimmed === "main" || trimmed.startsWith("acp:")) return;
			const slashIdx = trimmed.indexOf("/");
			const conn = (slashIdx >= 0 ? trimmed.slice(0, slashIdx) : (trimmed.split(":")[0] ?? "")).trim();
			if (conn.length > 0 && conn !== "main" && !conn.startsWith("acp:")) {
				ids.add(conn);
			}
			return;
		}
		if (Array.isArray(node)) {
			for (const item of node) visit(item);
			return;
		}
		if (node && typeof node === "object") {
			for (const value of Object.values(node as Record<string, unknown>)) {
				visit(value);
			}
		}
	};
	visit(routes);
	return ids;
}

/**
 * Sanitize a copied user `settings.yaml` before merging benchmark overlays into an isolated scratch home:
 * - Strip `safety.scratchRoots` so the scratch `HOME` under `TMPDIR` is never a descendant of a user scratch root.
 * - Strip `routes` and `routeSets` so only the benchmark's own route overlay applies.
 * - Filter `connections` to drop retired/unregistered runtimes (such as `typesafe-jev`), keeping any connection
 *   whose `id` is referenced by the benchmark routes or whose `runtime` is a registered builtin runtime.
 */
export function sanitizeSeedSettings(
	baseSettings: Record<string, unknown>,
	settingsOverlay: Record<string, unknown>,
): Record<string, unknown> {
	const sanitized: Record<string, unknown> = { ...baseSettings };
	if (sanitized.safety && typeof sanitized.safety === "object" && !Array.isArray(sanitized.safety)) {
		const safety = { ...(sanitized.safety as Record<string, unknown>) };
		delete safety.scratchRoots;
		sanitized.safety = safety;
	}
	delete sanitized.routes;
	delete sanitized.routeSets;
	if (Array.isArray(sanitized.connections)) {
		const referencedConnectionIds = collectReferencedConnectionIds(settingsOverlay.routes);
		sanitized.connections = sanitized.connections.filter((entry) => {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
			const record = entry as Record<string, unknown>;
			const id = typeof record.id === "string" ? record.id : "";
			const runtime = typeof record.runtime === "string" ? record.runtime : "";
			if (id.length > 0 && referencedConnectionIds.has(id)) return true;
			return runtime.length > 0 && VALID_BUILTIN_RUNTIME_IDS.has(runtime);
		});
	}
	return sanitized;
}

function deepMerge(base: Record<string, unknown>, overlay: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(overlay)) {
		const existing = out[key];
		if (
			value !== null &&
			typeof value === "object" &&
			!Array.isArray(value) &&
			existing !== null &&
			typeof existing === "object" &&
			!Array.isArray(existing)
		) {
			out[key] = deepMerge(existing as Record<string, unknown>, value as Record<string, unknown>);
		} else {
			out[key] = value;
		}
	}
	return out;
}

/**
 * Create a completely isolated scratch PanCode home under `tmpRoot`.
 * Writes `telemetry.mode: "research"` strictly into user `$PANCODE_CONFIG_DIR/settings.yaml`.
 */
export function createBenchHome(options: BenchHomeOptions): BenchHome {
	const safeId = options.runId.replace(/[^a-zA-Z0-9_-]/gu, "_").slice(0, 64);
	const rootDir = mkdtempSync(join(options.tmpRoot, `pcb-${safeId}-`));
	const homeDir = join(rootDir, "user-home");
	const pancodeHome = join(rootDir, "pancode-home");
	const configDir = join(pancodeHome, "config");
	const dataDir = join(pancodeHome, "data");
	const stateDir = join(pancodeHome, "state");
	const cacheDir = join(pancodeHome, "cache");
	const xdgConfig = join(rootDir, "xdg", "config");
	const xdgData = join(rootDir, "xdg", "data");
	const xdgState = join(rootDir, "xdg", "state");
	const xdgCache = join(rootDir, "xdg", "cache");
	const slotDir = join(rootDir, "verification-slots");

	for (const dir of [
		homeDir,
		pancodeHome,
		configDir,
		dataDir,
		stateDir,
		cacheDir,
		xdgConfig,
		xdgData,
		xdgState,
		xdgCache,
		slotDir,
	]) {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	}

	let baseSettings: Record<string, unknown> = {};
	if (options.mode === "live" && options.seedHome) {
		const seedConfig = existsSync(join(options.seedHome, "config")) ? join(options.seedHome, "config") : options.seedHome;
		if (existsSync(seedConfig)) {
			cpSync(seedConfig, configDir, { recursive: true, force: true });
		}
		const existingSettingsPath = join(configDir, "settings.yaml");
		if (existsSync(existingSettingsPath)) {
			try {
				const parsed = parseYaml(readFileSync(existingSettingsPath, "utf8")) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					baseSettings = sanitizeSeedSettings(parsed as Record<string, unknown>, options.settingsOverlay);
				}
			} catch {
				baseSettings = {};
			}
		}
	}

	const mandatoryOverlay: Record<string, unknown> = {
		version: 2,
		telemetry: {
			mode: "research",
		},
		integrations: {
			hub: {
				index: "",
			},
		},
		safety: {
			...(options.sessionCostUsd !== undefined ? { limits: { sessionCostUsd: options.sessionCostUsd } } : {}),
		},
	};

	const merged = deepMerge(deepMerge(baseSettings, options.settingsOverlay), mandatoryOverlay);
	// Ensure worker dispatch (`routes.agents`) and side roles (`routes.side`) inherit `routes.main`
	// when not explicitly configured, so subagents and side traffic resolve a target cleanly.
	if (merged.routes && typeof merged.routes === "object" && !Array.isArray(merged.routes)) {
		const routesObj = merged.routes as Record<string, unknown>;
		if (routesObj.main !== undefined) {
			if (routesObj.agents === undefined) routesObj.agents = routesObj.main;
			if (routesObj.side === undefined) routesObj.side = routesObj.main;
		}
	}
	if (options.mode === "fixture") {
		const validation = validateSettings(merged);
		const errors = validation.issues.filter((issue) => issue.notice !== true);
		if (errors.length > 0) {
			const detail = errors.map((e) => `${e.path}: ${e.message}`).join("; ");
			throw new Error(`Generated fixture settings.yaml failed schema validation: ${detail}`);
		}
	}
	const settingsPath = join(configDir, "settings.yaml");
	writeFileSync(settingsPath, stringifyYaml(merged), { encoding: "utf8", mode: 0o600 });

	const env: NodeJS.ProcessEnv = { ...process.env };
	// Strip inherited PanCode control/ceiling variables so child sessions obey only the benchmark settings.
	delete env[AUTONOMY_CEILING_ENV];
	delete env[YOLO_CONFINEMENT_PIN_ENV];
	delete env[EXTENSION_RUN_DEPTH_ENV];
	delete env.PANCODE_BOARD_FACTS;
	delete env.PANCODE_INTERACTIVE;

	if (options.mode === "fixture") {
		for (const key of SCRUBBED_PROVIDER_ENV_KEYS) {
			delete env[key];
		}
		env[BENCH_MOCK_API_KEY_ENV] = BENCH_MOCK_API_KEY_VALUE;
	}

	env.HOME = homeDir;
	env.XDG_CONFIG_HOME = xdgConfig;
	env.XDG_DATA_HOME = xdgData;
	env.XDG_STATE_HOME = xdgState;
	env.XDG_CACHE_HOME = xdgCache;
	env.PANCODE_HOME = pancodeHome;
	env.PANCODE_CONFIG_DIR = configDir;
	env.PANCODE_DATA_DIR = dataDir;
	env.PANCODE_STATE_DIR = stateDir;
	env.PANCODE_CACHE_DIR = cacheDir;
	env.PANCODE_VERIFICATION_SLOT_DIR = slotDir;
	env.PANCODE_PROGRAMS_DIR = "";
	env.PANCODE_INTEROP_HOME = "none";
	env.PANCODE_REQUIRE_HOME_PREFIX = "1";
	env.GIT_CONFIG_GLOBAL = "/dev/null";
	env.GIT_CONFIG_NOSYSTEM = "1";
	env.TMPDIR = options.tmpRoot;

	return {
		rootDir,
		homeDir,
		pancodeHome,
		configDir,
		dataDir,
		stateDir,
		cacheDir,
		env,
		cleanup: () => {
			if (!options.keepScratch) {
				rmSync(rootDir, { recursive: true, force: true });
			}
		},
	};
}
