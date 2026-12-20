// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The one settings schema (#39). Each setting is stated once here: its shape, default, check, choices, effect
 * timing, placement and surface flags. `DEFAULT_SETTINGS`, the validator walk, the control catalog, the field-name
 * list, change timing and placement all read this tree, so a new key is one node here, one copy entry in
 * `settings-copy.ts` and one inventory row in the configuration guide.
 *
 * It is data plus small lookups: bespoke checks are named by id and implemented beside the validator, and the
 * operator copy lives in `settings-copy.ts`, so neither the validators nor the copy text enter what imports this.
 */

import { AUTONOMY_LEVELS, YOLO_CONFINEMENTS } from "../lib/autonomy/autonomy.js";
import {
	BUILTIN_THEME_IDS,
	CONTRAST_MODES,
	DEFAULT_PANTERM_FONT_SIZE,
	MAX_PANTERM_FONT_SIZE,
	MIN_PANTERM_FONT_SIZE,
} from "./appearance-settings.js";
import type { PancodeSettings } from "./defaults.js";
import { DEFAULT_FRAME_RATE, MAX_FRAME_RATE, MIN_FRAME_RATE } from "./frame-clock.js";
import {
	HOME_READ_MODES,
	RESOURCE_LIMIT_MAX,
	SANDBOX_MODES,
	UNIX_SOCKET_MODES,
	WORKER_ISOLATION_MODES,
} from "./sandbox/types.js";
import type { SettingsAreaId } from "./settings-areas.js";
import { MAX_TIMER_DELAY_MS } from "./timers.js";
import { DEFAULT_OPTION_AS_ALT, OPTION_AS_ALT_VALUES } from "./views/keyboard-actions.js";

/**
 * Non-stall posture for dispatched native workers, in the order /settings and configure offer them. A worker tool
 * call that requires interactive permission resolves within bounded time: "deny" turns it into a structured tool
 * denial and the run continues; "fail" finalizes the run immediately with outcome failed/permission_required;
 * "escalate" parks the call and hands it to the interactive operator, applying the escalation fallback on timeout
 * so the run still cannot hang. Escalate is only meaningful with an interactive operator attached; headless
 * sessions have no subscriber, so the timeout fallback governs. In permit terms escalate is asks main with operator
 * approval authority: the main agent's card, always decided by a person. "main" is the explicit opt-in for the main
 * agent to grant ordinary worker asks on native local workers through the grant broker
 * (src/domains/dispatch/grant-broker.ts): the main agent grants them at yolo and forwards them to the operator at
 * any other autonomy level. "judge", the default, hands ordinary worker asks on native local workers to the main
 * session's safety judge while the main session runs at autonomy default (src/domains/dispatch/grant-authority.ts):
 * an allow grants the call, a block or no verdict denies it. It behaves as "deny" at yolo, when safety.judge is
 * off, and where no judge can answer. Operator-authority asks always go to the operator, and an ask no one can
 * answer is denied.
 */
export const WORKER_PERMISSION_MODES = ["judge", "deny", "escalate", "fail", "main"] as const;
/** Lesson delivery modes, each opening every channel the one before it opens. */
export const MEMORY_DELIVERY_MODES = ["off", "section", "decision", "broadcast"] as const;
/** Note authorship modes in cumulative order as /settings offers them. */
export const MEMORY_LESSONS_MODES = ["off", "rules", "agent", "side"] as const;
/** What a semantic index can embed. */
export const SEMANTIC_MODALITIES = ["text", "image", "audio", "mixed"] as const;
export const WORKING_SET_PROFILE_IDS = ["default", "data-analysis", "web-design"] as const;
export const WORKSPACE_SNAPSHOT_MODES = ["auto", "off"] as const;
/** Whether PanCode asks before calling a metered pay-per-token connection. */
export const METERED_CALL_POLICIES = ["ask", "allow", "deny"] as const;
/** The kinds of store `store.backend` selects. */
export const STORE_BACKEND_KINDS = ["local", "shared", "s3"] as const;
export const OUTPUT_STYLES = ["compact", "standard", "detailed"] as const;
export const TOOL_GOVERNANCE = ["pancode-policy", "agent-managed", "deny-all"] as const;
export const WINDOW_LAUNCH_TARGETS = ["home", "last-project"] as const;
export const WINDOW_START_STATES = ["remembered", "maximized"] as const;
export const SESSION_ATTACH_VALUES = ["off", "observe", "approve", "pair"] as const;

/**
 * Application-level ACP request bounds. Unlike the separate stall watchdog, connect and permission requests remain
 * finite. A turn has no elapsed deadline unless the operator supplies a positive timeout; event-inactivity cleanup is
 * separate.
 */
export const DEFAULT_DELEGATION_CONNECT_TIMEOUT_MS = 30_000;
export const DEFAULT_DELEGATION_TURN_TIMEOUT_MS = 0;
export const DEFAULT_DELEGATION_PERMISSION_TIMEOUT_MS = 120_000;

/** The gh-pages path the hub-index workflow publishes signing.json, index.envelope.json, index.mldsa65.json and index.yaml to. */
const DEFAULT_HUB_INDEX_URL = "https://pancode.dev/hub-index/";

/**
 * The effect bucket of a settings path:
 *   - hotReload: a live reader observes the value without rebuilding runtime state.
 *   - nextTurn: the next request, dispatch, or explicit open observes the value.
 *   - restartRequired: process or pane-host setup must be rebuilt.
 * A node's kind covers its subtree unless a nearer node names another; a path no node names is restartRequired.
 */
export type ChangeKind = "hotReload" | "nextTurn" | "restartRequired";

/** Where a setting's row lives on every surface that lists settings; a node's place covers its subtree. */
export interface SettingsPlacement {
	area: SettingsAreaId;
	group: string;
}

/**
 * Surface facts about a leaf. `menu`: it has a /settings row. `offMenu`: its hand-written /settings row left the
 * menu. `structured`: a whole-value JSON collection. `readOnly`: only its confirmation flow writes it. `portable`:
 * `pancode config export` carries it. `guiHidden` / `guiReadOnly`: the graphical app hides it or shows it without an
 * editor. `everyday`: the /settings landing view lists it. `noControl`: no control row on any surface.
 */
export type SettingsFlag =
	| "menu"
	| "offMenu"
	| "structured"
	| "readOnly"
	| "portable"
	| "guiHidden"
	| "guiReadOnly"
	| "everyday"
	| "noControl";

/** Bespoke leaf checks, implemented in settings-validate.ts. */
export type SettingsCustomCheckId =
	| "version"
	| "funding"
	| "connections"
	| "cycleSet"
	| "favorites"
	| "replyLanguage"
	| "rosters"
	| "fleetHosts"
	| "concurrency"
	| "escalationTimeout"
	| "worktreeRoot"
	| "fractionAboveZero"
	| "fractionFromZero"
	| "modalities"
	| "inboxes"
	| "scratchRoots"
	| "liveCheckConnections"
	| "sandboxPassEnv"
	| "validationWrappers"
	| "confine"
	| "linkedFolders"
	| "keybindings"
	| "fontFamily"
	| "hubReference"
	| "hubIndex"
	| "externalAgents"
	| "routeSets"
	| "routes"
	| "models";

/** Section validators that read a whole subtree, implemented in settings-validate.ts and its section modules. */
export type SettingsSectionValidatorId = "fleetWorktrees" | "systemOne" | "egress" | "homeReads" | "store";

export type SettingsCheck =
	| { readonly type: "bool" }
	| { readonly type: "int"; readonly min?: number; readonly max?: number }
	| { readonly type: "num"; readonly min?: number; readonly max?: number }
	| { readonly type: "enum"; readonly choices: readonly string[] }
	| { readonly type: "string" }
	| { readonly type: "strings" }
	| { readonly type: "custom"; readonly id: SettingsCustomCheckId }
	/** Read by the enclosing map's section validator, never by the generic walk. */
	| { readonly type: "section" };

