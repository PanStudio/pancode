// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Light metadata for every top-level command, one literal dynamic import per
 * key so the bundler gives each spec its own chunk and nothing here loads a
 * command implementation. Root help and `help --json` read specs only (spec
 * stubs per CLI lane L0; each stub passes to the lane that owns its command).
 *
 * The keys are the `COMMAND_HANDLERS` keys in `src/cli/index.ts`; a command
 * added there gets its stub and row here. `hidden` marks what the default root
 * help leaves out.
 */
import type { CommandSpec, FlagSpec, LeafFlagsSpec } from "../lib/help.js";

interface CommandSpecLeaf {
	readonly path: ReadonlyArray<string>;
	readonly summary: string;
	readonly usage?: string;
}

interface CommandSpecModule {
	readonly spec: CommandSpec;
	readonly leaves?: ReadonlyArray<CommandSpecLeaf>;
	readonly leafFlags?: ReadonlyArray<LeafFlagsSpec>;
}

interface SpecTreeTop {
	readonly name: string;
	readonly summary: string;
	readonly hidden: boolean;
	readonly usage?: string;
}

interface SpecTreeLeaf {
	readonly summary: string;
	readonly usage?: string;
}

interface SpecTree {
	readonly tops: ReadonlyArray<SpecTreeTop>;
	readonly nested: ReadonlyMap<string, SpecTreeLeaf>;
	readonly leafFlags: ReadonlyMap<string, ReadonlyArray<FlagSpec>>;
}

export const COMMAND_SPECS = {
	acp: () => import("./acp.js"),
	auth: () => import("./auth.js"),
	config: () => import("./config.js"),
	configure: () => import("./configure.js"),
	connections: () => import("./connections.js"),
	routes: () => import("./routes.js"),
	models: () => import("./models.js"),
	agents: () => import("./agents.js"),
	evidence: () => import("./evidence.js"),
	memory: () => import("./memory.js"),
	claims: () => import("./claims.js"),
	semantic: () => import("./semantic.js"),
	usage: () => import("./usage.js"),
	analytics: () => import("./analytics.js"),
	telemetry: () => import("./telemetry.js"),
	report: () => import("./report.js"),
	session: () => import("./session.js"),
	systemone: () => import("./systemone.js"),
	extensions: () => import("./extensions.js"),
	fleet: () => import("./fleet.js"),
	playbook: () => import("./playbook.js"),
	hub: () => import("./hub.js"),
	tasks: () => import("./tasks.js"),
	mcp: () => import("./mcp.js"),
	store: () => import("./store.js"),
	verifiers: () => import("./verifiers.js"),
	gui: () => import("./gui.js"),
	archive: () => import("./archive.js"),
	context: () => import("./context.js"),
	run: () => import("./run.js"),
	programs: () => import("./programs.js"),
	interop: () => import("./interop.js"),
	doctor: () => import("./doctor.js"),
	paths: () => import("./paths.js"),
	setup: () => import("./setup.js"),
	reset: () => import("./reset.js"),
	uninstall: () => import("./uninstall.js"),
	upgrade: () => import("./upgrade.js"),
	version: () => import("./version.js"),
	worker: () => import("./worker.js"),
	"remote-tab": () => import("./remote-tab.js"),
	help: () => import("./help.js"),
	schema: () => import("./schema.js"),
} as const satisfies Readonly<Record<string, () => Promise<CommandSpecModule>>>;

/**
 * Load every command spec and merge its declared leaves over `NESTED_LEAVES`, resolving each leaf's
 * synopsis once so root `--help --all` and `help --json` read the same tree without loading any command.
 */
export async function specTree(): Promise<SpecTree> {
	const { NESTED_LEAVES, TOP_LEVEL_USAGE } = await import("./manifest.js");
	const nested = new Map<string, SpecTreeLeaf>();
	for (const [path, summary, usage] of NESTED_LEAVES) {
		nested.set(path, { summary, ...(usage.length > 0 ? { usage } : {}) });
	}
	const tops: SpecTreeTop[] = [];
	const leafFlags = new Map<string, ReadonlyArray<FlagSpec>>();
	for (const [name, load] of Object.entries(COMMAND_SPECS)) {
		const module: CommandSpecModule = await load();
		const topUsage = TOP_LEVEL_USAGE[name];
		tops.push({
			name,
			summary: module.spec.summary,
			hidden: module.spec.hidden,
			...(topUsage !== undefined ? { usage: topUsage } : {}),
		});
		if (module.leafFlags !== undefined) {
			for (const item of module.leafFlags) leafFlags.set(item.path.join(" "), item.flags);
		}
		if (module.leaves !== undefined) {
			for (const leaf of module.leaves) {
				const key = leaf.path.join(" ");
				const usage = leaf.usage !== undefined && leaf.usage.length > 0 ? leaf.usage : nested.get(key)?.usage;
				nested.set(key, {
					summary: leaf.summary,
					...(usage !== undefined ? { usage } : {}),
				});
			}
		}
	}
	return { tops, nested, leafFlags };
}
