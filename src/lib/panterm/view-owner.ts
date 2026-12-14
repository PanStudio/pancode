// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { hostname } from "node:os";
import { processBirthToken } from "../../core/process-identity.js";
import { isSafeId } from "../../core/safe-id.js";
import { hostOwnerState, liveRecordNames } from "../heartbeat/heartbeat.js";

export interface ViewOwner {
	id: string;
	pid: number;
	birth: string | null;
	host: string;
}

/** Internal launch argument, deliberately not inherited by other programs. */
export function viewOwnerArg(id: string): string {
	return `--view-owner=${process.pid}:${processBirthToken() ?? ""}:${id}`;
}

export function viewOwner(args: readonly string[]): ViewOwner | undefined {
	const match = /^--view-owner=(\d+):([^:]*):(.+)$/u.exec(args.at(-1) ?? "");
	if (!match?.[3] || !isSafeId(match[3])) return undefined;
	return { id: match[3], pid: Number(match[1]), birth: match[2] || null, host: hostname() };
}

/** The window, not the opener, parents this process. A crash leaves a heartbeat; a session switch leaves a pid. */
export function followViewOwner(owner: ViewOwner | undefined, finish: () => void): () => void {
	if (!owner) return () => {};
	let misses = 0;
	const timer = setInterval(() => {
		misses = liveRecordNames(owner.id, owner) ? 0 : misses + 1;
		if (misses >= 2 || hostOwnerState(owner) === "gone") finish();
	}, 1000);
	timer.unref();
	return () => clearInterval(timer);
}
