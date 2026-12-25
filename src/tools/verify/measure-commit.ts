// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Measure a committed tree in a clean, detached, sandboxed worktree with the check's own files and baseline tooling
 * held to the baseline commit (item 227, "Score on base tooling"). Shared by compete score selection, batch
 * settlement select, and mid-run submit so measurements never read the operator's live checkout, uncommitted worktree
 * byproducts, or candidate-modified test/config tooling.
 *
 * Honest limits:
 * - A root helper or a stdlib-shadowing module (e.g. a root `json.py` under `python -m`) cannot be told apart from
 *   solution code by a path predicate; compete's `write_roots` rule-out (`dispatch-compete.ts:706-711`) is the real
 *   guard whenever write roots are declared.
 * - Build/dependency manifests (`setup.py`, `Cargo.toml`, `go.mod`) are intentionally left as solution because
 *   legitimate commits may update dependencies or package metadata (pure task runners like `Makefile`, `Rakefile`, and
 *   `justfile` are restored).
 * - `spec/` is treated as a test directory only at the repo root or a baseline package root (`package.json`,
 *   `pyproject.toml`, or `setup.cfg`); `spec/` nested under source directories (e.g. `src/spec/parser.ts`) stays
 *   solution.
 * - `*.setup.*` is treated as tooling at the repo root, baseline package roots, and test directories, while named-tool
 *   `^(vitest|jest|mocha|playwright|cypress|karma|test|tests)\.setup\.*` is tooling at any depth, so product files
 *   like `src/server.setup.ts` stay solution.
 * - Python `test*.py` matches unittest's default discovery pattern, trading off restoring non-test helpers named
 *   `test*.py` (e.g. `src/testing.py`, `src/test_utils.py`).
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import type { PancodeSettings } from "../../core/config.js";
import { sha256Hex } from "../../core/hash.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { relativePathEscapes } from "../../core/path-containment.js";
import { processAlive } from "../../core/process-identity.js";
import { hostVerificationSandbox } from "../../core/sandbox/host-verification-sandbox.js";
import type { MainSandboxPolicy } from "../../core/sandbox/main-session.js";
import { TEST_FILE_NAME } from "../../core/test-paths.js";
import type { ResolvedVerificationCheck } from "../../domains/dispatch/contract.js";
import { runHostVerification } from "../../domains/dispatch/host-verification.js";
import type { RunHostVerification } from "../../domains/dispatch/types.js";
import { candidateVerification } from "../compete-worktrees.js";
import { toPosixPath } from "../path-utils.js";
import { shareWorktreeDependencies } from "../task-worktree-dependencies.js";
import { protectedPathsChangedBetween } from "../worktree-branch-diff.js";
import { git, gitAsync, isCanonicalWorktreePathInside } from "../worktree-git.js";
import { diskWorktreeParent } from "../worktree-root.js";
import { type DeclaredCheck, pathsNamedByCheck, resolveProjectVerifierExecutionCwd } from "./catalog.js";
import { type MeasureDeclaredCheckOutcome, measureDeclaredCheck, validateMeasureMetric } from "./measure.js";

/** Matched against a lowercased segment; an `i` flag would add Unicode case folding (`ſ` matching `s`). */
const SCORER_TOOLING_DIR_RE =
	/^(?:tests?|__tests__|specs|fixtures|testdata|__fixtures__|__mocks__|__snapshots__|e2e|cypress)$/u;

/** Non-dotfile tooling/config filenames restored from baseline (all dot-prefixed segments match separately). */
const SCORER_CONFIG_PATTERNS: ReadonlyArray<RegExp> = [
	/^(?:vite|vitest|jest|webpack|rollup|babel|eslint|prettier|postcss|tailwind|playwright|cypress|karma|svelte|astro|next|nuxt|tsup|esbuild)\.config\.[^/]+$/u,
	/^(?:vitest|jest|mocha|playwright|cypress|karma|test|tests)\.setup\.[^/]+$/u,
	/^(?:vitest\.workspace|setupTests|karma\.conf)\.[^/]+$/u,
	/^(?:package\.json|tsconfig(?:\.[^/]+)?\.json|biome\.jsonc?|bunfig\.toml|mocha\.opts|pytest\.(?:ini|toml)|conftest\.py|noxfile\.py|setup\.cfg|tox\.ini|pyproject\.toml)$/u,
	/^(?:(?:GNUm|m|M)akefile|[Jj]ustfile|test[^/]*\.py)$|\.(?:snap|pth)$/u,
	/^rakefile(?:\.rb)?$/iu,
];

