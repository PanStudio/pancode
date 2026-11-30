// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { fingerprint } from "./operations.js";
import { AppProblem } from "./problem.js";

/** Settled command results kept for idempotent retries; in-flight commands are never evicted. */
const MAX_SETTLED_RECORDS = 512;

interface CommandRecord {
	fingerprint: string;
	result: Promise<unknown>;
	settled: boolean;
}

/** Epoch-scoped command admission, including duplicate requests while a command is in flight. */
export class Commands {
	private readonly records = new Map<string, CommandRecord>();
	private readonly settledOrder: Array<{ id: string; record: CommandRecord }> = [];

	run<T>(scope: string, key: string, input: unknown, execute: () => Promise<T>): Promise<T> {
		const id = JSON.stringify([scope, key]),
			digest = fingerprint(input),
			previous = this.records.get(id);
		if (previous) {
			if (previous.fingerprint !== digest)
				throw new AppProblem("conflict", "Idempotency-Key was already used with different input.");
			return previous.result as Promise<T>;
		}
		const result = Promise.resolve().then(execute);
		const record: CommandRecord = { fingerprint: digest, result, settled: false };
		this.records.set(id, record);
		void result.then(
			() => this.markSettled(id, record),
			() => this.markSettled(id, record),
		);
		return result;
	}

	private markSettled(id: string, record: CommandRecord) {
		record.settled = true;
		this.settledOrder.push({ id, record });
		while (this.settledOrder.length > MAX_SETTLED_RECORDS) {
			const oldest = this.settledOrder.shift();
			if (!oldest) break;
			if (this.records.get(oldest.id) === oldest.record && oldest.record.settled) this.records.delete(oldest.id);
		}
	}
}
