// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { parentPort } from "node:worker_threads";
import { followNamedLinks, leaveLinksUnread } from "../pancode/http-shims.js";
import { AppProblem, problemOf } from "../services/problem.js";
import type { Call, Methods, Ready, Reply } from "./protocol.js";

export function serveWorker(
	handle: (
		call: Call,
		progress: (message: string) => void,
	) => Promise<Methods[keyof Methods]["result"]> | Methods[keyof Methods]["result"],
	close?: () => Promise<void>,
) {
	const port = parentPort;
	if (!port) throw new Error("A domain entry must run in a worker.");
	port.on("message", async (call: Call | { shutdown: true }) => {
		if ("shutdown" in call) {
			await close?.();
			port.postMessage({ shutdown: true });
			return;
		}
		const send = (reply: Reply) => port.postMessage(reply);
		try {
			if (Date.now() >= call.deadlineMs) throw new AppProblem("unavailable", "Call expired before execution.");
			const folders = "cwd" in call.params && call.params.cwd ? [call.params.cwd] : [];
			// The job names its folder, so a link of another project that leads there closes nothing in it.
			const result = await followNamedLinks(
				() => folders,
				() => {
					for (const folder of folders) leaveLinksUnread(folder);
					return handle(call, (progress) => send({ id: call.id, progress }));
				},
			);
			send({ id: call.id, ok: true, result });
		} catch (error) {
			send({ id: call.id, ok: false, problem: problemOf(error) });
		}
	});
	port.postMessage({ ready: true } satisfies Ready);
}
