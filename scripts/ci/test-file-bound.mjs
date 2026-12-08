// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The bound every gate holds one test file to, and the preload that holds `pnpm run test:file` to it.
 *
 * A file whose tests all settle but which leaves a live handle (a lane, a child, a server) never exits, and
 * --test-timeout bounds tests, never the file: one such file stalled test:gui with no end, and another kept a
 * `test:file` run waiting 16 minutes on a file nothing would end (u90). The suites run each file in its own
 * process group and kill the group at this bound and when the file ends (`ci-tests.mjs`). `test:file` stays a
 * plain `node --test`, which PanCode reads to target one changed test file, and loads this module with --require,
 * which `node --test` runs in the runner and in each file's child: the runner, whose event loop stays free while a
 * file spins in a synchronous loop, holds each child to the same bound, and each child ends what it started when it
 * exits. Generous: the slowest file under a loaded host takes a few minutes.
 */
import { readdirSync, readFileSync } from "node:fs";
import { isMainThread } from "node:worker_threads";

export const fileBoundMs = Number(process.env.PANCODE_TEST_FILE_BOUND_MS) || 15 * 60_000;

/** A process's stat fields after its command name (state, field 3, first), or null once it has exited. */
function statOf(pid) {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		// The command name may hold spaces and parentheses; the fields after it follow the last ")".
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	} catch {
		return null;
	}
}

/** A pid with its start time (stat field 22), which a later process given the same pid never matches; null once gone. */
function identity(pid) {
	const start = statOf(pid)?.[19];
	return start === undefined ? null : `${pid}:${start}`;
}

/** Each live process's children by parent pid, read from /proc; none off Linux, where there is no /proc. */
function childrenByParent() {
	let names;
	try {
		names = readdirSync("/proc");
	} catch {
		return new Map();
	}
	const children = new Map();
	for (const name of names) {
		// A process that exited during the scan has no stat left.
		const parent = /^\d+$/u.test(name) ? Number(statOf(name)?.[1]) : Number.NaN;
		if (Number.isNaN(parent)) continue;
		children.set(parent, [...(children.get(parent) ?? []), Number(name)]);
	}
	return children;
}

/** Every live process descended from `root`. */
function descendants(root, children = childrenByParent()) {
	const found = [];
	for (let queue = [root]; queue.length > 0; ) {
		const next = children.get(queue.shift()) ?? [];
		found.push(...next);
		queue.push(...next);
	}
	return found;
}

function killAll(pids) {
	for (const pid of pids) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// It exited after the scan.
		}
	}
}

if (isMainThread && process.env.NODE_TEST_CONTEXT === "child-v8") {
	// Registered before tests/harness/tmp-root.ts, so what the file left running is gone before its root is removed.
	process.on("exit", () => killAll(descendants(process.pid)));
} else if (isMainThread && process.execArgv.includes("--test")) {
	// The runner. Each file's child shares its process group, so a child past the bound goes with all it started.
	const firstSeen = new Map();
	setInterval(() => {
		const children = childrenByParent();
		const files = new Map(
			(children.get(process.pid) ?? []).map((pid) => [identity(pid), pid]).filter(([key]) => key !== null),
		);
		for (const key of firstSeen.keys()) if (!files.has(key)) firstSeen.delete(key);
		for (const [key, pid] of files) {
			if (!firstSeen.has(key)) firstSeen.set(key, performance.now());
			// No recheck: a file process is this runner's child, so its pid is not reused until this runner reaps it.
			if (performance.now() - firstSeen.get(key) < fileBoundMs) continue;
			process.stderr.write(`✖ test file process ${pid} still running after the ${fileBoundMs} ms file bound; killed\n`);
			killAll([pid, ...descendants(pid, children)]);
			// Once: until the runner reaps it, the killed child is still listed.
			firstSeen.set(key, Number.POSITIVE_INFINITY);
		}
	}, 1_000).unref();
}
