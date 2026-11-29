// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { join } from "node:path";
import { missingBuildFiles, staleRunningBuilds } from "../core/running-build.js";
import { runCommandVector } from "../core/safe-exec.js";
import { packageManagerLaunch } from "../core/self-update.js";
import { shellQuote } from "../core/shell-quote.js";
import { resolvePancodeDirs } from "../core/xdg.js";
import type { DoctorFinding } from "../domains/install/doctor.js";
import { inspectInstallation } from "../domains/install/install-method.js";
import { inspectGuiBackground } from "./gui.js";

export async function installationFindings(fix: boolean): Promise<DoctorFinding[]> {
	const installation = inspectInstallation();
	const rows: DoctorFinding[] = [];
	if (existsSync(join(resolvePancodeDirs().state, "gui/background"))) {
		try {
			rows.push(...(await inspectGuiBackground(fix)));
		} catch (error) {
			rows.push({
				ok: false,
				name: "GUI background",
				detail: `${error instanceof Error ? error.message : String(error)}; run \`pancode gui background status\``,
			});
		}
	}
	// Old release packages have no completion record; source checkouts can always rebuild one.
	if (installation.kind === "source" || existsSync(join(installation.root, "dist/build.json"))) {
		let missing = missingBuildFiles(installation.root);
		const command =
			installation.kind === "source" ? `pnpm --dir ${shellQuote(installation.root)} run build` : "pancode upgrade";
		let repair = "";
		let rebuildFailed = false;
		let rebuilt = false;
		if (fix && missing.length && installation.kind === "source") {
			try {
				const build = packageManagerLaunch("pnpm", ["run", "build"]);
				const result = await runCommandVector(build.file, build.args, {
					cwd: installation.root,
					workspaceRoot: installation.root,
					timeoutMs: 300_000,
					maxOutputBytes: 16_384,
				});
				missing = missingBuildFiles(installation.root);
				rebuildFailed = result.exitCode !== 0;
				rebuilt = !rebuildFailed;
				repair = rebuildFailed ? "rebuild failed. " : "rebuilt; restart existing PanCode sessions. ";
			} catch (error) {
				rebuildFailed = true;
				repair = `rebuild failed: ${error instanceof Error ? error.message : String(error)}. `;
			}
		}
		rows.push({
			ok: missing.length === 0 && !rebuildFailed,
			name: "installation files",
			detail: `${repair}${missing.length ? `missing ${missing.slice(0, 8).join(", ")}` : "build outputs present"}${missing.length || rebuildFailed ? `; run \`${command}\` (\`pancode doctor --fix\` rebuilds a checkout)` : ""}`,
			...(rebuilt ? { repaired: true } : {}),
		});
	}
	for (const process of staleRunningBuilds()) {
		const command = process.surface === "gui" ? "pancode gui background restart --if-idle" : "pancode";
		rows.push({
			ok: true,
			level: "warn",
			name: `running ${process.surface} ${process.pid}`,
			detail: `loaded build ${process.build} at ${process.root} is no longer the activated build; finish active work and restart this process; run \`${command}\``,
		});
	}

	return rows;
}
