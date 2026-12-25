// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { parentPort, workerData } from "node:worker_threads";
import { takeGitHooksBaseline } from "./git-hooks-baseline.js";

parentPort?.postMessage(takeGitHooksBaseline(workerData as string));