interface NodeFacts {
	readonly kind?: ChangeKind;
	readonly place?: SettingsPlacement;
	readonly flags?: readonly SettingsFlag[];
	/** Field names a collection admits below this node, for SETTINGS_FIELD_NAMES. */
	readonly keys?: readonly string[];
}

export interface SettingsLeafNode extends NodeFacts {
	readonly check: SettingsCheck;
	readonly default?: unknown;
	/** Absent from DEFAULT_SETTINGS; a null in a file leaves it absent. */
	readonly optional?: true;
	/** A null in a file is accepted (and stored, unless the leaf is optional). */
	readonly nullable?: true;
	/** Display names of values, for surfaces that show a choice by name. */
	readonly labels?: Readonly<Record<string, string>>;
	/** The order a picker offers the values in, where it differs from the check's order. */
	readonly shown?: readonly string[];
	/** Suggested preset values a picker offers for an open-valued setting, in display order. */
	readonly presets?: readonly string[];
}

export interface SettingsMapNode extends NodeFacts {
	readonly fields: Readonly<Record<string, SettingsNode>>;
	/** The order the validator visits present keys in, where it differs from the field order. */
	readonly order?: readonly string[];
	/** A section validator that reads this whole subtree instead of the generic walk. */
	readonly validate?: SettingsSectionValidatorId;
}

export type SettingsNode = SettingsLeafNode | SettingsMapNode;

// The type a schema node must have for the settings value it describes: one node per key, a default of the leaf's
// type, and an enum's choices a permutation of its union, so drift between the interfaces and the schema is a
// compile error.
type Permutation<U, K = U> = [U] extends [never] ? [] : K extends K ? [K, ...Permutation<Exclude<U, K>>] : never;
type StringLiterals<V> = [V] extends [string] ? (string extends V ? never : V) : never;
type CheckFor<V> = [StringLiterals<NonNullable<V>>] extends [never]
	? SettingsCheck
	:
			| { readonly type: "enum"; readonly choices: Readonly<Permutation<NonNullable<V>>> }
			| { readonly type: "custom"; readonly id: SettingsCustomCheckId };
type LeafFor<V> = Omit<SettingsLeafNode, "check" | "default" | "optional"> & { readonly check: CheckFor<V> } & (
		| { readonly default: V; readonly optional?: never }
		| { readonly optional: true; readonly default?: never }
	);
type IsMap<V> = V extends readonly unknown[]
	? false
	: V extends object
		? string extends keyof V
			? false
			: true
		: false;
type MapFor<V> = Omit<SettingsMapNode, "fields" | "order"> & {
	readonly fields: SchemaFor<V>;
	readonly order?: readonly (keyof V & string)[];
};
type NodeFor<V> = IsMap<NonNullable<V>> extends true ? MapFor<NonNullable<V>> | LeafFor<V> : LeafFor<V>;
type SchemaFor<T> = { readonly [K in keyof T]-?: NodeFor<T[K]> };

const BOOL = { type: "bool" } as const;
const STRING = { type: "string" } as const;
const STRINGS = { type: "strings" } as const;
const BY_SECTION = { type: "section" } as const;
const int = (min?: number, max?: number) =>
	({ type: "int", ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) }) as const;
const num = (min?: number, max?: number) =>
	({ type: "num", ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) }) as const;
const oneOf = <const C extends readonly string[]>(choices: C) => ({ type: "enum", choices }) as const;
const custom = <const I extends SettingsCustomCheckId>(id: I) => ({ type: "custom", id }) as const;
const at = (area: SettingsAreaId, group: string): SettingsPlacement => ({ area, group });

const ON_OFF = { on: "On", off: "Off" } as const;
const FALSE_FIRST = ["false", "true"] as const;
const RESOURCE_CEILINGS = {
	memoryMiB: {
		check: int(1, RESOURCE_LIMIT_MAX.memoryMiB),
		default: null,
		nullable: true,
		flags: ["portable"],
		presets: ["", "1024", "4096", "8192", "16384"],
	},
	tasks: {
		check: int(1, RESOURCE_LIMIT_MAX.tasks),
		default: null,
		nullable: true,
		flags: ["portable"],
		presets: ["", "64", "256", "512", "1024"],
	},
	cpuPercent: {
		check: int(1, RESOURCE_LIMIT_MAX.cpuPercent),
		default: null,
		nullable: true,
		flags: ["portable"],
		presets: ["", "100", "200", "400", "800"],
	},
} as const;

/**
 * The schema, in `DEFAULT_SETTINGS` key order: the catalog, the defaults and portable export follow this order.
 * `order` on a map is the validator's visit order, which decides the order issues are reported in.
 */
