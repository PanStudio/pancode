// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { Value } from "typebox/value";
import type { ConfigEnv, UserConfig } from "vite";
import { createClient } from "../client/api/client.js";
import { extensionRows, reloadOutcome } from "../client/chat/extensions-model.js";
import {
	afterTrust,
	ignoredSurfaces,
	printable,
	sizeNote,
	TRUST_APPLY_LATER,
	TRUST_NOTHING_READABLE,
	TRUST_RESTARTING,
	TRUST_WAIT_FOR_TURN,
	trustAvailability,
} from "../client/chat/trust-model.js";
import {
	CATEGORY_ORDER,
	configMap,
	entrySource,
	settingFamilies,
	settingFamily,
	settingValue,
} from "../client/pages/config-map-model.js";
import { setupWorkspaceId, withOpenedWorkspace, workspaceNotice } from "../client/pages/home-draft-model.js";
import type { Agent, Resource } from "../client/pages/hub-model.js";
import {
	agentCard,
	budgetRange,
	matchesQuery,
	reachSentence,
	skillCard,
	tabAfterKey,
} from "../client/pages/hub-model.js";
import type { InteropAgent } from "../client/pages/interop-model.js";
import {
	adapterText,
	decisionOffer,
	decisionOutcome,
	interopSummary,
	orderedAgents,
	presenceMark,
	versionText,
	wiringMark,
	wiringSentence,
} from "../client/pages/interop-model.js";
import { ACTIVITY, activityLabel } from "../client/pages/mission-control-model.js";
import {
	ACP_CONNECTION_MODEL_LIMIT,
	catalogMayBeCut,
	modelAfterConnectionChange,
	modelOptions,
	OTHER_MODEL,
} from "../client/pages/model-picker-model.js";
import { initialRouteDraft, routeDraftChanged } from "../client/pages/routing-model.js";
import {
	emptyMeaning,
	groupControls,
	matchesControl,
	numberDraftIssue,
	selectOptions,
	sentence,
	TIMING_SENTENCE,
	writtenSentences,
} from "../client/pages/settings-control-model.js";
import { settingsDraftStore } from "../client/pages/settings-drafts.js";
import {
	findingAction,
	healthGroups,
	platformLabel,
	recalledSystem,
	rememberedSystem,
	systemStatus,
} from "../client/pages/system-model.js";
import {
	attachView,
	failedRunReport,
	INITIAL_REPORT_STATE,
	keySends,
	offerNotice,
	reportControls,
	reportReducer,
	sendChoices,
} from "../client/report/report-model.js";
import { problemReportRowView } from "../client/report/report-row-model.js";
import { READY_LABEL, STATE_LABELS } from "../client/shell/shell-model.js";
import { staleBundle } from "../client/shell/stale-bundle-model.js";
import { readMessages, stepFor, testedLede, viewFor, workingLabel } from "../client/wizard/wizard-model.js";
import type { ProblemReportBundle, ProblemReportView } from "../contracts/problem-reports.js";
import type { TrustPreview } from "../contracts/review.js";
import type { ConfigGraph, SettingRow, SettingsReport } from "../contracts/settings.js";
import type { SettingControl } from "../contracts/settings-controls.js";
import type { SetupState } from "../contracts/setup.js";
import { SystemReport } from "../contracts/system.js";
import { stagedClient } from "../scripts/staged-client.js";
import { ProblemReportsService } from "../server/services/problem-reports.js";

describe("config-map-model", () => {
	const entry = (over: Partial<ConfigGraph["entries"][number]>): ConfigGraph["entries"][number] => ({
		category: "hook",
		id: "fixture",
		scope: "project",
		reloadClass: "next-turn",
		facts: {},
		...over,
	});
	const row = (key: string, source: SettingRow["source"] = "user", value: SettingRow["value"] = "x"): SettingRow => ({
		key,
		source,
		value,
		redacted: false,
	});
	const report = (rows: SettingRow[]): SettingsReport => ({ rows, layers: [], issues: [] });

	test("the map leads with four figures and keeps an unread report apart from an empty one", () => {
		const graph: ConfigGraph = {
			categories: ["hook", "pancode-md"],
			entries: [
				entry({ category: "pancode-md", id: "PANCODE.md", contextCostTokens: 1200 }),
				entry({ id: "a", reloadClass: "restart", contextCostTokens: 300 }),
				entry({ id: "b", scope: "user" }),
			],
			issues: [{ category: "hooks", count: 2, message: "x" }],
		};
		const unread = configMap(graph, null);
		assert.deepEqual(
			unread.figures.map((figure) => figure.label),
			["Effective setting facts", "Customization surfaces", "Context cost", "Needs a restart"],
		);
		assert.equal(unread.figures[0]?.value, "—");
		assert.match(unread.figures[0]?.note ?? "", /not been read/u);
		const read = configMap(graph, report([row("chat.model"), row("chat.connection", "project")]));
		assert.deepEqual(
			read.figures.map((figure) => [figure.value, figure.note]),
			[
				["2", "reported in this snapshot"],
				["3", "2 represented categories"],
				["2 of 3", "surfaces report a context cost"],
				["1", "2 reported issues"],
			],
		);
	});

	test("the context cost figure counts the surfaces that report one and adds no estimates together", () => {
		const none = configMap({ categories: [], entries: [entry({})], issues: [] }, null);
		assert.deepEqual([none.figures[2]?.value, none.figures[2]?.note], ["0 of 1", "surface reports a context cost"]);
		const zero = configMap({ categories: [], entries: [entry({ contextCostTokens: 0 })], issues: [] }, null);
		assert.deepEqual([zero.figures[2]?.value, zero.figures[2]?.note], ["1 of 1", "surface reports a context cost"]);
		assert.equal(none.figures[3]?.note, "no reported inspection issues");
	});

	test("sources merge scopes with setting layers, sort by count then name, and say what the top eight dropped", () => {
		const graph: ConfigGraph = {
			categories: [],
			entries: [entry({ scope: "project" }), entry({ scope: "project" }), entry({ scope: "user" })],
			issues: [],
		};
		const view = configMap(graph, report([row("a", "user"), row("b", "built-in"), row("c", "built-in")]));
		assert.deepEqual(
			view.sources.map((source) => [source.label, source.count]),
			[
				["Built in", 2],
				["Project", 2],
				["User", 2],
			],
		);
		assert.equal(view.sourcesOmitted, 0);
		// `builtin` on an entry and `built-in` on a setting row are the same source.
		const merged = configMap(
			{ categories: [], entries: [entry({ scope: "builtin" })], issues: [] },
			report([row("a", "built-in")]),
		);
		assert.deepEqual(merged.sources, [{ label: "Built in", count: 2 }]);
		const many = configMap(
			{
				categories: [],
				entries: Array.from({ length: 11 }, (_, index) => entry({ scope: `scope-${index}` })),
				issues: [],
			},
			null,
		);
		assert.equal(many.sources.length, 8);
		assert.equal(many.sourcesOmitted, 3);
	});

	test("layers follow the category order, drop empty categories, and timing keeps only observed classes", () => {
		const view = configMap(
			{
				categories: [],
				entries: [entry({ category: "memory", reloadClass: "n/a" }), entry({ category: "settings", reloadClass: "hot" })],
				issues: [],
			},
			null,
		);
		assert.deepEqual(
			view.layers.map((layer) => [layer.short, layer.label, layer.count]),
			[
				["SET", "Settings", 1],
				["MEM", "Memory", 1],
			],
		);
		assert.deepEqual(
			view.timing.map((timing) => timing.label),
			["Now", "Informational"],
		);
		assert.ok(CATEGORY_ORDER.indexOf("settings") < CATEGORY_ORDER.indexOf("memory"));
	});

	test("an entry names its path, the project root, or its scope alone", () => {
		assert.equal(entrySource({ scope: "project", sourcePath: ".pancode/hooks.yaml" }), ".pancode/hooks.yaml");
		assert.equal(entrySource({ scope: "project", sourcePath: "/" }), "project root");
		assert.equal(entrySource({ scope: "user" }), "user scope");
	});

	test("settings group by family, families sort alphabetically, and the filter folds case", () => {
		assert.equal(settingFamily("chat.model"), "chat");
		assert.equal(settingFamily("connections[0].id"), "connections");
		assert.equal(settingFamily("theme"), "theme");
		const rows = [row("connections.0.id"), row("chat.model"), row("theme"), row("chat.connection")];
		assert.deepEqual(
			settingFamilies(rows).map((group) => [group.family, group.rows.map((item) => item.key)]),
			[
				["chat", ["chat.model", "chat.connection"]],
				["connections", ["connections.0.id"]],
				["theme", ["theme"]],
			],
		);
		assert.deepEqual(
			settingFamilies(rows, " CHAT.M ").map((group) => group.rows.map((item) => item.key)),
			[["chat.model"]],
		);
		assert.deepEqual(settingFamilies(rows, "absent"), []);
	});

	test("an effective value stays exact and never prints JSON punctuation", () => {
		assert.equal(settingValue(row("a", "user", "fixture-local-model")), "fixture-local-model");
		assert.equal(settingValue(row("a", "user", 4317)), "4317");
		assert.equal(settingValue(row("a", "user", false)), "false");
		assert.equal(settingValue(row("a", "user", null)), "Not set");
		assert.equal(settingValue(row("a", "user", "")), "Empty");
		assert.equal(settingValue(row("a", "user", [])), "Empty list");
		assert.equal(settingValue(row("a", "user", {})), "Empty map");
	});
});