/** Above Node's 1 MiB execFile default so a large `--name-only` diff does not ENOBUFS and fail closed on an honest candidate. */
const OVERLAY_DIFF_MAX_BYTES = 256 * 1024 * 1024;

/**
 * True when `rel` is test code, inside a test/fixture directory, under/named with a dot segment or `node_modules` (a
 * nested one shadows the installed packages, whether a directory or a link), or a standard build/test config.
 */
async function isScorerToolingPath(rel: string, isPackageRoot: (dir: string) => Promise<boolean>): Promise<boolean> {
	if (TEST_FILE_NAME.test(rel)) return true;
	const segments = rel.split("/");
	if (segments.some((seg) => seg.startsWith(".") && seg !== "." && seg !== "..")) return true;
	if (segments.some((seg) => seg.toLowerCase() === "node_modules")) return true;
	const base = posix.basename(rel);
	for (let i = 0; i < segments.length - 1; i += 1) {
		const seg = (segments[i] ?? "").toLowerCase();
		if (SCORER_TOOLING_DIR_RE.test(seg) || (seg === "rakelib" && base.endsWith(".rake"))) return true;
		if (seg === "spec" && (i === 0 || (await isPackageRoot(segments.slice(0, i).join("/"))))) return true;
	}
	if (SCORER_CONFIG_PATTERNS.some((pattern) => pattern.test(base))) return true;
	return (
		/^[^/]+\.setup\.[^/]+$/u.test(base) &&
		(segments.length === 1 || (await isPackageRoot(segments.slice(0, -1).join("/"))))
	);
}

async function toolingOverlayForCommit(
	canonicalRoot: string,
	baseline: string,
	commit: string,
): Promise<{ ok: true; paths: string[] } | { ok: false; reason: string }> {
	try {
		const out = await gitAsync(canonicalRoot, ["diff", "--name-only", "--no-renames", "-z", baseline, commit], {
			maxBuffer: OVERLAY_DIFF_MAX_BYTES,
		});
		const pkgRootCache = new Map<string, boolean>();
		const isPackageRoot = async (dir: string): Promise<boolean> => {
			const cached = pkgRootCache.get(dir);
			if (cached !== undefined) return cached;
			const found = await gitAsync(canonicalRoot, [
				"--literal-pathspecs",
				"ls-tree",
				"--name-only",
				"-z",
				baseline,
				"--",
				`${dir}/package.json`,
				`${dir}/pyproject.toml`,
				`${dir}/setup.cfg`,
			]);
			const result = found.length > 0;
			pkgRootCache.set(dir, result);
			return result;
		};
		const paths: string[] = [];
		for (const rel of out.split("\0"))
			if (rel.length > 0 && (await isScorerToolingPath(rel, isPackageRoot))) paths.push(rel);
		return { ok: true, paths };
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return { ok: false, reason: `could not inspect candidate diff: ${detail}` };
	}
}

export function pathsPresentInCommit(
	root: string,
	ref: string,
	candidates: ReadonlyArray<string>,
): { ok: true; paths: Set<string> } | { ok: false; reason: string } {
	if (candidates.length === 0) return { ok: true, paths: new Set() };
	try {
		const out = git(root, ["--literal-pathspecs", "ls-tree", "-r", "-t", "--name-only", "-z", ref, "--", ...candidates]);
		return { ok: true, paths: new Set(out.split("\0").filter((entry) => entry.length > 0)) };
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return { ok: false, reason: `could not inspect check paths in ${ref.slice(0, 12)}: ${detail}` };
	}
}

/** The fields of a check that name repository paths. */
type CheckPaths = Parameters<typeof pathsNamedByCheck>[0];

/**
 * Every repository path named by `check` (argv entries, numeric reference/inputs, perf baseline, reproduce pins,
 * browser steps) that exists in either `baseline` or `commit`. `check.cwd` is checked for existence in `commit`
 * rather than protected, so legitimate edits inside a package directory are measured, not ruled out.
 */
