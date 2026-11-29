// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { accessSync, chmodSync, constants, existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative as relativePath } from "node:path";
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
import { relativePathEscapes } from "../../core/path-containment.js";
import { REDECLARED_CONNECTION_FIX_LEAD } from "../../core/project-connection-urls.js";
import { formatSettingsIssues } from "../../core/settings-issues.js";
import { repairSettingsCoercions, type SettingsRepairResult } from "../../core/settings-repair.js";
import { pancodeDirLayoutProblems, removablePancodeRootProblem, resolvePancodeDirs } from "../../core/xdg.js";
import {
	collectHarnessInput,
	type HarnessInput,
	type HarnessIssue,
	validateHarness,
} from "../agents/harness-validate.js";
import { shadowedPlaybooks } from "../agents/playbook.js";
import { loadSkills, type SkillSource } from "../hub/skills/loader.js";
import { detectInteropAgents, interopAgentKind, resolveOnPath } from "../interop/index.js";
import { type MemoryStoreRepair, repairMemoryStore } from "../memory/index.js";
import { openAuthStorage } from "../providers/auth/index.js";
import { ModelCatalogOverlays, resolveModelCatalogOverlayRoots } from "../providers/catalog-overlays.js";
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

const FOREIGN_SKILL_SOURCES = new Set<SkillSource>(["agents", "claude", "codex", "copilot", "opencode"]);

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
	let credentialsAclRemoved: string[] = [];
	const rootsTightened: string[] = [];
	let memoryRepair: MemoryStoreRepair | null = null;
	if (options.fix) {
		// A repair that throws used to take the whole report with it, so the one
		// command that explains the damage printed nothing. Record it and carry on;
		// the rows below are what say which root is wrong.
		try {
			const roots = resolvePancodeDirs();
			if (process.platform !== "win32" && pancodeDirLayoutProblems(roots).length === 0) {
				for (const path of Object.values(roots)) {
					if (!existsSync(path)) continue;
					const stat = statSync(path);
					if (stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o700) !== 0o700)
						chmodSync(path, (stat.mode & 0o777) | 0o700);
				}
			}
			initializePancodeHome();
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
				chmodSync(credentialsPath, 0o600);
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
	findings.push(directoryFinding("config dir", config));
	findings.push(directoryFinding("data dir", dirs.data));
	findings.push(directoryFinding("state dir", dirs.state));
	findings.push(directoryFinding("cache dir", dirs.cache));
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
			findings.push({ ok: true, name: "settings.yaml", detail: settings });
		} else {
			findings.push({ ok: false, name: "settings.yaml", detail: formatSettingsIssues(validation.issues) });
		}
		const settingsMode = process.platform === "win32" ? null : statSync(settings).mode & 0o777;
		if (settingsTightenedFrom !== null) {
			findings.push({
				ok: true,
				name: "settings.yaml mode",
				detail: `tightened ${settingsTightenedFrom.toString(8)} -> 600`,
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
				findings.push(
					damage === null
						? windowsCredentialsFinding(creds, readWindowsAcl(creds), currentWindowsAccount(), credentialsAclRemoved)
						: { ok: false, name: "credentials", detail: damage },
				);
			} else {
				const mode = statSync(creds).mode & 0o777;
				findings.push({
					ok: mode === 0o600 && damage === null,
					name: "credentials",
					detail:
						damage === null
							? isWiderThanOwnerOnly(mode)
								? `${mode.toString(8)} (run \`pancode doctor --fix\` to set 600)`
								: mode.toString(8)
							: `${mode.toString(8)}; ${damage}`,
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
	});

	findings.push(...memoryStoreFindings(options.fix === true, dirs.data, memoryRepair));

	const sessionStore = sessionStoreFinding(dirs.state, state !== null);
	if (sessionStore !== null) findings.push(sessionStore);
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
function foldDetail(detail: string): string {
	return detail.replace(/\s*\n\s*/g, " ").trim();
}

export function formatDoctorReport(findings: DoctorFinding[]): string {
	const lines = findings.map(withDoctorCommand).map((f) => {
		const level = f.level ?? (f.ok ? "ok" : "error");
		const badge = level === "ok" ? "OK" : level === "info" ? "INFO" : level === "warn" ? "WARN" : "!! ";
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
		: /^(?:chat|connection |model |target |tools |cache |system one.*engine)/.test(name)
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

/**
 * Asynchronous doctor sweep: walks settings.connections and fingerprints any
 * protocol-compatible URL that responds as a known native server (LM Studio,
 * Ollama). Emits a WARN finding so the user knows to switch to the native
 * runtime for proper resident-model lifecycle management. Network-bound and
 * therefore not part of the synchronous `runDoctor()` core; CI calls the core,
 * the CLI optionally invokes this on top.
 */
/**
 * Fleet preflight sweep: probes every configured fleet node over its real
 * SSH channel (reachability, version-matched pancode, path parity for the
 * current project root, writable remote state dir) and persists the verdicts
 * to the durable preflight store that dispatch placement consults. A failing
 * node is a WARN (ineligible for placement), never fatal.
 */
export async function runDoctorFleetChecks(
	projectRoot: string = process.cwd(),
	options: { fix?: boolean } = {},
): Promise<DoctorFinding[]> {
	let settings: ReturnType<typeof readSettings>;
	try {
		settings = readSettings();
	} catch {
		return [];
	}
	const nodes = settings.fleet?.nodes ?? [];
	if (nodes.length === 0) return [];
	const { recordFleetPreflight, fleetPreflightVerdict, fleetNodeSandboxSummary } = await import(
		"../dispatch/fleet-preflight.js"
	);
	const { rejectSameMachineNodes, testFleetNode } = await import("../dispatch/fleet-nodes.js");
	const records = await Promise.all(
		nodes.map((node) => testFleetNode(node.id, projectRoot, { sharedProbe: options.fix === true })),
	);
	// Each probe saw only earlier records, so two entries for one machine checked together both passed.
	rejectSameMachineNodes(records);
	// Placement admits a node only from a stored record. Plain doctor observes;
	// --fix is the run that may write state, so it is the one that records.
	let recorded = options.fix === true;
	if (recorded) {
		try {
			recordFleetPreflight(records);
		} catch {
			recorded = false;
		}
	}
	return records.map((record, index) => {
		const node = nodes[index];
		const eligible = node !== undefined && fleetPreflightVerdict(node, projectRoot).ok;
		const connections = record.connections
			.map(
				(fact) =>
					`${fact.connectionId}: network=${fact.reachable}, listingAccess=${fact.authentication ?? "unknown"}, model=${fact.modelAvailable}, runtime=${fact.runtimeCompatible}`,
			)
			.join("; ");
		// Native workers are refused on a node with no sandbox (or no network isolation unless their egress is open)
		// unless it opts in, which a required sandbox ignores.
		const mode = settings.safety.sandbox;
		const sandboxUsable =
			record.sandbox?.available === true &&
			(mode !== "required" || record.sandbox.degraded === undefined) &&
			(settings.safety.egress.workers.mode === "open" || record.sandbox.network === null);
		const unsandboxedRefused =
			!sandboxUsable && mode !== "off" && (mode === "required" || node?.allowUnsandboxed !== true);
		const refusedWorkers = record.sandbox?.available ? "native workers needing network isolation" : "native workers";
		const sandbox = `${fleetNodeSandboxSummary(record.sandbox)}${unsandboxedRefused ? `, ${refusedWorkers} refused (allowUnsandboxed admits them unless safety.sandbox is required)` : ""}`;
		return {
			ok: true,
			level: record.ok && !unsandboxedRefused ? ("ok" as const) : ("warn" as const),
			name: `fleet node ${record.nodeId}`,
			detail: record.ok
				? `checks passed; ${eligible ? "eligible from recorded preflight" : `not admitted, run fleet nodes test ${record.nodeId} --record`}${recorded ? " (recorded)" : ""}: ${record.host}, pancode ${record.remoteVersion}, project=${record.project?.kind ?? "not verified"}, ${sandbox}; ${connections}${record.note ? `; note: ${record.note}` : ""}`
				: `needs attention: ${record.detail ?? "preflight failed"}`,
		};
	});
}

/**
 * Interop sweep: one row per agent detection found, plus one aggregate row for
 * the foreign skill roots that resolved. This reports and never proposes, and
 * it never starts a session with a peer: reachability for a stdio peer means
 * its command resolves on PATH. Nothing here writes.
 */
export async function runDoctorInteropChecks(projectRoot: string = process.cwd()): Promise<DoctorFinding[]> {
	let settings: ReturnType<typeof readSettings>;
	try {
		settings = readSettings();
	} catch {
		return [];
	}
	const configDir = resolvePancodeDirs().config;
	// Extension discovery reads through a config accessor that creates the root. With no
	// config root there cannot be user PanCode extensions or skills to inspect, so
	// keep the broken partial home untouched and retain the binary checks below.
	const skills = existsSync(configDir) ? loadSkills({ cwd: projectRoot, configDir }) : { items: [], diagnostics: [] };
	const foreign = skills.items.filter((skill) => FOREIGN_SKILL_SOURCES.has(skill.source));
	const report = await detectInteropAgents(
		{
			cwd: projectRoot,
			// Version probes use the shared command runner, which prepares managed Git
			// hooks before spawning. Doctor promises observation only, so PATH presence
			// is the strongest safe fact here.
			probeVersion: false,
			skillSources: skills.items.map((skill) => skill.source),
		},
		// Reading the prior report goes through a state accessor that creates the root.
		// Existing decisions are irrelevant to doctor's presence-only projection.
		[],
	);
	const configured = new Set(settings.integrations.externalAgents.entries.map((agent) => agent.id));
	const findings: DoctorFinding[] = report.agents.map((agent) => {
		const kind = interopAgentKind(agent.kind);
		const status = configured.has(agent.kind)
			? "configured"
			: kind?.acp === undefined
				? "no ACP recipe"
				: "detected, not configured";
		const head = agent.binary === undefined ? "not on PATH" : (agent.version ?? "version unknown");
		const where =
			agent.binary !== undefined
				? ` at ${agent.binary}`
				: agent.installDir !== undefined
					? `, files under ${agent.installDir}`
					: "";
		// A detection from files alone is a note, so the folded row keeps it apart from commands found on PATH.
		return {
			ok: true,
			level: agent.binary === undefined ? "info" : "ok",
			name: `interop ${agent.kind}`,
			detail: `${head} (${status})${where}`,
		};
	});
	for (const agent of settings.integrations.externalAgents.entries) {
		if (resolveOnPath([agent.command]).presence === "present") continue;
		findings.push({
			ok: true,
			level: "warn",
			name: `interop ${agent.id}`,
			detail: `configured peer command \`${agent.command}\` does not resolve on PATH; /run ${agent.id} will fail to spawn`,
		});
	}
	if (foreign.length > 0) {
		const roots = new Set(foreign.map((skill) => skill.sourceInfo.source ?? skill.baseDir));
		findings.push({
			ok: true,
			level: "ok",
			name: "interop skills",
			detail: `${foreign.length} ${foreign.length === 1 ? "skill" : "skills"} from ${roots.size} ${roots.size === 1 ? "foreign root" : "foreign roots"}`,
		});
	}
	return findings;
}

/**
 * Harness: the repository's own agent recipes, its project and user skills,
 * and the fleet bindings in `.pancode/settings.local.yaml`. Each of those
 * loads silently and does nothing when it names a tool, skill, recipe, target,
 * model or script that does not exist, so doctor reports one row per file
 * with problems, folded to one line; `pancode agents validate` prints the
 * same issues one per line for feeding back to whoever wrote the file.
 */
export function runDoctorHarnessChecks(workspaceRoot: string = process.cwd()): DoctorFinding[] {
	return [
		...harnessFindings(workspaceRoot),
		...playbookShadowFindings(workspaceRoot),
		...modelCatalogOverlayFindings(workspaceRoot),
	];
}

/**
 * The operator's `model-catalog.d` overlays: which entries loaded and from where, and a warning for each file the
 * loader skipped. Silent when no overlay directory exists.
 */
function modelCatalogOverlayFindings(workspaceRoot: string): DoctorFinding[] {
	let overlays: ModelCatalogOverlays;
	let roots: ReturnType<typeof resolveModelCatalogOverlayRoots>;
	try {
		roots = resolveModelCatalogOverlayRoots({ cwd: workspaceRoot });
		if (roots.length === 0) return [];
		overlays = new ModelCatalogOverlays(roots);
	} catch (err) {
		return [
			{
				ok: false,
				name: "model catalog overlays",
				detail: `could not be read, so no overlay applies: ${err instanceof Error ? err.message : String(err)}; fix the directory, then rerun \`pancode doctor\``,
			},
		];
	}
	const entries = overlays.entries();
	const families = [...new Set(entries.map((entry) => entry.family))];
	const shown = families.length > 8 ? [...families.slice(0, 8), `${families.length - 8} more`] : families;
	const loaded: DoctorFinding = {
		ok: true,
		name: "model catalog overlays",
		detail: `${entries.length} ${entries.length === 1 ? "entry" : "entries"}${shown.length > 0 ? ` (${shown.join(", ")})` : ""} from ${roots.map((root) => root.dir).join(", ")}`,
	};
	return [
		loaded,
		...overlays.problems().map(
			({ path, message }): DoctorFinding => ({
				ok: true,
				level: "warn",
				name: "model catalog file",
				detail: `${path}: ${message}; this file is skipped, the other overlay files still apply; fix or remove it, then rerun \`pancode doctor\``,
			}),
		),
	];
}

/** A user or project playbook that replaces a builtin's or the operator's of the same name, so it is not silent. */
function playbookShadowFindings(workspaceRoot: string): DoctorFinding[] {
	let shadowed: ReturnType<typeof shadowedPlaybooks>;
	try {
		shadowed = shadowedPlaybooks(workspaceRoot);
	} catch {
		return [];
	}
	return shadowed.map((entry) => ({
		ok: true,
		level: "warn" as const,
		name: `playbook ${entry.name}`,
		detail: `the ${entry.by} playbook ${entry.byPath} replaces the ${entry.source} one at ${entry.path}; /fleet run ${entry.name} runs the ${entry.by} file`,
	}));
}

function harnessFindings(workspaceRoot: string): DoctorFinding[] {
	let input: HarnessInput;
	let issues: HarnessIssue[];
	try {
		input = collectHarnessInput(workspaceRoot, { loadSkills });
		issues = validateHarness(input);
	} catch (err) {
		return [
			{
				ok: false,
				name: "harness",
				detail: `could not be validated: ${err instanceof Error ? err.message : String(err)}`,
			},
		];
	}
	const ownedSkills = input.skills.items.filter((skill) =>
		input.ownedSkillRoots.some((root) => {
			const relative = relativePath(root, skill.filePath);
			return relative !== "" && !relativePathEscapes(relative);
		}),
	).length;
	const artifacts = input.recipes.length + ownedSkills + (input.localSettings === null ? 0 : 1);
	if (issues.length === 0) {
		if (artifacts === 0) return [];
		const parts = [
			`${input.recipes.length} custom recipe${input.recipes.length === 1 ? "" : "s"}`,
			`${ownedSkills} skill${ownedSkills === 1 ? "" : "s"}`,
			...(input.localSettings === null ? [] : ["settings.local.yaml"]),
		];
		return [{ ok: true, name: "harness", detail: `${parts.join(", ")}: every reference resolves` }];
	}
	const byFile = new Map<string, HarnessIssue[]>();
	for (const issue of issues) {
		const list = byFile.get(issue.file) ?? [];
		list.push(issue);
		byFile.set(issue.file, list);
	}
	const findings: DoctorFinding[] = [...byFile].map(([file, list]) => ({
		ok: false,
		name: `harness ${file}`,
		detail: foldDetail(list.map((issue) => `${issue.field}: ${issue.message}`).join("; ")),
	}));
	findings.push({
		ok: true,
		level: "info",
		name: "harness",
		detail: `${issues.length} problem${issues.length === 1 ? "" : "s"} in ${byFile.size} file${byFile.size === 1 ? "" : "s"}; \`pancode agents validate\` prints each on its own line`,
	});
	return findings;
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