describe("extensions-model", () => {
	test("extensions read in the overlay's words with their problems, and paths never appear", () => {
		const rows = extensionRows({
			version: 1,
			truncated: false,
			extensions: [
				{
					id: "old",
					name: "Old plotter",
					version: "0.3.0",
					description: "",
					scope: "user",
					state: "incompatible",
					overriddenBy: "project",
					runtime: true,
					problems: 1,
					diagnostics: ["requires PanCode 0.4"],
				},
			],
		});
		assert.deepEqual(rows, [
			{
				key: "user:old",
				name: "Old plotter",
				detail: "old 0.3.0 · user scope · overridden by the project copy · runs code · 1 problem",
				tone: "warn",
				word: "Incompatible",
				diagnostics: ["requires PanCode 0.4"],
			},
		]);
	});

	test("a reload says which generation is live, and a refused one says which stays", () => {
		assert.deepEqual(
			reloadOutcome({
				status: "committed",
				generation: 3,
				changed: true,
				added: 1,
				removed: 0,
				modified: 2,
				hooks: { registered: 4, dropped: 1, issues: 0, overridden: 0 },
				lines: [],
			}),
			{ tone: "warning", text: "Generation 3 is live (+1 −0 ~2); 4 hooks registered, 1 dropped.", lines: [] },
		);
		assert.deepEqual(reloadOutcome({ status: "rejected", reason: "build-failed", generation: 2, lines: ["bad"] }), {
			tone: "error",
			text: "Reload refused (build-failed); generation 2 stays live.",
			lines: ["bad"],
		});
	});
});

describe("hub-model", () => {
	const agent = (configuration: Record<string, unknown>): Agent => ({
		id: "architect",
		name: "Architect",
		description: "Designs a change.",
		source: "builtin",
		audience: "base",
		category: "plan",
		skills: ["sprint-plan"],
		tools: ["read", "grep"],
		configuration,
	});
	const skill = (over: Partial<Resource>): Resource => ({
		key: "skill:fixture@config#fixture/SKILL.md",
		kind: "skill",
		name: "fixture",
		description: "A fixture.",
		path: "/home/x/skills/fixture/SKILL.md",
		source: { class: "user", id: "config", scope: "user" },
		origin: { kind: "local", path: "/home/x/skills" },
		availability: "available",
		trusted: true,
		modelInvocable: true,
		diagnostics: [],
		...over,
	});

	test("an agent card leads with capability, context tier, tool-call budget, in that order", () => {
		const card = agentCard(
			agent({
				capabilityClass: "artifact-write",
				projectContextTier: "bounded",
				resultContract: { kind: "architect-plan", path: ".pancode/artifacts/PLAN.md" },
				budget: { toolCalls: 32, synthesis: true, maximum: { toolCalls: 150 } },
			}),
		);
		assert.deepEqual(
			card.facts.map((fact) => [fact.label, fact.value]),
			[
				["Capability", "Artifact write"],
				["Project context", "Bounded"],
				["Tool-call budget", "32–150"],
			],
		);
		assert.deepEqual(card.skills, ["sprint-plan"]);
		assert.deepEqual(card.tools, ["read", "grep"]);
		assert.deepEqual(card.footer, ["Architect plan result contract", "Text synthesis at boundary"]);
	});

	test("a budget with no higher ceiling is a bare number, and an undeclared one is not zero", () => {
		assert.equal(budgetRange(1, null), "1");
		assert.equal(budgetRange(8, 8), "8");
		assert.equal(budgetRange(1200, 15000), "1,200–15,000");
		assert.equal(budgetRange(null, 9), null);
		const bare = agentCard(agent({ budget: { toolCalls: 1, synthesis: false } }));
		assert.deepEqual(
			bare.facts.map((fact) => [fact.value, fact.absent ?? false]),
			[
				["Not declared", true],
				["Not declared", true],
				["1", false],
			],
		);
		assert.deepEqual(bare.footer, ["No result contract declared", "Stops at boundary"]);
		assert.deepEqual(agentCard(agent({})).footer, ["No result contract declared"]);
	});

	test("a skill card leads with whether the model can reach it", () => {
		assert.equal(reachSentence(skill({})), "The model can load this by name");
		assert.equal(
			reachSentence(skill({ availability: "untrusted", trusted: false, modelInvocable: false })),
			"Its root is not trusted, so the model never sees it",
		);
		assert.equal(reachSentence(skill({ modelInvocable: false })), "Its frontmatter reserves it for you");
		assert.match(reachSentence(skill({ availability: "shadowed", trusted: false })), /outranks it/u);
		assert.match(reachSentence(skill({ availability: "invalid" })), /did not load/u);
		const reserved = skillCard(
			skill({ modelInvocable: false, diagnostics: ["a", "b"], origin: { kind: "remote", url: "x" } }),
		);
		assert.equal(reserved.reachable, false);
		assert.deepEqual([reserved.mark, reserved.reach], ["Operator only", "Its frontmatter reserves it for you."]);
		assert.equal(skillCard(skill({ availability: "untrusted", trusted: false })).mark, "Out of reach");
		assert.equal(skillCard(skill({})).mark, "Model reachable");
		assert.deepEqual(
			reserved.facts.map((fact) => [fact.label, fact.value]),
			[
				["Precedence", "Your user root"],
				["Root trust", "Trusted"],
				["Model invocation", "Reserved for you"],
			],
		);
		assert.deepEqual(reserved.footer, ["2 issues", "Has an upstream"]);
		const open = skillCard(skill({}));
		assert.equal(open.reachable, true);
		assert.equal(open.facts[2]?.value, "By name");
		assert.deepEqual(open.footer, ["No issues"]);
		assert.equal(skillCard(skill({ availability: "untrusted", trusted: false })).facts[2]?.value, "Never");
	});

	test("the free-text filter folds case and reaches every string field at any depth", () => {
		const row = skill({ origin: { kind: "imported", agent: "Claude-Code", path: "/p" } });
		assert.equal(matchesQuery(row, "  claude-code "), true);
		assert.equal(matchesQuery(row, "SKILL.MD"), true);
		assert.equal(matchesQuery(row, ""), true);
		assert.equal(matchesQuery(row, "absent-word"), false);
	});

	test("arrow keys wrap across tabs, Home and End jump, and every other key is left alone", () => {
		const tabs = ["Catalog", "Agents", "Skills"] as const;
		assert.equal(tabAfterKey(tabs, "Catalog", "ArrowRight"), "Agents");
		assert.equal(tabAfterKey(tabs, "Skills", "ArrowRight"), "Catalog");
		assert.equal(tabAfterKey(tabs, "Catalog", "ArrowLeft"), "Skills");
		assert.equal(tabAfterKey(tabs, "Agents", "Home"), "Catalog");
		assert.equal(tabAfterKey(tabs, "Agents", "End"), "Skills");
		assert.equal(tabAfterKey(tabs, "Agents", "Enter"), null);
		assert.equal(tabAfterKey(tabs, "Agents", "ArrowDown"), null);
	});
});

