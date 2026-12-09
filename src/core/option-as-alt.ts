// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The operator's `interface.optionAsAlt`, read from the user settings file alone. PanTerm's config writer and the
 * graphical app's launcher call this before any session boots: it parses one YAML file, loads no project layer or
 * project code, and runs no other validator.
 */

import { join } from "node:path";
import { parseSettingsText, readSettingsText } from "./settings-document.js";
import { isRecord } from "./type-guards.js";
import {
	DEFAULT_OPTION_AS_ALT,
	isOptionAsAlt,
	OPTION_AS_ALT_VALUES,
	type OptionAsAlt,
} from "./views/keyboard-actions.js";
import { resolvePancodeDirs } from "./xdg.js";

/** The value to apply, and why the file's own value was not used when it was unreadable or invalid. */
export interface UserOptionAsAlt {
	value: OptionAsAlt;
	issue?: string;
}

export function readUserOptionAsAlt(configDir: string = resolvePancodeDirs().config): UserOptionAsAlt {
	const path = join(configDir, "settings.yaml");
	const text = readSettingsText(path);
	if (text.kind === "missing") return { value: DEFAULT_OPTION_AS_ALT };
	if (text.kind === "unreadable") return { value: DEFAULT_OPTION_AS_ALT, issue: `${path} is unreadable` };
	const read = parseSettingsText(path, text.text);
	if (read.kind !== "parsed") return { value: DEFAULT_OPTION_AS_ALT, issue: `${path} is not valid YAML` };
	const ui = isRecord(read.document) ? read.document.interface : undefined;
	const value = isRecord(ui) ? ui.optionAsAlt : undefined;
	if (value === undefined) return { value: DEFAULT_OPTION_AS_ALT };
	return isOptionAsAlt(value)
		? { value }
		: {
				value: DEFAULT_OPTION_AS_ALT,
				issue: `interface.optionAsAlt: expected ${OPTION_AS_ALT_VALUES.join(", ")}, got ${JSON.stringify(value)}`,
			};
}
