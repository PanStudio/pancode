// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DomainBundle, DomainContext, DomainExtension } from "../../core/domain-loader.js";
import { effectiveSettings } from "../../core/settings-layers.js";
import { acceptInteropAgents, declineInteropAgents, interopProposals } from "./consent.js";
import type { InteropContract } from "./contract.js";
import { detectInteropAgents } from "./detect.js";
import { readInteropReport } from "./state.js";
import type { InteropReport } from "./types.js";

const EMPTY_REPORT: InteropReport = { version: 1, detectedAt: new Date(0).toISOString(), agents: [] };

export function createInteropBundle(context: DomainContext): DomainBundle<InteropContract> {
	let detected: InteropReport | null = null;
	const config = () => context.getContract("config");
	const extension: DomainExtension = {
		start() {
			return undefined;
		},
	};
	const contract: InteropContract = {
		async detect(input = {}) {
			detected = await detectInteropAgents(input, detected?.agents);
			return detected;
		},
		// A decision is written and read back, so the report an overlay rebuilds
		// from carries it: a declined row leaves the proposal list on the
		// keystroke rather than on the next detection.
		lastReport() {
			return detected ?? readInteropReport();
		},
		proposals(report) {
			return interopProposals(report, effectiveSettings(config()));
		},
		configured() {
			return effectiveSettings(config()).integrations.externalAgents.entries;
		},
		accept(ids) {
			const cfg = config();
			const result = acceptInteropAgents(ids, detected ?? readInteropReport() ?? EMPTY_REPORT, {
				readSettings: () => effectiveSettings(cfg),
				...(cfg?.update ? { writeSettings: (mutate) => cfg.update?.(mutate, "settings-ui") } : {}),
			});
			detected = readInteropReport() ?? detected;
			return result;
		},
		decline(ids) {
			const result = declineInteropAgents(ids, detected ?? readInteropReport() ?? EMPTY_REPORT);
			detected = readInteropReport() ?? detected;
			return result;
		},
	};
	return { extension, contract };
}
