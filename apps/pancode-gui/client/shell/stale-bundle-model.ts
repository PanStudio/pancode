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
	const differentVersion = bundle && server && bundle !== server;
	if (bundleBuild && serverBuild ? bundleBuild === serverBuild : !differentVersion) return null;
	return {
		title: differentVersion
			? `This window runs PanCode ${bundle}, and the server runs ${server}.`
			: `This window runs a different build of PanCode${server ? ` ${server}` : ""}.`,
		detail: "Reload this window to use the build the server runs.",
	};
}

/** An overview still loading after reconnect is not evidence that the server is idle. */
export function canAutoReloadStale(input: { hasDraft: boolean; hasRunningTurn: boolean | undefined }): boolean {
	return !input.hasDraft && input.hasRunningTurn === false;
}
