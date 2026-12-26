// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { tmpdir } from "node:os";
import { missingBashOrGit } from "../core/bash-shell.js";
import { runCommandVector } from "../core/safe-exec.js";
import type { DoctorFinding } from "../domains/install/doctor.js";
import { resolveOnPath } from "../domains/interop/detect.js";
import { describeResolution, programStatuses } from "../lib/programs/index.js";
import { popplerInstallHint } from "../tools/read-documents/pdf.js";

/**
 * One row per pinned external tool: where it resolves, and how the version
 * found compares to the pin.
 *
 * No row is ever an error. Every tool is optional: a missing one is a WARN with the command that installs it only
 * while an enabled integration needs it; otherwise it is INFO.
 *
 * A PATH copy PanCode rejected for being below the registry floor is never
 * reported as an absent one. The row says which binary was found, what version
 * it reported, and which floor it missed, and adds the install command only
 * when there is no vendored copy already answering for the tool. Doctor is the
 * surface an operator reaches for when a tool they installed themselves is not
 * being used, and a row that only said "not found" would send them looking for
 * a binary that is right there on their PATH.
 */
export function programFindings(): DoctorFinding[] {
	return programStatuses().map((status) => ({
		ok: true,
		name: `external tool ${status.id}`,
		detail: describeResolution(status),
		level: status.resolution.source === "none" ? ("info" as const) : ("ok" as const),
	}));
}

/** What is missing of bash and git, the two programs PanCode does not bring and does much less without. */
export function shellAndGitFinding(): DoctorFinding {
	const missing = missingBashOrGit();
	return missing === null
		? { ok: true, name: "bash and git", level: "ok", detail: "both found" }
		: { ok: true, name: "bash and git", level: "warn", detail: missing };
}

/**
 * Whether `@`-attached PDFs and `read` on a PDF can extract text: poppler's
 * pdftotext and pdfinfo on PATH, with pdftotext answering `-v` (it reads
 * `--version` as a file name). PDFs are optional input, so a missing poppler
 * is INFO with the command that installs it, never a warning (#438).
 */
export async function pdfAttachmentFinding(timeoutMs = 2_000): Promise<DoctorFinding> {
	const name = "pdf attachments";
	const pdftotext = resolveOnPath(["pdftotext"]).binary;
	const pdfinfo = resolveOnPath(["pdfinfo"]).binary;
	const missing = [...(pdftotext ? [] : ["pdftotext"]), ...(pdfinfo ? [] : ["pdfinfo"])];
	const hint = `@-attached PDFs and read on a PDF need poppler (${popplerInstallHint()})`;
	if (pdftotext === undefined || pdfinfo === undefined)
		return { ok: true, name, level: "info", detail: `${missing.join(" and ")} not on PATH; ${hint}` };
	// A scratch cwd, as the HPC version probes use.
	const cwd = tmpdir();
	const probe = await runCommandVector(pdftotext, ["-v"], { cwd, workspaceRoot: cwd, timeoutMs, maxOutputBytes: 4096 });
	const version = `${probe.stdout}\n${probe.stderr}`
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.find((line) => /\d+\.\d+/u.test(line));
	if (version === undefined)
		return {
			ok: true,
			name,
			level: "info",
			detail: `${pdftotext} -v printed no version (${probe.timedOut ? `no answer within ${timeoutMs}ms` : `exit ${probe.exitCode ?? "on a signal"}`}); ${hint}`,
		};
	return { ok: true, name, level: "ok", detail: `${pdftotext}: ${version}; pdfinfo ${pdfinfo}` };
}