function resolveCheckOwnPaths(
	canonicalRoot: string,
	check: CheckPaths,
	baseline: string,
	commit: string,
): { ok: true; allAbsPaths: string[]; baselinePaths: string[] } | { ok: false; reason: string } {
	const execCwd = resolveProjectVerifierExecutionCwd(check.cwd, canonicalRoot);
	if (execCwd instanceof Error) return { ok: false, reason: execCwd.message };
	const relCwd = toPosixPath(relative(canonicalRoot, execCwd));
	const candidates = pathsNamedByCheck(check, canonicalRoot);
	const cwdCheck = relCwd.length > 0 && relCwd !== "." ? [relCwd] : [];
	const inBaseline = pathsPresentInCommit(canonicalRoot, baseline, candidates);
	if (!inBaseline.ok) return inBaseline;
	const inCommit = pathsPresentInCommit(canonicalRoot, commit, [...candidates, ...cwdCheck]);
	if (!inCommit.ok) return inCommit;
	if (cwdCheck.length > 0 && !inCommit.paths.has(relCwd)) {
		return { ok: false, reason: `check cwd '${relCwd}' does not exist in commit` };
	}
	const present = candidates.filter((rel) => inBaseline.paths.has(rel) || inCommit.paths.has(rel));
	return {
		ok: true,
		allAbsPaths: present.map((rel) => resolve(canonicalRoot, rel)),
		baselinePaths: present.filter((rel) => inBaseline.paths.has(rel)),
	};
}

/** Remap absolute repository paths in `command` into `checkoutPath`, leaving installed dependency dirs intact. */
function remapCheckCommand(
	canonicalRoot: string,
	checkoutPath: string,
	command: ReadonlyArray<string>,
): string[] | undefined {
	let changed = false;
	const move = (value: string): string => {
		const rel = relative(canonicalRoot, resolve(value));
		if (rel.length === 0 || relativePathEscapes(rel)) return value;
		const segments = toPosixPath(rel).split("/");
		if (segments.includes("node_modules") || segments.includes(".venv")) return value;
		changed = true;
		return resolve(checkoutPath, rel);
	};
	const remapped = command.map((arg) => {
		if (isAbsolute(arg)) return move(arg);
		const eq = arg.indexOf("=");
		const value = eq >= 0 ? arg.slice(eq + 1) : "";
		return isAbsolute(value) ? `${arg.slice(0, eq + 1)}${move(value)}` : arg;
	});
	return changed ? remapped : undefined;
}

async function removeCleanCheckout(canonicalRoot: string, checkoutPath: string): Promise<void> {
	try {
		await gitAsync(canonicalRoot, ["worktree", "remove", "--force", checkoutPath]);
	} catch {
		// Fall back to direct removal then retry targeted deregistration on the now-missing path; never run a global prune.
		await rm(checkoutPath, { recursive: true, force: true });
		await gitAsync(canonicalRoot, ["worktree", "remove", "--force", checkoutPath]).catch(() => undefined);
	}
}

const HOST_TAG = sha256Hex(hostname()).slice(0, 8);
const STALE_MEASURE_RE = new RegExp(`^measure-h${HOST_TAG}-p(\\d+)-`, "u");

function isStaleMeasureName(name: string): boolean {
	const owner = STALE_MEASURE_RE.exec(name)?.[1];
	if (owner === undefined) return false;
	const ownerPid = Number.parseInt(owner, 10);
	return ownerPid !== process.pid && !processAlive(ownerPid);
}

/** Remove stale `measure-*` scratch checkouts and prunable registrations left behind by dead processes on this host. */
export async function sweepStaleMeasureCheckouts(root: string): Promise<void> {
	const canonicalRoot = realpathSync(root);
	const parent = diskWorktreeParent(canonicalRoot);
	let entries: string[];
	try {
		entries = readdirSync(parent);
	} catch {
		return;
	}
	for (const name of entries) {
		if (!isStaleMeasureName(name)) continue;
		const target = join(parent, name);
		if (isCanonicalWorktreePathInside(parent, target)) await removeCleanCheckout(canonicalRoot, target);
	}
	try {
		const canonicalParent = realpathSync(parent);
		const porcelain = await gitAsync(canonicalRoot, ["worktree", "list", "--porcelain"]);
		for (const stanza of porcelain.split(/\r?\n\r?\n/u)) {
			const lines = stanza.split(/\r?\n/u);
			const pathLine = lines.find((line) => line.startsWith("worktree "));
			if (pathLine === undefined || !lines.some((line) => line === "prunable" || line.startsWith("prunable "))) continue;
			const worktreePath = pathLine.slice("worktree ".length);
			if (!isStaleMeasureName(basename(worktreePath))) continue;
			try {
				if (realpathSync(dirname(worktreePath)) !== canonicalParent) continue;
				await gitAsync(canonicalRoot, ["worktree", "remove", "--force", worktreePath]);
			} catch {
				// Best-effort deregistration of one stale scratch worktree; never run a global prune.
			}
		}
	} catch {
		// Best-effort sweep of prunable scratch worktree registrations; the new checkout still proceeds.
	}
}