describe("interop-model", () => {
	const agent = (over: Partial<InteropAgent>): InteropAgent => ({
		kind: "codex",
		label: "Codex",
		hasExecutable: true,
		presence: "present",
		binary: "/usr/bin/codex",
		version: "1.2.3",
		versionSource: "probed",
		installDir: null,
		adapter: "present",
		decision: null,
		decidedAt: null,
		decisionStale: false,
		wiring: "proposed",
		skillCount: 0,
		projectArtifacts: 0,
		inventory: { status: "known", listing: "unknown", diagnostics: [], items: [] },
		...over,
	});

	test("the wiring states never share a sentence", () => {
		const sentences = [
			wiringSentence(agent({ wiring: "configured" })),
			wiringSentence(agent({ wiring: "not-acp", adapter: null })),
			wiringSentence(agent({ wiring: "proposed" })),
			wiringSentence(agent({ wiring: "proposed", decision: "declined", decisionStale: true })),
			wiringSentence(agent({ wiring: "decided", decision: "declined" })),
			wiringSentence(agent({ wiring: "decided", decision: "accepted" })),
			wiringSentence(agent({ wiring: "not-offered", presence: "absent" })),
			wiringSentence(agent({ wiring: "not-offered", presence: "unknown" })),
			wiringSentence(agent({ wiring: "unknown" })),
		];
		assert.equal(new Set(sentences).size, sentences.length);
		assert.deepEqual(sentences.slice(0, 6), [
			"Wired as a delegation peer.",
			"Speaks no ACP, so PanCode cannot delegate to it.",
			"Offered, and never answered.",
			"Offered again, because the facts moved since you last answered.",
			"Declined, so PanCode stays quiet about it.",
			"Accepted, but no delegation entry names it.",
		]);
		for (const sentence of sentences) assert.match(sentence, /\.$/u);
	});

	test("an offer says when accepting it would reach the network", () => {
		assert.match(
			wiringSentence(agent({ wiring: "proposed", adapter: "absent" })),
			/fetch its ACP adapter from the network/u,
		);
		assert.doesNotMatch(wiringSentence(agent({ wiring: "proposed", adapter: "present" })), /network/u);
	});

	test("marks keep unknown apart from absent, and a kind with no executable is not an absence", () => {
		assert.deepEqual(presenceMark(agent({})), { tone: "success", label: "Installed" });
		assert.deepEqual(presenceMark(agent({ presence: "absent" })), { tone: "neutral", label: "Not installed" });
		assert.deepEqual(presenceMark(agent({ presence: "unknown" })), {
			tone: "unverified",
			label: "Could not be determined",
		});
		assert.equal(presenceMark(agent({ hasExecutable: false, presence: "absent" })).label, "Shared resource conventions");
		assert.equal(wiringMark(agent({ wiring: "configured" })).tone, "success");
		assert.equal(wiringMark(agent({ wiring: "proposed" })).label, "Waiting for your answer");
		assert.equal(wiringMark(agent({ wiring: "unknown" })).tone, "unverified");
		assert.equal(adapterText(null), "No recipe");
		assert.equal(adapterText("absent"), "Would be fetched on first use");
		assert.equal(adapterText("unknown"), "Could not be determined");
	});

	test("the summary counts detected of known kinds, peers and offers, and unreadable settings are not zero", () => {
		const report = {
			detectedAt: "2026-01-02T03:04:05.000Z",
			agents: [
				agent({ kind: "a", wiring: "configured" }),
				agent({ kind: "b", wiring: "proposed" }),
				agent({ kind: "c", wiring: "not-offered", presence: "absent", binary: null, version: null }),
				agent({ kind: "d", wiring: "not-acp", presence: "absent", installDir: "/home/x/.d" }),
			],
		};
		const summary = interopSummary(report);
		assert.deepEqual(
			summary.slice(0, 3).map((figure) => [figure.label, figure.value]),
			[
				["Detected", "3 of 4 known kinds"],
				["Wired as peers", "1"],
				["Would be offered", "1"],
			],
		);
		assert.deepEqual(
			orderedAgents(report).map((row) => row.kind),
			["a", "b", "d", "c"],
		);
		const unreadable = interopSummary({
			...report,
			agents: report.agents.map((row) => ({ ...row, wiring: "unknown" as const })),
		});
		assert.equal(unreadable[1]?.value, "Not established");
		assert.equal(unreadable[2]?.value, "Not established");
	});

	test("a version says whether it was probed now or only recorded, and a missing one says how to get it", () => {
		assert.equal(versionText(agent({})), "1.2.3 · probed just now");
		assert.equal(versionText(agent({ versionSource: "recorded" })), "1.2.3 · last recorded");
		assert.match(versionText(agent({ version: null, versionSource: null })), /Detect again/u);
		assert.equal(versionText(agent({ version: null, versionSource: null, presence: "absent" })), "Not reported");
	});

	test("only an agent on offer can be answered, and accepting names the settings entry and any adapter fetch", () => {
		assert.equal(decisionOffer({ wiring: "configured", adapter: "present", label: "Codex" }), null);
		assert.equal(decisionOffer({ wiring: "decided", adapter: "present", label: "Codex" }), null);
		assert.deepEqual(decisionOffer({ wiring: "proposed", adapter: "present", label: "Codex" }), {
			accept: "Wire Codex as a peer",
			decline: "Decline",
			consequence: "Accepting adds a delegation entry for Codex to your saved settings for every project.",
		});
		assert.match(
			decisionOffer({ wiring: "proposed", adapter: "absent", label: "Codex" })?.consequence ?? "",
			/fetch its ACP adapter from the network on first use/,
		);
		assert.deepEqual(decisionOutcome({ decided: ["codex"], wired: ["codex"], diagnostics: [] }, "accept"), {
			tone: "success",
			text: "Wired as a delegation peer.",
		});
		assert.deepEqual(decisionOutcome({ decided: ["codex"], wired: [], diagnostics: [] }, "decline"), {
			tone: "neutral",
			text: "Declined. PanCode stays quiet about it until its facts change.",
		});
		assert.deepEqual(
			decisionOutcome({ decided: [], wired: [], diagnostics: ["codex is not a pending proposal"] }, "accept"),
			{
				tone: "warn",
				text: "Nothing changed: codex is not a pending proposal.",
			},
		);
	});
});

