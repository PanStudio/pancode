// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { hostname } from "node:os";
import { processBirthToken, processIdentityAlive } from "../../core/process-identity.js";
import { isSafeId } from "../../core/safe-id.js";
import { liveRecordNames } from "../heartbeat/heartbeat.js";

export function viewOwnerEnv(sessionId: string): Record<string, string> {
	return {
		PANCODE_VIEW_SESSION: sessionId,
		PANCODE_VIEW_PID: String(process.pid),
		PANCODE_VIEW_BIRTH: processBirthToken() ?? "",
	};
}

/** The window, not the opener, parents this process. A crash leaves a heartbeat; a session switch leaves a pid. */
export function followViewOwner(finish: () => void): () => void {
	const id = process.env.PANCODE_VIEW_SESSION;
	const pid = Number(process.env.PANCODE_VIEW_PID);
	if (!id || !isSafeId(id) || !Number.isSafeInteger(pid) || pid <= 0) return () => {};
	const owner = { host: hostname(), pid, birth: process.env.PANCODE_VIEW_BIRTH || null };
	let misses = 0;
	const timer = setInterval(() => {
		misses = liveRecordNames(id, owner) ? 0 : misses + 1;
		if (misses >= 2 || !processIdentityAlive({ ...owner, birthToken: owner.birth })) finish();
	}, 1000);
	timer.unref();
	return () => clearInterval(timer);
}