/**
 * Check out `commit`, its tooling paths as in the baseline, detached into a scratch worktree under
 * `diskWorktreeParent`, share project dependencies, build `hostVerificationSandbox(settings, ...)`,
 * run `fn`, and always remove the checkout afterward.
 */
export async function withCleanCommitCheckout<T>(
	options: {
		root: string;
		commit: string;
		settings: Readonly<Pick<PancodeSettings, "safety" | "connections">>;
		baseline?: string;
		/** Paths that take their state in `baseline`: its content, or gone when it has none. */
		baselinePaths?: ReadonlyArray<string>;
	},
	fn: (checkout: { path: string; shellSandbox?: MainSandboxPolicy; env?: Record<string, string> }) => Promise<T>,
): Promise<T> {
	const canonicalRoot = realpathSync(options.root);
	const parent = diskWorktreeParent(canonicalRoot);
	makeDirectorySync(parent, 0o700);
	await sweepStaleMeasureCheckouts(canonicalRoot);
	const checkoutPath = join(
		parent,
		`measure-h${HOST_TAG}-p${process.pid}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`,
	);
	// Not yet created, so this compares realpath(parent) with the lexical path: a symlinked parent refuses here.
	if (!isCanonicalWorktreePathInside(parent, checkoutPath)) {
		throw new Error("measurement checkout path escapes worktree root");
	}
	try {
		// The index takes the baseline's tooling before any file is written: a `.gitattributes` of the commit would
		// otherwise decide how git writes the very files it is measured on, such as a data file left as its LFS pointer.
		await gitAsync(canonicalRoot, ["worktree", "add", "--no-checkout", "--detach", checkoutPath, options.commit]);
		await gitAsync(checkoutPath, ["read-tree", options.commit]);
		const fromBaseline = [...new Set(options.baselinePaths ?? [])];
		if (options.baseline !== undefined && fromBaseline.length > 0) {
			const pathspecPath = `${checkoutPath}.pathspec`;
			try {
				await writeFile(pathspecPath, `${fromBaseline.join("\0")}\0`, { encoding: "utf8", mode: 0o600 });
				await gitAsync(checkoutPath, [
					"--literal-pathspecs",
					"reset",
					"--quiet",
					`--pathspec-from-file=${pathspecPath}`,
					"--pathspec-file-nul",
					options.baseline,
				]);
			} finally {
				await rm(pathspecPath, { force: true });
			}
		}
		await gitAsync(checkoutPath, ["checkout-index", "--all", "--index"]);
		const sharedDeps = await shareWorktreeDependencies({ root: canonicalRoot, path: checkoutPath });
		const baseSandbox = hostVerificationSandbox(options.settings, { path: checkoutPath, root: canonicalRoot });
		const shellSandbox: MainSandboxPolicy | undefined =
			baseSandbox === undefined || sharedDeps.readOnlyRoots.length === 0
				? baseSandbox
				: {
						...baseSandbox,
						readOnlyPaths: [...new Set([...baseSandbox.readOnlyPaths, ...sharedDeps.readOnlyRoots])],
						extraReadableRoots: [...new Set([...(baseSandbox.extraReadableRoots ?? []), ...sharedDeps.readOnlyRoots])],
						// The checkout lies inside the project, which is read-only from here on.
						lateWritableRoots: [...(baseSandbox.lateWritableRoots ?? []), checkoutPath],
					};
		const env = sharedDeps.sharedVenv ? { UV_OFFLINE: "1", UV_NO_SYNC: "1" } : undefined;
		return await fn({
			path: checkoutPath,
			...(shellSandbox !== undefined ? { shellSandbox } : {}),
			...(env !== undefined ? { env } : {}),
		});
	} finally {
		await removeCleanCheckout(canonicalRoot, checkoutPath);
	}
}

