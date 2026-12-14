// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Early Node 24 releases (e.g. 24.7–24.9) do not install the parent's tsx hooks in Worker entry modules.
// Register inside the worker before importing either TypeScript entry.
import { workerData } from "node:worker_threads";
import { register } from "tsx/esm/api";

register();
if (workerData.kind === "reads") await import("./reads-main.ts");
else if (workerData.kind === "ops") await import("./ops-main.ts");
else throw new Error("Unknown domain worker kind.");
