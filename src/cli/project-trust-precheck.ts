// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { parse as parseYaml } from "yaml";
import {
	captureProjectSurface,
	type ProjectSurfaceSnapshot,
	type ProjectTrustSurface,
} from "../core/workspace-trust.js";

export const PROJECT_TRUST_CARD_SURFACES: ReadonlyArray<ProjectTrustSurface> = [
	"settings",
	"safety",
	"hooks",
	"extensions",
	"plugins",
];

export interface ProjectTrustPrecheck {
	hasUntrustedSurface: boolean;
	hasTrustedProjectConnections: boolean;
}

function snapshotHasProjectConnections(snapshot: ProjectSurfaceSnapshot | null): boolean {
	if (snapshot === null) return false;
	for (const file of snapshot.files) {
		if (file.text === null) continue;
		try {
			const blob = parseYaml(file.text) as unknown;
			const connections = (blob as { connections?: unknown } | null)?.connections;
			if (
				Array.isArray(connections) &&
				connections.some((connection) => typeof (connection as { id?: unknown } | null)?.id === "string")
			) {
				return true;
			}
		} catch {
			// Unparseable settings files define no project connections.
		}
	}
	return false;
}

/**
 * Cheap precheck over `captureProjectSurface` so interactive startup imports `./project-trust-card.js`
 * (MCP barrel, hooks, safety project policy) only when an untrusted surface exists or trusted project
 * settings declare connections whose credential status needs launch notices.
 */
export function precheckProjectTrust(cwd: string): ProjectTrustPrecheck {
	let hasUntrustedSurface = false;
	let trustedSettings: ProjectSurfaceSnapshot | null = null;
	for (const surface of PROJECT_TRUST_CARD_SURFACES) {
		const snapshot = captureProjectSurface(cwd, surface);
		if (snapshot.verdict === "trusted") {
			if (surface === "settings") trustedSettings = snapshot;
			continue;
		}
		if (snapshot.files.some((file) => file.text !== null || file.error !== undefined)) {
			hasUntrustedSurface = true;
			break;
		}
	}
	return {
		hasUntrustedSurface,
		hasTrustedProjectConnections: !hasUntrustedSurface && snapshotHasProjectConnections(trustedSettings),
	};
}
