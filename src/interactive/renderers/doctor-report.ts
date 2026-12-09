// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { OutputStyle } from "../../core/defaults.js";
import { tierPolicy } from "../../core/presentation-tier.js";
import type { DoctorFinding } from "../../domains/install/doctor.js";
import { GLYPH } from "../theme/index.js";
import { renderTranscriptReport } from "./report.js";

/** Operator-only diagnostics: keep attention items complete and fold routine checks by tier. */
export function renderDoctorReport(
	findings: ReadonlyArray<DoctorFinding>,
	width: number,
	style: OutputStyle = "standard",
	unbounded = false,
): string[] {
	const policy = tierPolicy(style);
	const full = policy.provenance || unbounded;
	const errors = findings.filter((finding) => !finding.ok);
	const warnings = findings.filter((finding) => finding.ok && finding.level === "warn");
	const information = findings.filter((finding) => finding.ok && finding.level === "info");
	const passed = findings.filter((finding) => finding.ok && finding.level !== "warn" && finding.level !== "info");
	// The terminal row answers "what am I rendering at", so it stays unfolded as in the CLI report.
	const terminal = information.filter((finding) => finding.name === "terminal");
	const routineCount = passed.length + information.length - terminal.length;
	return renderTranscriptReport(
		{
			title: "Doctor",
			summary: [
				`${findings.length} checks`,
				`${errors.length} errors`,
				`${warnings.length} warnings`,
				`${passed.length} passed`,
				`${information.length} info`,
			].join(` ${GLYPH.sep} `),
			level: errors.length > 0 ? "error" : warnings.length > 0 ? "warn" : "success",
			rows: [
				...errors.map((finding) => ({
					label: finding.name,
					value: "FAIL",
					detail: finding.detail,
					token: "error" as const,
				})),
				...warnings.map((finding) => ({
					label: finding.name,
					value: "WARN",
					detail: finding.detail,
					token: "warning" as const,
				})),
				...(full
					? [
							...information.map((finding) => ({ label: finding.name, value: "INFO", detail: finding.detail })),
							...passed.map((finding) => ({ label: finding.name, value: "OK", detail: finding.detail })),
						]
					: [
							...terminal.map((finding) => ({ label: finding.name, value: "INFO", detail: finding.detail })),
							...(policy.evidence && passed.length > 0
								? [{ label: "OK", value: passed.map((finding) => finding.name).join(` ${GLYPH.sep} `) }]
								: []),
							...(routineCount > 0
								? [
										{
											label: "",
											value: `${routineCount} routine check${routineCount === 1 ? "" : "s"} folded ${GLYPH.sep} Detailed output shows all findings`,
											token: "annotation" as const,
										},
									]
								: []),
						]),
			],
		},
		width,
		style,
		// Routine rows are already folded; attention details must never be budgeted away.
		true,
	);
}
