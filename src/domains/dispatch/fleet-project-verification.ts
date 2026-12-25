// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { INTERNAL_GIT_BASE_OPTIONS } from "../../core/internal-git.js";
import { gitVia } from "../../core/internal-git-run.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { shellQuote } from "../../core/shell-quote.js";
import { SSH_ANSWER_BOUND_MS } from "./remote-worker-state.js";
import type { SshHostEndpoint } from "./transport.js";
import { buildSshArgs } from "./transport.js";

export interface FleetProjectVerification {
	kind: "shared" | "independent" | "unverified";
	head: string | null;
	reason: string | null;
}

/** The transient file that proves shared storage; one per verification, removed when it ends. */
const PROBE_MARKER_PREFIX = ".pancode-fleet-probe-";

function remoteGit(args: ReadonlyArray<string>): string {
	return ["git", ...INTERNAL_GIT_BASE_OPTIONS, "-c", "status.submoduleSummary=false", ...args].map(shellQuote).join(" ");
}

// Unlike fsmonitor, configured clean/process filters cannot be neutralized by
// the shared fixed flags. Inspect the remote effective config, not our own.
const REMOTE_FILTER_CHECK = [
	`${remoteGit(["config", "--get-regexp", "^filter\\..*\\.(clean|process)$"])} >/dev/null 2>&1`,
	"config_status=$?",
	'[ "$config_status" -eq 1 ] || exit 1',
].join("; ");

/** A transient client-side challenge proves shared files; independent trees require matching clean Git history. */
export async function verifyFleetProject(
	host: SshHostEndpoint,
	root: string,
	sharedProbe = false,
	readOnly = false,
): Promise<FleetProjectVerification> {
	const localGit = (args: ReadonlyArray<string>) => gitVia(runCommandVector, ["-C", root, ...args], { timeoutMs: 5000 });
	const local = await localGit(["rev-parse", "HEAD"]);
	const head = local.exitCode === 0 ? local.stdout.trim() : null;
	const roots = head ? await localGit(["rev-list", "--max-parents=0", "HEAD"]) : null;
	let status: Awaited<ReturnType<typeof runCommandVector>> | null = null;
	try {
		// A parallel batch verifies its hosts at once, and each writer's shared-storage marker, and the temporary file its
		// atomic write goes through, is briefly untracked here; a sibling's must not read as the operator's change.
		if (head)
			status = await localGit([
				"status",
				"--porcelain",
				"--untracked-files=all",
				"--",
				":/",
				`:(top,exclude,glob)**/*${PROBE_MARKER_PREFIX}*`,
			]);
	} catch {
		// PanCode refused its own status after config drift (InternalGitRefusedError): the tree counts as unverified.
		status = null;
	}
	const token = randomUUID();
	const marker = join(root, `${PROBE_MARKER_PREFIX}${token}`);
	let markerWritten = false;
	try {
		if (sharedProbe && !readOnly) {
			try {
				safeResourceWrite(marker, token, { mode: 0o600 });
				markerWritten = true;
			} catch {
				// A read-only client directory cannot prove shared writes; Git verification is still available.
			}
		}
		const command = [
			`cd ${shellQuote(root)} 2>/dev/null || { echo cwd=missing; exit 0; }`,
			`if ${remoteGit(["rev-parse", "--git-dir"])} >/dev/null 2>&1; then if ! ( ${REMOTE_FILTER_CHECK} ) || ! ${remoteGit(["submodule", "foreach", "--quiet", "--recursive", REMOTE_FILTER_CHECK])}; then echo refused=executable-config; exit 0; fi; fi`,
			markerWritten
				? `if [ "$(cat ${shellQuote(marker)} 2>/dev/null)" = ${shellQuote(token)} ]; then echo shared=yes; else echo shared=no; fi`
				: "echo shared=no",
			`echo "head=$(${remoteGit(["rev-parse", "HEAD"])} 2>/dev/null)" && echo "roots=$(${remoteGit(["rev-list", "--max-parents=0", "HEAD"])} 2>/dev/null | sort | tr '\\n' ',')" && if status=$(${remoteGit(["status", "--porcelain", "--untracked-files=all"])} 2>/dev/null) && [ -z "$status" ] && ${remoteGit(["rev-parse", "--git-dir"])} >/dev/null 2>&1; then echo clean=yes; else echo clean=no; fi`,
			// Facts for the refusal reason only; admission reads head, roots and clean above.
			`if ${remoteGit(["rev-parse", "--git-dir"])} >/dev/null 2>&1; then echo gitdir=yes; else echo gitdir=no; fi; echo "dirty=$(printf '%s' "$status" | grep -c .)"`,
		].join("; ");
		const remote = await runCommandVector("ssh", buildSshArgs(host, command), {
			timeoutMs: SSH_ANSWER_BOUND_MS,
			maxOutputBytes: 64_000,
		});
		const lines = remote.stdout.split("\n").map((line) => line.trim());
		if (lines.includes("refused=executable-config")) {
			return {
				kind: "unverified",
				head,
				reason: "remote Git verification refused executable filter configuration or could not verify it",
			};
		}
		if (remote.exitCode === 0 && markerWritten && lines.includes("shared=yes"))
			return { kind: "shared", head, reason: null };
		const identity = roots?.exitCode === 0 ? `${roots.stdout.trim().split("\n").sort().join(",")},` : null;
		if (head && identity !== null && remote.exitCode === 0 && lines.includes("clean=yes")) {
			if (lines.includes(`roots=${identity}`)) {
				if (status?.exitCode === 0 && status.stdout.trim() === "" && lines.includes(`head=${head}`)) {
					return {
						kind: "independent",
						head,
						reason: "matching clean checkout; mutations require an isolated task worktree and SSH return",
					};
				}
				const remoteHead =
					lines
						.filter((line) => line.startsWith("head="))
						.at(-1)
						?.slice("head=".length) ?? "";
				if (/^[0-9a-f]{7,64}$/iu.test(remoteHead) && remoteHead !== head) {
					const localShort = head.slice(0, 8);
					const localNote =
						status?.exitCode === 0 && status.stdout.trim() !== "" ? "; local tree also has uncommitted changes" : "";
					// Only a host behind this checkout can be fast-forwarded; one with commits of its own is the operator's to reconcile.
					const behind = (await localGit(["merge-base", "--is-ancestor", remoteHead, head])).exitCode === 0;
					const fix = behind
						? "; 'pancode fleet hosts setup --all --yes' fast-forwards it"
						: "; it has commits this checkout lacks, so reconcile it on the host";
					return {
						kind: "unverified",
						head,
						reason: `project files are not verified: the checkout on host '${host.id}' is clean at ${remoteHead.slice(0, 8)}, local is at ${localShort}; the host checkout must be at ${localShort} with a clean tree${localNote}${fix}`,
					};
				}
			}
		}
		return {
			kind: "unverified",
			head,
			reason: `project files are not verified: ${unverifiedCause({
				hostId: host.id,
				root,
				lines,
				remoteExit: remote.exitCode,
				head,
				identity,
				localDirty:
					status?.exitCode === 0
						? status.stdout
								.split("\n")
								.filter((line) => line.trim() !== "")
								.map((line) => line.slice(3))
						: [],
			})}`,
		};
	} finally {
		if (markerWritten) rmSync(marker, { force: true });
	}
}

