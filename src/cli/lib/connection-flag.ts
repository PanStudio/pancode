// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { loadDomains } from "../../core/domain-loader.js";
import { ConfigDomainModule } from "../../domains/config/module.js";
import { ProvidersDomainModule } from "../../domains/providers/module.js";

/** Why `--connection <id>` cannot run here, or null. Dispatch skips a route it cannot use and runs the saved one. */
export async function connectionFlagProblem(id: string | undefined): Promise<string | null> {
	if (id === undefined) return null;
	const loaded = await loadDomains([ConfigDomainModule, ProvidersDomainModule]);
	try {
		const status = loaded
			.getContract("providers")
			?.list()
			.find((entry) => entry.connection.id === id);
		if (status === undefined) return `unknown connection '${id}'; \`pancode connections\` lists the configured ones`;
		return status.available ? null : `connection '${id}' cannot run: ${status.reason}; run \`pancode doctor\``;
	} finally {
		await loaded.stop();
	}
}
