// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { performance } from "node:perf_hooks";
import { getHeapSpaceStatistics, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

const CHECK_MS = 30_000;
const IDLE_UTILIZATION = 0.02;
const GROWN_YOUNG_BYTES = 16 * 2 ** 20;
const PRESS_BYTES = 80 * 2 ** 20;

type Collect = (options: { type: "major"; flavor: "last-resort" }) => void;

/**
 * A working host is pressed instead: V8 lets the old generation reach four times what is live before it looks, so
 * turns pile up garbage for minutes. A buffer above its 64 MB allowance for external memory starts a concurrent
 * collection, about 7 ms of it on this thread, and no page of the buffer is ever touched.
 *
 * V8 sizes the young generation for the last burst and shrinks it only in a memory-reducing collection, which nothing
 * in a Node process asks for: a resumed session sits idle with 128 MiB of mostly empty young space. A long-lived host
 * idle for a whole check, with that space grown, runs one; it takes ~80 ms and took a resumed 3.3 MB session from
 * 358 MB to 213 MB RSS. The space regrows only with work, so an idle process collects once. The inspector's
 * HeapProfiler.collectGarbage would do the same but deadlocks an in-process session with no inspector server.
 */
export function startIdleHeapTrim(): void {
	let collect: Collect | undefined;
	let since = performance.eventLoopUtilization();
	setInterval(() => {
		const idle = performance.eventLoopUtilization(since).utilization < IDLE_UTILIZATION;
		since = performance.eventLoopUtilization();
		if (!idle) {
			try {
				new ArrayBuffer(PRESS_BYTES);
			} catch {
				// No address space for it, as under a ulimit; V8 collects on its own then.
			}
			return;
		}
		const young = getHeapSpaceStatistics().find((space) => space.space_name === "new_space");
		if (young === undefined || young.space_size < GROWN_YOUNG_BYTES) return;
		if (collect === undefined) {
			// The flag reaches only contexts created after it, so the collector comes from a fresh one.
			setFlagsFromString("--expose-gc");
			collect = runInNewContext("gc") as Collect;
			// Left on, it would mark the bytecode cache of every module loaded from here on as another V8's.
			setFlagsFromString("--no-expose-gc");
		}
		collect({ type: "major", flavor: "last-resort" });
	}, CHECK_MS).unref();
}