export const SETTINGS_SCHEMA = {
	order: [
		"version",
		"funding",
		"connections",
		"chat",
		"integrations",
		"fleet",
		"context",
		"systemOne",
		"safety",
		"interface",
		"routeSets",
		"routes",
		"telemetry",
		"report",
		"prompts",
		"models",
		"store",
		"session",
		"window",
	],
	fields: {
		version: { check: custom("version"), default: 2, flags: ["noControl"] },
		connections: {
			check: custom("connections"),
			default: [],
			kind: "nextTurn",
			place: at("models", "Connections"),
			flags: ["noControl"],
			keys: [
				"id",
				"runtime",
				"url",
				"auth",
				"apiKeyEnvVar",
				"apiKeyRef",
				"oauthProfile",
				"defaultModel",
				"wireModels",
				"capabilities",
				"lifecycle",
				"modelRouter",
				"pricing",
				"cacheRead",
				"cacheWrite",
				"input",
				"output",
				"data",
				"funding",
				"cache",
				"retention",
				"deployment",
				"warm",
				"startup",
				"lmstudio",
				"litellm",
				"ollama",
				"numCtx",
				"maxConcurrentRequests",
				"trustedUnmediated",
				"contextTier",
				"headers",
				"sendSessionId",
				"routerDeploymentId",
				"streamTimeoutSeconds",
				"timeoutSeconds",
				"numRetries",
				"request",
				"load",
				"contextLength",
				"evalBatchSize",
				"flashAttention",
				"numExperts",
				"offloadKvCacheToGpu",
				"speculativeDraftMaxTokens",
				"draftModel",
				"parallel",
				"ttlSeconds",
				"controlUrl",
				"detection",
				"loginStamp",
				"verifiedAt",
				"pool",
				"chat",
				"embeddings",
				"rerank",
				"fim",
				"vision",
				"audio",
				"tools",
				"reasoning",
				"toolCallFormat",
				"thinkingFormat",
				"structuredOutputs",
				"contextWindow",
				"maxTokens",
				"maxInputTokens",
				"models",
				"tags",
				"build",
				"default",
				"local",
			],
		},
		funding: {
			check: custom("funding"),
			default: {},
			kind: "nextTurn",
			flags: ["menu", "structured"],
			keys: [
				"amount",
				"currency",
				"fee",
				"grant",
				"payer",
				"period",
				"tariff",
				"ratePerKwh",
				"activeWatts",
				"idleWatts",
				"nativeUnit",
				"expiresAt",
				"cooldownMs",
				"maxDurationMs",
				"signal",
				"scheme",
			],
		},
		routes: {
			check: custom("routes"),
			default: {},
			kind: "nextTurn",
			flags: ["structured", "everyday"],
			keys: ["to", "host", "order", "use", "agents"],
		},
		routeSets: {
			check: custom("routeSets"),
			default: {},
			kind: "nextTurn",
			flags: ["structured", "everyday"],
			keys: ["description"],
		},
		chat: {
			kind: "nextTurn",
			fields: {
				modelPicker: {
					// The model picker and cycle actions read it on every open.
					kind: "hotReload",
					place: at("models", "Quick switch"),
					fields: {
						cycleSet: { check: custom("cycleSet"), default: [], flags: ["menu"] },
						favorites: { check: custom("favorites"), default: [], flags: ["offMenu"] },
						recentLimit: { check: int(1), default: 12, flags: ["menu", "portable"], presets: ["6", "12", "20", "50"] },
					},
				},
				maxOutputTokens: {
					check: int(0),
					default: 0,
					place: at("models", "Reasoning & length"),
					flags: ["menu", "portable", "everyday"],
					presets: ["0", "4096", "8192", "16384", "32768", "65536"],
				},
				prewarm: { check: BOOL, default: false, place: at("models", "Speed"), flags: ["menu", "portable"] },
				// The keepalive reads it before every refresh, so a change applies to the next one (#423).
				cacheKeepalive: {
					check: BOOL,
					default: true,
					kind: "hotReload",
					place: at("models", "Speed"),
					flags: ["menu", "portable"],
				},
				// The job host reads it at each create.
				loopsUntilStopped: {
					check: BOOL,
					default: false,
					kind: "hotReload",
					place: at("workers", "Loops"),
					flags: ["menu", "portable"],
				},
				replyLanguage: {
					check: custom("replyLanguage"),
					default: null,
					place: at("chat", "Replies"),
					flags: ["menu", "portable"],
					presets: ["", "ar", "zh", "en", "fr", "de", "el", "hi", "it", "ja", "ko", "pt-BR", "es"],
				},
				retry: {
					place: at("advanced", "Retry timing"),
					fields: {
						enabled: {
							check: BOOL,
							default: true,
							place: at("chat", "Recovery"),
							flags: ["menu", "portable", "everyday"],
						},
						maxRetries: {
							check: int(0),
							default: 3,
							place: at("chat", "Recovery"),
							flags: ["menu", "portable"],
							presets: ["0", "1", "2", "3", "5", "8"],
						},
						baseDelayMs: {
							check: int(0),
							default: 2000,
							flags: ["menu", "portable"],
							presets: ["500", "1000", "2000", "5000", "10000"],
						},
						maxDelayMs: {
							check: int(0),
							default: 60000,
							flags: ["menu", "portable"],
							presets: ["10000", "30000", "60000", "120000", "300000"],
						},
						streamStallMs: {
							check: int(0),
							default: 180000,
							flags: ["menu", "portable"],
							presets: ["0", "60000", "120000", "180000", "300000", "600000"],
						},
						firstTokenStallMs: {
							check: int(0),
							default: 600000,
							flags: ["menu", "portable"],
							presets: ["0", "180000", "300000", "600000", "900000", "1800000"],
						},
					},
				},
				steering: {
					place: at("advanced", "Experimental"),
					fields: {
						triage: {
							order: ["enabled", "autoInterrupt", "minQueued", "timeoutMs"],
							fields: {
								enabled: { check: BOOL, default: false, flags: ["menu", "portable"] },
								minQueued: { check: int(1), default: 2, flags: ["portable"], presets: ["1", "2", "3", "5"] },
								timeoutMs: {
									check: int(1),
									default: 8000,
									flags: ["portable"],
									presets: ["3000", "5000", "8000", "15000", "30000"],
								},
								autoInterrupt: { check: BOOL, default: true, flags: ["portable"] },
							},
						},
					},
				},
			},
		},
		fleet: {
			order: [
				"hosts",
				"rosters",
				"permissions",
				"concurrency",
				"staggerSharedPrefix",
				"keepPeerInstructionFiles",
				"worktrees",
				"retry",
				"limits",
				"history",
			],
			fields: {
				rosters: {
					check: custom("rosters"),
					default: {},
					kind: "nextTurn",
					flags: ["structured"],
					keys: ["members", "label", "route", "color", "agent"],
				},
				hosts: {
					check: custom("fleetHosts"),
					default: [],
					kind: "nextTurn",
					place: at("workers", "Hosts"),
					flags: ["structured"],
					keys: [
						"id",
						"host",
						"user",
						"port",
						"identityFile",
						"pancodeEntry",
						"pancodeVersionCommand",
						"labels",
						"maxWorkers",
						"residency",
						"allowUnsandboxed",
					],
				},
				permissions: {
					kind: "nextTurn",
					place: at("safety", "Worker approvals"),
					fields: {
						mode: {
							check: oneOf(WORKER_PERMISSION_MODES),
							default: "judge",
							flags: ["menu", "portable", "everyday"],
							labels: { judge: "Safety judge", deny: "Deny the tool", fail: "Stop the worker", escalate: "Ask me" },
						},
						escalation: {
							fields: {
								timeoutMs: {
									check: custom("escalationTimeout"),
									default: 120000,
									flags: ["menu", "portable"],
									presets: ["30000", "60000", "120000", "300000", "600000"],
								},
								fallback: {
									check: oneOf(["deny", "fail"]),
									default: "deny",
									flags: ["menu", "portable"],
									labels: { deny: "Deny the tool", fail: "Stop the worker" },
								},
							},
						},
					},
				},
				concurrency: {
					check: custom("concurrency"),
					default: "auto",
					kind: "restartRequired",
					place: at("workers", "Hosts"),
					flags: ["menu", "portable", "everyday"],
					presets: ["auto", "1", "2", "4", "8"],
				},
				staggerSharedPrefix: {
					check: BOOL,
					default: true,
					kind: "nextTurn",
					place: at("workers", "Hosts"),
					flags: ["menu", "portable"],
				},
				keepPeerInstructionFiles: {
					check: STRINGS,
					default: [],
					kind: "nextTurn",
					place: at("workspace", "External agents"),
				},
				worktrees: {
					kind: "nextTurn",
					validate: "fleetWorktrees",
					fields: {
						root: {
							check: custom("worktreeRoot"),
							default: "disk",
							place: at("workspace", "Task copies"),
							flags: ["menu", "portable"],
							labels: { disk: "Disk", tmpfs: "Memory", auto: "Automatic" },
							presets: ["disk", "auto", "tmpfs"],
						},
					},
				},
				retry: {
					kind: "nextTurn",
					fields: {
						maxRetries: {
							check: int(0),
							default: 2,
							place: at("workers", "Limits & retries"),
							flags: ["menu", "portable"],
							presets: ["0", "1", "2", "3", "5", "8"],
						},
						routeCooldownMs: {
							check: int(0),
							default: 15000,
							place: at("advanced", "Worker timing"),
							flags: ["offMenu", "portable"],
							presets: ["0", "5000", "15000", "30000", "60000"],
						},
						breakerThreshold: {
							check: int(1),
							default: 1,
							place: at("advanced", "Worker timing"),
							flags: ["portable"],
							presets: ["1", "2", "3", "5"],
						},
					},
				},
				limits: {
					kind: "nextTurn",
					fields: {
						toolCallsPerRun: {
							check: int(1),
							default: 300,
							place: at("workers", "Limits & retries"),
							flags: ["menu", "portable"],
							presets: ["100", "300", "600"],
						},
						runTimeoutMs: {
							check: int(1),
							default: 1800000,
							place: at("workers", "Limits & retries"),
							flags: ["menu", "portable"],
							presets: ["300000", "900000", "1800000", "3600000"],
						},
						internalRunTimeoutMs: {
							check: int(1),
							default: 2700000,
							place: at("advanced", "Worker timing"),
							flags: ["menu", "portable"],
							presets: ["600000", "1800000", "2700000", "3600000"],
						},
					},
				},
				history: {
					kind: "nextTurn",
					place: at("workers", "Run history"),
					fields: {
						maxRuns: { check: int(1), default: 1000, flags: ["menu", "portable"], presets: ["100", "500", "1000"] },
						journal: { check: BOOL, default: true, flags: ["menu", "portable"] },
					},
				},
			},
		},
		context: {
			// Memory surfaces apply on the next turn or idle step; compiled # Memory sections and memory_note
			// registration follow a new session.
			kind: "nextTurn",
			fields: {
				toolResultMaxBytes: {
					check: int(4096),
					default: 65536,
					place: at("advanced", "Size limits"),
					flags: ["menu", "portable"],
					presets: ["4096", "8192", "16384", "32768", "65536", "131072"],
				},
				/**
				 * Working-set layer (`context.workingSet`): which tool-result bodies and thinking blocks leave the model's
				 * working set when pressure crosses `compaction.threshold`; evictions are ledger entries and never rewrite
				 * history. `structural-v2` is the default policy: the path-keyed rungs of `structural-v1`, then the
				 * offloaded-body rung, then closed-step thinking, then age batched to `target`, with bodies the model
				 * recalled twice pinned. On the 39 real ledgers and the 24-trace procedural grid at 32k to 200k it
				 * summarizes no more often than `structural-v1` and retains at least as much of what a later request goes
				 * back to; the ablation and ordering tables live in the commit that made it the default. `structural-v1`
				 * stays as the recorded previous default and `age-horizon` as the exact pre-layer selection.
				 */
				workingSet: {
					place: at("advanced", "Context tuning"),
					fields: {
						enabled: {
							check: BOOL,
							default: true,
							place: at("context", "Context cleanup"),
							flags: ["menu", "portable"],
						},
						policy: {
							check: oneOf(["age-horizon", "structural-v1", "structural-v2"]),
							default: "structural-v2",
							flags: ["offMenu", "portable"],
							shown: ["structural-v1", "structural-v2", "age-horizon"],
							labels: {
								"structural-v1": "Structure (classic)",
								"structural-v2": "Structure (current)",
								"age-horizon": "Age only",
							},
						},
						// The protection profile: `default` adds nothing to the absolute predicates. `data-analysis` and
						// `web-design` pin what those kinds of work come back to; see
						// src/domains/context/working-set/policies/profiles.ts. Main agent only: workers run their own guard.
						profile: {
							check: oneOf(WORKING_SET_PROFILE_IDS),
							default: "default",
							place: at("context", "Context cleanup"),
							flags: ["menu", "portable"],
							labels: { default: "Default", "data-analysis": "Data analysis", "web-design": "Web design" },
						},
						target: {
							check: custom("fractionAboveZero"),
							default: 0.6,
							place: at("context", "Context cleanup"),
							flags: ["menu", "portable"],
							presets: ["0.4", "0.5", "0.6", "0.7"],
						},
						protectLastTurns: {
							check: int(1),
							default: 6,
							place: at("context", "Context cleanup"),
							flags: ["menu", "portable"],
							presets: ["3", "6", "10", "15"],
						},
						// Real ledgers put most of a session inside one to four user turns, with up to sixty tool results in a
						// single turn. Six protected turns then cover the whole session and the summary stage does all the
						// work. Eight steps keep the model's immediate working context (the last few reads and the edit they
						// informed) while everything older in the same turn stays evictable.
						protectLastSteps: {
							check: int(1),
							default: 8,
							flags: ["offMenu", "portable"],
							presets: ["4", "8", "12", "20"],
						},
						// The procedural floor sweep found marker break-even near 50 tokens. A zero floor saved only 0.167
						// summaries at 64k and none at 128k while reducing covered retention by 0.0076 and 0.0237. Keep 200 as
						// the churn guard.
						minEvictableTokens: {
							check: int(0),
							default: 200,
							flags: ["offMenu", "portable"],
							presets: ["0", "100", "200", "500", "1000"],
						},
						// A checkpoint runs before every model request, and each applied event cold-starts the prefix cache
						// from the earliest evicted position. The band makes a second event wait until the projection has
						// grown by this share of the window; the replay sweep over 0, 0.05, 0.1 and 0.15 is recorded in the
						// commit that introduced it. Zero disables the band; overflow recovery ignores it.
						rearmFraction: {
							check: custom("fractionFromZero"),
							default: 0.1,
							flags: ["offMenu", "portable"],
							presets: ["0", "0.02", "0.05", "0.1"],
						},
					},
				},
				/**
				 * Compaction controls the session domain reads at runtime; the engine-level defaults live in
				 * src/domains/session/compaction/defaults.ts. `threshold` is the context pressure (estimated tokens over
				 * the context window) at which stale observations are masked first and a full summary runs if pressure
				 * stays above it. `systemPrompt` names a prompt-override file, resolved to text at call time.
				 */
				compaction: {
					place: at("advanced", "Context tuning"),
					order: ["auto", "threshold", "provider", "maxTokens", "systemPrompt"],
					fields: {
						auto: {
							check: BOOL,
							default: true,
							place: at("context", "Compaction"),
							flags: ["menu", "portable", "everyday"],
						},
						threshold: {
							check: num(0, 1),
							default: 0.8,
							place: at("context", "Compaction"),
							flags: ["menu", "portable"],
							presets: ["0.7", "0.8", "0.85", "0.9"],
						},
						// C1 / #422: an economic input ceiling, independent of the serving window; pressure checkpoints and
						// /context read it live.
						maxTokens: {
							check: int(1),
							default: 400_000,
							kind: "hotReload",
							place: at("context", "Compaction"),
							flags: ["menu", "portable"],
							presets: ["32000", "128000", "400000"],
						},
						// Opt-in opaque Codex checkpoints; portable summaries remain the default. Native checkpoint selection is
						// read at each compaction and replay (#423).
						provider: {
							check: oneOf(["off", "native"]),
							default: "off",
							kind: "hotReload",
							place: at("context", "Compaction"),
							flags: ["menu", "portable"],
						},
						systemPrompt: { check: STRING, optional: true, flags: ["menu"] },
					},
				},
				memory: {
					place: at("advanced", "Context tuning"),
					fields: {
						enabled: {
							check: BOOL,
							default: true,
							place: at("context", "Proactive memory"),
							flags: ["menu", "portable", "everyday"],
						},
						/**
						 * The side-share governor: after three automatic memory calls a session refuses more while its memory
						 * output is over this share of its main output (and of its premium units, where the route reports
						 * them). 0 turns it off. A design assumption, not a measured optimum.
						 */
						sideShare: {
							check: num(0),
							default: 0.15,
							place: at("context", "Proactive memory"),
							flags: ["menu", "portable"],
							presets: ["0", "0.05", "0.15", "0.25", "0.5"],
						},
						surfaces: {
							fields: {
								observe: {
									check: oneOf(["off", "on"]),
									default: "off",
									place: at("context", "Proactive memory"),
									flags: ["menu", "portable"],
								},
								delivery: {
									check: oneOf(MEMORY_DELIVERY_MODES),
									default: "decision",
									place: at("context", "Proactive memory"),
									flags: ["menu", "portable"],
								},
								lessons: {
									check: oneOf(MEMORY_LESSONS_MODES),
									default: "side",
									place: at("context", "Proactive memory"),
									flags: ["menu", "portable"],
								},
								correct: {
									check: oneOf(["rules", "model"]),
									default: "model",
									place: at("context", "Proactive memory"),
									flags: ["menu", "portable"],
								},
								bank: {
									check: oneOf(["rules", "model"]),
									default: "model",
									place: at("context", "Proactive memory"),
									flags: ["menu", "portable"],
								},
								history: {
									check: oneOf(["off", "on"]),
									default: "off",
									place: at("context", "Proactive memory"),
									flags: ["menu", "portable"],
								},
							},
						},
						cadenceToolCalls: {
							check: int(2),
							default: 10,
							place: at("context", "Proactive memory"),
							flags: ["menu", "portable"],
							presets: ["5", "10", "20", "30"],
						},
						trajectorySteps: {
							check: int(1),
							default: 8,
							flags: ["offMenu", "portable"],
							presets: ["4", "8", "12", "20"],
						},
						maxOutputTokens: {
							check: int(1),
							default: 2000,
							flags: ["offMenu", "portable"],
							presets: ["500", "1000", "2000", "4000"],
						},
						timeoutMs: {
							check: int(1),
							default: 60_000,
							flags: ["offMenu", "portable"],
							presets: ["5000", "10000", "20000", "30000", "60000"],
						},
					},
				},
				semantic: {
					order: [
						"enabled",
						"background",
						"assetIdentity",
						"projectorIdentity",
						"canaryFingerprint",
						"modalities",
						"inboxes",
					],
					fields: {
						enabled: {
							check: BOOL,
							default: false,
							place: at("context", "Semantic search"),
							flags: ["menu", "portable"],
						},
						assetIdentity: { check: STRING, default: null, nullable: true, place: at("context", "Semantic search") },
						projectorIdentity: {
							check: STRING,
							default: null,
							nullable: true,
							place: at("context", "Semantic search"),
						},
						canaryFingerprint: {
							check: STRING,
							default: null,
							nullable: true,
							place: at("context", "Semantic search"),
						},
						modalities: {
							check: custom("modalities"),
							default: ["text"],
							place: at("context", "Semantic search"),
							flags: ["portable"],
						},
						background: {
							check: BOOL,
							default: false,
							place: at("context", "Semantic search"),
							flags: ["menu", "portable"],
						},
						inboxes: {
							check: custom("inboxes"),
							default: [],
							place: at("context", "Semantic search"),
							flags: ["structured"],
							keys: ["id", "root", "scope", "project"],
						},
					},
				},
				wiki: {
					fields: {
						autoUpdate: {
							check: BOOL,
							default: false,
							place: at("context", "Wiki"),
							flags: ["menu"],
						},
					},
				},
				homeMap: {
					order: ["enabled", "ignore", "extraRoots"],
					fields: {
						enabled: {
							check: BOOL,
							default: false,
							kind: "nextTurn",
							place: at("context", "Home map"),
							flags: ["menu"],
						},
						ignore: {
							check: STRINGS,
							default: [],
							kind: "nextTurn",
							place: at("context", "Home map"),
						},
						extraRoots: {
							check: STRINGS,
							default: [],
							kind: "nextTurn",
							place: at("context", "Home map"),
						},
					},
				},
			},
		},
		systemOne: {
			// An engine resolves per call; the use that registers consult at startup is restart-required.
			kind: "nextTurn",
			place: at("advanced", "Experimental"),
			validate: "systemOne",
			fields: {
				engines: {
					check: BY_SECTION,
					default: {},
					flags: ["noControl"],
					keys: ["kind", "connection", "model", "profile"],
				},
			},
		},
		safety: {
			order: [
				"autonomy",
				"meteredCalls",
				"sandbox",
				"egress",
				"homeReads",
				"confine",
				"sandboxUnconfinedLocalWorkers",
				"sandboxUnixSockets",
				"workerIsolation",
				"snapshots",
				"scratchRoots",
				"liveCheckConnections",
				"sandboxPassEnv",
				"validationWrappers",
				"sandboxCacheMaxGiB",
				"yoloAccepted",
				"yoloConfinement",
				"yoloUnconfinedAccepted",
				"unattendedAfterMs",
				"judge",
				"limits",
				"resources",
				"review",
			],
			fields: {
				autonomy: {
					check: oneOf(AUTONOMY_LEVELS),
					default: "default",
					kind: "hotReload",
					place: at("safety", "Autonomy"),
					flags: ["menu", "portable", "everyday"],
					labels: { default: "Ask when needed", yolo: "YOLO (no approval prompts)" },
				},
				meteredCalls: {
					check: oneOf(METERED_CALL_POLICIES),
					default: "ask",
					kind: "hotReload",
					place: at("safety", "Spending & tool limits"),
					flags: ["menu", "everyday"],
					labels: {
						ask: "Ask once per connection",
						allow: "Allow without asking",
						deny: "Deny metered calls",
					},
				},
				limits: {
					kind: "nextTurn",
					order: [
						"sessionCostUsd",
						"chatToolCallsPerTurn",
						"readBytesPerCall",
						"observationBytesPerTurn",
						"workerResponseTimeoutMs",
						"autonomousToolCalls",
						"autonomousMinutes",
						"autonomousTokens",
						"bashIdleTimeoutMs",
						"templateToolCallsPerTurnMax",
						"templateObservationBytesPerTurnMax",
					],
					fields: {
						// The parked request re-reads the ceiling every 250 ms, and dispatch admission reads it per call, so
						// a raise lifts a live wait (#424).
						sessionCostUsd: {
							check: num(0),
							default: 5,
							kind: "hotReload",
							place: at("safety", "Spending & tool limits"),
							flags: ["menu", "portable", "everyday"],
							presets: ["0", "1", "5", "10", "25", "50"],
						},
						chatToolCallsPerTurn: {
							check: int(1),
							default: 60,
							place: at("safety", "Spending & tool limits"),
							flags: ["menu", "portable"],
							presets: ["20", "60", "120"],
						},
						readBytesPerCall: {
							check: int(1),
							default: 50 * 1024,
							place: at("advanced", "Size limits"),
							flags: ["menu", "portable"],
							presets: ["16384", "51200", "131072"],
						},
						observationBytesPerTurn: {
							check: int(1),
							default: 192 * 1024,
							place: at("advanced", "Size limits"),
							flags: ["menu", "portable"],
							presets: ["65536", "196608", "524288"],
						},
						// How far a prompt template's `budget.toolCalls` may raise its turn above `chatToolCallsPerTurn`;
						// null means a template can only lower the limit.
						templateToolCallsPerTurnMax: {
							check: int(1),
							default: null,
							nullable: true,
							place: at("safety", "Spending & tool limits"),
							flags: ["portable"],
							presets: ["", "100", "200", "400"],
						},
						// The same ceiling for a template's `budget.observationBytes` over `observationBytesPerTurn`.
						templateObservationBytesPerTurnMax: {
							check: int(1),
							default: null,
							nullable: true,
							place: at("safety", "Spending & tool limits"),
							flags: ["portable"],
							presets: ["", "262144", "524288", "1048576"],
						},
						workerResponseTimeoutMs: {
							check: int(1),
							default: 600_000,
							place: at("advanced", "Worker timing"),
							flags: ["menu", "portable"],
							presets: ["120000", "300000", "600000", "1200000", "1800000"],
						},
						// Tool calls, minutes of active turn time and tokens one yolo stretch runs before it pauses; 0 is off.
						autonomousToolCalls: {
							check: int(0),
							default: 600,
							place: at("safety", "Spending & tool limits"),
							flags: ["menu", "portable"],
							presets: ["0", "100", "300", "600", "1200"],
						},
						autonomousMinutes: {
							check: int(0),
							default: 120,
							place: at("safety", "Spending & tool limits"),
							flags: ["menu", "portable"],
							presets: ["0", "30", "60", "120", "240"],
						},
						autonomousTokens: {
							check: int(0),
							default: 5_000_000,
							place: at("safety", "Spending & tool limits"),
							flags: ["menu", "portable"],
							presets: ["0", "500000", "1000000", "5000000", "20000000"],
						},
						// The main session reads it on every foreground bash call, so the next one observes a change (FX-32).
						bashIdleTimeoutMs: {
							check: int(0),
							default: 0,
							kind: "hotReload",
							place: at("safety", "Spending & tool limits"),
							flags: ["menu", "portable"],
							presets: ["0", "60000", "180000", "300000", "600000"],
						},
					},
				},
				/**
				 * The opt-in turn-end watchdog. Off by default: it spends a worker run per mutating turn. The watchdog
				 * registration reads its settings live on every trigger, so enabling it, changing its connection, or
				 * changing its cadence takes effect on the next turn boundary without a restart.
				 */
				review: {
					kind: "hotReload",
					place: at("safety", "Review"),
					fields: {
						enabled: {
							check: BOOL,
							default: false,
							flags: ["menu", "portable", "everyday"],
							shown: FALSE_FIRST,
						},
						cadenceToolCalls: {
							check: int(1),
							optional: true,
							nullable: true,
							flags: ["menu", "portable"],
							presets: ["", "5", "10", "20"],
						},
					},
				},
				// Dispatch reads it into each new WorkerSpec; a running worker keeps the policy it was spawned with.
				sandbox: {
					check: oneOf(SANDBOX_MODES),
					default: "auto",
					kind: "nextTurn",
					place: at("safety", "Sandbox"),
					flags: ["menu", "portable"],
				},
				// The main registry reads the session shell's egress at each call; dispatch seals the workers' into each
				// new WorkerSpec. A running command keeps the grants it launched with.
				egress: {
					kind: "nextTurn",
					place: at("safety", "Sandbox"),
					validate: "egress",
					fields: {
						main: {
							fields: {
								mode: { check: oneOf(["proxied", "off", "open"]), default: "proxied", flags: ["menu", "portable"] },
								allow: { check: STRINGS, default: [] },
								presets: { check: STRINGS, default: [], flags: ["portable"] },
							},
						},
						workers: {
							fields: {
								mode: { check: oneOf(["off", "proxied", "open"]), default: "off", flags: ["menu", "portable"] },
								allow: { check: STRINGS, default: [] },
								presets: { check: STRINGS, default: [], flags: ["portable"] },
							},
						},
						upstreamProxy: { check: STRING, default: null, nullable: true },
					},
				},
				// Main-session commands read `main` per call; dispatch seals `workers` into each new WorkerSpec, so a
				// running worker keeps the ceilings it started with.
				resources: {
					kind: "hotReload",
					place: at("safety", "Sandbox"),
					fields: { main: { fields: RESOURCE_CEILINGS }, workers: { fields: RESOURCE_CEILINGS } },
				},
				// The main registry reads it at every admission, so the next tool call observes a change (#419).
				scratchRoots: {
					check: custom("scratchRoots"),
					default: [],
					kind: "hotReload",
					place: at("safety", "Sandbox"),
					flags: ["menu"],
				},
				// The main registry reads it for every contained call; dispatch copies it into each new WorkerSpec, so
				// a running worker keeps the list it started with.
				sandboxPassEnv: {
					check: custom("sandboxPassEnv"),
					default: [],
					kind: "hotReload",
					place: at("safety", "Sandbox"),
				},
				// Read per contained call in the main session; workers never read it.
				liveCheckConnections: {
					check: custom("liveCheckConnections"),
					default: [],
					kind: "hotReload",
					place: at("safety", "Sandbox"),
				},
				// Read per contained call in the main session, into each new WorkerSpec for workers.
				sandboxUnixSockets: {
					check: oneOf(UNIX_SOCKET_MODES),
					default: "block",
					kind: "hotReload",
					place: at("safety", "Sandbox"),
					flags: ["portable"],
				},
				// Read at every dispatch admission, so the next dispatch observes a change; a running worker keeps its spec.
				sandboxUnconfinedLocalWorkers: {
					check: BOOL,
					default: false,
					kind: "hotReload",
					place: at("safety", "Sandbox"),
				},
				// Read at every dispatch admission, so the next dispatch observes a change; a running worker keeps its route.
				workerIsolation: {
					check: oneOf(WORKER_ISOLATION_MODES),
					default: "children",
					kind: "hotReload",
					place: at("safety", "Sandbox"),
					flags: ["portable"],
				},
				// The startup prune reads it from the live snapshot when it runs and doctor reads the file, so neither
				// keeps an old value; it takes effect at the next prune.
				sandboxCacheMaxGiB: {
					check: num(0),
					default: 4,
					kind: "hotReload",
					place: at("safety", "Sandbox"),
					flags: ["menu", "portable"],
					presets: ["0", "1", "4", "8", "16"],
				},
				// Read at each host launch: an MCP server or pane already running keeps the confinement it started with.
				confine: { check: custom("confine"), default: [], kind: "hotReload", place: at("safety", "Sandbox") },
				// The main registry reads the session's mode and list for each contained call; dispatch seals the
				// workers' into each new WorkerSpec. A running command keeps what it launched with.
				homeReads: {
					kind: "nextTurn",
					place: at("safety", "Sandbox"),
					validate: "homeReads",
					fields: {
						main: { check: oneOf(HOME_READ_MODES), default: "open", flags: ["menu", "portable"] },
						workers: { check: oneOf(HOME_READ_MODES), default: "open", flags: ["menu", "portable"] },
						roots: { check: BY_SECTION, default: [] },
						toolchains: { check: STRINGS, default: [], flags: ["portable"] },
					},
				},
				// The main registry asks on every mutating call whether to snapshot.
				snapshots: {
					check: oneOf(WORKSPACE_SNAPSHOT_MODES),
					default: "auto",
					kind: "hotReload",
					place: at("safety", "Autonomy"),
					flags: ["menu", "portable"],
				},
				// The safety domain's shell reader reads it from the live snapshot at every check reading, so the next
				// one observes a change; a running worker keeps the list it started with.
				validationWrappers: {
					check: custom("validationWrappers"),
					default: [],
					kind: "hotReload",
					place: at("safety", "Review"),
				},
				// Each permission card and ask_user round reads it when it starts waiting, so the next one observes a
				// change; a running countdown keeps its window.
				unattendedAfterMs: {
					check: int(0),
					default: 300_000,
					kind: "hotReload",
					place: at("safety", "Autonomy"),
					flags: ["menu", "portable"],
					presets: ["0", "60000", "180000", "300000", "600000", "900000"],
				},
				// Read at each interactive yolo activation, so the next toggle observes it (#407).
				yoloAccepted: {
					check: BOOL,
					default: false,
					kind: "hotReload",
					place: at("safety", "Autonomy"),
					flags: ["guiHidden"],
				},
				// The main registry and dispatch read it at every admission and permit, so the next call observes a
				// change; the prompt follows on the next turn.
				yoloConfinement: {
					check: oneOf(YOLO_CONFINEMENTS),
					default: "contained",
					kind: "hotReload",
					place: at("safety", "Autonomy"),
					flags: ["menu", "portable"],
				},
				yoloUnconfinedAccepted: {
					check: BOOL,
					default: false,
					kind: "hotReload",
					place: at("safety", "Autonomy"),
					flags: ["guiHidden"],
				},
				// The judge reads its settings at every review, so the next parked call observes a change.
				judge: {
					kind: "hotReload",
					place: at("safety", "Safety judge"),
					fields: {
						enabled: { check: BOOL, default: true, flags: ["menu", "portable"] },
						environment: { check: STRINGS, default: [] },
						allow: { check: STRINGS, default: [] },
						deny: { check: STRINGS, default: [] },
					},
				},
			},
		},
		interface: {
			order: [
				"theme",
				"contrast",
				"fontFamily",
				"fontSize",
				"frameRate",
				"guiTurnCapacity",
				"terminalProgress",
				"desktopNotifications",
				"autoUpdate",
				"openAtLogin",
				"outputDetail",
				"nextPromptSuggestions",
				"exitSummary",
				"whatsNew",
				"smoothStreaming",
				"mode",
				"fullscreenScrollbar",
				"home",
				"optionAsAlt",
				"launchTarget",
				"windowStartState",
				"linkedFolders",
				"keybindings",
			],
			fields: {
				exitSummary: {
					check: oneOf(["on", "off"]),
					default: "on",
					kind: "hotReload",
					place: at("chat", "Transcript"),
					flags: ["menu", "portable"],
					labels: ON_OFF,
				},
				// Read once on interactive startup after an upgrade (#54).
				whatsNew: {
					check: BOOL,
					default: true,
					kind: "restartRequired",
					place: at("chat", "Transcript"),
					flags: ["menu", "portable"],
				},
				terminalProgress: {
					check: BOOL,
					default: false,
					kind: "nextTurn",
					place: at("chat", "Alerts"),
					flags: ["menu", "portable", "guiHidden"],
					shown: FALSE_FIRST,
				},
				outputDetail: {
					check: oneOf(OUTPUT_STYLES),
					default: "standard",
					kind: "hotReload",
					place: at("chat", "Replies"),
					flags: ["menu", "portable", "everyday"],
					labels: { compact: "Compact", standard: "Standard", detailed: "Detailed" },
				},
				nextPromptSuggestions: {
					check: BOOL,
					default: true,
					kind: "hotReload",
					place: at("chat", "Replies"),
					flags: ["menu", "guiHidden"],
				},
				mode: {
					check: oneOf(["regular", "fullscreen"]),
					default: "regular",
					kind: "restartRequired",
					place: at("chat", "Transcript"),
					flags: ["menu", "portable", "guiHidden", "everyday"],
					labels: { regular: "Scrollback", fullscreen: "Full screen" },
				},
				// FrameClock updates its exact period live on config reload and re-anchors its deadline grid.
				frameRate: {
					check: int(MIN_FRAME_RATE, MAX_FRAME_RATE),
					default: DEFAULT_FRAME_RATE,
					kind: "hotReload",
					place: at("chat", "Transcript"),
					flags: ["menu", "guiHidden"],
					presets: ["30", "60", "120", "144", "240"],
				},
				fullscreenScrollbar: {
					check: oneOf(["hidden", "auto", "always"]),
					default: "auto",
					kind: "restartRequired",
					place: at("chat", "Transcript"),
					flags: ["menu", "portable", "guiHidden"],
					labels: { hidden: "Hidden", auto: "Automatic", always: "Always" },
				},
				smoothStreaming: {
					check: oneOf(["off", "auto", "on"]),
					default: "auto",
					kind: "hotReload",
					place: at("chat", "Replies"),
					flags: ["menu", "portable", "guiHidden", "everyday"],
					labels: { off: "Off", auto: "Automatic", on: "On" },
				},
				desktopNotifications: {
					check: BOOL,
					default: false,
					kind: "nextTurn",
					place: at("chat", "Alerts"),
					flags: ["menu", "portable", "guiReadOnly", "everyday"],
					shown: FALSE_FIRST,
				},
				// The update monitor reads it before each background install (#436).
				autoUpdate: {
					check: BOOL,
					default: true,
					kind: "hotReload",
					place: at("chat", "Updates"),
					flags: ["menu", "portable"],
				},
				// The graphical app applies a change made in its settings to the next turn it admits; a change written
				// elsewhere applies when the GUI server next starts.
				guiTurnCapacity: {
					check: int(1, 16),
					default: 4,
					kind: "nextTurn",
					place: at("chat", "Graphical app"),
					flags: ["portable"],
					presets: ["1", "2", "4", "8", "16"],
				},
				// Read when PanCode launches, before any session boots, so the next window observes a change.
				home: {
					check: oneOf(["auto", "off"]),
					default: "auto",
					kind: "restartRequired",
					place: at("workspace", "New windows"),
					flags: ["menu"],
				},
				keybindings: {
					check: custom("keybindings"),
					default: {},
					kind: "hotReload",
					place: at("chat", "Keyboard"),
					flags: ["menu", "structured", "guiHidden"],
				},
				// PanTerm writes it into the window config at launch; the graphical app rereads it on its next settings
				// refresh.
				optionAsAlt: {
					check: oneOf(OPTION_AS_ALT_VALUES),
					default: DEFAULT_OPTION_AS_ALT,
					kind: "restartRequired",
					place: at("chat", "Keyboard"),
					flags: ["menu"],
				},
				// The side rail rereads the user file on every FOLDERS refresh; the Start menu takes it at its next
				// launcher write.
				linkedFolders: {
					check: custom("linkedFolders"),
					default: [],
					kind: "hotReload",
					place: at("workspace", "New windows"),
					flags: ["menu"],
				},
				// The first tab of each new window and the launcher read these when a window opens
				// (src/core/window-settings.ts).
				launchTarget: {
					check: oneOf(WINDOW_LAUNCH_TARGETS),
					default: "home",
					kind: "nextTurn",
					place: at("workspace", "New windows"),
					flags: ["menu"],
				},
				windowStartState: {
					check: oneOf(WINDOW_START_STATES),
					default: "remembered",
					kind: "nextTurn",
					place: at("workspace", "New windows"),
					flags: ["menu"],
				},
				// Every settings surface adds or removes the login entry as it saves (gui launcher sync).
				openAtLogin: {
					check: BOOL,
					default: false,
					kind: "hotReload",
					place: at("workspace", "New windows"),
					flags: ["menu"],
				},
				theme: {
					check: oneOf(BUILTIN_THEME_IDS),
					default: "auto",
					kind: "hotReload",
					place: at("chat", "Appearance"),
					flags: ["menu", "everyday"],
					labels: {
						auto: "Automatic",
						"pancode-dark": "PanCode Dark",
						"pancode-light": "PanCode Light",
						"pancode-dark-soft": "PanCode Dark Soft",
						"pancode-light-soft": "PanCode Light Soft",
						"high-contrast-dark": "High Contrast Dark",
						"high-contrast-light": "High Contrast Light",
					},
				},
				contrast: {
					check: oneOf(CONTRAST_MODES),
					default: "normal",
					kind: "hotReload",
					place: at("chat", "Appearance"),
					flags: ["menu", "everyday"],
					labels: { normal: "Normal", high: "High" },
				},
				fontFamily: {
					check: custom("fontFamily"),
					default: "",
					kind: "restartRequired",
					place: at("chat", "Appearance"),
					flags: ["menu", "guiHidden"],
				},
				fontSize: {
					check: int(MIN_PANTERM_FONT_SIZE, MAX_PANTERM_FONT_SIZE),
					default: DEFAULT_PANTERM_FONT_SIZE,
					kind: "restartRequired",
					place: at("chat", "Appearance"),
					flags: ["menu", "guiHidden"],
				},
			},
		},
		integrations: {
			order: ["providerPackages", "hub", "git", "externalAgents"],
			fields: {
				externalAgents: {
					kind: "nextTurn",
					order: ["defaults", "entries"],
					fields: {
						entries: {
							check: custom("externalAgents"),
							default: [],
							place: at("workspace", "External agents"),
							flags: ["menu", "structured"],
							keys: [
								"id",
								"command",
								"args",
								"cwd",
								"env",
								"connectTimeoutMs",
								"turnTimeoutMs",
								"stallTimeoutMs",
								"toolGovernance",
								"trustedUnmediated",
								"projectContext",
							],
						},
						defaults: {
							fields: {
								connectTimeoutMs: {
									check: int(1, MAX_TIMER_DELAY_MS),
									default: DEFAULT_DELEGATION_CONNECT_TIMEOUT_MS,
									place: at("advanced", "External agent timing"),
									flags: ["menu", "portable"],
									presets: ["10000", "30000", "60000", "120000"],
								},
								turnTimeoutMs: {
									check: int(0, MAX_TIMER_DELAY_MS),
									default: DEFAULT_DELEGATION_TURN_TIMEOUT_MS,
									place: at("advanced", "External agent timing"),
									flags: ["menu", "portable"],
									presets: ["0", "300000", "900000", "1800000", "3600000"],
								},
								permissionTimeoutMs: {
									check: int(1, MAX_TIMER_DELAY_MS),
									default: DEFAULT_DELEGATION_PERMISSION_TIMEOUT_MS,
									place: at("advanced", "External agent timing"),
									flags: ["menu", "portable"],
									presets: ["30000", "60000", "120000", "300000", "600000"],
								},
								toolGovernance: {
									check: oneOf(TOOL_GOVERNANCE),
									default: "pancode-policy",
									place: at("safety", "Worker approvals"),
									flags: ["menu", "portable"],
									labels: {
										"pancode-policy": "PanCode permissions",
										"agent-managed": "Agent permissions",
										"deny-all": "Deny all tools",
									},
								},
							},
						},
					},
				},
				providerPackages: {
					check: STRINGS,
					default: [],
					kind: "restartRequired",
					place: at("workspace", "Provider packages"),
					flags: ["menu"],
				},
				hub: {
					kind: "nextTurn",
					place: at("workspace", "Hub"),
					fields: {
						catalog: { check: custom("hubReference"), default: null, flags: ["menu"] },
						remote: { check: custom("hubReference"), default: null, flags: ["menu"] },
						// Confirming a remote from a settings row would be the trust record confirming itself.
						confirmedRemote: {
							check: custom("hubReference"),
							default: null,
							flags: ["offMenu", "readOnly", "guiReadOnly"],
						},
						sync: { check: BOOL, default: false, flags: ["menu", "portable"] },
						// Base URL of the signed hub index; "" turns remote index refresh off.
						index: { check: custom("hubIndex"), default: DEFAULT_HUB_INDEX_URL, flags: ["menu"] },
						trustProjectImports: { check: BOOL, default: false, flags: ["menu"], shown: FALSE_FIRST },
					},
				},
				git: {
					place: at("workspace", "Git"),
					fields: {
						commitAttribution: {
							check: BOOL,
							default: true,
							kind: "hotReload",
							flags: ["menu", "portable", "everyday"],
						},
						commitAuthor: {
							check: oneOf(["auto", "human"]),
							default: "auto",
							kind: "hotReload",
							flags: ["menu", "portable"],
							labels: { auto: "Automatic", human: "Always me" },
						},
					},
				},
			},
		},
		// Session journal writers read the capture before each batch and open a new segment on a change; a running
		// worker keeps the mode it started with (#434).
		telemetry: {
			kind: "nextTurn",
			place: at("advanced", "Telemetry"),
			fields: {
				mode: { check: oneOf(["standard", "research"]), default: "standard", flags: ["menu", "portable"] },
				research: {
					fields: {
						content: { check: BOOL, default: false, flags: ["portable"] },
						deltas: { check: BOOL, default: true, flags: ["portable"] },
						providerHeaders: { check: BOOL, default: true, flags: ["portable"] },
						busTrace: { check: BOOL, default: false, flags: ["portable"] },
					},
				},
			},
		},
		report: {
			place: at("chat", "Guidance"),
			fields: {
				// The offer watcher and the report tool read it each time they decide.
				offers: { check: oneOf(["ask", "off"]), default: "ask", kind: "hotReload", flags: ["menu", "portable"] },
			},
		},
		prompts: {
			place: at("advanced", "Experimental"),
			fields: {
				// The main prompt is recompiled at the next turn, so its prefix is read again once; a worker reads it per
				// dispatch.
				profile: { check: oneOf(["v1", "v2"]), default: "v1", kind: "nextTurn", flags: ["menu", "portable"] },
			},
		},
		// A model's tier settles once per process, so hooks and template variants never change under a running
		// session (WTF-P 0.8.3 C1).
		models: {
			check: custom("models"),
			default: {},
			kind: "restartRequired",
			place: at("models", "Model tiers"),
			flags: ["structured"],
			keys: ["tier"],
		},
		// Store paths read the roots once per process, so admission, grants and the write agree for a whole session.
		store: {
			kind: "restartRequired",
			place: at("workspace", "Store"),
			validate: "store",
			fields: {
				projectId: { check: STRING, optional: true },
				backend: { check: oneOf(STORE_BACKEND_KINDS), default: "local" },
				shared: { check: BY_SECTION, default: null, nullable: true, flags: ["structured"], keys: ["root"] },
				s3: {
					check: STRINGS,
					default: null,
					nullable: true,
					flags: ["structured"],
					keys: ["endpoint", "region", "bucket", "prefix", "accessKeyId", "pathStyle"],
				},
				roots: { check: BY_SECTION, default: [], flags: ["structured"], keys: ["name", "path", "durable", "purge"] },
				placement: {
					fields: {
						byTag: { check: BY_SECTION, default: {}, flags: ["structured"] },
						byClass: { check: BY_SECTION, default: {}, flags: ["structured"] },
					},
				},
			},
		},
		// Read once when an interactive session starts; /attach off closes it for that session.
		session: {
			kind: "restartRequired",
			place: at("workspace", "New windows"),
			fields: {
				attach: {
					check: oneOf(SESSION_ATTACH_VALUES),
					default: "off",
					flags: ["menu"],
					labels: { off: "Off", observe: "Observe", approve: "Approve", pair: "Pair" },
				},
			},
		},
		// Read by PanTerm on window launch via the reconciled `restore-on-launch` marker; user settings only.
		window: {
			kind: "restartRequired",
			place: at("workspace", "New windows"),
			fields: {
				restoreOnLaunch: {
					check: BOOL,
					default: false,
					flags: ["menu"],
				},
			},
		},
	},
} as const satisfies MapFor<PancodeSettings>;

