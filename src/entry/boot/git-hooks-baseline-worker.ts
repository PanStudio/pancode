// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { parentPort, workerData } from "node:worker_threads";
import { leaveLinksUnread } from "../../core/unread-links.js";
import { takeGitHooksBaseline } from "./git-hooks-baseline.js";

// A thread has file functions of its own.
leaveLinksUnread(workerData as string);
parentPort?.postMessage(takeGitHooksBaseline(workerData as string));
