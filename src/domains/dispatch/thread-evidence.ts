// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Read-only evidence for one goal's explicit links, on demand and off the render path. Nothing here discovers or
 * creates a link, writes a ref, fetches, or writes to a forge. Missing Git, gh, auth, network, refs or records answer
 * `unknown`, never success. It lives in dispatch because a linked plan's owner, liveness and seal are dispatch's
 * records. Callers load it with a dynamic import, so headless, ACP, CLI and worker runs that never open goal
 * navigation never evaluate it.
 */
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { gitVia } from "../../core/internal-git-run.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { resolveProgramBinary } from "../../lib/programs/index.js";
import { ghEnvironment } from "../report/index.js";
import type { Evidence, SessionMeta, Thread, ThreadLinks } from "../session/index.js";
import { liveFleetRoot, readFleetRootRecord } from "./fleet-root-record.js";
import { inspectFleetRootSeal } from "./fleet-root-seal.js";

const GIT_TIMEOUT_MS = 5_000;
const FORGE_TIMEOUT_MS = 10_000;

type Git = Evidence["git"];
type Plan = Evidence["plan"];
interface Finding<T> {
	value: T;
	reason: string | null;
}

export interface EvidenceCommandResult {
	exitCode: number | null;
	stdout: string;
	stderr?: string;
	timedOut?: boolean;
}

/** One subprocess, no shell. Injected so tests never reach a real forge. */
export type EvidenceCommandRunner = (
	file: string,
	args: ReadonlyArray<string>,
	options: { timeoutMs: number; env?: Record<string, string>; signal: AbortSignal },
) => Promise<EvidenceCommandResult>;

export interface ThreadEvidenceDeps {
	/** Runs `gh`; git always runs through the internal git path. */
	run?: EvidenceCommandRunner;
	findGh?: () => string | null;
	env?: NodeJS.ProcessEnv;
}

const runVector: EvidenceCommandRunner = async (file, args, options) =>
	runCommandVector(file, args, { ...options, killGraceMs: 500 });

function findGh(): string | null {
	try {
		return resolveProgramBinary("gh").binaryPath;
	} catch {
		// An unresolvable gh is the same as none.
		return null;
	}
}

const unknown = <T>(value: T, reason: string): Finding<T> => ({ value, reason });

