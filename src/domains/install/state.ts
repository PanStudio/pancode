// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isDevVersion } from "../../core/build-info.js";
import { type PancodeSettings, savedYoloConfinementUnnamed, settingsPath } from "../../core/config.js";
import { initializePancodeHome } from "../../core/init.js";
import { readPancodeVersion } from "../../core/package-root.js";
import { compareReleaseVersions } from "../../core/release-version.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { sandboxAvailability } from "../../core/sandbox/availability.js";
import { yoloContainedNotice } from "../../core/sandbox/main-session.js";
import { hasRetiredRoutingKeyPath, ROUTE_PLAN_AFTER_REPAIR_HINT } from "../../core/settings-issues.js";
import {
	listUnknownSettingsKeys,
	removeUnknownSettingsKeys,
	upgradeRepairWouldClean,
} from "../../core/settings-repair.js";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import { pancodeStatePath } from "../../core/xdg.js";

interface StateInfo {
	version: string;
	/** Absent when this record was rebuilt over a state root whose install time was gone. */
	installedAt?: string;
	upgradedAt?: string;
	/** When the record itself was rebuilt. Never the same claim as an install. */
	repairedAt?: string;
	/** The version on record before the most recent version change. */
	upgradedFrom?: string;
	/** The version whose upgrade notice has already been shown once. */
	noticedVersion?: string;
	/** The version whose first boot already ran the settings repair. */
	settingsRepairedFor?: string;
	/** When the one-time contained-yolo notice was shown; the operator's settings never carry that memory. */
	containedYoloNoticedAt?: string;
	platform: string;
	nodeVersion: string;
}

export interface UpgradeTransition {
	from: string;
	to: string;
}

interface StateInfoRead {
	info: StateInfo | null;
	/**
	 * Why the metadata could not be read, or null when it is absent or fine.
	 * Absent and unreadable are different problems with different remedies, and
	 * collapsing both to null had `pancode doctor` report "state metadata missing"
	 * for a record that was present and merely mode 000, then send the
	 * user to a `--fix` that dies on EACCES.
	 */
	problem: string | null;
}

export function readStateInfoResult(): StateInfoRead {
	const path = join(pancodeStatePath(), "home.json");
	try {
		return { info: JSON.parse(readFileSync(path, "utf8")) as StateInfo, problem: null };
	} catch (error) {
		// `existsSync` cannot carry this distinction: it answers false for a
		// genuinely absent file and for one sitting behind a directory the process
		// may not traverse. Only ENOENT means the metadata was never written.
		const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
		if (code === "ENOENT") return { info: null, problem: null };
		const message = error instanceof Error ? error.message : String(error);
		return { info: null, problem: `${path} could not be read: ${message}` };
	}
}

export function readStateInfo(): StateInfo | null {
	return readStateInfoResult().info;
}

export function ensurePancodeState(): StateInfo {
	initializePancodeHome();
	const info = readStateInfo();
	if (!info) throw new Error("state metadata was not written by initializePancodeHome()");
	return info;
}

/**
 * The version transition the upgrade banner has not shown yet, read without claiming it, so the
 * first interactive boot after an upgrade can repair what the new version needs before the banner.
 */
function pendingUpgrade(): UpgradeTransition | null {
	const info = readStateInfo();
	if (!info?.upgradedFrom || info.upgradedFrom === info.version || info.noticedVersion === info.version) return null;
	return { from: info.upgradedFrom, to: info.version };
}

let settingsRepairNote: string | null = null;

type UpgradeStep = "settingsRepairedFor" | "componentsRestoredFor";

/**
 * Stamps `step` in `home.json` for the upward transition the banner has not shown yet, so each first-boot
 * repair runs once per transition however many boots it takes to get past it. Null when there is no such
 * transition, the step already ran for it, or the record is busy.
 */
function claimUpgradeStep(step: UpgradeStep): UpgradeTransition | null {
	const path = join(pancodeStatePath(), "home.json");
	try {
		return withStateFileLockSync(
			path,
			() => {
				const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
				const { version, upgradedFrom, noticedVersion } = raw;
				if (typeof version !== "string" || typeof upgradedFrom !== "string") return null;
				if (upgradedFrom === version || noticedVersion === version || raw[step] === version) return null;
				safeResourceWrite(path, `${JSON.stringify({ ...raw, [step]: version }, null, 2)}\n`, {
					encoding: "utf8",
					mode: 0o600,
				});
				return { from: upgradedFrom, to: version };
			},
			{ timeoutMs: 50 },
		);
	} catch {
		return null;
	}
}

/**
 * The first boot after an upgrade removes the settings keys the new version no longer reads, so an update
 * never stops at the strict settings gate until the user runs doctor. It runs once per transition and
 * commits only a removal that leaves a file loading cleanly; the exact bytes before it are kept as
 * settings.yaml.<from>.bak (or .bak.1, .bak.2 when an earlier transition left a different file there), and the
 * upgrade banner names what changed and the backup. Any other boot leaves an unknown
 * key for the user to see: there it is a typo, not a deleted setting.
 */
export function repairSettingsAfterUpgrade(): void {
	if (pendingUpgrade() === null || listUnknownSettingsKeys().keys.length === 0) return;
	const upgrade = claimUpgradeStep("settingsRepairedFor");
	if (upgrade === null) return;
	const base = `${settingsPath()}.${upgrade.from}.bak`;
	try {
		const { removed, backup } = removeUnknownSettingsKeys(undefined, { strictBackup: base });
		if (removed.length > 0 && backup !== undefined) {
			const removedPaths = removed.map((key) => key.path);
			const routeHint = hasRetiredRoutingKeyPath(removedPaths) ? ` ${ROUTE_PLAN_AFTER_REPAIR_HINT}` : "";
			settingsRepairNote = `settings.yaml: removed ${removedPaths.join(", ")}, which ${upgrade.to} no longer reads. The previous file is ${basename(backup)}.${routeHint}`;
		}
	} catch {
		// The strict read that follows reports the file as it is, with doctor's advice.
	}
}

