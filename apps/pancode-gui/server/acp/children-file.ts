// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { Id } from "../../contracts/common.js";
import { ownerIdentity, processBirthToken } from "../pancode/http-shims.js";
import { childRunning, signalRecordedChild } from "../process-policy.js";
import { AppProblem } from "../services/problem.js";
import { type AppFiles, describeRecordedPid, ownerDead } from "../state/files.js";

const nullableToken = Type.Union([Type.String(), Type.Null()]);
const Row = Type.Object(
	{
		ownerId: Id,
		ownerHost: Type.String(),
		ownerPid: Type.Integer({ minimum: 1 }),
		ownerBirthToken: nullableToken,
		ownerPidNs: nullableToken,
		ownerBootId: nullableToken,
		pid: Type.Integer({ minimum: 1 }),
		birthToken: nullableToken,
		sessionId: Id,
		workspaceId: Id,
		control: Type.Optional(Type.Literal(true)),
	},
	{ additionalProperties: false },
);
export type ChildRow = Static<typeof Row>;
const Rows = Type.Array(Row);
const MAX_REPORTED_PIDS = 10;

function formatPidList(entries: string[]): string {
	if (entries.length <= MAX_REPORTED_PIDS) return entries.join(", ");
	return `${entries.slice(0, MAX_REPORTED_PIDS).join(", ")} (and ${entries.length - MAX_REPORTED_PIDS} more)`;
}

function invalidChildrenMessage(file: string, raw: unknown): string {
	const childPids = new Map<string, string>();
	const ownerPids = new Map<string, string>();
	if (Array.isArray(raw)) {
		for (const item of raw) {
			if (!item || typeof item !== "object") continue;
			const row = item as Record<string, unknown>;
			const hostKey = typeof row.ownerHost === "string" ? row.ownerHost : "";
			const child = describeRecordedPid(row.pid, {
				birthToken: row.birthToken,
				host: row.ownerHost,
				pidNs: row.ownerPidNs,
				bootId: row.ownerBootId,
			});
			if (child !== null) {
				const key = `${hostKey}:${row.pid}`;
				if (!childPids.has(key)) childPids.set(key, child);
			}
			const owner = describeRecordedPid(row.ownerPid, {
				birthToken: row.ownerBirthToken,
				host: row.ownerHost,
				pidNs: row.ownerPidNs,
				bootId: row.ownerBootId,
			});
			if (owner !== null) {
				const key = `${hostKey}:${row.ownerPid}`;
				if (!ownerPids.has(key)) ownerPids.set(key, owner);
			}
		}
	}
	for (const key of childPids.keys()) ownerPids.delete(key);
	const details: string[] = [];
	if (childPids.size > 0) details.push(`Recorded ACP processes: ${formatPidList([...childPids.values()])}`);
	if (ownerPids.size > 0)
		details.push(`${details.length === 0 ? "Recorded" : "recorded"} owners: ${formatPidList([...ownerPids.values()])}`);
	const summary = details.length > 0 ? ` ${details.join("; ")}.` : "";
	const target =
		childPids.size > 0
			? "Stop any running PanCode desktop app and those pancode acp processes"
			: "Stop any running PanCode desktop app and any pancode acp processes it started";
	return `ACP ownership records in ${file} are invalid; no process was signalled.${summary} ${target}, delete ${file}, then start PanCode again.`;
}

export class ChildrenFile {
	readonly owner: {
		ownerId: string;
		ownerHost: string;
		ownerPid: number;
		ownerBirthToken: string | null;
		ownerPidNs: string | null;
		ownerBootId: string | null;
	};
	constructor(private readonly files: AppFiles) {
		const identity = ownerIdentity();
		this.owner = {
			ownerId: randomUUID(),
			ownerHost: identity.host,
			ownerPid: identity.pid,
			ownerBirthToken: identity.birthToken,
			ownerPidNs: identity.pidNs,
			ownerBootId: identity.bootId,
		};
	}
	async rows() {
		const rows = await this.files.read("children");
		if (!Value.Check(Rows, rows))
			throw new AppProblem("unavailable", invalidChildrenMessage(await this.files.filePath("children"), rows));
		return rows;
	}
	async record(pid: number, sessionId: string, workspaceId: string, control = false): Promise<ChildRow> {
		const row: ChildRow = {
			...this.owner,
			pid,
			birthToken: processBirthToken(pid),
			sessionId,
			workspaceId,
			...(control ? { control: true as const } : {}),
		};
		await this.change((rows) => [...rows, row]);
		return row;
	}
	async bind(row: ChildRow, sessionId: string) {
		await this.change((rows) =>
			rows.map((current) =>
				current.ownerId === row.ownerId && current.pid === row.pid ? { ...current, sessionId } : current,
			),
		);
		row.sessionId = sessionId;
	}
	async remove(row: ChildRow) {
		await this.change((rows) =>
			rows.filter(
				(current) => !(current.ownerId === row.ownerId && current.pid === row.pid && current.birthToken === row.birthToken),
			),
		);
	}
	private change(update: (rows: ChildRow[]) => ChildRow[]) {
		return this.files.update("children", (current, file) => {
			if (!Value.Check(Rows, current)) throw new AppProblem("unavailable", invalidChildrenMessage(file, current));
			return { value: update(current), result: undefined };
		});
	}
	orphan(row: ChildRow) {
		return ownerDead({
			host: row.ownerHost,
			pid: row.ownerPid,
			birth: row.ownerBirthToken,
			pidNs: row.ownerPidNs,
			bootId: row.ownerBootId,
		});
	}
	async reap(row: ChildRow) {
		// Recheck both identities immediately before each signal. No row means no candidate.
		if (!this.orphan(row)) return "other-owner" as const;
		// A pid no process has proves the child gone, also where no birth token is to be had, as on Windows and macOS.
		if (!(await childRunning(row.pid))) {
			await this.remove(row);
			return "closed" as const;
		}
		if (!row.birthToken || row.birthToken.startsWith("pid-") || processBirthToken(row.pid) !== row.birthToken) {
			await this.remove(row);
			return "identity-mismatch" as const;
		}
		if (await childRunning(row.pid)) signalRecordedChild(row.pid, row.birthToken, "SIGTERM");
		for (let i = 0; i < 50; i++) {
			if (!(await childRunning(row.pid)) || processBirthToken(row.pid) !== row.birthToken) {
				await this.remove(row);
				return "closed" as const;
			}
			if (i === 10 && this.orphan(row)) signalRecordedChild(row.pid, row.birthToken, "SIGKILL");
			await setTimeout(50);
		}
		return "unknown" as const;
	}
}
