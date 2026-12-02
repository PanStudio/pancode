// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { accessSync, constants } from "node:fs";
import { readSettings } from "../core/config.js";
import { detectEditorTerminal, EDITOR_TERMINAL_PANES_SETTING } from "../core/editor-terminal.js";
import { isPancodeHostSocket } from "../core/pane-host-socket.js";
import { resolvePancodeDirs } from "../core/xdg.js";
import type { DoctorFinding } from "../domains/install/doctor.js";
import { detectMux } from "../domains/panes/index.js";
import { telemetryRunsDirectory } from "../domains/telemetry/index.js";
import { findPinnedProgram, programStatus } from "../lib/programs/index.js";
import { paneHostFinding } from "./doctor-programs.js";
import { workspaceEligibility } from "./workspace-launch.js";

/**
 * The panes section of `pancode doctor`.
 *
 * No row is an error. Panes are optional: an operator who never wanted them has
 * a healthy install without them, and doctor's exit code answers "is this
 * install healthy". The rows that would be errors elsewhere are warnings that
 * name the next step instead.
 */

const PANE_HOST_TOOL_ID = "herdr";

function journalWritabilityFinding(root = telemetryRunsDirectory(resolvePancodeDirs().state)): DoctorFinding {
	try {
		accessSync(root, constants.W_OK);
		return { ok: true, name: "panes journal dir", detail: `${root} is writable` };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { ok: true, name: "panes journal dir", detail: `${root} has no run journal yet` };
		}
		return {
			ok: true,
			level: "warn",
			name: "panes journal dir",
			detail: `${root} is absent or not writable (${error instanceof Error ? error.message : String(error)}); \`pancode fleet view\` will have no transcript to follow`,
		};
	}
}

/**
 * The `panes mode` row: what a bare `pancode` started from this
 * environment would do. It asks the launcher's own eligibility rule
 * (workspace-launch.ts), because inside the operator's own herdr a bare launch
 * opens PanCode's private host nested in the pane. Doctor may itself be piped
 * (`--json`), so the rule is asked about a launch from a terminal.
 * `host` is the detection the boot gets inside PanCode's own pane host, and is
 * null outside one.
 */
export function panesModeFinding(
	env: NodeJS.ProcessEnv,
	host: { mode: string; reason: string } | null,
	options: { allowEditorTerminal?: boolean } = {},
): DoctorFinding {
	const name = "panes mode";
	const allowEditorTerminal = options.allowEditorTerminal === true;
	const editor = detectEditorTerminal(env);
	const eligibility = workspaceEligibility({
		options: {},
		env,
		stdinIsTTY: true,
		stdoutIsTTY: true,
		insidePancodeHost: isPancodeHostSocket(env.HERDR_SOCKET_PATH),
		allowEditorTerminal,
	});
	if (eligibility.kind === "open" && !eligibility.nested) {
		const override =
			editor !== null ? ` (enabled in ${editor.name} integrated terminal by \`${EDITOR_TERMINAL_PANES_SETTING}\`)` : "";
		return {
			ok: true,
			name,
			detail: `PanCode's private pane host opens with bare \`pancode\`${override}; this command is not running inside one`,
		};
	}
	if (eligibility.kind === "open") {
		const override =
			editor !== null ? ` (enabled in ${editor.name} integrated terminal by \`${EDITOR_TERMINAL_PANES_SETTING}\`)` : "";
		return {
			ok: true,
			level: "ok",
			name,
			detail: `nested; bare \`pancode\` opens PanCode's private pane host inside this herdr pane with the prefix ctrl+shift+b${override}`,
		};
	}
	if (host === null) {
		if (eligibility.editor !== undefined) {
			return {
				ok: true,
				name,
				detail: `plain; bare \`pancode\` stays in this terminal (${eligibility.reason}); use \`/view\`, or set \`${EDITOR_TERMINAL_PANES_SETTING}: true\` (restart)`,
			};
		}
		return { ok: true, name, detail: `plain; bare \`pancode\` stays in this terminal (${eligibility.reason})` };
	}
	// A boot inside PanCode's own host stays in this pane and joins it.
	return {
		ok: true,
		level: host.mode === "none" ? "warn" : "ok",
		name,
		detail: `${host.mode}; bare \`pancode\` stays in this pane (${eligibility.reason}) and joins its host: ${host.reason}`,
	};
}

export async function panesFindings(env: NodeJS.ProcessEnv = process.env): Promise<DoctorFinding[]> {
	let layoutRow: DoctorFinding = {
		ok: true,
		name: "panes layout",
		detail: "off",
	};
	let allowEditorTerminal = false;
	const editor = detectEditorTerminal(env);
	try {
		const panes = readSettings().interface.panes;
		allowEditorTerminal = panes.inEditorTerminal;
		if (panes.layout !== "off") {
			const inactive =
				editor !== null && !allowEditorTerminal && env.HERDR_ENV !== "1"
					? `; inactive in ${editor.name} integrated terminal`
					: "";
			layoutRow = {
				ok: true,
				name: "panes layout",
				detail: `${panes.layout} at boot (workers dock ${(panes.workers.ratio * 100).toFixed(0)}%, board dock ${(panes.board.ratio * 100).toFixed(0)}%, files dock ${(panes.files.ratio * 100).toFixed(0)}%${inactive})`,
			};
		}
	} catch {
		// An unreadable settings file is already reported by the settings row;
		// this section answers on the shipped default (off) rather than throwing.
	}

	// Outside PanCode's own pane host there is no host socket to expect: bare
	// `pancode` opens its own host (or nests one inside the operator's herdr).
	if (env.HERDR_ENV !== "1" || !isPancodeHostSocket(env.HERDR_SOCKET_PATH)) {
		return [panesModeFinding(env, null, { allowEditorTerminal }), layoutRow];
	}

	// Detection is the same path the interactive boot runs, so this row is the
	// answer that boot would get. It opens a socket and nothing else: no file is
	// created and no pane is touched.
	const { detection, client } = await detectMux({ enabled: "auto", env });
	await client?.close().catch(() => undefined);

	const candidates = detection.candidates;
	const findings: DoctorFinding[] = [
		panesModeFinding(env, detection, { allowEditorTerminal }),
		{
			ok: true,
			level: detection.socketPath === null ? "warn" : "ok",
			name: "panes socket",
			detail:
				detection.socketPath === null
					? `no socket answered; tried ${candidates.length > 0 ? candidates.join(", ") : "no candidates"}`
					: `${detection.socketPath} answered a ping${detection.server ? ` (herdr ${detection.server.version})` : ""}`,
		},
	];

	const entry = findPinnedProgram(PANE_HOST_TOOL_ID);
	findings.push(
		entry === null
			? {
					ok: true,
					level: "warn",
					name: "panes binary",
					detail: `${PANE_HOST_TOOL_ID} is not in the pinned tool registry`,
				}
			: samePaneHostRow(paneHostFinding(programStatus(entry), "panes binary")),
	);

	findings.push(layoutRow);
	findings.push(journalWritabilityFinding());
	return findings;
}

/** The toolchain section reports the same missing pin; a warning points at that row rather than reading as a second problem. */
function samePaneHostRow(finding: DoctorFinding): DoctorFinding {
	return finding.level === "warn"
		? { ...finding, detail: `${finding.detail} (same as \`external tool herdr\`)` }
		: finding;
}