/**
 * The one cause that kept a host's checkout from verifying, read from the probe's facts, so the operator fixes that
 * cause instead of rereading the whole rule. The general rule stands when no single fact decides.
 */
function unverifiedCause(input: {
	hostId: string;
	root: string;
	lines: ReadonlyArray<string>;
	remoteExit: number | null;
	head: string | null;
	identity: string | null;
	localDirty: ReadonlyArray<string>;
}): string {
	const { hostId, root, lines, head } = input;
	const value = (prefix: string): string | null =>
		lines
			.filter((line) => line.startsWith(prefix))
			.at(-1)
			?.slice(prefix.length) ?? null;
	const atHead = head !== null ? ` at commit ${head.slice(0, 8)}` : "";
	if (lines.includes("cwd=missing"))
		return `host '${hostId}' has no directory ${root}; clone this project there${atHead}`;
	if (input.remoteExit !== 0 || value("head=") === null)
		return `could not read the checkout at ${root} on host '${hostId}' (ssh exit ${input.remoteExit ?? "none"})`;
	if (head === null)
		return `${root} is not a Git checkout on this machine, so host '${hostId}' needs shared storage at the same path; record a check to verify it`;
	if (lines.includes("gitdir=no"))
		return `${root} on host '${hostId}' is not a Git checkout; clone this project there${atHead}`;
	if (input.identity !== null && value("roots=") !== input.identity)
		return `the checkout at ${root} on host '${hostId}' is a different repository (it shares no root commit with this one)`;
	const remoteDirty = Number.parseInt(value("dirty=") ?? "0", 10);
	if (remoteDirty > 0)
		return `the checkout at ${root} on host '${hostId}' has ${remoteDirty} uncommitted or untracked ${remoteDirty === 1 ? "file" : "files"}; the host checkout must be clean${atHead}, so commit, stash or remove ${remoteDirty === 1 ? "it" : "them"} there`;
	if (input.localDirty.length > 0) {
		const count = input.localDirty.length;
		return `this checkout has ${count} uncommitted or untracked ${count === 1 ? "file" : "files"} (${input.localDirty[0]}${count > 1 ? ", ..." : ""}); host '${hostId}' runs from a clean commit, so commit or stash ${count === 1 ? "it" : "them"} first`;
	}
	return "use shared storage, or the same repository and commit with clean trees at this absolute path; record a check to verify shared storage";
}

export function assertFleetProjectAuthority(
	project: FleetProjectVerification,
	readOnly: boolean,
	isolatedWorktree = false,
): void {
	if (project.kind === "unverified") throw new Error(`dispatch: admission denied: ${project.reason}`);
	if (project.kind === "independent" && !readOnly && !isolatedWorktree)
		throw new Error(
			"dispatch: admission denied: this host has an independent checkout; mutating workers require worktree: true for verified SSH change return. Use an isolated task worktree, a read-only worker or host 'local'.",
		);
}
