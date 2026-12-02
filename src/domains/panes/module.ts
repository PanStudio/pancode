// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { DomainModule } from "../../core/domain-loader.js";
import { createMuxBundle, detectMuxFor, type MuxDomainOptions } from "./extension.js";
import { PanesManifest } from "./manifest.js";

/** Parameterized module for callers that gate panes off or on explicitly. */
export function createMuxDomainModule(options: MuxDomainOptions): DomainModule<"panes"> {
	// An idle pane host answers a ping on its next 100 ms tick. Asked when the module is listed, the answer arrives
	// while the domains ahead of this one load; asked from the loader, every domain behind it waited out the tick.
	const detecting = detectMuxFor(options);
	// A failure belongs to the loader, which awaits this same promise; until then it must not count as unhandled.
	detecting.catch(() => undefined);
	return {
		manifest: PanesManifest,
		createExtension: async (context) => {
			let result = await detecting;
			// Cold plugin and skill discovery in earlier domains (notably on Windows NTFS) can starve the event loop past
			// the eager ping's 1 s timeout; retry once now that the loader has reached this domain.
			if (result.detection.socketPath === null && result.detection.candidates.length > 0) {
				result = await detectMuxFor(options);
			}
			return createMuxBundle(context, options, Promise.resolve(result));
		},
	};
}
