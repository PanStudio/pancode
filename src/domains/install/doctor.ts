// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { accessSync, chmodSync, constants, existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDevVersion, readPancodeVersionLabel } from "../../core/build-info.js";
import { readSettings, validateSettingsFile } from "../../core/config.js";
import { detectNewerHome, initializePancodeHome } from "../../core/init.js";
import {
	aclPrincipalName,
	applyOwnerOnlyAcl,
	currentWindowsAccount,
	extraAclPrincipals,
	readWindowsAcl,
	type WindowsAccount,
	type WindowsAclRead,
} from "../../core/owner-only-acl.js";
import { readPancodeVersion } from "../../core/package-root.js";
import { REDECLARED_CONNECTION_FIX_LEAD } from "../../core/project-connection-urls.js";
import { formatSettingsIssues } from "../../core/settings-issues.js";
import { repairSettingsCoercions, type SettingsRepairResult } from "../../core/settings-repair.js";
import { pancodeDirLayoutProblems, removablePancodeRootProblem, resolvePancodeDirs } from "../../core/xdg.js";
import { type MemoryStoreRepair, repairMemoryStore } from "../memory/index.js";
import { openAuthStorage } from "../providers/auth/index.js";
import { deferredUpdateTarget, readDeferredResult } from "./deferred-update.js";
import {
	directoryFinding,
	latestSessionCacheFinding,
	memoryStoreFindings,
	PRIVATE_ROOT_ROLES,
	privateRootFinding,
	reportsFinding,
	sessionStoreFinding,
	telemetryModeFinding,
} from "./doctor/stores.js";
import { type Installation, inspectInstallation, launcherPathFor } from "./install-method.js";
import { describeTracking, pancodeShadowing } from "./install-plan.js";
import { nativeAutoUpdatePolicy } from "./native-update.js";
import { readStateInfoResult } from "./state.js";
import { deferredResultPath, readDeferredWait, readLastBackgroundUpdate } from "./update-check.js";
import { getVersionInfo } from "./version.js";

/** `info` reports a fact that needs no action, such as an optional tool that is absent. */
export type DoctorLevel = "ok" | "info" | "warn" | "error";

export interface DoctorFinding {
	ok: boolean;
	name: string;
	detail: string;
	level?: DoctorLevel;
	/** True when `doctor --fix` changed state for this row in this run. */
	repaired?: boolean;
}

export interface DoctorOptions {
	fix?: boolean;
}

/** Settings and credentials are owner read/write files; any group or other bit, or an owner execute bit, is wider. */
const OWNER_ONLY_EXTRA_BITS = 0o177;

function isWiderThanOwnerOnly(mode: number): boolean {
	return (mode & OWNER_ONLY_EXTRA_BITS) !== 0;
}

/**
 * Tighten `path` to 0600 when it is wider, leaving a stricter mode such as
 * 0400 alone. Returns the mode it replaced, or null when nothing changed.
 * POSIX modes carry no meaning on Windows, so the check does not run there.
 */
function tightenToOwnerOnly(path: string): number | null {
	if (process.platform === "win32" || !existsSync(path)) return null;
	const mode = statSync(path).mode & 0o777;
	if (!isWiderThanOwnerOnly(mode)) return null;
	chmodSync(path, 0o600);
	return mode;
}

/**
 * The win32 "credentials" row from the file's DACL (SDDL, by SID): an allow ACE
 * for anyone beyond the account, SYSTEM and Administrators lets another local
 * account read or replace the key, which `--fix` removes. `removed` names the
 * principals a `--fix` in this run took off the ACL.
 */
