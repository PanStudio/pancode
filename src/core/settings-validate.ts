// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * There is exactly one schema (`settings-schema.ts`): the file on disk and the in-memory shape use the same
 * version-2 key names. Validation walks it strictly: unknown keys and type violations are errors carrying the exact
 * key path, in the order the schema visits them. Missing keys take DEFAULT_SETTINGS values.
 */

import { isAbsolute } from "node:path";
import { scratchRootProblem } from "../lib/scratch-roots/scratch-roots.js";
import { validationWrapperProblem } from "../lib/validation-wrappers/validation-wrappers.js";
import { isValidFontFamily } from "./appearance-settings.js";
import {
	COUNCIL_MEMBER_LABEL_PATTERN,
	DEFAULT_SETTINGS,
	type PancodeSettings,
	THEME_NAMED_COLORS,
} from "./defaults.js";
import { FUNDING_ID_PATTERN } from "./funding-config.js";
import { parseReplyLanguage } from "./reply-language.js";
import { parseRouteTable } from "./routes.js";
import { LIVE_CHECK_LOGIN_RUNTIMES } from "./sandbox/env-scrub.js";
import { confineEntryProblem } from "./sandbox/host-launch.js";
import {
	describe,
	expectBoolean,
	expectEnum,
	expectInteger,
	expectNumber,
	expectString,
	expectStringArray,
	Issues,
	otherVersionText,
	refusedIssue,
	type SettingsCoercion,
	type SettingsIssue,
} from "./settings-issues.js";
import {
	SEMANTIC_MODALITIES,
	SETTINGS_SCHEMA,
	type SettingsCustomCheckId,
	type SettingsLeafNode,
	type SettingsMapNode,
	type SettingsNode,
	type SettingsSectionValidatorId,
} from "./settings-schema.js";
import { fundingMap, validateConnection, validateFundingPool } from "./settings-validate-connection.js";
import type { ExternalAgent, FleetHostConfig } from "./settings-validate-sections.js";
import {
	normalizeCycleSet,
	normalizeModelRefs,
	validateEgress,
	validateExternalAgent,
	validateFleetHost,
	validateHomeReads,
	validateKeybindings,
	validateModels,
	validateRouteSets,
	validateRoutes,
	validateStore,
	validateSystemOne,
} from "./settings-validate-sections.js";
import { MAX_TIMER_DELAY_MS } from "./timers.js";
import { isRecord } from "./type-guards.js";

export interface SettingsValidationResult {
	settings: PancodeSettings;
	issues: SettingsIssue[];
	/** YAML 1.1 booleans read as on/off levels. Loading still succeeds; doctor reports them. */
	coercions: SettingsCoercion[];
}

/**
 * Validate a parsed settings document against the one schema. Returns the
 * settings built from valid fields (defaults fill missing keys) plus every
 * issue found, each carrying the exact key path. Callers that must not
 * proceed on bad input use `readSettings`, which throws when issues exist;
 * doctor reports the same issues read-only.
 */
export interface ValidateSettingsOptions {
	knownAgents?: ReadonlySet<string>;
}

interface Walk {
	issues: Issues;
	settings: PancodeSettings;
	options: ValidateSettingsOptions;
}

/** A bespoke leaf check: the value to store, or undefined to keep what is there (it may store the value itself). */
type CustomCheck = (walk: Walk, path: string, value: unknown) => unknown;
type SectionValidator = (walk: Walk, value: unknown) => void;

export function validateSettings(raw: unknown, options: ValidateSettingsOptions = {}): SettingsValidationResult {
	const walk: Walk = { issues: new Issues(), settings: structuredClone(DEFAULT_SETTINGS), options };
	if (!isRecord(raw)) walk.issues.add("(root)", `expected a map, got ${describe(raw)}`);
	else visitFields(walk, SETTINGS_SCHEMA, "", raw, walk.settings as unknown as Record<string, unknown>);
	// Another version gives its keys its own meaning, so no complaint about them, and no repair of them, is ours to make.
	const version = walk.issues.list.find((issue) => issue.path === "version");
	if (version !== undefined) return { settings: walk.settings, issues: [version], coercions: [] };
	return { settings: walk.settings, issues: walk.issues.list, coercions: walk.issues.coercions };
}