/**
 * The paths a clean checkout of `commit` takes from `baseline` before `checks` run in it: the checks' own files and any
 * test or configuration file the commit changed. Refuses a commit that changes a file a check names.
 */
async function checkOverlay(
	canonicalRoot: string,
	checks: ReadonlyArray<CheckPaths>,
	baseline: string,
	commit: string,
): Promise<{ ok: true; paths: string[] } | { ok: false; reason: string }> {
	const named: string[] = [];
	for (const check of checks) {
		const ownPaths = resolveCheckOwnPaths(canonicalRoot, check, baseline, commit);
		if (!ownPaths.ok) return ownPaths;
		const touched = protectedPathsChangedBetween(canonicalRoot, baseline, commit, ownPaths.allAbsPaths);
		if (touched.length > 0) {
			const names = touched.map((path) => toPosixPath(relative(canonicalRoot, path)));
			return { ok: false, reason: `commit modifies check path(s): ${names.join(", ")}` };
		}
		named.push(...ownPaths.baselinePaths);
	}
	const overlay = await toolingOverlayForCommit(canonicalRoot, baseline, commit);
	return overlay.ok ? { ok: true, paths: [...named, ...overlay.paths] } : overlay;
}

/** Where the package managers and Go keep their caches under the operator's cache home. */
const SHARED_TOOL_CACHES = {
	UV_CACHE_DIR: "uv",
	PIP_CACHE_DIR: "pip",
	COREPACK_HOME: "node/corepack",
	PLAYWRIGHT_BROWSERS_PATH: "ms-playwright",
	GOCACHE: "go-build",
};

/** The environment that gives a command `own` as its temp folder and cache home, and leaves tool caches where they are. */
function ownScratchEnv(own: string): Record<string, string> {
	const shared = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
	const caches = Object.entries(SHARED_TOOL_CACHES)
		.map(([name, dir]): [string, string] => [name, join(shared, dir)])
		.filter(([, dir]) => existsSync(dir));
	return { ...Object.fromEntries(caches), TMPDIR: own, TMP: own, TEMP: own, XDG_CACHE_HOME: join(own, "cache") };
}

/**
 * Measure `commit` in a clean, detached scratch checkout under `hostVerificationSandbox(settings, ...)`,
 * ruling out any commit whose diff from `baseline` modifies the check's own named files and restoring any
 * candidate-changed test/config/dotfile tooling paths from `baseline` (or deleting candidate-added ones). It gets a
 * temp folder and cache home of its own, so what one measurement cached never makes the next one faster.
 */
export async function measureCommitInCleanCheckout(options: {
	root: string;
	commit: string;
	check: DeclaredCheck;
	metric: string;
	baseline: string;
	settings: Readonly<Pick<PancodeSettings, "safety" | "connections">>;
	signal?: AbortSignal;
}): Promise<MeasureDeclaredCheckOutcome> {
	const { root, commit, check, metric, baseline, settings, signal } = options;
	const metricError = validateMeasureMetric(metric);
	if (metricError !== null) return { ok: false, ran: false, reason: metricError };
	if (signal?.aborted) return { ok: false, ran: false, reason: "aborted" };
	const canonicalRoot = realpathSync(root);
	const overlay = await checkOverlay(canonicalRoot, [check], baseline, commit);
	if (!overlay.ok) return { ok: false, ran: false, reason: overlay.reason };
	const own = realpathSync(mkdtempSync(join(tmpdir(), "pancode-measure-")));
	mkdirSync(join(own, "cache"));
	try {
		return await withCleanCommitCheckout(
			{ root: canonicalRoot, commit, settings, baseline, baselinePaths: overlay.paths },
			async ({ path, shellSandbox, env }) => {
				const execCommand = remapCheckCommand(canonicalRoot, path, check.command);
				return await measureDeclaredCheck({
					cwd: path,
					check,
					...(execCommand !== undefined ? { execCommand } : {}),
					metric,
					commit,
					...(signal !== undefined ? { signal } : {}),
					...(shellSandbox !== undefined ? { shellSandbox: { ...shellSandbox, ownScratch: own } } : {}),
					env: { ...ownScratchEnv(own), ...env },
				});
			},
		);
	} finally {
		// A directory the check left read-only cannot be removed, which must not cost the measurement.
		await rm(own, { recursive: true, force: true }).catch(() => undefined);
	}
}