export function windowsCredentialsFinding(
	path: string,
	acl: WindowsAclRead,
	account: WindowsAccount,
	removed: readonly string[] = [],
): DoctorFinding {
	if ("error" in acl) {
		return {
			ok: true,
			level: "warn",
			name: "credentials",
			detail: foldDetail(`${path}; could not read its ACL: ${acl.error}`),
		};
	}
	if (account.sid === null) {
		return {
			ok: true,
			level: "warn",
			name: "credentials",
			detail: `${path}; could not resolve the current Windows account's SID to check its ACL`,
		};
	}
	const extras = extraAclPrincipals(acl.dacl, account).map(aclPrincipalName);
	if (extras.length === 0) {
		const detail = removed.length === 0 ? path : `${path}; removed ${removed.join(", ")} from its ACL`;
		return { ok: true, name: "credentials", detail };
	}
	return {
		ok: true,
		level: "warn",
		name: "credentials",
		detail: `${path} ACL also grants ${extras.join(", ")} (run \`pancode doctor --fix\` to make it owner-only)`,
	};
}

/**
 * Why the credentials store did not fully parse, read through the same
 * `openAuthStorage` the auth commands use, or null when it is clean. The row
 * used to report the file mode and nothing else, so a store this version cannot
 * parse printed `OK credentials 600` while every provider in it read back as
 * disconnected.
 */