describe("model-options", () => {
	test("modelOptions offers the connection's catalog, keeps a saved id it lacks, and ends with a typed escape", () => {
		const options = modelOptions(["mercury-2.5", "mercury-2", "mercury-2.5"], "mercury-2", "mercury-2.5");
		assert.deepEqual(
			options.map((option) => option.value),
			["", "mercury-2", "mercury-2.5", OTHER_MODEL],
		);
		assert.equal(options[0]?.label, "Use connection default · mercury-2.5");
		assert.equal(options.at(-1)?.label, "Advanced: unverified model id…");

		const stale = modelOptions(["a", "b"], "retired-model", null);
		assert.deepEqual(stale[1], { value: "retired-model", label: "retired-model · not in this connection's list" });
		assert.equal(stale[0]?.label, "Use connection default", "an unknown default is not guessed");
	});

	test("a catalog as long as the wire allows may be cut, and says so", () => {
		assert.equal(catalogMayBeCut(Array.from({ length: ACP_CONNECTION_MODEL_LIMIT }, (_, index) => `m${index}`)), true);
		assert.equal(catalogMayBeCut(["one", "two"]), false);
	});

	test("a connection change keeps the model only when the new connection lists it", () => {
		assert.equal(modelAfterConnectionChange("mercury-2", ["mercury-2.5", "mercury-2"]), "mercury-2");
		assert.equal(modelAfterConnectionChange("gpt-6-astra", ["mercury-2.5"]), "");
		assert.equal(modelAfterConnectionChange("gpt-6-astra", null), "", "an unread catalog cannot vouch for the model");
		assert.equal(modelAfterConnectionChange("", ["mercury-2.5"]), "");
	});
});

describe("routing-model", () => {
	test("an untouched route draft is unchanged, and a scope change makes it a write", () => {
		const row = { role: "judge", status: "routed", targetText: "local/small", fallbacks: [], hosts: [], order: "listed" };
		const draft = initialRouteDraft(row as never, true);
		assert.equal(routeDraftChanged(draft, row as never, true), false);
		assert.equal(routeDraftChanged({ ...draft, scope: "project.local" }, row as never, true), true);
	});
});

describe("report-dialog-model", () => {
	const view = (gates: string[]): ProblemReportView => ({
		draftId: "rpt_01JZ0000000000000000000000",
		state: "draft",
		headline: "Public, posted from your gh account to github.com/PanStudio/pancode",
		plan: {
			postedAs: "posted from your gh account",
			destination: "github.com/PanStudio/pancode",
			rendered: { title: "A title long enough", body: "body\n" },
			maskSummary: "Masked by PanCode: nothing.",
			actions: ["search", "post"],
			bundle: null,
			consent: "none",
			credit: false,
			gates,
			rateWarning: null,
		},
		masks: [],
		fields: { title: "A title long enough", happened: "x", expected: "", reproduce: "" },
	});

	test("report dialog: Send is off under a failing gate or unplanned edits, and Enter never sends", () => {
		const blocked = reportReducer(INITIAL_REPORT_STATE, { type: "planned", view: view(["title too short"]) });
		assert.equal(reportControls(blocked).sendEnabled, false);
		assert.match(reportControls(blocked).destination, /nothing sent yet$/);
		const ready = reportReducer(INITIAL_REPORT_STATE, { type: "planned", view: view([]) });
		assert.equal(reportControls(ready).sendEnabled, true);
		const edited = reportReducer(ready, { type: "edit", field: "title", value: "Another title here" });
		assert.equal(reportControls(edited).sendEnabled, false);
		assert.equal(keySends("Enter", "field"), false);
		assert.equal(keySends("Enter", "other"), false);
		assert.equal(keySends("Enter", "send-button"), true);
	});

	test("report routes: plan makes no send call; send calls the host once", async () => {
		const calls: string[] = [];
		const ops = {
			call: async (method: string) => {
				calls.push(method);
				if (method === "reports.send")
					return { status: "sent", draftId: view([]).draftId, state: "sent", line: "sent", url: null };
				return view([]);
			},
		} as unknown as ConstructorParameters<typeof ProblemReportsService>[0];
		const service = new ProblemReportsService(ops, { get: async () => ({ path: "/w" }) } as never);
		await service.plan("w", { kind: "bug" });
		await service.update("w", view([]).draftId, { title: "Another title here" });
		assert.deepEqual(calls, ["reports.plan", "reports.update"]);
		const sent = await service.send("w", view([]).draftId, { consent: true });
		assert.equal(sent.status, "sent");
		assert.equal(calls.filter((method) => method === "reports.send").length, 1);
	});

	const bundle: ProblemReportBundle = {
		draftId: "rpt_01JZ0000000000000000000000",
		sha256: "a".repeat(64),
		bytes: 2048,
		transcript: null,
		readable: { model: ["m-1"], runtime: [], tool: ["read"], token: [] },
		anonymized: [{ kind: "path", count: 2 }],
		withheld: 1,
		kept: ["Versions"],
		neverKept: ["File contents"],
		consent: { debug: "Used to debug this report.", transcript: "Includes the last turns." },
		members: [{ name: "report.json", text: "{}" }],
	};

	test("report dialog attach: nothing is attached without the consent radio, and a transcript change withdraws it", () => {
		const ready = reportReducer(INITIAL_REPORT_STATE, { type: "planned", view: view([]) });
		assert.equal(attachView(ready).viewEnabled, false);
		assert.equal(attachView(ready).attachOffered, false);
		const built = reportReducer(ready, { type: "bundled", bundle });
		const shown = attachView(built);
		assert.equal(shown.viewEnabled, true);
		assert.deepEqual(shown.readable, ["Models: m-1", "Tools: read"]);
		assert.deepEqual(shown.anonymized, ["path × 2"]);
		assert.equal(reportReducer(built, { type: "viewer", open: true }).viewer, true);
		// Built and reviewed, but the radio still says no bundle.
		assert.equal(sendChoices(built).bundle, "none");
		const agreed = reportReducer(built, { type: "attach", value: "debug" });
		assert.equal(sendChoices(agreed).bundle, "debug");
		assert.equal(reportControls(agreed).sendEnabled, true);
		const changed = reportReducer(agreed, { type: "transcript", value: true });
		assert.equal(changed.bundle, null);
		assert.equal(sendChoices(changed).bundle, "none");
		const stale = reportReducer(changed, { type: "attach", value: "debug" });
		assert.equal(reportControls(stale).sendEnabled, false);
	});

	test("report offers: the host's offer shows as a notice; a refusal, the setting off, or a dismissal shows nothing", () => {
		const offered = { offer: { text: "PanCode stopped on an internal error.", fingerprint: "f1" }, refusal: null };
		assert.deepEqual(offerNotice(offered, new Set()), {
			fingerprint: "f1",
			text: "PanCode stopped on an internal error.",
			link: "Review a report",
		});
		assert.equal(offerNotice({ offer: null, refusal: "setting-off" }, new Set()), null);
		assert.equal(offerNotice({ offer: null, refusal: "within-seven-days" }, new Set()), null);
		assert.equal(offerNotice(offered, new Set(["f1"])), null);
		assert.equal(offerNotice(undefined, new Set()), null);
	});

	test("report this on a failed run: drafts from the run's session with a title naming the run", () => {
		assert.deepEqual(failedRunReport({ runId: "r1", agentId: "scout", state: "failed" }, "s1"), {
			sessionId: "s1",
			summary: "Worker run scout failed (r1)",
		});
		assert.equal(failedRunReport({ runId: "r1", agentId: "scout", state: "done" }, "s1"), null);
	});

	test("report dialog: the credit label states the current choice", () => {
		assert.match(reportControls(INITIAL_REPORT_STATE).creditLabel, /\(credit: no\)$/);
		const ready = reportReducer(INITIAL_REPORT_STATE, { type: "planned", view: view([]) });
		assert.match(reportControls(ready).creditLabel, /\(credit: no\)$/);
		const credited = reportReducer(ready, { type: "credit", value: true });
		assert.match(reportControls(credited).creditLabel, /\(credit: yes\)$/);
	});

	test("report dialog: a failed plan offers Try again and keeps Next and the steps off until a preview exists", () => {
		const preparing = reportControls(INITIAL_REPORT_STATE);
		assert.equal(preparing.stepsEnabled, false);
		assert.equal(preparing.retry, false);
		const failed = reportReducer(INITIAL_REPORT_STATE, {
			type: "failed",
			message: "Method is not supported for this API route.",
		});
		const controls = reportControls(failed);
		assert.equal(controls.stepsEnabled, false);
		assert.equal(controls.sendEnabled, false);
		assert.equal(controls.retry, true);
		assert.match(controls.destination, /^PanCode could not prepare the report/);
		const retrying = reportReducer(failed, { type: "busy", busy: "plan" });
		assert.equal(reportControls(retrying).retry, false);
		const planned = reportReducer(retrying, { type: "planned", view: view([]) });
		assert.equal(reportControls(planned).stepsEnabled, true);
		assert.equal(reportControls(planned).retry, false);
		assert.equal(reportControls(planned).sendEnabled, true);
	});

	test("report dialog: Next waits for a title, whether the host planned none or the reporter cleared it", () => {
		const planned = reportReducer(INITIAL_REPORT_STATE, { type: "planned", view: view([]) });
		assert.equal(reportControls(planned).nextEnabled, true);
		const cleared = reportReducer(planned, { type: "edit", field: "title", value: "   " });
		assert.equal(reportControls(cleared).nextEnabled, false);
		assert.equal(reportControls(cleared).stepsEnabled, true);
		const untitled = reportReducer(INITIAL_REPORT_STATE, {
			type: "planned",
			view: { ...view([]), fields: { ...view([]).fields, title: "" } },
		});
		assert.equal(reportControls(untitled).nextEnabled, false);
		assert.equal(
			reportControls(reportReducer(untitled, { type: "edit", field: "title", value: "Crash" })).nextEnabled,
			true,
		);
		assert.equal(reportControls(INITIAL_REPORT_STATE).nextEnabled, false);
	});

	test("problem report rows map every outbox state accurately and drop non-http links", () => {
		const base = {
			id: "rpt_01JZ0000000000000000000000",
			kind: "bug",
			title: "Streaming stall",
			url: null,
		};
		assert.deepEqual(
			(["draft", "sending", "sent", "opened", "written", "withdrawn"] as const).map((state) => {
				const row = problemReportRowView({ ...base, state });
				return [state, row.tone, row.stateLabel];
			}),
			[
				["draft", "neutral", "Draft"],
				["sending", "running", "Sending"],
				["sent", "success", "Sent"],
				["opened", "success", "Opened"],
				["written", "success", "Written"],
				["withdrawn", "neutral", "Withdrawn"],
			],
		);
		assert.equal(problemReportRowView({ ...base, state: "draft", title: "" }).title, "bug report");
		assert.equal(
			problemReportRowView({ ...base, state: "sent", url: "https://github.com/PanStudio/pancode/issues/1" }).href,
			"https://github.com/PanStudio/pancode/issues/1",
		);
		assert.equal(problemReportRowView({ ...base, state: "sent", url: "javascript:alert(1)" }).href, null);
	});
});