/** `links.plan`: the root must belong to a current member, and only a verified, fully successful seal passes. */
function planEvidence(plan: NonNullable<ThreadLinks["plan"]>, memberIds: ReadonlySet<string>): Finding<Plan> {
	const label = `plan ${plan.rootId}`;
	if (!memberIds.has(plan.sessionId)) return unknown("unknown", `${label}: its session is not in this goal`);
	try {
		const record = readFleetRootRecord(plan.rootId);
		if (record === null) return unknown("unknown", `${label}: no root record`);
		if (record.session !== plan.sessionId) return unknown("unknown", `${label}: owned by another session`);
		if (liveFleetRoot(plan.rootId) !== null) return { value: "running", reason: `${label} running` };
		const seal = inspectFleetRootSeal(plan.rootId);
		if (seal === null) return unknown("unknown", `${label}: no plan record`);
		const settled = new Map(seal.steps.map((step) => [step.stepId, step.succeeded]));
		const allPassed = seal.plannedStepCount > 0 && settled.size >= seal.plannedStepCount;
		if (seal.state === "verified" && seal.outcome === "succeeded" && allPassed && [...settled.values()].every(Boolean))
			return { value: "passed", reason: `${label} passed` };
		return unknown("unknown", `${label}: ${seal.outcome ?? seal.state}`);
	} catch (error) {
		return unknown("unknown", `${label}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const SAFE_REF = /^refs\/[A-Za-z0-9._/-]+$/u;

/**
 * `links.local`: the topic advanced strictly past `startOid` and its tip is reachable from the target. Equal at the
 * baseline, diverged, missing or moved is not proof; a git failure is unknown.
 */
async function localEvidence(local: NonNullable<ThreadLinks["local"]>, signal: AbortSignal): Promise<Finding<Git>> {
	const topic = local.branch.replace(/^refs\/heads\//u, "");
	const target = local.targetRef.replace(/^refs\/(?:heads|remotes)\//u, "");
	if (
		!isAbsolute(local.worktree) ||
		!local.branch.startsWith("refs/heads/") ||
		!SAFE_REF.test(local.branch) ||
		!SAFE_REF.test(local.targetRef) ||
		local.branch === local.targetRef ||
		local.branch.includes("..") ||
		local.targetRef.includes("..") ||
		!OID.test(local.startOid)
	)
		return unknown("unknown", `branch ${topic}: needs two different branches with plain names`);
	try {
		if (realpathSync(local.worktree) !== local.worktree) return unknown("unknown", `branch ${topic}: worktree moved`);
	} catch {
		return unknown("unknown", `branch ${topic}: worktree missing`);
	}
	const git = (args: string[]) =>
		gitVia(runCommandVector, ["-C", local.worktree, ...args], { timeoutMs: GIT_TIMEOUT_MS, signal, killGraceMs: 500 });
	try {
		const top = await git(["rev-parse", "--show-toplevel"]);
		if (top.exitCode !== 0 || top.stdout.trim() !== local.worktree)
			return unknown("unknown", `branch ${topic}: worktree moved`);
		const tip = await git(["rev-parse", "--verify", "--quiet", `${local.branch}^{commit}`]);
		const base = await git(["rev-parse", "--verify", "--quiet", `${local.targetRef}^{commit}`]);
		if (tip.exitCode !== 0) return unknown("unknown", `branch ${topic} does not exist`);
		if (base.exitCode !== 0) return unknown("unknown", `branch ${topic}: target ${target} does not exist`);
		if (tip.stdout.trim() === local.startOid)
			return { value: "neutral", reason: `branch ${topic}: no commits since it was linked` };
		// `--is-ancestor` exits 1 for "not an ancestor"; any other status is git failing.
		const advanced = await git(["merge-base", "--is-ancestor", local.startOid, local.branch]);
		if (advanced.exitCode === 1) return { value: "neutral", reason: `branch ${topic} diverged from its start` };
		if (advanced.exitCode !== 0) return unknown("unknown", `branch ${topic}: start commit unreadable`);
		const merged = await git(["merge-base", "--is-ancestor", local.branch, local.targetRef]);
		if (merged.exitCode === 0) return { value: "shipped", reason: `branch ${topic} merged into ${target}` };
		if (merged.exitCode === 1) return { value: "neutral", reason: `branch ${topic} not merged into ${target}` };
		return unknown("unknown", `branch ${topic}: git failed`);
	} catch (error) {
		return unknown("unknown", `branch ${topic}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/u;
const REPO = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/u;

function parseObject(stdout: string): Record<string, unknown> | null {
	try {
		const value: unknown = JSON.parse(stdout);
		return value !== null && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

/** A PR or issue of a well-formed repository on github.com or the enterprise host `GH_HOST` names. */
export function forgeLinkAllowed(forge: NonNullable<ThreadLinks["forge"]>, env = process.env): boolean {
	return (
		(forge.host === "github.com" || (env.GH_HOST !== undefined && forge.host === env.GH_HOST)) &&
		OWNER.test(forge.owner) &&
		REPO.test(forge.repo) &&
		Number.isSafeInteger(forge.number) &&
		forge.number > 0
	);
}

/** Why `gh` gave no answer, in PanCode's words: what it printed is never repeated. */
function ghFailure(result: EvidenceCommandResult): string {
	if (result.timedOut === true) return "gh did not answer in time";
	// gh exits 4 when a command needs a sign-in; a rejected token is a 401.
	if (result.exitCode === 4 || /gh auth login|HTTP 401/u.test(result.stderr ?? "")) return "gh is not signed in";
	if (/error connecting to|dial tcp|no such host/u.test(result.stderr ?? "")) return "gh is offline";
	return "gh could not read it";
}

const FORGE_STATES: ReadonlySet<unknown> = new Set(["OPEN", "CLOSED", "MERGED"]);

/**
 * `links.forge` through the operator's own noninteractive `gh`, for exactly the linked PR or issue. The answer
 * is data: only the states known here are ever repeated.
 */
async function forgeEvidence(
	forge: NonNullable<ThreadLinks["forge"]>,
	signal: AbortSignal,
	deps: ThreadEvidenceDeps,
): Promise<Finding<Git>> {
	const env = deps.env ?? process.env;
	const label = `${forge.kind === "pr" ? "PR" : "issue"} ${forge.owner}/${forge.repo}#${forge.number}`;
	if (!forgeLinkAllowed(forge, env)) return unknown("unknown", `${label}: link not allowed`);
	const gh = (deps.findGh ?? findGh)();
	if (gh === null) return unknown("unknown", `${label}: gh not found`);
	const fields = forge.kind === "pr" ? "state,mergedAt,isDraft,reviewDecision,reviewRequests" : "state,stateReason";
	const repo = `${forge.host}/${forge.owner}/${forge.repo}`;
	let result: EvidenceCommandResult;
	try {
		result = await (deps.run ?? runVector)(
			gh,
			[forge.kind, "view", String(forge.number), "--repo", repo, "--json", fields],
			{ timeoutMs: FORGE_TIMEOUT_MS, env: ghEnvironment(env), signal },
		);
	} catch (error) {
		return unknown("unknown", `${label}: ${error instanceof Error ? error.message : String(error)}`);
	}
	const view = result.exitCode === 0 ? parseObject(result.stdout) : null;
	if (view === null) return unknown("unknown", `${label}: ${ghFailure(result)}`);
	const state = FORGE_STATES.has(view.state) ? String(view.state) : "state unknown";
	if (forge.kind === "issue") {
		const reason = typeof view.stateReason === "string" ? view.stateReason.toUpperCase() : "";
		return state === "CLOSED" && reason === "COMPLETED"
			? { value: "shipped", reason: `${label} closed as completed` }
			: { value: "neutral", reason: `${label} ${state.toLowerCase()}` };
	}
	if (state === "MERGED" || (typeof view.mergedAt === "string" && view.mergedAt !== ""))
		return { value: "shipped", reason: `${label} merged` };
	const requests = Array.isArray(view.reviewRequests) ? view.reviewRequests.length : 0;
	if (state === "OPEN" && view.isDraft === false && (view.reviewDecision === "REVIEW_REQUIRED" || requests > 0))
		return { value: "review", reason: `${label} awaiting review` };
	return { value: "neutral", reason: `${label} ${view.isDraft === true ? "draft" : state.toLowerCase()}` };
}

/** Positive shipment beats a pending review, which beats a read that found nothing, which beats no read at all. */
const GIT_RANK: Readonly<Record<Git, number>> = { unknown: 0, neutral: 1, review: 2, shipped: 3 };

/**
 * Evidence for `thread`'s links. `members` is the caller's access boundary: a plan link whose session is not among
 * them is unknown. Rejects with the signal's reason once `signal` aborts, so a stale reply never lands.
 */
export async function readThreadEvidence(
	thread: Thread,
	members: readonly SessionMeta[],
	signal: AbortSignal,
	deps: ThreadEvidenceDeps = {},
): Promise<Evidence> {
	signal.throwIfAborted();
	const links = thread.links ?? {};
	const plan = links.plan ? planEvidence(links.plan, new Set(members.map((member) => member.id))) : null;
	const git = await Promise.all([
		links.local ? localEvidence(links.local, signal) : null,
		links.forge ? forgeEvidence(links.forge, signal, deps) : null,
	]);
	signal.throwIfAborted();
	const found = git.filter((finding) => finding !== null);
	return {
		plan: plan?.value ?? "unknown",
		git: found.reduce<Git>((best, f) => (GIT_RANK[f.value] > GIT_RANK[best] ? f.value : best), "unknown"),
		reasons: [plan, ...found].flatMap((finding) => (finding?.reason ? [finding.reason] : [])),
	};
}
