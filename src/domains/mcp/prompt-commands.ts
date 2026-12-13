// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readMcpServerCatalog } from "./metadata-cache.js";
import { isMcpPromptCommandName } from "./resources.js";
import { canonicalProjectRoot, resolveMcpServers } from "./trust.js";

/** `<id>:<prompt>` for every prompt a trusted server's recorded catalog lists; no server is launched. */
export function recordedMcpPromptCommands(cwd: string): Set<string> {
	const names = new Set<string>();
	for (const server of resolveMcpServers({ cwd }).servers) {
		if (server.trust.status !== "trusted") continue;
		const catalog = readMcpServerCatalog({
			projectRoot: canonicalProjectRoot(cwd),
			scope: server.scope,
			declarationPath: server.path,
			serverId: server.id,
			digest: server.digest,
			cwd: server.cwd,
		});
		for (const prompt of catalog?.prompts?.prompts ?? []) {
			if (isMcpPromptCommandName(prompt.name)) names.add(`${server.id}:${prompt.name}`);
		}
	}
	return names;
}
