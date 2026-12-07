// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { launcherProof, serverProof } from "../launch-proof.js";
import type { PipeIdentity } from "../local-server.js";

// Only the command's private pipes carry these lines. Neither end accepts a port, a key, or an arbitrary message.
const word = /^[A-Za-z0-9_-]{43}$/u;
const answer = /^([A-Za-z0-9_-]{43}) ([A-Za-z0-9_-]{43}) ([A-Za-z0-9_-]{43})$/u;
const failed = () => new Error("The GUI attachment proof channel closed or sent an invalid reply.");
const deadlineMs = 5000;

/** A bounded ASCII line stream; a partial line must finish even when the channel is otherwise idle. */
function lines(input: Readable, receive: (line: string) => void, end: () => void) {
	let tail = "";
	let timer: ReturnType<typeof setTimeout> | undefined;
	const data = (chunk: Buffer) => {
		if (chunk.length > 8192) return end();
		const complete = (tail + chunk.toString("latin1")).split("\n");
		tail = complete.pop() ?? "";
		if (tail.length > 160 || complete.length > 32) return end();
		if (complete.length || !tail) {
			clearTimeout(timer);
			timer = undefined;
		}
		if (tail && !timer) timer = setTimeout(end, deadlineMs);
		try {
			for (const line of complete) receive(line);
		} catch {
			end();
		}
	};
	input.on("data", data).once("end", end).once("close", end).once("error", end);
	return () => {
		clearTimeout(timer);
		input.off("data", data).off("end", end).off("close", end).off("error", end);
	};
}

/** The remote launcher, only after it proved the local app. EOF ends this helper, not that app. */
export function serveAttachProofs(port: number, token: string, alive: () => boolean): Promise<void> {
	return new Promise((resolve) => {
		const stop = () => {
			clearInterval(watch);
			cleanup();
			process.stdin.destroy();
			process.stdout.off("error", stop);
			resolve();
		};
		const watch = setInterval(() => {
			if (!alive()) stop();
		}, 5000);
		const cleanup = lines(
			process.stdin,
			(challenge) => {
				if (!word.test(challenge)) throw failed();
				const response = `${challenge} ${launcherProof(token, challenge, port)} ${serverProof(token, challenge, port)}\n`;
				if (!process.stdout.write(response)) throw failed();
			},
			stop,
		);
		process.stdout.once("error", stop);
		if (process.stdin.readableEnded || process.stdin.destroyed) stop();
		else {
			process.stdin.resume();
			process.stdout.write(`[pancode:gui] borrowed ${port}\n`);
		}
	});
}

/** Demultiplex simultaneous windows by their independently issued single-use challenges. */
export function attachPipe(port: number, input: Readable, output: Writable) {
	type Pair = { launcher: string; server: string };
	const waiting = new Map<string, (pair: Pair | null) => void>();
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		cleanup();
		// Closing the remote helper's stdin releases the command even on malformed output or timeout.
		output.end();
		for (const finish of waiting.values()) finish(null);
	};
	const cleanup = lines(
		input,
		(line) => {
			const match = answer.exec(line);
			const finish = match && waiting.get(match[1] as string);
			if (!match || !finish) throw failed();
			finish({ launcher: match[2] as string, server: match[3] as string });
		},
		close,
	);
	const identity: PipeIdentity = {
		id: randomUUID(),
		port,
		proof(challenge) {
			if (closed || !word.test(challenge) || waiting.has(challenge) || waiting.size >= 32) return Promise.resolve(null);
			return new Promise((resolve) => {
				const finish = (pair: Pair | null) => {
					clearTimeout(timer);
					waiting.delete(challenge);
					resolve(pair);
				};
				const timer = setTimeout(close, deadlineMs);
				waiting.set(challenge, finish);
				if (!output.write(`${challenge}\n`)) close();
			});
		},
	};
	return { identity, close };
}