function visitFields(
	walk: Walk,
	node: SettingsMapNode,
	path: string,
	raw: Record<string, unknown>,
	target: Record<string, unknown>,
): void {
	const fieldKeys = Object.keys(node.fields);
	walk.issues.unknownKeys(path, raw, fieldKeys);
	const keys = node.order ?? fieldKeys;
	for (const key of keys) {
		if (!(key in raw)) continue;
		const child = node.fields[key] as SettingsNode;
		const childPath = path ? `${path}.${key}` : key;
		if ("fields" in child) visitMap(walk, child, childPath, raw[key], target[key] as Record<string, unknown>);
		else {
			const parsed = checkLeaf(walk, child, childPath, raw[key]);
			if (parsed !== undefined) target[key] = parsed;
		}
	}
}

function visitMap(
	walk: Walk,
	node: SettingsMapNode,
	path: string,
	value: unknown,
	target: Record<string, unknown>,
): void {
	if (node.validate !== undefined) SECTION_VALIDATORS[node.validate](walk, value);
	else if (!isRecord(value)) walk.issues.add(path, `expected a map, got ${describe(value)}`);
	else visitFields(walk, node, path, value, target);
}

function checkLeaf(walk: Walk, node: SettingsLeafNode, path: string, value: unknown): unknown {
	const { issues } = walk;
	if (value === null && node.nullable) return node.optional ? undefined : null;
	const check = node.check;
	switch (check.type) {
		case "bool":
			return expectBoolean(issues, path, value);
		case "int":
			return expectInteger(issues, path, value, check);
		case "num":
			return expectNumber(issues, path, value, check);
		case "enum":
			return expectEnum(issues, path, value, check.choices);
		case "string":
			return expectString(issues, path, value);
		case "strings":
			return expectStringArray(issues, path, value);
		case "custom":
			return CUSTOM_CHECKS[check.id](walk, path, value);
		case "section":
			return undefined;
	}
}

/** Keeps the entries of a string list that `problem` accepts, reporting each refused one on the list's path. */
function filteredList(
	walk: Walk,
	path: string,
	value: unknown,
	problem: (entry: string) => string | null,
	quote = false,
): string[] | undefined {
	return expectStringArray(walk.issues, path, value)?.filter((entry) => {
		const reason = problem(entry);
		if (reason !== null) walk.issues.add(path, `${quote ? JSON.stringify(entry) : entry}: ${reason}`);
		return reason === null;
	});
}

/** A fraction that must stay below 1, with `low` as its exclusive or inclusive floor. */
function fraction(walk: Walk, path: string, value: unknown, floor: ">" | ">="): number | undefined {
	const parsed = expectNumber(walk.issues, path, value);
	if (parsed === undefined) return undefined;
	if ((floor === ">" ? parsed <= 0 : parsed < 0) || parsed >= 1) {
		walk.issues.add(path, `expected a number ${floor} 0 and < 1, got ${parsed}`);
		return undefined;
	}
	return parsed;
}