function credentialsDamage(): string | null {
	try {
		return openAuthStorage().damageReason();
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** Only a file that is not there means no key was saved; a path that cannot be looked at is reported. */
function credentialsAbsent(path: string): boolean {
	try {
		lstatSync(path);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

/**
 * True when PanCode has never written to this home: each of the four roots is
 * missing or an empty directory. A `mkdir -p`, an installer or another tool can
 * create the roots before PanCode first runs, and that is still a home waiting
 * for setup. Anything inside a root (a settings.yaml, a credentials file, a
 * telemetry journal, a stale home.json) is a home PanCode once touched, and the
 * per-row report is the honest one for it.
 */
export function isUninitializedHome(dirs: ReturnType<typeof resolvePancodeDirs> = resolvePancodeDirs()): boolean {
	return [dirs.config, dirs.data, dirs.state, dirs.cache].every((root) => {
		try {
			return readdirSync(root).length === 0;
		} catch (error) {
			// Missing is untouched; a file or an unreadable root is a home the per-row report must describe.
			return (error as NodeJS.ErrnoException).code === "ENOENT";
		}
	});
}

/**
 * The install method row. An installer install also names the Node it owns and
 * the prefix the launcher runs, and warns when this process is not that Node
 * (PANCODE_NODE, or the package entry run by hand), since `upgrade` keeps
 * the managed runtime rather than the one running now.
 */
function installMethodFinding(installation: Installation): DoctorFinding {
	if (installation.kind === "unknown") {
		return {
			ok: true,
			level: "warn",
			name: "install method",
			detail: `unknown (${installation.root}); automatic upgrade is unavailable; use the original package manager`,
		};
	}
	const record = installation.installer;
	if (installation.kind !== "installer" || record === undefined) {
		if (!["npm", "pnpm", "bun"].includes(installation.kind))
			return {
				ok: true,
				name: "install method",
				detail: `${installation.kind} (${installation.root}; ${describeTracking(installation)})`,
			};
		// #436: a user-writable package-manager prefix updates after the session quits.
		let setting = true;
		try {
			setting = readSettings().interface.autoUpdate;
		} catch {
			// The settings row reports an unreadable file.
		}
		const off =
			process.env.PANCODE_AUTO_UPDATE === "0"
				? "env"
				: !setting
					? "setting"
					: deferredUpdateTarget(installation, "0.0.0") === null
						? "prefix not user-writable"
						: null;
		const cache = resolvePancodeDirs().cache;
		const pending = readDeferredResult(deferredResultPath(installation, cache));
		const last = pending?.deferred ? null : (pending ?? readLastBackgroundUpdate(installation, cache));
		const lastText = last
			? `; last background update ${new Date(last.at).toISOString()}: ${last.ok ? `ok v${last.from} -> v${last.to}` : `failed v${last.to}: ${last.detail}${"log" in last && last.log ? `; log ${last.log}` : ""}`}`
			: "";
		const wait = readDeferredWait(installation, cache, readPancodeVersion());
		const waitText = wait
			? `; update to v${wait.to} waiting for ${wait.detail} since ${new Date(wait.at).toISOString()}`
			: "";
		return {
			ok: true,
			...((last && !last.ok) || wait ? { level: "warn" as const } : {}),
			name: "install method",
			detail: `${installation.kind} (${installation.root}; ${describeTracking(installation)}; update after exit ${off ? `off (${off})` : "on"}${lastText}${waitText})`,
		};
	}
	const stale = record.current !== installation.prefix ? `; the launcher now runs ${record.current}` : "";
	const foreignNode = process.execPath !== record.node ? `; this process runs ${process.execPath} instead` : "";
	// #436: name which switch holds background installs off and how the last one ended.
	let setting = true;
	try {
		setting = readSettings().interface.autoUpdate;
	} catch {
		// The settings row reports an unreadable file; the policy falls back to the default.
	}
	const policy = nativeAutoUpdatePolicy(installation, setting);
	const tracking = `; ${describeTracking(installation, { autoUpdate: policy })}`;
	const last = readLastBackgroundUpdate(installation, resolvePancodeDirs().cache);
	const lastUpdate = last
		? `; last background update ${new Date(last.at).toISOString()}: ${last.ok ? `ok v${last.from} -> v${last.to}` : `failed v${last.to}: ${last.detail}`}`
		: "";
	return {
		ok: true,
		...(stale || foreignNode || (last && !last.ok) ? { level: "warn" as const } : {}),
		name: "install method",
		detail: `installer (prefix ${installation.prefix ?? installation.root}; runtime Node v${record.nodeVersion} ${record.nodeBuild} at ${record.node}${stale}${foreignNode}${tracking}${lastUpdate})`,
	};
}

export function runDoctor(options: DoctorOptions = {}): DoctorFinding[] {
	let repairFailure: string | null = null;
	let settingsRepair: SettingsRepairResult | null = null;
	let settingsTightenedFrom: number | null = null;
	let credentialsTightenedFrom: number | null = null;
	let credentialsAclRemoved: string[] = [];
	const rootsTightened: string[] = [];
	const rootsRestored = new Set<string>();
	let initReport: ReturnType<typeof initializePancodeHome> | null = null;
	const preFixRoots = options.fix ? resolvePancodeDirs() : null;
	const dirsBefore = preFixRoots
		? {
				config: existsSync(preFixRoots.config),
				data: existsSync(preFixRoots.data),
				state: existsSync(preFixRoots.state),
				cache: existsSync(preFixRoots.cache),
			}
		: null;
	const stateBefore = options.fix ? readStateInfoResult().info : null;
	let memoryRepair: MemoryStoreRepair | null = null;
	if (options.fix) {
		// A repair that throws used to take the whole report with it, so the one
		// command that explains the damage printed nothing. Record it and carry on;
		// the rows below are what say which root is wrong.
		try {
			const roots = preFixRoots ?? resolvePancodeDirs();
			if (process.platform !== "win32" && pancodeDirLayoutProblems(roots).length === 0) {
				for (const path of Object.values(roots)) {
					if (!existsSync(path)) continue;
					const stat = statSync(path);
					if (stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o700) !== 0o700) {
						chmodSync(path, (stat.mode & 0o777) | 0o700);
						rootsRestored.add(path);
					}
				}
			}
			initReport = initializePancodeHome();
			// After init, so a root it just stamped as PanCode's passes the same test reset uses.
			if (process.platform !== "win32" && pancodeDirLayoutProblems(roots).length === 0) {
				for (const role of PRIVATE_ROOT_ROLES) {
					const path = roots[role];
					if (!existsSync(path) || removablePancodeRootProblem(role, path) !== null) continue;
					const stat = statSync(path);
					if (stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o077) !== 0) {
						chmodSync(path, 0o700);
						rootsTightened.push(`${role} dir`);
					}
				}
			}
			settingsRepair = repairSettingsCoercions();
			settingsTightenedFrom = tightenToOwnerOnly(join(resolvePancodeDirs().config, "settings.yaml"));
			const credentialsPath = join(resolvePancodeDirs().config, "credentials.yaml");
			if (existsSync(credentialsPath)) {
				if (process.platform !== "win32") {
					const beforeMode = statSync(credentialsPath).mode & 0o777;
					if (beforeMode !== 0o600) {
						chmodSync(credentialsPath, 0o600);
						credentialsTightenedFrom = beforeMode;
					}
				} else {
					chmodSync(credentialsPath, 0o600);
				}
				// Who held an ACE before the repair, so the row can say what it removed.
				const before = process.platform === "win32" ? readWindowsAcl(credentialsPath) : null;
				// The directory first, so a later write's temp file starts owner-only too.
				const credentialsDir = dirname(credentialsPath);
				const dirFailure = applyOwnerOnlyAcl(credentialsDir, {}, { directory: true });
				if (dirFailure !== null) throw new Error(`could not make ${credentialsDir} owner-only: ${dirFailure}`);
				const aclFailure = applyOwnerOnlyAcl(credentialsPath);
				if (aclFailure !== null) throw new Error(`could not make ${credentialsPath} owner-only: ${aclFailure}`);
				if (before !== null && "dacl" in before)
					credentialsAclRemoved = extraAclPrincipals(before.dacl, currentWindowsAccount()).map(aclPrincipalName);
			}
			memoryRepair = repairMemoryStore(resolvePancodeDirs().data);
		} catch (error) {
			repairFailure = error instanceof Error ? error.message : String(error);
		}
	}
	const findings: DoctorFinding[] = [];
	if (repairFailure !== null) {
		findings.push({ ok: false, name: "repair", detail: `--fix could not finish: ${repairFailure}` });
	}
	const version = getVersionInfo();
	findings.push({ ok: true, name: "PanCode version", detail: readPancodeVersionLabel() });
	const installation = inspectInstallation();
	findings.push(installMethodFinding(installation));
	if (installation.kind !== "unknown") {
		const launcher = launcherPathFor(installation);
		const shadow = pancodeShadowing(launcher, installation.entry);
		if (shadow !== null)
			findings.push({
				ok: true,
				level: "warn",
				name: "pancode on PATH",
				detail: `${shadow} comes first on PATH, so \`pancode\` runs it instead of this install's ${launcher}; remove it, or put ${dirname(launcher)} earlier: \`export PATH="${dirname(launcher)}:$PATH"\`, then \`hash -r\``,
			});
	}
	findings.push({ ok: true, name: "node version", detail: version.node });
	findings.push({ ok: true, name: "platform", detail: version.platform });
	const engineReady = Boolean(version.piAgentCore && version.piAi && version.piTui);
	findings.push({
		ok: engineReady,
		name: "engine runtime",
		detail: engineReady ? "ready" : "missing required packages",
	});

	const dirs = resolvePancodeDirs();
	const layoutProblems = pancodeDirLayoutProblems(dirs);
	findings.push({
		ok: layoutProblems.length === 0,
		name: "directory layout",
		detail:
			layoutProblems.length === 0
				? "config, data, state, and cache roots are absolute, distinct, and non-nesting"
				: `${layoutProblems.join("; ")}. Set four absolute, distinct, non-nesting PANCODE_*_DIR paths before reset or uninstall`,
	});
	const config = dirs.config;
	if (!options.fix && isUninitializedHome(dirs)) {
		// A home PanCode has never written to is not a broken one. Seven `!!` rows
		// each pointing at `--fix` read as damage to someone who ran `doctor` as
		// their very first command after `npm install`, and the exit code said
		// the same. One row names the state and the two commands that leave it.
		findings.push({
			ok: true,
			level: "warn",
			name: "installation",
			detail:
				"not set up yet: run `pancode` to start the first-run wizard, or `pancode configure`; " +
				"`pancode doctor --fix` creates the directories without choosing a model",
		});
		return findings;
	}
	const withDirRepaired = (role: "config" | "data" | "state" | "cache", finding: DoctorFinding): DoctorFinding =>
		options.fix === true && ((dirsBefore !== null && !dirsBefore[role] && finding.ok) || rootsRestored.has(dirs[role]))
			? { ...finding, repaired: true }
			: finding;
	findings.push(withDirRepaired("config", directoryFinding("config dir", config)));
	findings.push(withDirRepaired("data", directoryFinding("data dir", dirs.data)));
	findings.push(withDirRepaired("state", directoryFinding("state dir", dirs.state)));
	findings.push(withDirRepaired("cache", directoryFinding("cache dir", dirs.cache)));
	for (const role of PRIVATE_ROOT_ROLES) {
		const notOwned =
			pancodeDirLayoutProblems(dirs).length > 0
				? "a root layout problem reported above"
				: removablePancodeRootProblem(role, dirs[role]);
		const finding = privateRootFinding(`${role} dir`, dirs[role], rootsTightened, notOwned);
		if (finding) findings.push(finding);
	}

	// The settings row runs the loader's own read: anything readSettings would
	// refuse to start on shows up here read-only, with the exact key paths and
	// the remedy that fits the failure. Reading it here a second time and
	// formatting it separately is what let this row call a parse error
	// `unreadable:` while the loader called the same file invalid YAML.
	const settings = join(config, "settings.yaml");
	if (!existsSync(settings)) {
		findings.push({
			ok: false,
			name: "settings.yaml",
			detail: "missing (run `pancode doctor --fix` or `pancode configure`)",
		});
	} else {
		const validation = validateSettingsFile();
		if (validation.issues.length === 0) {
			findings.push({
				ok: true,
				name: "settings.yaml",
				detail: initReport?.touchedSettings ? `${settings} (created)` : settings,
				...(initReport?.touchedSettings ? { repaired: true } : {}),
			});
		} else {
			findings.push({ ok: false, name: "settings.yaml", detail: formatSettingsIssues(validation.issues) });
		}
		const settingsMode = process.platform === "win32" ? null : statSync(settings).mode & 0o777;
		if (settingsTightenedFrom !== null) {
			findings.push({
				ok: true,
				name: "settings.yaml mode",
				detail: `tightened ${settingsTightenedFrom.toString(8)} -> 600`,
				repaired: true,
			});
		} else if (settingsMode !== null && isWiderThanOwnerOnly(settingsMode)) {
			findings.push({
				ok: true,
				level: "warn",
				name: "settings.yaml mode",
				detail: `${settingsMode.toString(8)} lets group or other users read it (run \`pancode doctor --fix\` to set 600)`,
			});
		}
		if (validation.coercions.length > 0) {
			// Loading works today, so this is a warning and not a failure. The file
			// keeps its booleans until `--fix` rewrites exactly those values.
			findings.push({
				ok: true,
				level: "warn",
				name: "settings.yaml booleans",
				detail: foldDetail(
					`${validation.coercions.map((entry) => `${entry.path}: ${entry.from}`).join(", ")} read as on/off strings (YAML 1.1 style); run \`pancode doctor --fix\` to rewrite them`,
				),
			});
		}
		if (settingsRepair !== null && settingsRepair.rewritten.length > 0) {
			findings.push({
				ok: true,
				name: "settings.yaml repair",
				detail: foldDetail(
					`rewrote ${settingsRepair.rewritten.map((entry) => `${entry.path}: ${entry.from} -> "${entry.to}"`).join(", ")}`,
				),
				repaired: true,
			});
		}
		if (settingsRepair !== null && settingsRepair.skipped.length > 0) {
			findings.push({
				ok: true,
				level: "warn",
				name: "settings.yaml repair skipped",
				detail: `could not safely rewrite ${settingsRepair.skipped.join(", ")}; replace aliases, anchors, or tags with plain scalar values and run doctor --fix again`,
			});
		}
	}

	// Single "credentials" row covers every state (none saved / wrong mode /
	// correct mode / read error) so external assertions can grep one stable
	// row name instead of branching on state. The first saved key creates the file.
	const creds = join(config, "credentials.yaml");
	if (credentialsAbsent(creds)) {
		findings.push({
			ok: true,
			name: "credentials",
			detail: "none saved; save a key with `pancode auth login <connection>`",
		});
	} else {
		try {
			accessSync(creds, constants.R_OK);
			const damage = credentialsDamage();
			if (process.platform === "win32") {
				// Windows reports every writable file as 666 and chmod cannot narrow
				// it, so the mode says nothing there; the file's ACL is what decides
				// which other accounts can read or replace the key.
				const winFinding =
					damage === null
						? windowsCredentialsFinding(creds, readWindowsAcl(creds), currentWindowsAccount(), credentialsAclRemoved)
						: { ok: false, name: "credentials", detail: damage };
				findings.push(credentialsAclRemoved.length > 0 ? { ...winFinding, repaired: true } : winFinding);
			} else {
				const mode = statSync(creds).mode & 0o777;
				const modeText =
					credentialsTightenedFrom !== null && mode === 0o600
						? `tightened ${credentialsTightenedFrom.toString(8)} -> 600`
						: isWiderThanOwnerOnly(mode)
							? `${mode.toString(8)} (run \`pancode doctor --fix\` to set 600)`
							: mode.toString(8);
				findings.push({
					ok: mode === 0o600 && damage === null,
					name: "credentials",
					detail: damage === null ? modeText : `${modeText}; ${damage}`,
					...(credentialsTightenedFrom !== null ? { repaired: true } : {}),
				});
			}
		} catch (err) {
			// `String(err)` put a raw `Error: EACCES...` in the row and named no
			// remedy, the one shape every other failing row avoids. `--fix` chmods
			// this file to 600, so it is the command that repairs the common case.
			const message = err instanceof Error ? err.message : String(err);
			findings.push({
				ok: false,
				name: "credentials",
				detail: foldDetail(`${creds} cannot be read: ${message} (run \`pancode doctor --fix\`)`),
			});
		}
	}

	const stateRead = readStateInfoResult();
	const state = stateRead.info;
	// A dev build never rewrites the recorded version (see initializePancodeHome), so
	// a record from the installed release is the expected state, not a stale one.
	const devBuild = isDevVersion(version.pancode);
	const newerHome = detectNewerHome();
	const onPath = newerHome ? pancodeBinariesOnPath() : [];
	const stateCurrent = Boolean(state && (state.version === version.pancode || devBuild)) && newerHome === null;
	// Each stamp names what actually happened. A record rebuilt by `--fix` over a
	// state root whose install time was gone carries no installedAt, and the row
	// used to print the repair minute as the day PanCode was installed.
	const stateStamps = state
		? [
				state.installedAt ? `installed ${state.installedAt}` : null,
				state.repairedAt ? `repaired ${state.repairedAt}` : null,
				state.upgradedAt ? `upgraded ${state.upgradedAt}${state.upgradedFrom ? ` from ${state.upgradedFrom}` : ""}` : null,
			].filter((stamp): stamp is string => stamp !== null)
		: [];
	const stateStamp = stateStamps.join(", ");
	const stateRepaired =
		options.fix === true &&
		state !== null &&
		(stateBefore === null ||
			stateBefore.version !== state.version ||
			stateBefore.upgradedAt !== state.upgradedAt ||
			stateBefore.repairedAt !== state.repairedAt);
	findings.push({
		ok: stateCurrent,
		name: "state metadata",
		detail: newerHome
			? `last used by newer ${newerHome.version}; this is ${version.pancode} at ${process.argv[1] ?? process.execPath}${onPath.length > 0 ? `; on PATH: ${onPath.join(", ")}` : ""}. Run the newer \`pancode\``
			: state
				? stateCurrent
					? `${state.version} (${stateStamp})${state.version === version.pancode ? "" : "; this dev build leaves the recorded version alone"}`
					: `stale ${state.version} (${stateStamp}); current ${version.pancode} (run \`pancode doctor --fix\`)`
				: stateRead.problem !== null
					? // Present but unreadable. `--fix` cannot repair this one: it fails on
						// the same permissions, so pointing there would send the user in a
						// circle.
						stateRead.problem
					: // Every other failing row names the command that repairs it. This one
						// said only "missing", and `pancode doctor --fix` does write it.
						"missing (run `pancode doctor --fix`)",
		...(stateRepaired ? { repaired: true } : {}),
	});

	findings.push(...memoryStoreFindings(options.fix === true, dirs.data, memoryRepair));

	const sessionStore = sessionStoreFinding(dirs.state, state !== null);
	if (sessionStore !== null) {
		const sessionStoreRepaired =
			options.fix === true && sessionStore.ok && initReport?.createdPaths.includes(join(dirs.state, "sessions")) === true;
		findings.push(sessionStoreRepaired ? { ...sessionStore, repaired: true } : sessionStore);
	}
	const cacheTelemetry = latestSessionCacheFinding(dirs.state);
	if (cacheTelemetry !== null) findings.push(cacheTelemetry);
	findings.push(telemetryModeFinding(dirs.state, process.cwd()));
	const reports = reportsFinding(dirs.state);
	if (reports !== null) findings.push(reports);

	return findings;
}

/**
 * One finding is one row, so a detail carrying newlines has to be folded
 * before it reaches the column layout. A YAML parse error is the case that
 * forced this: its message embeds the offending source line and a caret,
 * which pushed the rows below it out of alignment and buried them under a
 * blank stretch that read as the end of the report.
 */
export function foldDetail(detail: string): string {
	return detail.replace(/\s*\n\s*/g, " ").trim();
}

export function formatDoctorReport(findings: DoctorFinding[]): string {
	const lines = findings.map(withDoctorCommand).map((f) => {
		const level = f.level ?? (f.ok ? "ok" : "error");
		const badge =
			level === "ok" ? (f.repaired ? "FIX" : "OK") : level === "info" ? "INFO" : level === "warn" ? "WARN" : "!! ";
		return `${badge.padEnd(4)} ${f.name.padEnd(22)} ${foldDetail(f.detail)}`;
	});
	return lines.join("\n");
}

/** Keep CLI, JSON and in-session warnings actionable even when an optional check only supplies a diagnosis. */
export function withDoctorCommand(finding: DoctorFinding): DoctorFinding {
	if (finding.ok && finding.level !== "warn" && finding.level !== "error") return finding;
	if (
		/`(?:pancode(?:`| [^`<>]+`)|pnpm [^`]+`|chmod [^`]+`|git (?:mv|rm) [^`]+`|export [A-Za-z_]\w*=[^`]+`)/.test(
			finding.detail,
		) ||
		// The setup-status sentence names its command as plain "Run: pancode ...", and a project trust notice as
		// "Review with pancode config trust <surface>".
		/\b(?:Run:|Review with) pancode /.test(finding.detail) ||
		finding.detail.includes(REDECLARED_CONNECTION_FIX_LEAD)
	)
		return finding;
	const name = finding.name;
	const command = /^(?:settings|credentials|repair|state metadata|.* dir$|installation files)/.test(name)
		? "pancode doctor --fix"
		: /^(?:chat|connection |model |tools |cache |system one.*engine)/.test(name)
			? "pancode configure"
			: name.startsWith("interop")
				? "pancode configure --interop"
				: name.startsWith("harness")
					? "pancode agents validate"
					: name.startsWith("GUI")
						? "pancode gui background status"
						: /^(?:install method|engine runtime|node version)/.test(name)
							? "pancode upgrade"
							: "pancode config inspect --json";
	// A detail that ends its sentence loses the period, so the join never reads `.; next:`.
	return { ...finding, detail: `${finding.detail.replace(/\.$/u, "")}; next: \`${command}\`` };
}

/** Every `pancode` on PATH, so a newer-home row can name the binaries in play. */
function pancodeBinariesOnPath(): string[] {
	const names = process.platform === "win32" ? ["pancode.cmd", "pancode.exe", "pancode"] : ["pancode"];
	const found: string[] = [];
	for (const dir of (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":")) {
		if (!dir) continue;
		for (const name of names) {
			const candidate = join(dir, name);
			try {
				accessSync(candidate, constants.X_OK);
				if (statSync(candidate).isFile() && !found.includes(candidate)) found.push(candidate);
			} catch {
				// Not here.
			}
		}
	}
	return found;
}