describe("settings-control-model", () => {
	const control = (over: Partial<SettingControl> = {}): SettingControl => ({
		path: "chat.thinkingLevel",
		section: "chat",
		group: "Model & responses",
		label: "Thinking level",
		description: "Reasoning budget for the chat loop.",
		valueHelp: {},
		kind: "string",
		optional: false,
		timing: "nextTurn",
		value: "low",
		source: "user",
		access: "writable",
		...over,
	});

	test("timing uses the engine's three sentences verbatim", () => {
		assert.deepEqual(TIMING_SENTENCE, {
			hotReload: "A running session can apply this immediately.",
			nextTurn: "Used by the next relevant request, dispatch, or explicit open.",
			restartRequired: "Takes effect in the next session.",
		});
	});

	test("a select never rewrites a saved value it does not recognise, and an optional one leads with automatic", () => {
		assert.equal(selectOptions(control()), null);
		assert.deepEqual(
			selectOptions(control({ kind: "boolean", value: "true" }))?.map((option) => option.label),
			["On", "Off"],
		);
		assert.deepEqual(
			selectOptions(control({ choices: ["low", "high"] }))?.map((option) => option.value),
			["low", "high"],
		);
		assert.deepEqual(
			selectOptions(control({ path: "chat.connection", optional: true, value: "gone", suggestions: ["a"] })),
			[
				{ value: "", label: "Automatic" },
				{ value: "gone", label: "gone" },
				{ value: "a", label: "a" },
			],
		);
		// Suggestions on a list stay free text; a list is not one value.
		assert.equal(selectOptions(control({ kind: "list", suggestions: ["a"] })), null);
		assert.equal(emptyMeaning(control({ kind: "list" })), "None");
		assert.equal(emptyMeaning(control({ path: "store.s3", kind: "json", optional: true, value: "" })), "Not set");
		assert.equal(emptyMeaning(control()), "Not set");
	});

	test("search covers path, label, description and group; groups keep registry order", () => {
		assert.equal(matchesControl(control(), " REASONING "), true);
		assert.equal(matchesControl(control(), "model & resp"), true);
		assert.equal(matchesControl(control(), "fleet"), false);
		assert.equal(matchesControl(control({ source: "project" }), "project file"), true);
		assert.equal(matchesControl(control(), "next request"), true);
		assert.equal(matchesControl(control({ help: "maximum token budget" }), "token budget"), true);
		assert.deepEqual(
			groupControls([
				control({ group: "B" }),
				control({ group: "A", path: "x.y" }),
				control({ group: "B", path: "x.z" }),
			]).map((row) => [row.group, row.controls.length]),
			[
				["B", 2],
				["A", 1],
			],
		);
	});

	test("a write reports the requested change first and names every side effect", () => {
		const controls = [
			control({ path: "chat.connection", label: "Connection" }),
			control({ path: "chat.model", label: "Model" }),
		];
		assert.deepEqual(
			writtenSentences(
				[
					{ path: "chat.connection", value: "other" },
					{ path: "chat.model", value: "" },
				],
				controls,
				"chat.connection",
			),
			["Saved Connection.", "This also cleared Model."],
		);
		assert.deepEqual(writtenSentences([], controls, "chat.connection"), [
			"Nothing changed; the value was already in effect.",
		]);
		assert.equal(sentence("never send a pre-warm request"), "Never send a pre-warm request.");
		assert.equal(sentence("Done."), "Done.");
	});

	test("a number draft is checked against the engine's bounds, in plain words, before Save", () => {
		const bytes = control({
			path: "context.toolResultMaxBytes",
			kind: "number",
			value: "65536",
			minimum: 4096,
			integer: true,
		});
		assert.equal(numberDraftIssue(bytes, "100"), "Enter a whole number of at least 4,096.");
		assert.equal(numberDraftIssue(bytes, "4096.5"), "Enter a whole number of at least 4,096.");
		assert.equal(numberDraftIssue(bytes, "many"), "Enter a whole number of at least 4,096.");
		assert.equal(numberDraftIssue(bytes, "4096"), null);
		assert.equal(numberDraftIssue(bytes, ""), "Enter a whole number of at least 4,096.");
		assert.equal(numberDraftIssue({ ...bytes, optional: true }, ""), null);
		const turns = control({ kind: "number", minimum: 1, maximum: 16, integer: true });
		assert.equal(numberDraftIssue(turns, "17"), "Enter a whole number from 1 to 16.");
		const share = control({ kind: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 });
		assert.equal(numberDraftIssue(share, "1"), "Enter a number above 0 and below 1.");
		assert.equal(numberDraftIssue(share, "0.4"), null);
		assert.equal(numberDraftIssue(control(), "anything"), null);
	});
});

