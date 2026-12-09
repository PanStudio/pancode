// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readLayeredSettings } from "../../../../../src/core/settings-layers.js";
import { keyboardProjection } from "../../../../../src/core/views/keyboard-actions.js";
import type { TrustSurface } from "../../../contracts/review.js";
import type { SettingsReport } from "../../../contracts/settings.js";
import { projectSettingsRows } from "./settings-inspection-model.js";

/** The harness's own notice for a project file it ignored until trusted; it names the command that reviews it. */
const TRUST_NOTICE =
	/; project \S+ ignored\. Review with pancode config trust (safety|hooks|settings|extensions|plugins|handbook)\.$/u;
const GENERIC = "This settings source reported an issue. Inspect the named source locally for details.";

function issueRow(issue: ReturnType<typeof readLayeredSettings>["issues"][number]): SettingsReport["issues"][number] {
	const trust = issue.kind === undefined ? TRUST_NOTICE.exec(issue.message) : null;
	const surface = trust?.[1] as TrustSurface | undefined;
	if (surface !== undefined)
		return { origin: issue.origin, path: issue.path, kind: "trust", message: issue.message.slice(0, 512), surface };
	return { origin: issue.origin, path: issue.path, kind: issue.kind ?? "schema", message: GENERIC };
}

/** A user-layer issue that leaves the operator's keys unknown: the file unread, or either key rejected. */
const KEYBOARD_PATHS = /^(\(root\)|interface|interface\.optionAsAlt|interface\.keybindings(\..*)?)$/u;

/**
 * The keyboard projection is app-wide, so it reads the user layer alone whatever project is in scope;
 * the Option key also belongs to the operator's machine, which no project layer may set.
 */
function keyboardSettings(): NonNullable<SettingsReport["keyboard"]> {
	const user = readLayeredSettings(null);
	const issue = user.issues.find(
		(entry) =>
			entry.origin === "user" &&
			(entry.kind === "unreadable" || entry.kind === "syntax" || KEYBOARD_PATHS.test(entry.path)),
	);
	if (issue !== undefined) return { status: "unread", reason: `user settings: ${issue.path}` };
	const ui = user.settings.interface;
	return { status: "ready", projection: keyboardProjection(ui.keybindings, ui.optionAsAlt) };
}

export function inspectSettings(cwd: string | null): SettingsReport {
	const layered = readLayeredSettings(cwd);
	return {
		keyboard: keyboardSettings(),
		rows: projectSettingsRows(layered.settings, layered.sources),
		layers: layered.layers,
		issues: layered.issues.map(issueRow),
	};
}
