// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The operator's `interface.linkedFolders`, read from the user settings file alone. The side rail's FOLDERS view and
 * the Windows Start-menu jump list both call this; it parses one YAML file and loads no project layer.
 */

import { isAbsolute, join } from "node:path";
import { parseSettingsText, readSettingsText } from "./settings-document.js";
import { isRecord } from "./type-guards.js";
import { resolvePancodeDirs } from "./xdg.js";

/** Absolute linked folders in the order the operator added them; an unreadable or invalid file yields none. */
export function readUserLinkedFolders(configDir: string = resolvePancodeDirs().config): string[] {
	const path = join(configDir, "settings.yaml");
	const text = readSettingsText(path);
	if (text.kind !== "ok") return [];
	const read = parseSettingsText(path, text.text);
	if (read.kind !== "parsed" || !isRecord(read.document)) return [];
	const ui = read.document.interface;
	const value = isRecord(ui) ? ui.linkedFolders : undefined;
	if (!Array.isArray(value)) return [];
	return [...new Set(value.filter((entry): entry is string => typeof entry === "string" && isAbsolute(entry)))];
}
