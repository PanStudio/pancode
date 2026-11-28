// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { randomUUID } from "node:crypto";
import { childRunning, startAcpChild } from "../../process-policy.js";
import { AppProblem } from "../../services/problem.js";
import type { ChildRow, ChildrenFile } from "../children-file.js";
import { AcpClient } from "../client.js";

/** The Supervisor members unbound control peers read and write. */
export interface ControlChildrenHost {
	readonly children: ChildrenFile;
	readonly env: NodeJS.ProcessEnv;
	readonly controls: Set<Promise<void>>;
	readonly workspaceControls: Set<AbortController>;
	readonly loading: Set<string>;
	readonly stopping: boolean;
	starting: number;
	workspaceControl<T>(
		workspaceId: string,
		read: (client: AcpClient, cwd: string) => Promise<T>,
		signal?: AbortSignal,
	): Promise<T>;
}

export async function unboundControl<T>(
	host: ControlChildrenHost,
	place: () => Promise<{ id: string; path: string }>,
	read: (client: AcpClient, cwd: string) => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	const controller = new AbortController();
	const abort = () => controller.abort(signal?.reason);
	signal?.addEventListener("abort", abort, { once: true });
	if (signal?.aborted) abort();
	host.workspaceControls.add(controller);
	const job = readControl(host, place, read, controller.signal);
	const settled = job.then(
		() => undefined,
		() => undefined,
	);
	host.controls.add(settled);
	try {
		return await job;
	} finally {
		signal?.removeEventListener("abort", abort);
		host.workspaceControls.delete(controller);
		host.controls.delete(settled);
	}
}

async function readControl<T>(
	host: ControlChildrenHost,
	place: () => Promise<{ id: string; path: string }>,
	read: (client: AcpClient, cwd: string) => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	if (host.stopping) throw new AppProblem("unavailable", "The server is shutting down.");
	signal?.throwIfAborted();
	let client: AcpClient | undefined, row: ChildRow | undefined;
	const abort = () => client?.transport.close();
	try {
		const workspace = await place();
		if (host.stopping) throw new AppProblem("unavailable", "The server is shutting down.");
		signal?.throwIfAborted();
		client = new AcpClient(await startAcpChild(workspace.path, host.env));
		signal?.addEventListener("abort", abort, { once: true });
		signal?.throwIfAborted();
		if (!client.transport.pid) throw new AppProblem("upstream_acp", "ACP inventory child did not start.");
		row = await host.children.record(client.transport.pid, randomUUID(), workspace.id, true);
		await client.initialize();
		signal?.throwIfAborted();
		return await read(client, workspace.path);
	} finally {
		signal?.removeEventListener("abort", abort);
		try {
			if (client) {
				client.transport.close();
				if (!(await client.transport.waitForExit(500))) await client.transport.forceTerminate();
			}
		} finally {
			if (row && !(await childRunning(row.pid))) await host.children.remove(row);
		}
	}
}

/** A closed ledger needs an initialized, unbound ACP peer; loading it would make deletion inadmissible. */
export async function control(
	host: ControlChildrenHost,
	workspaceId: string,
	id: string,
	method: string,
	params: unknown,
) {
	if (host.stopping) throw new AppProblem("unavailable", "The server is shutting down.");
	if (host.loading.has(id)) throw new AppProblem("conflict", "A session command is already in progress.");
	host.starting++;
	host.loading.add(id);
	try {
		await host.workspaceControl(workspaceId, async (client) => {
			await client.request(method, params);
		});
	} finally {
		host.starting--;
		host.loading.delete(id);
	}
}