type CommitMeasurement = { ok: true; values: number[]; receipt: string } | { ok: false; reason: string };

/**
 * Measure every commit once per trial, in turn, each time in a fresh checkout: load that drifts during the comparison
 * falls on all of them, and nothing one trial wrote speeds up the next. The first commit rotates, so none always runs
 * first. A commit that fails a trial is out. Without the first one listed, the base, there is no comparison: a trial it
 * fails is run once more, and a second failure ends them all. With `retryAll`, for commits that were all measured before,
 * every one has that second try.
 */
export async function measureCommitsInTurn(
	options: Omit<Parameters<typeof measureCommitInCleanCheckout>[0], "commit"> & {
		commits: ReadonlyArray<string>;
		trials: number;
		retryAll?: boolean;
	},
): Promise<CommitMeasurement[]> {
	const { commits, trials, retryAll = false, ...measure } = options;
	const taken = commits.map(() => ({
		values: [] as number[],
		receipts: [] as string[],
		failure: null as string | null,
	}));
	const measureOnce = (commit: string): Promise<MeasureDeclaredCheckOutcome> =>
		measureCommitInCleanCheckout({ ...measure, commit }).catch((error: unknown) => ({
			ok: false,
			ran: false,
			reason: error instanceof Error ? error.message : String(error),
		}));
	for (let trial = 0; trial < trials; trial += 1) {
		for (let turn = 0; turn < commits.length; turn += 1) {
			const position = (trial + turn) % commits.length;
			const measured = taken[position];
			if (measured === undefined || measured.failure !== null) continue;
			const commit = commits[position] as string;
			const first = await measureOnce(commit);
			const outcome = first.ok || (commit !== commits[0] && !retryAll) ? first : await measureOnce(commit);
			if (outcome.ok) {
				measured.values.push(outcome.value);
				measured.receipts.push(outcome.receipt);
			} else if (position === 0) return commits.map(() => ({ ok: false, reason: outcome.reason }));
			else measured.failure = outcome.reason;
		}
	}
	return taken.map(({ values, receipts, failure }) =>
		failure !== null ? { ok: false, reason: failure } : { ok: true, values, receipt: sha256Hex(receipts.join("\n")) },
	);
}

/**
 * Judge `commit` by `checks`, sealed in the checkout at `root`, in a clean checkout holding the check, test and
 * configuration files of `baseline`: what is judged is the commit, never the tree its author worked in.
 */
export async function verifyCommitInCleanCheckout(options: {
	root: string;
	commit: string;
	baseline: string;
	checks: ReadonlyArray<ResolvedVerificationCheck>;
	settings: Readonly<Pick<PancodeSettings, "safety" | "connections">>;
	runId: string;
	signal?: AbortSignal;
}): Promise<RunHostVerification | undefined> {
	const { commit, baseline, checks, settings, runId, signal } = options;
	const root = realpathSync(options.root);
	const overlay = await checkOverlay(
		root,
		checks.map((check) => ({
			command: [...check.argv],
			cwd: toPosixPath(relative(root, check.cwd)) || ".",
			...(check.numeric !== undefined ? { numeric: check.numeric } : {}),
			...(check.perf?.baseline !== undefined ? { perf: { baseline: check.perf.baseline } } : {}),
			...(check.reproduce !== undefined ? { reproduce: check.reproduce.spec } : {}),
		})),
		baseline,
		commit,
	);
	if (!overlay.ok) return { status: "rejected", reason: overlay.reason, checks: [] };
	return await withCleanCommitCheckout(
		{ root, commit, settings, baseline, baselinePaths: overlay.paths },
		async (checkout) => {
			const moved = candidateVerification(root, { path: checkout.path }, checks);
			return await runHostVerification({
				runId,
				request: { ...moved, candidateWorktree: { root, path: checkout.path, base: baseline } },
				workerSuccessful: true,
				...(signal !== undefined ? { signal } : {}),
				...(checkout.shellSandbox !== undefined ? { shellSandbox: checkout.shellSandbox } : {}),
				...(checkout.env !== undefined ? { env: { ...process.env, ...checkout.env } } : {}),
			});
		},
	);
}
