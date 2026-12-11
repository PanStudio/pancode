// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { accessSync, chmodSync, constants, existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDevVersion, readPancodeVersionLabel } from "../../core/build-info.js";
import { readSettings, validateSettingsFile } from "../../core/config.js";
import { initializePancodeHome } from "../../core/init.js";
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
import { formatSettingsIssues, hasRetiredRoutingKeyPath } from "../../core/settings-issues.js";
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
import { readStateInfoResult, settingsRepairDue } from "./state.js";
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

interface DoctorOptions {
	fix?: boolean;
}

/** Settings and credentials are owner read/write files; any group or other bit, or an owner execute bit, is wider. */
const OWNER_ONLY_EXTRA_BITS = 0o177;

function isWiderThanOwnerOnly(mode: number): boolean {
	return (mode & OWNER_ONLY_EXTRA_BITS) !== 0;
}

/** Win32 "credentials" row from the file's DACL: warn on any allow ACE beyond the account, SYSTEM and Administrators. */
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

/** Parse error from `openAuthStorage`, or null when the credentials store is clean. */
function credentialsDamage(): string | null {
	try {
		return openAuthStorage().damageReason();
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** Only ENOENT means no key was saved; an unreadable path is reported. */
function credentialsAbsent(path: string): boolean {
	try {
		lstatSync(path);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

/** True when all four PanCode roots are missing or empty directories (never written by PanCode). */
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

function formatLastBackgroundUpdate(
	last: ReturnType<typeof readDeferredResult> | ReturnType<typeof readLastBackgroundUpdate>,
	includeLog: boolean,
): string {
	if (!last) return "";
	const at = new Date(last.at).toISOString();
	const outcome = last.ok
		? `ok v${last.from} -> v${last.to}`
		: `failed v${last.to}: ${last.detail}${includeLog && "log" in last && last.log ? `; log ${last.log}` : ""}`;
	return `; last background update ${at}: ${outcome}`;
}

/** Install method row: package-manager deferred update status, or managed installer Node/prefix checks. */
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
	const isInstaller = installation.kind === "installer" && record !== undefined;
	if (!isInstaller && !["npm", "pnpm", "bun"].includes(installation.kind)) {
		return {
			ok: true,
			name: "install method",
			detail: `${installation.kind} (${installation.root}; ${describeTracking(installation)})`,
		};
	}
	// #436: auto-update policy for package-manager and installer installs.
	let autoUpdate = true;
	try {
		autoUpdate = readSettings().interface.autoUpdate;
	} catch {
		// The settings row reports an unreadable file; the policy falls back to the default.
	}
	if (!isInstaller) {
		const off =
			process.env.PANCODE_AUTO_UPDATE === "0"
				? "env"
				: !autoUpdate
					? "setting"
					: deferredUpdateTarget(installation, "0.0.0") === null
						? "prefix not user-writable"
						: null;
		const cache = resolvePancodeDirs().cache;
		const pending = readDeferredResult(deferredResultPath(installation, cache));
		const last = pending?.deferred ? null : (pending ?? readLastBackgroundUpdate(installation, cache));
		const lastText = formatLastBackgroundUpdate(last, true);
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
	const tracking = `; ${describeTracking(installation, { autoUpdate: nativeAutoUpdatePolicy(installation, autoUpdate) })}`;
	const last = readLastBackgroundUpdate(installation, resolvePancodeDirs().cache);
	return {
		ok: true,
		...(stale || foreignNode || (last && !last.ok) ? { level: "warn" as const } : {}),
		name: "install method",
		detail: `installer (prefix ${installation.prefix ?? installation.root}; runtime Node v${record.nodeVersion} ${record.nodeBuild} at ${record.node}${stale}${foreignNode}${tracking}${formatLastBackgroundUpdate(last, false)})`,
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
		// Record repair failures and continue so the diagnostic rows below still print.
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
			initReport = initializePancodeHome({ force: true });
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
			const settingsPath = join(resolvePancodeDirs().config, "settings.yaml");
			if (process.platform !== "win32" && existsSync(settingsPath)) {
				const mode = statSync(settingsPath).mode & 0o777;
				if (isWiderThanOwnerOnly(mode)) {
					chmodSync(settingsPath, 0o600);
					settingsTightenedFrom = mode;
				}
			}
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
				const before = process.platform === "win32" ? readWindowsAcl(credentialsPath) : null;
				// Tighten the directory first so later temp-file writes start owner-only too.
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
	const engineReady = Boolean(version.piAi && version.piTui);
	findings.push({
		ok: engineReady,
		name: "engine runtime",
		detail: engineReady ? "ready" : "missing required packages",
	});

	// Re-resolve after repair because initializePancodeHome() can redirect read-only nested agent roots.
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
		// An untouched home is waiting for setup, not damaged: emit one row instead of seven failures.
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
	for (const role of ["config", "data", "state", "cache"] as const) {
		const finding = directoryFinding(`${role} dir`, dirs[role]);
		const repaired =
			options.fix === true && ((dirsBefore !== null && !dirsBefore[role] && finding.ok) || rootsRestored.has(dirs[role]));
		findings.push(repaired ? { ...finding, repaired: true } : finding);
	}
	for (const role of PRIVATE_ROOT_ROLES) {
		const notOwned =
			pancodeDirLayoutProblems(dirs).length > 0
				? "a root layout problem reported above"
				: removablePancodeRootProblem(role, dirs[role]);
		const finding = privateRootFinding(`${role} dir`, dirs[role], rootsTightened, notOwned);
		if (finding) findings.push(finding);
	}

	// Validate via the loader's own reader so doctor matches what startup would refuse.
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
			// Keys this version dropped, which the upgrade's first boot removes with a backup, do not fail the
			// installer's candidate check or the post-install check that runs that repair.
			const repair = settingsRepairDue();
			const issuePaths = validation.issues.map((issue) => issue.path);
			const routePlanNote = hasRetiredRoutingKeyPath(issuePaths)
				? "; run `pancode doctor --fix` and then `pancode routes plan --apply`"
				: "";
			findings.push(
				repair === null
					? { ok: false, name: "settings.yaml", detail: formatSettingsIssues(validation.issues) }
					: {
							ok: true,
							level: "warn",
							name: "settings.yaml",
							detail: `${issuePaths.join(", ")}: no longer read by ${repair.to}; its first start removes them and keeps the previous file as settings.yaml.${repair.from}.bak${routePlanNote}`,
						},
			);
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

	// Single "credentials" row covers every state so external assertions have one stable row name.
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
				// Windows reports every writable file as 666, so the file's ACL decides access there.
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
	// A dev build never rewrites the recorded version (see initializePancodeHome), so an older release record is expected.
	const devBuild = isDevVersion(version.pancode);
	const stateCurrent = Boolean(state && (state.version === version.pancode || devBuild));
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
		detail: state
			? stateCurrent
				? `${state.version} (${stateStamp})${state.version === version.pancode ? "" : "; this dev build leaves the recorded version alone"}`
				: `stale ${state.version} (${stateStamp}); current ${version.pancode} (run \`pancode doctor --fix\`)`
			: stateRead.problem !== null
				? stateRead.problem
				: "missing (run `pancode doctor --fix`)",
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

/** Fold newlines into spaces so multi-line errors (e.g. YAML parse carets) stay on one report row. */
export function foldDetail(detail: string): string {
	return detail.replace(/\s*\n\s*/g, " ").trim();
}

export function formatDoctorReport(findings: DoctorFinding[]): string {
	return findings
		.map((finding) => {
			const f = withDoctorCommand(finding);
			const level = f.level ?? (f.ok ? "ok" : "error");
			const badge =
				level === "ok" ? (f.repaired ? "FIX" : "OK") : level === "info" ? "INFO" : level === "warn" ? "WARN" : "!! ";
			return `${badge.padEnd(4)} ${f.name.padEnd(22)} ${foldDetail(f.detail)}`;
		})
		.join("\n");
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
	const fleetHostId = name.startsWith("fleet host ") ? name.slice("fleet host ".length) : null;
	const command =
		fleetHostId !== null
			? /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(fleetHostId)
				? finding.detail.startsWith("checks passed;")
					? `pancode fleet hosts test ${fleetHostId} --record`
					: `pancode fleet hosts setup ${fleetHostId}`
				: "pancode config inspect --json"
			: /^(?:settings|credentials|repair|state metadata|.* dir$|installation files)/.test(name)
				? "pancode doctor --fix"
				: /^(?:chat|connection |model |tools |cache |system one.*engine)/.test(name)
					? "pancode configure"
					: name.startsWith("interop")
						? "pancode configure --interop"
						: name.startsWith("harness")
							? "pancode agents validate"
							: name.startsWith("GUI")
								? "pancode gui background status"
								: name.startsWith("route ") && finding.detail.includes("has no route")
									? "pancode routes plan --apply"
									: /^(?:install method|engine runtime|node version)/.test(name)
										? "pancode upgrade"
										: "pancode config inspect --json";
	// A detail that ends its sentence loses the period, so the join never reads `.; next:`.
	return { ...finding, detail: `${finding.detail.replace(/\.$/u, "")}; next: \`${command}\`` };
}
