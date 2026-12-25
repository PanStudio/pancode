// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { accessSync, chmodSync, constants, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { SETTINGS_FILE_MODE } from "./defaults.js";
import { isSameOrDescendant } from "./path-containment.js";
import { safeResourceBackupPath, safeResourceWrite } from "./safe-resource-write.js";

/**
 * Save the user settings file. When settings.yaml is a link, the file it names is replaced and the link stays, so a
 * person who keeps it in a dotfiles repository finds the change there, in a file that keeps its mode.
 *
 * `safeResourceWrite` replaces a link, which is right for the files PanCode owns and for a project's `.pancode`, where a
 * link comes with the checkout and could aim anywhere. No checkout can place this one: it lies in the person's own config
 * root. The write still lands only on an existing file inside their home. Any other link is refused, because replacing it
 * would part the settings from the file they are kept in without a word.
 */
export function writeUserSettings(file: string, text: string, options: { backup?: boolean } = {}): void {
	const target = linkedSettingsFile(file);
	const mode = target === null ? SETTINGS_FILE_MODE : statSync(target).mode & 0o777;
	safeResourceWrite(target ?? file, text, {
		encoding: "utf8",
		mode,
		// The copy stays beside the link: it is PanCode's, not the repository's.
		backup: options.backup === true && { path: safeResourceBackupPath(file) },
		// The umask narrows the mode a file is created with.
		beforeRename: ({ tempPath }) => chmodSync(tempPath, mode),
	});
}

/** The file a linked settings.yaml names, or null for a file that is no link. Throws when a save must not go there. */
function linkedSettingsFile(file: string): string | null {
	if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() !== true) return null;
	const refuse = (why: string, next: string): never => {
		throw new Error(`nothing was saved: ${file} is a link to ${readlinkSync(file)}, ${why}; ${next}`);
	};
	let target: string;
	try {
		target = realpathSync(file);
	} catch {
		return refuse("which does not exist", "create that file or remove the link, then save again");
	}
	if (!isSameOrDescendant(target, realpathSync(homedir()))) {
		return refuse("outside your home folder", "edit that file yourself, or put a copy of it in place of the link");
	}
	if (!statSync(target).isFile()) return refuse("which is not a file", "point the link at a settings file");
	try {
		accessSync(target, constants.W_OK);
		accessSync(dirname(target), constants.W_OK);
	} catch {
		return refuse("which PanCode may not write", `make ${target} and its folder writable, then save again`);
	}
	return target;
}
