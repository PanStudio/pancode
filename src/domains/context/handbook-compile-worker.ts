// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { parentPort, workerData } from "node:worker_threads";
import { leaveLinksUnread } from "../../core/unread-links.js";
import type { HandbookCompileWorkerData, HandbookCompileWorkerMessage } from "./compiled-handbook.js";
import { compileHandbookCache } from "./compiled-handbook-compile.js";

const port = parentPort;
if (!port) throw new Error("handbook compile worker requires a worker_threads parent");
const { root } = workerData as HandbookCompileWorkerData;
// A thread has file functions of its own.
leaveLinksUnread(root);

let message: HandbookCompileWorkerMessage;
try {
	message = { ok: true, inputs: compileHandbookCache(root, (inputKey) => port.postMessage({ inputKey })) };
} catch (error) {
	message = { ok: false, error: error instanceof Error ? error.message : String(error) };
}
port.postMessage(message);
port.close();
