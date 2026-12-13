// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defineCommandSpec } from "../lib/help.js";

export const spec = defineCommandSpec({
	path: ["worker"],
	summary: "internal worker stream server: WorkerSpec on stdin, NDJSON on stdout",
	hidden: true,
	longRunning: true,
	stdin: "data",
	exempt: "private wire entry: WorkerSpec on stdin, NDJSON on stdout",
});