describe("settings-drafts", () => {
	test("a save settling after the editor reopens preserves the newer draft", async () => {
		const client = createClient({ ticket: "test-ticket" });
		const firstEditor = settingsDraftStore(client, "project-one");
		const path = "chat.thinkingLevel";
		firstEditor.set(path, "medium");
		let finishSave: (() => void) | undefined;
		const save = new Promise<void>((resolve) => {
			finishSave = resolve;
		}).then(() => {
			firstEditor.set(path, null, "medium");
		});
		const reopenedEditor = settingsDraftStore(client, "project-one");
		assert.equal(reopenedEditor.read()[path], "medium");
		reopenedEditor.set(path, "high");
		const newerSnapshot = reopenedEditor.read();
		finishSave?.();
		await save;
		assert.equal(
			reopenedEditor.read(),
			newerSnapshot,
			"the older completion does not overwrite or notify the newer edit",
		);
		assert.equal(reopenedEditor.read()[path], "high");
		reopenedEditor.set(path, null, "high");
		assert.equal(reopenedEditor.read()[path], undefined, "the matching completed save clears its own draft");
	});
});

describe("setup-wizard-model", () => {
	const select = (heading: string[], labels: string[]) =>
		({
			id: 7,
			kind: "select",
			heading,
			choices: labels.map((label, id) => ({ id, label, hint: "" })),
			initial: 0,
			searchable: false,
		}) as const;

	const state = (status: SetupState["status"], messages: string[]): SetupState => ({
		id: "setup-1",
		status,
		prompt: null,
		messages,
		problem: null,
	});

	test("the routes PanCode found and the test-request failure are steps of their own, not generic prompts", () => {
		const offered = stepFor(
			select(
				["PanCode found a way to reach a model:"],
				["Anthropic, with the key in ANTHROPIC_API_KEY", "Set up something else"],
			),
		);
		assert.equal(offered.kind, "offered");
		if (offered.kind !== "offered") return;
		assert.equal(offered.stage, "provider");
		assert.deepEqual(
			offered.routes.map((choice) => choice.label),
			["Anthropic, with the key in ANTHROPIC_API_KEY"],
		);
		assert.equal(offered.other?.label, "Set up something else");

		const have = stepFor(select(["What do you have?"], ["An API key", "A subscription"]));
		assert.equal(have.stage, "provider");

		const failed = stepFor(
			select(
				["The test request failed", "Check the key for Anthropic."],
				["Try again", "Change the key or address", "Save anyway", "Connection and machine details", "Cancel setup"],
			),
		);
		assert.equal(failed.kind, "test-failed");
		if (failed.kind !== "test-failed") return;
		assert.equal(failed.stage, "test");
		assert.equal(failed.fix, "Check the key for Anthropic.");
		assert.equal(failed.retry?.label, "Try again");
		assert.equal(failed.save?.label, "Save anyway");
		assert.equal(failed.model, null);
		assert.equal(failed.cancel?.label, "Cancel setup");

		const review = stepFor(
			select(
				["Review what PanCode could verify", "Connection: anthropic", "Save sends one short test message first."],
				["Save connection", "Connection and machine details", "Back", "Cancel setup"],
			),
		);
		assert.equal(review.kind === "review" && review.tests, true);
		assert.deepEqual(review.kind === "review" ? review.notes : null, []);

		// The sign-in lede is the backend's own Connect now hint: only a device-code flow shows a code, and a host with no
		// browser opens none.
		const signIn = (hint: string) => {
			const view = stepFor({
				...select(["Sign in to ALCF Inference (Globus)", "credential: none"], ["Connect now", "Later"]),
				choices: [
					{ id: 0, label: "Connect now", hint },
					{ id: 1, label: "Later", hint: "" },
				],
			});
			return view.kind === "signin" ? view.lede : null;
		};
		assert.equal(
			signIn("shows a sign-in link for any device, then asks for the code that page shows"),
			"PanCode shows a sign-in link for any device, then asks for the code that page shows.",
		);
		assert.equal(
			signIn("opens your browser and waits for the sign-in"),
			"PanCode opens your browser and waits for the sign-in.",
		);

		// Hosted Copilot sign-in carries Check again / Choose a different provider, so it must render generically rather
		// than falling into OAuth SignInStep (which drops non-Connect-now choices).
		const copilot = stepFor(
			select(
				["GitHub Copilot sign-in", "Run `copilot login` in a terminal, then choose Check again."],
				["Check again", "Choose a different provider"],
			),
		);
		assert.equal(copilot.kind, "generic");
		assert.equal(copilot.stage, "connect");

		// The key step names the protection the backend's platform applies, as its hint reports it.
		const key = (hint: string) => {
			const view = stepFor({ id: 8, kind: "text", heading: ["Paste the API key"], initial: "", hint, mask: true });
			return view.kind === "credential-key" ? view.protection : undefined;
		};
		assert.equal(
			key("stored at ~/.config/pancode/credentials.yaml (owner-only ACL, not encrypted)"),
			"an owner-only ACL",
		);
		assert.equal(key("stored at ~/.config/pancode/credentials.yaml (mode 0600, not encrypted)"), "file mode 0600");
		assert.equal(key("stored at ~/.config/pancode/credentials.yaml"), null);
		const stored = "API key stored unencrypted (owner-only ACL). Any process running as you can read it.";
		assert.deepEqual(readMessages([stored]).warnings, [stored]);
	});

	test("the test request is read from the CLI's lines: waiting on it, its answer, and a save without it", () => {
		const waiting = readMessages(["Testing anthropic / claude ..."]);
		assert.equal(workingLabel(waiting, null), "Sending the model a test message");
		assert.equal(
			workingLabel(
				readMessages(["Testing anthropic / claude ...", "✓ Testing anthropic / claude ... answered in 0.8 s."]),
			),
			"Setting this up",
		);

		const failed = readMessages([
			"Testing anthropic / claude ...",
			"anthropic / claude did not answer: 401 invalid x-api-key",
		]);
		assert.deepEqual(failed.test, { state: "failed", text: "anthropic / claude did not answer: 401 invalid x-api-key" });

		const saved = viewFor(
			state("saved", [
				"Testing anthropic / claude ...",
				"anthropic / claude did not answer: overloaded",
				"Testing anthropic / claude ...",
				"✓ Testing anthropic / claude ... answered in 0.8 s.",
			]),
			null,
		);
		assert.equal(saved.kind, "saved");
		if (saved.kind !== "saved") return;
		assert.equal(saved.verified, true);
		assert.equal(saved.tested, "answered in 0.8 s");
		assert.equal(testedLede(saved.tested ?? ""), "The model answered a test message in 0.8 s.");
		assert.deepEqual(saved.summary, []);

		const anyway = viewFor(
			state("saved", [
				"Testing anthropic / claude ...",
				"anthropic / claude did not answer: overloaded",
				"anthropic was saved without a passed test request.",
			]),
			null,
		);
		assert.equal(anyway.kind === "saved" && anyway.verified, false);
		assert.deepEqual(anyway.kind === "saved" ? anyway.warnings : null, [
			"anthropic was saved without a passed test request.",
		]);
	});

	test("the new-task screen checks the model connection only against a listed workspace", () => {
		// Live: a workspace id this browser remembered from another home made /api/setup answer not-found, so a ready
		// model read "Connect a model" beside "The model connection could not be checked".
		const listed = [{ id: "ws-a" }];
		assert.equal(setupWorkspaceId("ws-a", listed), "ws-a");
		assert.equal(setupWorkspaceId("ws-gone", listed), null);
		assert.equal(setupWorkspaceId("ws-gone", []), null);
		assert.equal(setupWorkspaceId(null, listed), null);
	});

	test("an empty workspace list has one empty state: the onboarding step, not a second recovery box", () => {
		const listed = { pending: false, failed: false, listed: 1, missing: false };
		assert.equal(workspaceNotice({ ...listed, listed: 0 }), null, "the onboarding step already offers Open workspace");
		assert.equal(workspaceNotice(listed), null);
		assert.equal(workspaceNotice({ ...listed, pending: true })?.alert, false);
		assert.equal(workspaceNotice({ ...listed, failed: true })?.alert, true);
		assert.match(workspaceNotice({ ...listed, missing: true })?.text ?? "", /no longer listed/);
	});

	test("an opened workspace is listed at once, even when the list read before the open lacks it", () => {
		const older = [{ id: "ws-z" }, { id: "ws-a" }];
		assert.deepEqual(withOpenedWorkspace(undefined, { id: "ws-a" }), [{ id: "ws-a" }]);
		assert.deepEqual(withOpenedWorkspace([{ id: "ws-z" }], { id: "ws-a" }), [{ id: "ws-a" }, { id: "ws-z" }]);
		assert.deepEqual(
			withOpenedWorkspace(older, { id: "ws-a" }),
			[{ id: "ws-a" }, { id: "ws-z" }],
			"a reopen moves, not copies",
		);
	});

	test("a wizard choice's focus ring sits outside the row, clear of its flush-left text", () => {
		const css = readFileSync(new URL("../client/wizard/wizard.css", import.meta.url), "utf8");
		assert.match(css, /\.wizard-card \{[^}]*padding: var\(--space-3\) var\(--space-2\) var\(--space-3\) 0;/);
		assert.doesNotMatch(css, /\.wizard-card:focus-visible \{[^}]*outline-offset: -/);
	});

	test("a wizard field row keeps its button at the input's height when the field carries a hint line below", () => {
		const css = readFileSync(new URL("../client/wizard/wizard.css", import.meta.url), "utf8");
		assert.match(css, /\.wizard-field__row \{[^}]*align-items: flex-start;/);
	});

	test("component install, model role map, and unmediated notices map to dedicated wizard views", () => {
		const install = stepFor(
			select(
				[
					"Install Copilot SDK component and connect",
					"GitHub Copilot CLI was found on this machine.",
					"Install @github/copilot-sdk@1.0.26 (about 180 MB) as a separate PanCode component and connect your existing Copilot login?",
				],
				["Install and connect", "Not now"],
			),
		);
		assert.equal(install.kind, "component-install");
		if (install.kind !== "component-install") return;
		assert.equal(install.stage, "connect");
		assert.equal(install.install?.label, "Install and connect");
		assert.equal(install.decline?.label, "Not now");
		assert.equal(workingLabel(readMessages([]), install), "Installing the SDK component and connecting");

		const roleMap = stepFor(
			select(
				[
					"Apply model role assignments",
					"Panos main chat: copilot/claude-sonnet-5.5 (same-family fallback from opus-class)",
					"Settings diff:",
					"chat.model: gpt-6-luna -> claude-sonnet-5.5",
					"Cross-subscription suggestions are proposals only and apply only if you select them below.",
				],
				["Apply role assignments", "Apply with cross-subscription suggestions", "Skip for now"],
			),
		);
		assert.equal(roleMap.kind, "role-map");
		if (roleMap.kind !== "role-map") return;
		assert.equal(roleMap.stage, "test");
		assert.deepEqual(roleMap.roles, [
			"Panos main chat: copilot/claude-sonnet-5.5 (same-family fallback from opus-class)",
		]);
		assert.deepEqual(roleMap.diff, ["chat.model: gpt-6-luna -> claude-sonnet-5.5"]);
		assert.equal(roleMap.apply?.label, "Apply role assignments");
		assert.equal(roleMap.applyWithProposals?.label, "Apply with cross-subscription suggestions");
		assert.equal(roleMap.skip?.label, "Skip for now");
		assert.equal(workingLabel(readMessages([]), roleMap), "Applying model role assignments");

		const unmediated =
			"PanCode does not gate Codex CLI (managed headless)'s tool calls; write workers are trusted by default (set trustedUnmediated: false on codex-cli in settings.yaml to opt out).";
		assert.deepEqual(readMessages([unmediated]).warnings, [unmediated]);
	});
});

