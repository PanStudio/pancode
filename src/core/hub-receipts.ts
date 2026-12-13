// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { startedUnderPancodeAgent } from "./agent-environment.js";
import { writeDiagnostic } from "./diagnostics.js";
import { safeResourceWrite } from "./safe-resource-write.js";
import { withStateFileLockSync } from "./state-file-lock.js";
import { pancodeStateDir } from "./xdg.js";

type LifecycleActor = "operator" | "model-confirmed" | "upgrade";
type LifecycleOperation =
	| "install"
	| "update"
	| "enable"
	| "disable"
	| "remove"
	| "register"
	| "import"
	| "share-import";
export interface LifecycleContext {
	operation?: LifecycleOperation;
	operationId?: string;
	actor?: LifecycleActor;
	source?: string;
}
interface LifecycleReceipt {
	operationId: string;
	operation: LifecycleOperation;
	kind: string;
	id: string;
	version: string | null;
	contentDigest: string | null;
	envelopeDigest: string | null;
	scope: string;
	source: string;
	at: string;
	actor: LifecycleActor;
}
const HUB_RECEIPT_LIMIT = 512;
const MAX_BYTES = 1024 * 1024;
function receiptPath(): string {
	return join(pancodeStateDir(), "hub-receipts.json");
}
function read(): LifecycleReceipt[] {
	const file = receiptPath();
	if (!existsSync(file)) return [];
	if (statSync(file).size > MAX_BYTES) throw new Error("The hub receipt store exceeds its size limit");
	const value = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; receipts?: unknown };
	if (value?.version !== 1 || !Array.isArray(value.receipts)) throw new Error("invalid hub receipt store");
	return value.receipts.filter(
		(row): row is LifecycleReceipt =>
			row && typeof row.operationId === "string" && typeof row.id === "string" && typeof row.at === "string",
	);
}
function readForWrite(): LifecycleReceipt[] {
	try {
		return read();
	} catch (error) {
		// A file the system refuses to read is not damage: replacing it would erase receipts this process cannot see.
		if (typeof (error as NodeJS.ErrnoException).code === "string") throw error;
		const reason = error instanceof Error ? error.message : String(error);
		writeDiagnostic(`[pancode:hub] replacing damaged hub receipt store: ${reason}\n`);
		return [];
	}
}
export function readLifecycleReceipts(id?: string, scope?: string, kind?: string): LifecycleReceipt[] {
	try {
		return read().filter(
			(row) =>
				(id === undefined || row.id === id) &&
				(scope === undefined || row.scope === scope) &&
				(kind === undefined || row.kind === kind),
		);
	} catch {
		// A damaged observability store must not prevent browsing or package admission.
		return [];
	}
}
export function recordLifecycleReceipt(
	input: Omit<LifecycleReceipt, "operationId" | "at" | "actor">,
	context: LifecycleContext = {},
	options: { required?: boolean } = {},
): void {
	const receipt: LifecycleReceipt = {
		...input,
		source: (context.source ?? input.source).slice(0, 4096),
		operation: context.operation ?? input.operation,
		operationId: context.operationId ?? randomUUID(),
		at: new Date().toISOString(),
		actor: context.actor ?? (startedUnderPancodeAgent() ? "model-confirmed" : "operator"),
	};
	const writeReceipt = (): void => {
		withStateFileLockSync(
			receiptPath(),
			() => {
				const receipts = [...readForWrite().filter((row) => row.operationId !== receipt.operationId), receipt].slice(
					-HUB_RECEIPT_LIMIT,
				);
				let text = JSON.stringify({ version: 1, receipts });
				// The limit counts the trailing newline, so a full store still reads back under it.
				while (Buffer.byteLength(text) + 1 > MAX_BYTES && receipts.length > 1) {
					receipts.shift();
					text = JSON.stringify({ version: 1, receipts });
				}
				if (Buffer.byteLength(text) + 1 > MAX_BYTES) throw new Error("The hub receipt exceeds its size limit");
				safeResourceWrite(receiptPath(), `${text}\n`, { encoding: "utf8" });
			},
			{ timeoutMs: 1000 },
		);
	};
	if (options.required) {
		writeReceipt();
	} else {
		try {
			writeReceipt();
		} catch (error) {
			// Reporting follows the committed mutation and cannot roll back installed bytes.
			writeDiagnostic(
				`[pancode:hub] receipt could not be saved: ${error instanceof Error ? error.message : String(error)}\n`,
			);
		}
	}
}
