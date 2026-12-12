// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Whether this window runs a bundle built for another build (or version, when no build id was stamped)
 * than the server it talks to: an open tab keeps its old bundle across an upgrade, and an old bundle
 * misreads the new server's answers.
 */
export function staleBundle(
	bundle: string | null,
	server: string | null | undefined,
	bundleBuild?: string | null,
	serverBuild?: string | null,
): { title: string; detail: string } | null {
	if (bundleBuild && serverBuild) {
		if (bundleBuild === serverBuild) return null;
		if (bundle && server && bundle !== server) {
			return {
				title: `This window runs PanCode ${bundle}, and the server runs ${server}.`,
				detail: "Reload this window to use the version the server runs. It does not reload on its own.",
			};
		}
		return {
			title: server
				? `This window runs an older build of PanCode ${server}.`
				: "This window runs an older build of PanCode.",
			detail: "Reload this window to use the build the server runs.",
		};
	}
	if (!bundle || !server || bundle === server) return null;
	return {
		title: `This window runs PanCode ${bundle}, and the server runs ${server}.`,
		detail: "Reload this window to use the version the server runs. It does not reload on its own.",
	};
}

/** True when an outdated page may reload on its own without discarding unsent text or interrupting a turn. */
export function canAutoReloadStale(input: { hasUnsentText: boolean; hasRunningTurn: boolean }): boolean {
	return !input.hasUnsentText && !input.hasRunningTurn;
}
