// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DoctorFinding } from "../domains/install/doctor.js";
import { assessProjectOfflineReadiness } from "../domains/prepare/index.js";

/**
 * One doctor row reporting whether the workspace's Python environment and declared `uvx` MCP servers
 * are prepared for an offline first run. Reads files only; creates nothing and spawns nothing.
 */
export function offlineReadinessFinding(workspaceRoot = process.cwd()): DoctorFinding {
	const name = "offline readiness";
	const assessment = assessProjectOfflineReadiness(workspaceRoot);
	switch (assessment.status) {
		case "not-needed":
			return {
				ok: true,
				level: "info",
				name,
				detail: "not needed (no uv project or uvx MCP servers in this workspace)",
			};
		case "never-prepared":
			return {
				ok: true,
				level: "warn",
				name,
				detail: `never prepared (${assessment.items.join(", ")}); run \`pancode prepare\` while online`,
			};
		case "stale":
			return {
				ok: true,
				level: "warn",
				name,
				detail: `stale (${assessment.reasons.join("; ")}); run \`pancode prepare\` while online`,
			};
		case "not-ready":
			return {
				ok: true,
				level: "warn",
				name,
				detail: `not ready (${assessment.reasons.join("; ")}); run \`pancode prepare\` while online`,
			};
		case "ready": {
			const mode = assessment.networkIsolation === "sandbox" ? "sandbox + UV_OFFLINE=1" : "UV_OFFLINE=1";
			return {
				ok: true,
				level: "ok",
				name,
				detail: `ready (${assessment.items.join(", ")}; verified with ${mode}; prepared ${assessment.preparedAt})`,
			};
		}
	}
}
