// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Closed vocabularies a report is built from. Every value here can reach a public issue, so each list is fixed in
 * source and nothing a caller writes is added to it.
 */

/** The one repository reports go to. No function takes a destination from a caller's text. */
export const REPORT_REPOSITORY = "panmorphic/pancode";

/** Character bounds enforced on a report's canonical title before saving or sending. */
export const REPORT_TITLE_MIN = 10;
export const REPORT_TITLE_MAX = 120;

/**
 * What every path that would upload a share, or read or publish shared metrics, prints instead. Sharing stays off
 * until launch; local reports and bundles still work.
 */
export const REPORT_SHARING_OFF = "Report sharing is turned off in this build.";

export const REPORT_KINDS = ["bug", "feature", "question"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

/** The `area:*` label suffixes the repository carries. */
export const REPORT_AREAS = [
	"acp",
	"api",
	"build",
	"cli",
	"context",
	"dispatch",
	"docs",
	"engine",
	"gui",
	"install",
	"memory",
	"providers",
	"safety",
	"skills",
	"telemetry",
	"tests",
	"tui",
] as const;
export type ReportArea = (typeof REPORT_AREAS)[number];

export const REPORT_SURFACES = ["tui", "headless", "acp", "gui", "installer"] as const;
export type ReportSurface = (typeof REPORT_SURFACES)[number];

export const REPORT_TRIGGERS = ["operator", "agent", "crash", "internal", "repeated"] as const;
export type ReportTrigger = (typeof REPORT_TRIGGERS)[number];

export const REPORT_OS = ["linux", "macos", "windows"] as const;
type ReportOs = (typeof REPORT_OS)[number];

export const REPORT_INSTALL_KINDS = [
	"source",
	"npm",
	"pnpm",
	"bun",
	"installer",
	"homebrew",
	"winget",
	"local",
	"unknown",
] as const;
export type ReportInstallKind = (typeof REPORT_INSTALL_KINDS)[number];

export const REPORT_AUTONOMY = ["default", "yolo"] as const;
export type ReportAutonomy = (typeof REPORT_AUTONOMY)[number];

export function isOneOf<T extends string>(values: ReadonlyArray<T>, value: unknown): value is T {
	return typeof value === "string" && (values as ReadonlyArray<string>).includes(value);
}

export function reportOs(platform: NodeJS.Platform = process.platform): ReportOs | null {
	return platform === "linux" ? "linux" : platform === "darwin" ? "macos" : platform === "win32" ? "windows" : null;
}

/** The fixed headings of a report body, matching the issue form's field labels where one exists. */
export const REPORT_HEADINGS = {
	happened: "What happened",
	operatorWords: "In the operator's words",
	expected: "Expected",
	reproduce: "Steps",
	observed: "What PanCode observed",
	notKnown: "Not known",
	environment: "Environment",
} as const;

export const REPORT_BLOCK_TAG = "pancode-report";
export const REPORT_DETAILS_SUMMARY = "Report details";
export const REPORT_FOOTER = "Filed with `/report` from PanCode. The reporter reviewed this text before it was sent.";
/** A send that skipped the review screen (`--yes`) makes no claim that anyone reviewed the text. */
export const REPORT_FOOTER_UNREVIEWED = "Filed with `pancode report --yes` from PanCode, without the review screen.";
export const REPORT_EMPTY_SECTION = "_No response_";
export const REPORT_NOTHING_OBSERVED = "Nothing recorded.";
export const REPORT_NOTHING_UNKNOWN = "nothing listed";