const CUSTOM_CHECKS: Readonly<Record<SettingsCustomCheckId, CustomCheck>> = {
	version: ({ issues }, path, value) => {
		if (value !== 2) issues.add(path, `${otherVersionText(value)}; to start over, move this file aside`);
		return undefined;
	},
	funding: ({ issues }, path, value) => {
		const definitions = fundingMap(issues, path, value);
		if (!definitions) return undefined;
		const out: PancodeSettings["funding"] = {};
		for (const [id, entry] of Object.entries(definitions)) {
			const poolPath = `${path}.${id}`;
			if (!FUNDING_ID_PATTERN.test(id) || Object.hasOwn(Object.prototype, id)) {
				issues.add(
					poolPath,
					"expected a pool identifier of up to 48 letters, digits, hyphens or underscores, starting with a letter",
				);
				continue;
			}
			const pool = validateFundingPool(issues, poolPath, entry);
			if (pool !== undefined) out[id] = pool;
		}
		return out;
	},
	connections: ({ issues, settings }, path, value) => {
		if (!Array.isArray(value)) {
			issues.add(path, `expected a list, got ${describe(value)}`);
			return undefined;
		}
		const seen = new Set<string>();
		const connections: PancodeSettings["connections"] = [];
		for (let index = 0; index < value.length; index += 1) {
			const connection = validateConnection(issues, `${path}[${index}]`, value[index], settings.funding);
			if (!connection) continue;
			if (seen.has(connection.id)) {
				issues.add(`${path}[${index}].id`, `duplicate connection id '${connection.id}'`);
				continue;
			}
			seen.add(connection.id);
			connections.push(connection);
		}
		return connections;
	},
	cycleSet: ({ issues }, path, value) => {
		const parsed = expectStringArray(issues, path, value);
		return parsed === undefined ? undefined : normalizeCycleSet(parsed);
	},
	favorites: ({ issues, settings }, path, value) => {
		const parsed = expectStringArray(issues, path, value);
		return parsed === undefined ? undefined : normalizeModelRefs(parsed, settings.connections);
	},
	replyLanguage: ({ issues }, path, value) => {
		if (value === null) return null;
		if (typeof value !== "string") {
			issues.add(path, `expected a BCP 47 language tag or null, got ${describe(value)}`);
			return undefined;
		}
		const parsed = parseReplyLanguage(value);
		if (parsed.ok) return parsed.tag;
		issues.add(path, parsed.reason);
		return undefined;
	},
	rosters: readRosters,
	fleetHosts: ({ issues }, path, value) => {
		if (!Array.isArray(value)) {
			issues.add(path, `expected a list, got ${describe(value)}`);
			return undefined;
		}
		const seen = new Set<string>();
		return value
			.map((entry, index) => validateFleetHost(issues, `${path}[${index}]`, entry, seen))
			.filter((entry): entry is FleetHostConfig => entry !== null);
	},
	concurrency: ({ issues }, path, value) => (value === "auto" ? "auto" : expectInteger(issues, path, value, { min: 1 })),
	// The escalation deadline is armed as a timer; past MAX_TIMER_DELAY_MS Node fires it at once, so clamp integers
	// above the timer ceiling rather than failing the whole settings file.
	escalationTimeout: ({ issues }, path, value) => {
		const parsed = expectInteger(issues, path, value, { min: 1 });
		return parsed === undefined ? undefined : Math.min(MAX_TIMER_DELAY_MS, parsed);
	},
	worktreeRoot: ({ issues }, path, root) => {
		if (
			typeof root === "string" &&
			(root === "auto" || root === "tmpfs" || root === "disk" || (isAbsolute(root) && !root.includes("\0")))
		)
			return root;
		issues.add(path, `expected auto, tmpfs, disk, or an absolute path, got ${describe(root)}`);
		return undefined;
	},
	fractionAboveZero: (walk, path, value) => fraction(walk, path, value, ">"),
	fractionFromZero: (walk, path, value) => fraction(walk, path, value, ">="),
	modalities: ({ issues }, path, value) => {
		if (!Array.isArray(value) || value.length === 0) {
			issues.add(path, "expected a nonempty list");
			return undefined;
		}
		const modalities = value.map((entry, index) => expectEnum(issues, `${path}[${index}]`, entry, SEMANTIC_MODALITIES));
		if (
			modalities.every((entry) => entry !== undefined) &&
			new Set(modalities).size === modalities.length &&
			modalities.includes("text")
		)
			return modalities;
		issues.add(path, "expected unique modalities including text");
		return undefined;
	},
	inboxes: readInboxes,
	scratchRoots: (walk, path, value) => filteredList(walk, path, value, scratchRootProblem),
	liveCheckConnections: (walk, path, value) => {
		const kept = filteredList(walk, path, value, (id) => {
			const connection = walk.settings.connections.find((candidate) => candidate.id === id);
			if (connection === undefined) return "no connection with this id";
			return LIVE_CHECK_LOGIN_RUNTIMES.has(connection.runtime)
				? null
				: `runtime ${connection.runtime} has no login file PanCode can reveal (only ${[...LIVE_CHECK_LOGIN_RUNTIMES].join(", ")})`;
		});
		return kept === undefined ? undefined : [...new Set(kept)];
	},
	sandboxPassEnv: (walk, path, value) =>
		filteredList(walk, path, value, (name) =>
			/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) ? null : "not an environment variable name",
		),
	validationWrappers: (walk, path, value) => filteredList(walk, path, value, validationWrapperProblem, true),
	confine: (walk, path, value) => {
		const kept = filteredList(walk, path, value, confineEntryProblem, true);
		return kept === undefined ? undefined : [...new Set(kept)];
	},
	linkedFolders: ({ issues }, path, value) => {
		const parsed = expectStringArray(issues, path, value);
		if (!parsed?.some((folder) => !isAbsolute(folder))) return parsed;
		issues.add(path, "expected absolute folder paths");
		return undefined;
	},
	keybindings: ({ issues }, path, value) => validateKeybindings(issues, path, value),
	fontFamily: ({ issues }, path, value) => {
		if (typeof value !== "string") {
			issues.add(path, `expected a string, got ${describe(value)}`);
			return undefined;
		}
		if (value === "") return "";
		const trimmed = value.trim();
		if (trimmed.length === 0 || !isValidFontFamily(trimmed)) {
			issues.add(
				path,
				"expected an empty string or a font family name of 1 to 80 characters without control characters, quotes, or backslashes",
			);
			return undefined;
		}
		return trimmed;
	},
	hubReference: ({ issues }, path, value) => {
		if (value === null || typeof value === "string") return value;
		issues.add(path, `expected a string or null, got ${describe(value)}`);
		return undefined;
	},
	hubIndex: ({ issues }, path, value) => {
		if (typeof value === "string") return value.trim();
		issues.add(path, `expected a string, got ${describe(value)}`);
		return undefined;
	},
	externalAgents: ({ issues, settings }, path, value) => {
		if (!Array.isArray(value)) {
			issues.add(path, `expected a list, got ${describe(value)}`);
			return undefined;
		}
		const seen = new Set<string>();
		return value
			.map((entry, index) =>
				validateExternalAgent(issues, `${path}[${index}]`, entry, settings.integrations.externalAgents.defaults, seen),
			)
			.filter((entry): entry is ExternalAgent => entry !== null);
	},
	routeSets: ({ issues, settings, options }, _path, value) => {
		validateRouteSets(issues, value, settings, options.knownAgents);
		return undefined;
	},
	routes: ({ issues, settings, options }, _path, value) => {
		validateRoutes(issues, value, settings, options.knownAgents);
		return undefined;
	},
	models: ({ issues, settings }, _path, value) => {
		validateModels(issues, value, settings);
		return undefined;
	},
};

