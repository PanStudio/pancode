import { createHash } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { PINNED_PROGRAMS, type PinnedProgram } from "../../../../src/lib/programs/index.js";
import type { WorkerSettings } from "../../server/worker/protocol.js";

export { PINNED_PROGRAMS };
export function fixtureOptions(settings: WorkerSettings = {}) {
	const original = PINNED_PROGRAMS.find((tool) => tool.id === "asciinema");
	if (!original) throw new Error("Asciinema pin is missing from the tool registry.");
	const bytes = Buffer.from(`#!/bin/sh\nprintf 'asciinema ${original.version}\\n'\n`);
	const doc = Buffer.from("Fabricated fixture license; no upstream executable is downloaded.\n");
	const url = "https://fixture.invalid/asciinema";
	const docUrl = "https://fixture.invalid/LICENSE";
	const entry: PinnedProgram = {
		...original,
		summary: "Fabricated install fixture · isolated scratch home",
		downloads: {
			"linux-x64": {
				url,
				sha256: createHash("sha256").update(bytes).digest("hex"),
				archive: "raw",
				binaryMembers: { asciinema: "" },
				documentMembers: [],
			},
		},
		documents: [{ name: "LICENSE", url: docUrl, sha256: createHash("sha256").update(doc).digest("hex") }],
	};
	return {
		pins: PINNED_PROGRAMS.map((tool) => (tool.id === "asciinema" ? entry : tool)),
		fetcher: async (requested: string) => {
			await setTimeout(settings.installDelayMs ?? 30);
			if (settings.failInstall) throw new Error("Injected download failure with private-stderr-sentinel");
			if (requested === url) return bytes;
			if (requested === docUrl) return doc;
			throw new Error("Fixture mode downloads only the fabricated asciinema tool.");
		},
	};
}