type LeafPaths<N, P extends string> = N extends { readonly fields: infer F }
	? { [K in keyof F & string]: LeafPaths<F[K], P extends "" ? K : `${P}.${K}`> }[keyof F & string]
	: P;

/** Every settings leaf path, such as `interface.smoothStreaming` or `fleet.hosts`. */
export type SettingsLeafPath = LeafPaths<typeof SETTINGS_SCHEMA, "">;

function isMapNode(node: SettingsNode): node is SettingsMapNode {
	return "fields" in node;
}

const ROOT: SettingsMapNode = SETTINGS_SCHEMA;

/** The nodes on a dotted path, root first; it stops at the first segment the schema does not name. */
function nodesOn(path: string): SettingsNode[] {
	const nodes: SettingsNode[] = [ROOT];
	if (path === "") return nodes;
	let node: SettingsNode = ROOT;
	for (const segment of path.split(".")) {
		if (!isMapNode(node) || !Object.hasOwn(node.fields, segment)) break;
		node = node.fields[segment] as SettingsNode;
		nodes.push(node);
	}
	return nodes;
}

/** The nearest node on a path, deepest first, that states a fact. */
function nearest<F extends "kind" | "place">(path: string, fact: F): NodeFacts[F] | undefined {
	const nodes = nodesOn(path);
	for (let index = nodes.length - 1; index >= 0; index -= 1) {
		const value = nodes[index]?.[fact];
		if (value !== undefined) return value;
	}
	return undefined;
}