const SECTION_VALIDATORS: Readonly<Record<SettingsSectionValidatorId, SectionValidator>> = {
	fleetWorktrees: (walk, value) => {
		if (!isRecord(value)) {
			walk.issues.add("fleet.worktrees", `expected a mapping, got ${describe(value)}`);
			return;
		}
		visitFields(
			walk,
			SETTINGS_SCHEMA.fields.fleet.fields.worktrees,
			"fleet.worktrees",
			value,
			walk.settings.fleet.worktrees as unknown as Record<string, unknown>,
		);
	},
	systemOne: ({ issues, settings }, value) => validateSystemOne(issues, value, settings),
	egress: ({ issues, settings }, value) => validateEgress(issues, value, settings),
	homeReads: ({ issues, settings }, value) => validateHomeReads(issues, value, settings),
	store: ({ issues, settings }, value) => validateStore(issues, value, settings),
};

/** `fleet.rosters`: named council teams of 2 to 5 members, each a label and a route to a known connection or agent. */
function readRosters(walk: Walk, rostersPath: string, value: unknown): PancodeSettings["fleet"]["rosters"] | undefined {
	const { issues } = walk;
	if (!isRecord(value)) {
		issues.add(rostersPath, `expected a map, got ${describe(value)}`);
		return undefined;
	}
	const rosters: PancodeSettings["fleet"]["rosters"] = {};
	for (const [rawName, rawRoster] of Object.entries(value)) {
		const name = rawName.trim();
		const path = `${rostersPath}.${name}`;
		if (!name) {
			issues.add(rostersPath, "empty roster name");
			continue;
		}
		if (!isRecord(rawRoster)) {
			issues.add(path, `expected a map, got ${describe(rawRoster)}`);
			continue;
		}
		issues.unknownKeys(path, rawRoster, ["members"]);
		if (!Array.isArray(rawRoster.members)) {
			issues.add(`${path}.members`, "expected a list");
			continue;
		}
		if (rawRoster.members.length < 2 || rawRoster.members.length > 5)
			issues.add(`${path}.members`, "expected 2 to 5 members");
		const members: PancodeSettings["fleet"]["rosters"][string]["members"] = [];
		const labels = new Set<string>();
		for (const [index, rawMember] of rawRoster.members.entries()) {
			const memberPath = `${path}.members[${index}]`;
			if (!isRecord(rawMember)) {
				issues.add(memberPath, `expected a map, got ${describe(rawMember)}`);
				continue;
			}
			issues.unknownKeys(memberPath, rawMember, ["label", "route", "color", "agent"]);
			const label = expectString(issues, `${memberPath}.label`, rawMember.label);
			if (label !== undefined && !COUNCIL_MEMBER_LABEL_PATTERN.test(label))
				issues.add(`${memberPath}.label`, "expected [a-z][a-z0-9_-]{0,31}");
			if (label !== undefined && labels.has(label)) issues.add(`${memberPath}.label`, "duplicate label");
			if (label !== undefined) labels.add(label);
			const route = rosterRoute(walk, `${memberPath}.route`, rawMember.route);
			const color =
				rawMember.color === undefined ? undefined : expectString(issues, `${memberPath}.color`, rawMember.color);
			if (color !== undefined && !THEME_NAMED_COLORS.includes(color as never) && !/^#[0-9a-fA-F]{6}$/u.test(color))
				issues.add(`${memberPath}.color`, "expected a theme named color or 6-digit hex color");
			const agent =
				rawMember.agent === undefined ? undefined : expectString(issues, `${memberPath}.agent`, rawMember.agent);
			if (agent === "auto") issues.add(`${memberPath}.agent`, "'auto' is not a council member agent");
			if (label === undefined || route === undefined) continue;
			members.push({ label, route, ...(color ? { color } : {}), ...(agent && agent !== "auto" ? { agent } : {}) });
		}
		if (rawRoster.members.length >= 2 && rawRoster.members.length <= 5 && members.length === rawRoster.members.length)
			rosters[name] = { members };
	}
	return rosters;
}

/** One roster member's route: a target or target list whose connections and external agents exist. */
function rosterRoute(walk: Walk, path: string, rawRoute: unknown): string | string[] | undefined {
	const { issues, settings } = walk;
	if (
		!(typeof rawRoute === "string" || (Array.isArray(rawRoute) && rawRoute.every((item) => typeof item === "string")))
	) {
		issues.add(path, `expected a route target or list of targets, got ${describe(rawRoute)}`);
		return undefined;
	}
	const parsedRoute = parseRouteTable({ seat: rawRoute });
	const parsedTargets = parsedRoute.table.routes.seat?.to ?? [];
	if (parsedRoute.issues.length > 0 || parsedTargets.length === 0) {
		issues.add(path, parsedRoute.issues[0]?.message ?? "expected a route target");
		return undefined;
	}
	const externalIds = new Set(settings.integrations.externalAgents.entries.map((entry) => entry.id));
	for (const target of parsedTargets) {
		if (target === "main") continue;
		if (target.connection.startsWith("acp:")) {
			const peerId = target.connection.slice("acp:".length);
			if (!peerId || !externalIds.has(peerId)) issues.add(path, `unknown external agent '${peerId}'`);
		} else if (!settings.connections.some((entry) => entry.id === target.connection)) {
			issues.unknownConnection(path, target.connection);
		}
	}
	return typeof rawRoute === "string" ? rawRoute.trim() : rawRoute.map((item: string) => item.trim());
}

/** `context.semantic.inboxes`: registered source folders, each a unique id, an absolute root and its scope. */
function readInboxes(
	walk: Walk,
	inboxesPath: string,
	value: unknown,
): PancodeSettings["context"]["semantic"]["inboxes"] | undefined {
	const { issues } = walk;
	if (!Array.isArray(value)) {
		issues.add(inboxesPath, "expected a list");
		return undefined;
	}
	const inboxes: PancodeSettings["context"]["semantic"]["inboxes"] = [];
	const seen = new Set<string>();
	for (const [index, entry] of value.entries()) {
		const path = `${inboxesPath}[${index}]`;
		if (!isRecord(entry)) {
			issues.add(path, "expected a map");
			continue;
		}
		issues.unknownKeys(path, entry, ["id", "root", "scope", "project"]);
		const id = expectString(issues, `${path}.id`, entry.id);
		const root = expectString(issues, `${path}.root`, entry.root);
		const scope = expectEnum(issues, `${path}.scope`, entry.scope, ["project", "global"] as const);
		const project = entry.project === null ? null : expectString(issues, `${path}.project`, entry.project);
		if (id !== undefined && (!/^[a-z][a-z0-9_-]{0,31}$/u.test(id) || seen.has(id)))
			issues.add(`${path}.id`, "expected a unique lowercase id up to 32 characters");
		if (root !== undefined && (!isAbsolute(root) || root.includes("\0")))
			issues.add(`${path}.root`, "expected an absolute path without NUL");
		if (scope === "project" && (project === undefined || project === null || !isAbsolute(project)))
			issues.add(`${path}.project`, "project inbox requires an absolute project path");
		if (scope === "global" && project !== null) issues.add(`${path}.project`, "global inbox requires null project");
		if (id !== undefined && root !== undefined && scope !== undefined && project !== undefined) {
			seen.add(id);
			inboxes.push({ id, root, scope, project });
		}
	}
	return inboxes;
}

/** Why a session's effective settings cannot take these live routes: an unknown connection, route set or agent. */
export function liveRouteProblem(settings: object, routes: Readonly<Record<string, unknown>>): string | null {
	if (Object.keys(routes).length === 0) return null;
	const issue = validateSettings({ ...JSON.parse(JSON.stringify(settings)), routes }).issues.find(
		(candidate) => candidate.path === "routes" || candidate.path.startsWith("routes."),
	);
	return issue === undefined ? null : refusedIssue(issue);
}
