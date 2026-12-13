// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Demand-only current evidence. Never folded into the project snapshot or assistant summaries. */

import { existsSync, readFileSync, statSync } from "node:fs";
import { gitExecFileAsync, gitSpawn } from "../../core/internal-git-run.js";
import { createUserTasksStore, USER_TASKS_RELATIVE_PATH } from "../user-tasks/store.js";
import type { CodewikiFile } from "./codewiki/schema.js";
import type { Fingerprint } from "./fingerprint.js";
import { buildProjectOrientation, orientationInputsMatch, orientationKnownInputsMatch } from "./orientation.js";
import { readPancodeState } from "./state.js";

const STATUS_RECORD_LIMIT = 24;
const STATUS_MAX_FIELD_BYTES = 64 * 1024;
const GIT_TIMEOUT_MS = 5_000;

interface GitStatusObservation {
	porcelain: string[];
	statusRecords: number;
	statusTruncated: boolean;
}

function readBoundedGitStatus(cwd: string): Promise<GitStatusObservation | null> {
	return new Promise((resolve) => {
		let child: ReturnType<typeof gitSpawn>;
		try {
			child = gitSpawn(["status", "--porcelain=v1", "-z", "--untracked-files=normal"], {
				cwd,
				stdio: ["ignore", "pipe", "ignore"],
			});
		} catch {
			resolve(null);
			return;
		}

		let settled = false;
		let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
		let pendingRename: string | null = null;
		const records: string[] = [];
		const stdout = child.stdout;

		const finish = (result: GitStatusObservation | null, stopChild: boolean): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (stopChild) {
				stdout?.destroy();
				child.kill();
				child.unref();
			}
			resolve(result);
		};

		const timer = setTimeout(() => finish(null, true), GIT_TIMEOUT_MS);
		child.on("error", () => finish(null, false));

		if (!stdout) {
			finish(null, true);
			return;
		}

		stdout.on("error", () => finish(null, true));
		stdout.on("data", (chunk: Buffer) => {
			if (settled) return;
			if (records.length >= STATUS_RECORD_LIMIT) {
				if (chunk.length > 0) {
					finish({ porcelain: records, statusRecords: records.length, statusTruncated: true }, true);
				}
				return;
			}
			pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
			let offset = 0;
			for (;;) {
				const nul = pending.indexOf(0, offset);
				if (nul === -1) break;
				if (nul - offset > STATUS_MAX_FIELD_BYTES) {
					finish(null, true);
					return;
				}
				const field = pending.subarray(offset, nul).toString("utf8");
				offset = nul + 1;
				if (pendingRename !== null) {
					if (!field) {
						finish(null, true);
						return;
					}
					records.push(`${pendingRename}\0${field}`);
					pendingRename = null;
				} else if (!field) {
					continue;
				} else if (/[RC]/.test(field.slice(0, 2))) {
					pendingRename = field;
					continue;
				} else {
					records.push(field);
				}
				if (records.length >= STATUS_RECORD_LIMIT) {
					if (offset < pending.length) {
						finish({ porcelain: records, statusRecords: records.length, statusTruncated: true }, true);
						return;
					}
					pending = Buffer.alloc(0);
					return;
				}
			}
			pending = offset === 0 ? pending : pending.subarray(offset);
			if (pending.length > STATUS_MAX_FIELD_BYTES) finish(null, true);
		});

		child.on("close", (code) => {
			if (settled) return;
			if (code !== 0 || pending.length > 0 || pendingRename !== null) {
				finish(null, false);
				return;
			}
			finish({ porcelain: records, statusRecords: records.length, statusTruncated: false }, false);
		});
	});
}

export async function readProjectStatus(
	cwd: string,
	current?: {
		codewiki: { files: ReadonlyArray<Pick<CodewikiFile, "path" | "lang" | "role">> };
		fingerprint: Pick<Fingerprint, "treeHash">;
	},
	codemapError?: string,
): Promise<Record<string, unknown>> {
	const observedAt = new Date().toISOString();
	const state = readPancodeState(cwd);
	const orientation = codemapError
		? undefined
		: current
			? buildProjectOrientation(cwd, current.codewiki, current.fingerprint)
			: state?.orientation;
	let git: Record<string, unknown> = { state: "unknown" };
	const [head, branch, status] = await Promise.all([
		gitExecFileAsync(["rev-parse", "--verify", "HEAD"], { cwd, timeout: GIT_TIMEOUT_MS }).catch(() => null),
		gitExecFileAsync(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd, timeout: GIT_TIMEOUT_MS }).catch(() => null),
		readBoundedGitStatus(cwd),
	]);
	if (head !== null || branch !== null || status !== null) {
		git = {
			state: "observed",
			source: status !== null ? "git HEAD / symbolic-ref / status --porcelain=v1 -z" : "git HEAD / symbolic-ref",
			head: head ? head.stdout.trim() : null,
			branch: branch ? branch.stdout.trim() : null,
			...(status !== null
				? {
						porcelain: status.porcelain,
						statusRecords: status.statusRecords,
						statusTruncated: status.statusTruncated,
					}
				: { statusState: "unknown" }),
		};
	}
	let tasks: Record<string, unknown> = { state: "absent", source: USER_TASKS_RELATIVE_PATH };
	try {
		const store = createUserTasksStore({
			cwd,
			read: (file) => {
				if (statSync(file).size > 64 * 1024) throw new Error("operator task store exceeds observation limit");
				return readFileSync(file, "utf8");
			},
			write: () => {
				throw new Error("project status is read-only");
			},
		});
		if (existsSync(store.path)) {
			const snapshot = store.snapshot();
			tasks = {
				state: "observed",
				source: USER_TASKS_RELATIVE_PATH,
				total: snapshot.length,
				shown: snapshot.slice(0, 12).map((task) => ({
					id: task.id,
					title: task.title.slice(0, 240),
					status: task.status,
					...(task.status === "blocked" && task.blockedReason ? { blockedReason: task.blockedReason.slice(0, 400) } : {}),
					updatedAt: task.updatedAt,
					...(task.note ? { note: task.note.slice(0, 400) } : {}),
					...(task.acceptance ? { acceptanceSource: `${USER_TASKS_RELATIVE_PATH}: task ${task.id} acceptance` } : {}),
					...(task.handedSessionId ? { sessionId: task.handedSessionId, boardTaskId: task.boardTaskId } : {}),
				})),
			};
		}
	} catch {
		tasks = { state: "unknown", source: USER_TASKS_RELATIVE_PATH, reason: "malformed, unreadable, or oversized" };
	}
	return {
		observedAt,
		...(codemapError ? { codemap: { state: "unknown", reason: codemapError } } : {}),
		orientation: orientation
			? {
					...orientation,
					freshness: orientationInputsMatch(cwd, orientation)
						? "recorded snapshot; manifests match"
						: orientationKnownInputsMatch(cwd, orientation)
							? "recorded snapshot; manifest coverage partial (unknown inputs)"
							: "stale or different workspace",
				}
			: null,
		git,
		operatorTasks: tasks,
		interpretation:
			"Manifest purpose is declared identity, not an operator acceptance contract. Operator task status is a store observation, not proof of passing checks. No global blocker or completion inference is made. Session task boards, decisions, and verification receipts remain owned by their sessions; use tasks action=list and inspect linked session/evidence stores. Snapshot paths are candidates: inspect current source before editing.",
	};
}