/** The leaf a path names exactly, or undefined. */
export function settingsLeaf(path: string): SettingsLeafNode | undefined {
	const nodes = nodesOn(path);
	const node = nodes.at(-1);
	return node !== undefined && nodes.length === path.split(".").length + 1 && !isMapNode(node) ? node : undefined;
}

/** Shared effect timing for settings editors and the runtime reload path: the nearest node's kind on the path. */
export function settingsChangeKind(path: string): ChangeKind {
	return nearest(path, "kind") ?? "restartRequired";
}

/** The nearest placement the schema states on a path, or undefined when none does. */
export function settingsLeafPlacement(path: string): SettingsPlacement | undefined {
	return nearest(path, "place");
}

export interface SettingsLeafEntry {
	path: SettingsLeafPath;
	node: SettingsLeafNode;
}

/** Every leaf in schema order. */
export const SETTINGS_LEAVES: readonly SettingsLeafEntry[] = (function collect(node: SettingsMapNode, prefix: string) {
	return Object.entries(node.fields).flatMap(([key, child]): SettingsLeafEntry[] => {
		const path = prefix ? `${prefix}.${key}` : key;
		return isMapNode(child) ? collect(child, path) : [{ path: path as SettingsLeafPath, node: child }];
	});
})(ROOT, "");

/**
 * Every field name a settings document can carry (#434): the schema's own keys and the names its collections admit.
 * Any other key in a settings object is a dictionary key the operator chose, such as a model id or a keybinding
 * action; a telemetry share keeps the fixed names and anonymizes the rest.
 */
export const SETTINGS_FIELD_NAMES: readonly string[] = [
	...new Set(
		(function names(node: SettingsNode): string[] {
			const own = node.keys ?? [];
			return isMapNode(node)
				? [...Object.keys(node.fields), ...own, ...Object.values(node.fields).flatMap(names)]
				: [...own];
		})(ROOT),
	),
].sort();

/** The settings object the schema's defaults describe; an optional leaf stays absent. */
export function buildDefaults(node: SettingsMapNode): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(node.fields)) {
		if (isMapNode(child)) out[key] = buildDefaults(child);
		else if (!child.optional) out[key] = structuredClone(child.default);
	}
	return out;
}