describe("stale-bundle-model", () => {
	test("a window whose bundle was built for another version than the server's is told to reload, and only then", () => {
		assert.deepEqual(staleBundle("0.6.6", "0.6.7"), {
			title: "This window runs PanCode 0.6.6, and the server runs 0.6.7.",
			detail: "Reload this window to use the version the server runs. It does not reload on its own.",
		});
		assert.equal(staleBundle("0.6.6", "0.6.6"), null);
		// A build that stamped no version, or a server not yet read, never prompts.
		assert.equal(staleBundle(null, "0.6.7"), null);
		assert.equal(staleBundle("0.6.6", undefined), null);
	});

	test("a client rebuild stages beside the served directory and swaps in only a finished build", async () => {
		const scratch = await mkdtemp(join(tmpdir(), "pancode-gui-staged-"));
		try {
			const live = join(scratch, "dist", "client");
			const root = join(scratch, "client");
			const build = (outDir: string) => {
				const plugin = stagedClient(live);
				const config = plugin.config as (config: UserConfig, env: ConfigEnv) => UserConfig | undefined;
				return { plugin, config: config({ root, build: { outDir } }, { command: "build", mode: "production" }) };
			};
			mkdirSync(live, { recursive: true });
			writeFileSync(join(live, "index.html"), "old");
			const { plugin, config } = build("../dist/client");
			assert.deepEqual(config, { build: { outDir: `${live}.next` } });
			mkdirSync(`${live}.next`);
			writeFileSync(join(`${live}.next`, "index.html"), "new");
			// While the build writes, the served directory still holds the previous client.
			assert.equal(readFileSync(join(live, "index.html"), "utf8"), "old");
			(plugin.closeBundle as () => void)();
			assert.equal(readFileSync(join(live, "index.html"), "utf8"), "new");
			assert.deepEqual(readdirSync(join(scratch, "dist")), ["client"]);
			// A failed build leaves the served client as it was.
			const failed = build("../dist/client");
			mkdirSync(`${live}.next`);
			writeFileSync(join(`${live}.next`, "index.html"), "broken");
			(failed.plugin.buildEnd as (error?: Error) => void)(new Error("syntax"));
			(failed.plugin.closeBundle as () => void)();
			assert.equal(readFileSync(join(live, "index.html"), "utf8"), "new");
			// A caller that names its own output directory owns it.
			assert.equal(build(join(scratch, "elsewhere")).config, undefined);
		} finally {
			await rm(scratch, { recursive: true, force: true });
		}
	});
});

