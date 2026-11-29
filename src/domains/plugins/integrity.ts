// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Both package engines use the same exact-tree framing, so a digest computed
// for one is directly comparable to a digest computed for the other. A plugin
// that declares a project folder (a template `hub new` copies into a new
// project) is hashed without it: the installed copy never holds that folder,
// and the manifest pins it with its own digest instead.
import { existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import {
	type ExtensionContentDigestOptions,
	type ExtensionContentDigestResult,
	extensionContentDigest,
	extensionContentDigestWithCapture,
} from "../extensions/integrity.js";

export const PLUGIN_EXTENSION_KEY = "dev.pancode";

/** A project folder is one plain top-level directory name. */
export function isProjectFolderName(name: string): boolean {
	return /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name) && name !== "plugin.json" && !name.endsWith(".");
}

/** The project folder a manifest's bytes declare, or undefined; malformed manifests declare none. */
export function declaredProjectFolder(manifestBytes: Buffer | string): string | undefined {
	try {
		const value: unknown = JSON.parse(manifestBytes.toString());
		const folder = (value as { extensions?: Record<string, { project?: { path?: unknown } }> }).extensions?.[
			PLUGIN_EXTENSION_KEY
		]?.project?.path;
		return typeof folder === "string" && isProjectFolderName(folder) ? folder : undefined;
	} catch {
		return undefined;
	}
}

function manifestBytes(root: string): Buffer | undefined {
	const file = path.join(root, "plugin.json");
	return existsSync(file) && lstatSync(file).isFile() ? readFileSync(file) : undefined;
}

export function pluginContentDigestWithCapture(
	root: string,
	options: ExtensionContentDigestOptions = {},
): ExtensionContentDigestResult {
	const before = manifestBytes(root);
	const folder = before ? declaredProjectFolder(before) : undefined;
	if (!folder) return extensionContentDigestWithCapture(root, options);
	const result = extensionContentDigestWithCapture(root, {
		...options,
		capture: [...new Set([...(options.capture ?? []), "plugin.json"])],
		exclude: [...(options.exclude ?? []), folder],
	});
	// The exclusion was read before hashing; the hashed manifest must be the one that declared it.
	if (!result.captured.get("plugin.json")?.equals(before as Buffer))
		throw new Error(`plugin.json changed while hashing: ${root}`);
	return result;
}

export function pluginContentDigest(root: string): string {
	return pluginContentDigestWithCapture(root).digest;
}

/** The exact-tree digest of a project folder, the value its manifest pins. */
export function projectFolderDigest(folder: string): string {
	return extensionContentDigest(folder);
}
