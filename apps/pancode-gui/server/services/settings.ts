// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Value } from "typebox/value";
import { ConfigGraph, SettingsReport } from "../../contracts/settings.js";
import { SettingsControls, type SettingWrite, SettingWritten } from "../../contracts/settings-controls.js";
import { AcpRoutesGetResult, type AcpRoutesSetParams } from "../../contracts/wire.js";
import type { WorkerHost } from "../worker/host.js";
import { AppProblem } from "./problem.js";
import type { WorkspaceService } from "./workspaces.js";

/** The setting that bounds how many turns the app runs at once; the supervisor reads it. */
const TURN_CAPACITY_SETTING = "interface.guiTurnCapacity";
/** The effective turn limit in a controls projection, or undefined when the projection does not carry it. */
function turnCapacitySetting(controls: SettingsControls): number | undefined {
	const control = controls.controls.find((entry) => entry.path === TURN_CAPACITY_SETTING);
	return control ? Number(control.value) : undefined;
}

/** Where the app's own turn limit resolves, and what applies it. */
export type TurnLimit = {
	/** One server runs turns for every workspace, so the limit resolves where no project layer applies. */
	cwd: () => Promise<string>;
	apply: (capacity: number) => void;
	/** A read that fails leaves the limit as it was. */
	failed: (error: unknown) => void;
};

export class SettingsService {
	constructor(
		private readonly reads: WorkerHost,
		private readonly workspaces: WorkspaceService,
		private readonly ops?: WorkerHost,
		private readonly turnLimit?: TurnLimit,
	) {}
	/**
	 * Reads the app's turn limit and applies it. The startup read is `background`: nobody waits on it, so it must
	 * not cost a request a cold reads lane. A write's re-read is a request, since its 200 waits for it.
	 */
	async applyTurnCapacity(options: { background?: boolean } = {}) {
		if (!this.turnLimit) return;
		try {
			const capacity = turnCapacitySetting(await this.readControls({ cwd: await this.turnLimit.cwd() }, options));
			if (capacity !== undefined) this.turnLimit.apply(capacity);
		} catch (error) {
			this.turnLimit.failed(error);
		}
	}
	/** The workspace's layered controls, or the user layer alone when none is named. */
	async controls(workspaceId?: string) {
		return this.readControls(await this.scope(workspaceId));
	}
	private async readControls(scope: { cwd?: string }, options: { background?: boolean } = {}) {
		const report = await this.reads.call("settings.controls", scope, options);
		if (!Value.Check(SettingsControls, report))
			throw new AppProblem("unavailable", "Settings controls returned an invalid projection.");
		return report;
	}
	/** No workspace means no project layers: the read and the write see the user layer alone. */
	private async scope(workspaceId?: string): Promise<{ cwd?: string }> {
		return workspaceId === undefined ? {} : { cwd: (await this.workspaces.get(workspaceId)).path };
	}
	private get writer(): WorkerHost {
		if (!this.ops) throw new AppProblem("unsupported", "This server was started without a settings writer.");
		return this.ops;
	}
	/** Writes are serial in the ops lane and land in the user layer only. */
	async write(workspaceId: string | undefined, write: SettingWrite) {
		const result = await this.writer.call("settings.write", { ...(await this.scope(workspaceId)), write });
		if (!Value.Check(SettingWritten, result))
			throw new AppProblem("unavailable", "Settings write returned an invalid projection.");
		// The next turn after a 200 must already see the new limit, so the supervisor is updated first.
		if (result.changed.some((row) => row.path === TURN_CAPACITY_SETTING)) await this.applyTurnCapacity();
		return result;
	}
	async settings(workspaceId?: string) {
		const report = await this.reads.call("settings.read", await this.scope(workspaceId));
		if (!Value.Check(SettingsReport, report))
			throw new AppProblem("unavailable", "Settings returned an invalid projection.");
		return report;
	}
	/** The preset routing view; no workspace reads the user layer alone. */
	async routing(workspaceId: string | null) {
		return this.reads.call("routing.read", workspaceId === null ? {} : await this.scope(workspaceId));
	}
	/** Writes routes for everywhere or for the workspace's folder, in the same serial lane as `write`. */
	async writeRouting(workspaceId: string | null, request: AcpRoutesSetParams): Promise<AcpRoutesGetResult> {
		const scope = await this.scope(workspaceId ?? undefined);
		const table = await this.writer.call("routing.write", { ...scope, request });
		if (!Value.Check(AcpRoutesGetResult, table))
			throw new AppProblem("unavailable", "The routes write returned an invalid table.");
		return table;
	}
	/** `null` reads the graph where no project layer applies. */
	async graph(workspaceId: string | null) {
		const cwd = await this.workspaces.cwd(workspaceId);
		const report = await this.reads.call("config.graph", { cwd }, { deadlineMs: 15_000 });
		if (!Value.Check(ConfigGraph, report))
			throw new AppProblem("unavailable", "Configuration inspection returned an invalid projection.");
		return workspaceId === null ? withoutProjectLayers(report) : report;
	}
}

/**
 * With no workspace open the graph is read at the installation's own directory, which is not a project, so the
 * project-scoped roots it finds there are dropped rather than counted as a project's (gui-verify 8).
 */
function withoutProjectLayers(graph: ConfigGraph): ConfigGraph {
	const entries = graph.entries.filter((entry) => !entry.scope.startsWith("project"));
	return { ...graph, categories: [...new Set(entries.map((entry) => entry.category))].sort(), entries };
}
