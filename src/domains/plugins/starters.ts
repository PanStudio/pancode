// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readLayeredSettings } from "../../core/settings-layers.js";
import { listInstalledPlugins } from "./state.js";

/** One first prompt on screen, with the pack that wrote it. */
export interface OfferedStarter {
	text: string;
	/** The skill or plugin the text comes from. */
	from: string;
}

/** Starters on screen in all, whatever is installed. */
const OFFERED_STARTERS = 3;

/**
 * The first prompts a home screen offers in `cwd` (#117). The packs installed last come first, each with its first
 * starter before any gives a second.
 *
 * Only a pack that would load now is asked, so a revoked, changed, disabled or unapproved one offers nothing, and
 * neither does an imported one before the operator trusts imports.
 */
export function offeredStarters(cwd = process.cwd()): OfferedStarter[] {
	const trustImports = readLayeredSettings(null).settings.integrations.hub.trustProjectImports;
	const packs = listInstalledPlugins(cwd)
		.filter((pack) => pack.loadable && pack.manifest?.pancode.starters && (pack.trust !== "foreign" || trustImports))
		.sort((a, b) => (b.provenance?.installedAt ?? "").localeCompare(a.provenance?.installedAt ?? ""))
		.slice(0, OFFERED_STARTERS);
	return Array.from({ length: OFFERED_STARTERS }, (_, turn) =>
		packs.flatMap((pack) => {
			const text = pack.manifest?.pancode.starters?.[turn];
			return text === undefined ? [] : [{ text, from: pack.id }];
		}),
	)
		.flat()
		.slice(0, OFFERED_STARTERS);
}
