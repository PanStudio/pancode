// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	buildProjectTrustCard,
	formatTrustProjectCardFailure,
	type ProjectTrustCardModel,
	trustProjectCard,
	untrustedProjectMcpServers,
} from "../cli/project-trust-card.js";
import { GLYPH } from "../core/glyphs.js";
import { MCP_TRUST_ACTION_CLASSES } from "../domains/mcp/index.js";
import { collapseHomePath } from "./theme/labels.js";

const PROJECT_CONFIG_INACTIVE = `Project configuration not active ${GLYPH.sep} /trust reviews it`;
const PROJECT_CONFIG_PENDING_RESTART = `Project configuration trusted ${GLYPH.sep} restart PanCode to apply it`;

function collapseNoticeText(text: string): string {
	return text.replace(/\s+/gu, " ").trim();
}

interface ProjectTrustSessionDeps {
	cwd: () => string;
	/** Mount the card; `done(true)` is Trust all. False when another overlay holds the screen. */
	openCard: (model: ProjectTrustCardModel, done: (trusted: boolean) => void, action?: "restart" | "move") => boolean;
	/** `/restart`, which refuses and says why while a turn or a dispatch is running. */
	restart: () => void;
	notice: (level: "info" | "warn", text: string) => void;
	/** The header reminder changed; ask for a frame. */
	onChange: () => void;
	/** Defers the first read off the boot path. Defaults to the next turn of the event loop. */
	schedule?: (run: () => void) => void;
}

export interface ProjectTrustSession {
	/** The header's line, or null when the project's configuration is active or absent. Never reads the disk. */
	reminder(): string | null;
	/** `/trust`: the card for whatever is untrusted now, or a notice that nothing is. */
	open(): void;
	/** After `/reload`: raise the card when a surface is new or changed since this session last declined it. */
	reloaded(): void;
	/**
	 * Review and trust any untrusted project configuration in `folder` before `/cwd` moves there (#31).
	 * Leaves the current folder's declined map, pending-restart state and header reminder untouched.
	 */
	confirmFolder(folder: string): Promise<"none" | "trusted" | "declined" | "busy" | "failed">;
}

/**
 * The in-session half of the project trust card. The launch card runs before the
 * session exists; this one is reached by `/trust` and by `/reload`, and keeps the
 * header honest about project configuration that is not applied.
 *
 * What is untrusted when the session starts counts as declined: the operator
 * either chose "Open without it" at launch or had no card to answer.
 */
export function createProjectTrustSession(deps: ProjectTrustSessionDeps): ProjectTrustSession {
	const declined = new Map<string, string | null>();
	let reminder: string | null = null;
	let pendingRestart = false;

	const read = (): ProjectTrustCardModel | null => {
		try {
			return buildProjectTrustCard(deps.cwd());
		} catch (error) {
			deps.notice(
				"warn",
				`Project configuration cannot be read: ${error instanceof Error ? error.message : String(error)}`,
			);
			return null;
		}
	};
	const settle = (model: ProjectTrustCardModel | null): void => {
		const next = pendingRestart ? PROJECT_CONFIG_PENDING_RESTART : model === null ? null : PROJECT_CONFIG_INACTIVE;
		if (next === reminder) return;
		reminder = next;
		deps.onChange();
	};
	const decline = (model: ProjectTrustCardModel): void => {
		for (const item of model.surfaces) declined.set(item.surface, item.snapshot.contentHash);
	};
	const show = (model: ProjectTrustCardModel): void => {
		const opened = deps.openCard(model, (trusted) => {
			if (!trusted) {
				decline(model);
				return;
			}
			const recorded = trustProjectCard(model);
			const failure = formatTrustProjectCardFailure(recorded);
			if (recorded.trusted.length === 0) {
				if (failure !== null) deps.notice("warn", failure);
				return;
			}
			pendingRestart = true;
			settle(null);
			if (failure !== null) deps.notice("warn", failure);
			const remainingMcp = model.untrustedMcp ?? [];
			const trustedLabel = failure === null ? "Project configuration" : `Project ${recorded.trusted.join(", ")}`;
			deps.notice(
				"info",
				remainingMcp.length > 0
					? `${trustedLabel} trusted ${GLYPH.sep} restarting to apply it. Untrusted MCP server(s) still need /mcp trust: ${remainingMcp.map((s) => `${s.id} (${s.scope})`).join(", ")}.`
					: `${trustedLabel} trusted ${GLYPH.sep} restarting to apply it`,
			);
			deps.restart();
		});
		if (!opened) deps.notice("warn", "Close the open panel first, then run /trust.");
	};

	(deps.schedule ?? ((run) => void setTimeout(run, 0).unref?.()))(() => {
		const model = read();
		if (model !== null) decline(model);
		settle(model);
	});

	return {
		reminder: () => reminder,
		open() {
			const model = read();
			settle(model);
			if (model === null) {
				const pendingMcp = untrustedProjectMcpServers(deps.cwd());
				deps.notice(
					"info",
					pendingMcp.length > 0
						? `No project configuration is waiting for /trust. Untrusted MCP server(s): ${pendingMcp.map((s) => `${s.id} (${s.scope})`).join(", ")}. Trust them with /mcp trust <id> [${MCP_TRUST_ACTION_CLASSES.join("|")}], then /mcp trust <id> --surface and /reload mcp.`
						: "No project configuration is waiting for trust.",
				);
				return;
			}
			show(model);
		},
		reloaded() {
			const model = read();
			settle(model);
			if (model === null) return;
			if (model.surfaces.some((item) => declined.get(item.surface) !== item.snapshot.contentHash)) show(model);
		},
		async confirmFolder(folder) {
			const shownFolder = collapseHomePath(folder);
			try {
				// Read the destination directly rather than through `read()`, which converts errors to null (#31).
				const model = buildProjectTrustCard(folder);
				if (model === null) return "none";
				const decision = await new Promise<"trusted" | "declined" | "busy">((resolve) => {
					let settled = false;
					const finish = (outcome: "trusted" | "declined" | "busy"): void => {
						if (settled) return;
						settled = true;
						resolve(outcome);
					};
					const opened = deps.openCard(model, (trusted) => finish(trusted ? "trusted" : "declined"), "move");
					if (!opened) finish("busy");
				});
				if (decision === "busy") {
					deps.notice("warn", "Close the open panel first, then run /cwd again.");
					return "busy";
				}
				if (decision === "declined") {
					deps.notice(
						"warn",
						collapseNoticeText(`Move cancelled: the project configuration in ${shownFolder} was not trusted.`),
					);
					return "declined";
				}
				const recorded = trustProjectCard(model);
				const failure = formatTrustProjectCardFailure(recorded);
				if (recorded.trusted.length === 0) {
					deps.notice(
						"warn",
						collapseNoticeText(failure ?? `Project configuration in ${shownFolder} could not be trusted.`),
					);
					return "failed";
				}
				if (failure !== null) deps.notice("warn", collapseNoticeText(failure));
				return "trusted";
			} catch (error) {
				deps.notice(
					"warn",
					collapseNoticeText(
						`Project configuration in ${shownFolder} cannot be trusted: ${error instanceof Error ? error.message : String(error)}`,
					),
				);
				return "failed";
			}
		},
	};
}
