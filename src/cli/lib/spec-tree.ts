// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Load every command spec module and collect its top-level spec, declared leaves and curated `leafFlags`.
 * Root `--help --all` and `help --json` both read this tree so neither loads any command implementation.
 */
import type {
	CommandSpec,
	CommandSpecLoaders,
	CommandSpecModule,
	FlagSpec,
	ManifestFlag,
	ManifestPositional,
} from "./help.js";

interface SpecTreeTop {
	readonly name: string;
	readonly spec: CommandSpec;
	readonly positionals?: ReadonlyArray<ManifestPositional>;
	readonly flags?: ReadonlyArray<ManifestFlag>;
}

interface SpecTree {
	readonly tops: ReadonlyArray<SpecTreeTop>;
	readonly nested: ReadonlyMap<string, CommandSpec>;
	readonly leafFlags: ReadonlyMap<string, ReadonlyArray<FlagSpec>>;
}

/** Load every command spec in declaration order and collect top-level specs, nested leaves and curated flags. */
export async function specTree(specs: CommandSpecLoaders): Promise<SpecTree> {
	const tops: SpecTreeTop[] = [];
	const nested = new Map<string, CommandSpec>();
	const leafFlags = new Map<string, ReadonlyArray<FlagSpec>>();
	for (const [name, load] of specs) {
		const module: CommandSpecModule = await load();
		tops.push({
			name,
			spec: module.spec,
			...(module.positionals !== undefined ? { positionals: module.positionals } : {}),
			...(module.flags !== undefined ? { flags: module.flags } : {}),
		});
		if (module.leafFlags !== undefined) {
			for (const item of module.leafFlags) leafFlags.set(item.path.join(" "), item.flags);
		}
		if (module.leaves !== undefined) {
			for (const leaf of module.leaves) nested.set(leaf.path.join(" "), leaf);
		}
	}
	return { tops, nested, leafFlags };
}