describe("system-model", () => {
	const report = {
		checkedAt: "2026-09-26T12:00:00Z",
		paths: { config: "/config", data: "/data", state: "/state", cache: "/cache" },
		findings: [
			{ name: "platform", ok: true, level: "ok" as const, detail: "linux", detailRedacted: false },
			{ name: "installation", ok: true, level: "warn" as const, detail: "Not set up yet", detailRedacted: false },
			{ name: "credentials", ok: false, level: "error" as const, detail: "Withheld", detailRedacted: true },
			{ name: "optional", ok: true, level: "info" as const, detail: "Not required", detailRedacted: false },
		],
	};

	test("doctor severity orders actionable groups and preserves informational observations", () => {
		assert.equal(Value.Check(SystemReport, report), true);
		assert.deepEqual(
			healthGroups(report.findings).map((group) => group.level),
			["error", "warn", "info", "ok"],
		);
		assert.deepEqual(
			healthGroups(report.findings, "", true).map((group) => group.level),
			["error", "warn"],
		);
		assert.deepEqual(
			healthGroups(report.findings, "WITHHELD").map((group) => group.findings[0]?.name),
			["credentials"],
		);
		assert.equal(healthGroups(report.findings, "missing").length, 0);
	});

	test("a diagnostic offers supported inspection links without claiming a repair action", () => {
		assert.deepEqual(findingAction({ name: "settings.yaml", level: "error" }), {
			label: "Inspect settings sources",
			path: "/settings/effective",
		});

		assert.equal(findingAction({ name: "credentials", level: "error" }), null);
		assert.equal(findingAction({ name: "engine runtime", level: "error" }), null);
		assert.equal(findingAction({ name: "settings.yaml", level: "ok" }), null);
	});

	test("an event connection never presents deferred diagnostics as running or healthy", () => {
		assert.deepEqual(systemStatus("Connected", undefined, false), {
			tone: "unverified",
			label: "Not checked",
			detail: "Open System to check PanCode installation diagnostics.",
		});
		assert.equal(systemStatus("Connected", report.findings, false).label, "1 issue");
		assert.equal(systemStatus("Reconnecting…", report.findings, false).label, "Reconnecting");
	});

	test("a scheduled idle check reads as checking, not as never checked", () => {
		assert.equal(systemStatus("Connected", undefined, false, true).label, "Checking");
		assert.equal(systemStatus("Connected", report.findings, false, true).label, "1 issue");
		assert.equal(systemStatus("Connected", undefined, true, true).label, "Unverified");
	});

	test("a reload draws the tab's last check at once, while the stream connects, without keeping paths or details", () => {
		const kept = rememberedSystem(report, undefined);
		assert.equal(kept.includes("Withheld") || kept.includes("/config"), false);
		const recalled = recalledSystem(kept);
		assert.equal(recalled?.checkedAt, report.checkedAt);
		assert.equal(systemStatus("Connecting…", recalled?.findings, false, true).label, "1 issue");
		assert.equal(systemStatus("Connecting…", undefined, false, true).label, "Connecting");
		assert.equal(systemStatus("Reconnecting…", recalled?.findings, false, true).label, "Reconnecting");
		for (const raw of [null, "", "{", '{"checkedAt":1,"levels":[]}', '{"checkedAt":"x","levels":["bad"]}'])
			assert.equal(recalledSystem(raw), undefined, String(raw));
	});

	test("a reload names the runtime's platform with the recalled result, not Local until the runtime reports", () => {
		const recalled = recalledSystem(rememberedSystem(report, "linux-x64"));
		assert.equal(platformLabel(recalled?.platform), "Linux");
		assert.equal(recalledSystem(rememberedSystem(report, undefined))?.platform, undefined);
		assert.equal(recalledSystem('{"checkedAt":"x","levels":[],"platform":7}')?.platform, undefined);
	});

	test("Sessions cards use the sidebar's state words", () => {
		assert.equal(ACTIVITY.ready.label, READY_LABEL);
		assert.equal(ACTIVITY.queued.label, STATE_LABELS.waiting);
		assert.equal(ACTIVITY.parked.label, STATE_LABELS.paused);
		assert.equal(activityLabel({ activity: "failed", state: "open" }), STATE_LABELS.failed);
		assert.equal(activityLabel({ activity: "failed", state: "failed" }), "Session failed");
	});
});

describe("trust-model", () => {
	const preview = (patch: Partial<TrustPreview> = {}): TrustPreview => ({
		workspaceRoot: "/work/demo",
		surface: "settings",
		files: [{ path: "/work/demo/.pancode/settings.yaml", text: "version: 1\n", hash: "a".repeat(64) }],
		contentHash: "b".repeat(64),
		verdict: "untrusted",
		...patch,
	});

	test("Trust waits for the running turn and needs a readable file", () => {
		assert.deepEqual(trustAvailability(preview(), false), { enabled: true, note: null });
		assert.deepEqual(trustAvailability(preview(), true), { enabled: false, note: TRUST_WAIT_FOR_TURN });
		const unreadable = preview({
			files: [{ path: "/work/demo/.pancode/settings.yaml", text: null, hash: null, error: "EACCES" }],
			contentHash: null,
		});
		assert.deepEqual(trustAvailability(unreadable, false), { enabled: false, note: TRUST_NOTHING_READABLE });
		assert.equal(trustAvailability(undefined, false).enabled, false);
	});

	test("project text is shown inert and a cut file names its size", () => {
		assert.equal(printable("a\tb\r\nc\u001b[31m\u202ed\u0085"), "a\tb\nc\\u001b[31m\\u202ed\\u0085");
		assert.equal(sizeNote(preview().files[0] ?? { path: "", text: null, hash: null }), null);
		assert.equal(
			sizeNote({ path: "big", text: "x", hash: null, truncatedFrom: 600 * 1024 }),
			"Showing the first 256 KB of 600 KB.",
		);
	});

	test("the dialog claims a restart only when the surface left the task's report", () => {
		assert.deepEqual(afterTrust(true, false), { message: TRUST_RESTARTING, close: true });
		assert.deepEqual(afterTrust(true, true), { message: TRUST_APPLY_LATER, close: false });
		assert.equal(afterTrust(false, false).close, false);
		assert.deepEqual(
			ignoredSurfaces({
				ignored: [
					{ surface: "hooks", file: "a.yaml", verdict: "untrusted", fix: "x" },
					{ surface: "hooks", file: "b.sh", verdict: "untrusted", fix: "x" },
					{ surface: "settings", file: "s.yaml", verdict: "changed", fix: "y" },
				],
			}).map((group) => [group.surface, group.files]),
			[
				["hooks", ["a.yaml", "b.sh"]],
				["settings", ["s.yaml"]],
			],
		);
	});
});