/**
 * The transition whose first boot will remove every unknown settings key and leave a file that loads cleanly, or
 * null. It reads the record as `initializePancodeHome` will stamp it, so the installer's candidate check, which runs
 * the new version before anything stamps the home, sees the repair the switch is about to get (doctor reports it
 * instead of failing, and `upgrade --post-install` runs it).
 */
export function settingsRepairDue(): UpgradeTransition | null {
	const info = readStateInfo();
	if (info === null) return null;
	const running = readPancodeVersion();
	// Mirrors initializePancodeHome: a -dev build never stamps over a release, and a downward move is no upgrade.
	const transition =
		info.version === running
			? pendingUpgrade()
			: isDevVersion(running) || info.noticedVersion === running || compareReleaseVersions(running, info.version) === -1
				? null
				: { from: info.version, to: running };
	if (transition === null || info.settingsRepairedFor === transition.to) return null;
	return upgradeRepairWouldClean() ? transition : null;
}

/**
 * Whether this boot may install an SDK component the saved route needs: once per upward transition, never
 * with background updates opted out, and never for an install that came from a bundle file, which makes no
 * network call.
 */
export function claimComponentRestore(bundleInstall: boolean): boolean {
	if (process.env.PANCODE_AUTO_UPDATE === "0" || bundleInstall || pendingUpgrade() === null) return false;
	return claimUpgradeStep("componentsRestoredFor") !== null;
}

/**
 * The same once-per-upgrade repair for a boot with no banner to show it (headless `run`, ACP), before that
 * boot's strict settings read. It stamps the running version first, as the interactive boot's
 * initializePancodeHome does before its repair, so the transition is on record, and returns the repair's
 * note for the caller's own channel. A home with no record yet has had no upgrade and is left as it is.
 */
export function repairSettingsAfterUpgradeUnattended(): string | null {
	if (!existsSync(join(pancodeStatePath(), "home.json"))) return null;
	initializePancodeHome();
	repairSettingsAfterUpgrade();
	return takeSettingsRepairNote();
}

/** The banner line for the repair this boot made, once. */
export function takeSettingsRepairNote(): string | null {
	const note = settingsRepairNote;
	settingsRepairNote = null;
	return note;
}

/**
 * The version transition the operator has not been told about yet, or null.
 * `initializePancodeHome` refreshes `home.json` silently on every boot, so by
 * the time anything can speak the record already says the current version;
 * `upgradedFrom` is what remembers where it came from. Claiming the notice
 * stamps `noticedVersion`, so it is shown once per version and never again.
 * A record without an `upgradedFrom`, or one already noticed, yields null and
 * writes nothing.
 */
export function takeUpgradeNotice(): UpgradeTransition | null {
	const path = join(pancodeStatePath(), "home.json");
	try {
		return withStateFileLockSync(
			path,
			() => {
				let raw: Record<string, unknown>;
				try {
					const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
					if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
					raw = parsed as Record<string, unknown>;
				} catch {
					return null;
				}
				const { version, upgradedFrom, noticedVersion } = raw;
				if (typeof version !== "string" || typeof upgradedFrom !== "string") return null;
				if (upgradedFrom === version || noticedVersion === version) return null;
				try {
					safeResourceWrite(path, `${JSON.stringify({ ...raw, noticedVersion: version }, null, 2)}\n`, {
						encoding: "utf8",
						mode: 0o600,
					});
					chmodSync(path, 0o600);
				} catch {
					// A record that cannot be rewritten still gets its notice; it will
					// repeat on the next boot, which is the lesser wrong against silence.
				}
				return { from: upgradedFrom, to: version };
			},
			// A second interactive boot must never stall for a notice. If the
			// metadata is busy, that other process will claim it.
			{ timeoutMs: 50 },
		);
	} catch {
		return null;
	}
}

/**
 * The one-time contained-yolo notice this boot owes the operator, or null, claimed by stamping
 * `containedYoloNoticedAt` in `home.json`. User settings that name their own `safety.yoloConfinement` already chose
 * and hear nothing. A notice comes back only when this call wrote the claim, so a record that cannot be rewritten
 * stays silent rather than repeating; the operator's settings file is never written.
 */
export function takeContainedYoloNotice(safety: PancodeSettings["safety"]): string | null {
	if (safety.yoloConfinement === "unconfined" || !savedYoloConfinementUnnamed()) return null;
	const path = join(pancodeStatePath(), "home.json");
	let claimed = false;
	try {
		claimed = withStateFileLockSync(
			path,
			() => {
				const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
				if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
				const raw = parsed as Record<string, unknown>;
				if (raw.containedYoloNoticedAt !== undefined) return false;
				safeResourceWrite(
					path,
					`${JSON.stringify({ ...raw, containedYoloNoticedAt: new Date().toISOString() }, null, 2)}\n`,
					{ encoding: "utf8", mode: 0o600 },
				);
				chmodSync(path, 0o600);
				return true;
			},
			{ timeoutMs: 50 },
		);
	} catch {
		return null;
	}
	return claimed ? yoloContainedNotice(safety, sandboxAvailability()) : null;
}
