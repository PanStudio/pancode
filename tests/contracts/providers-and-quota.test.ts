// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import assert, { deepStrictEqual, doesNotMatch, match, ok, rejects, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, before, beforeEach, describe, it, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import type { AssistantMessageEvent, Context, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { runConfigureCommand } from "../../src/cli/configure.js";
import { runConnectionsCommand } from "../../src/cli/connections.js";
import { runModelsCommand } from "../../src/cli/models.js";
import { classifyCallFailure } from "../../src/core/call-failure.js";
import type { PancodeSettings } from "../../src/core/config.js";
import { readSettings, updateSettings } from "../../src/core/config.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { loadDomains } from "../../src/core/domain-loader.js";
import { liteLLMRouteFailureMessage } from "../../src/core/model-router-routing.js";
import { rememberOAuthCallFailure, withOAuthRefresh } from "../../src/core/oauth-retry.js";
import { presentationTier, setPresentationTier } from "../../src/core/presentation-tier.js";
import { isProviderAuthRejection } from "../../src/core/provider-auth-error.js";
import type { TelemetryContext } from "../../src/core/telemetry/context.js";
import { withTelemetryContext } from "../../src/core/telemetry/context.js";
import type { TelemetryRecord } from "../../src/core/telemetry/envelope.js";
import { makeTelemetryRecord } from "../../src/core/telemetry/envelope.js";
import { validPayload } from "../../src/core/telemetry/events.js";
import type { WorkerTelemetryFrame } from "../../src/core/telemetry/forwarder.js";
import type { TelemetryHub } from "../../src/core/telemetry/hub.js";
import { attachJournalRoute } from "../../src/core/telemetry/hub.js";
import { telemetryProcessDirectory, telemetrySessionDirectory } from "../../src/core/telemetry/paths.js";
import type { PendingTelemetry } from "../../src/core/telemetry/producer.js";
import { registerProcessTelemetrySink, registerTelemetrySink } from "../../src/core/telemetry/producer.js";
import { pancodeConfigDir } from "../../src/core/xdg.js";
import { ConfigDomainModule } from "../../src/domains/config/module.js";
import { ensurePancodeState } from "../../src/domains/install/index.js";
import { FileAuthStorageBackend } from "../../src/domains/providers/auth/backend-file.js";
import { InMemoryAuthStorageBackend } from "../../src/domains/providers/auth/backend-memory.js";
import type { RuntimeAuthMetadata } from "../../src/domains/providers/auth/storage.js";
import { AuthStorage, resolveAuthConnection } from "../../src/domains/providers/auth/storage.js";
import { isOrchestratorEligibleRuntime } from "../../src/domains/providers/eligibility.js";
import type { ProvidersContract } from "../../src/domains/providers/index.js";
import { listProviderSupportEntries } from "../../src/domains/providers/index.js";
import { ProvidersDomainModule } from "../../src/domains/providers/module.js";
import { loadPluginRuntimes } from "../../src/domains/providers/plugins.js";
import { createRuntimeRegistry, getRuntimeRegistry } from "../../src/domains/providers/registry.js";
import { registerBuiltinRuntimes } from "../../src/domains/providers/runtimes/builtins.js";
import claudeCodeRuntime from "../../src/domains/providers/runtimes/claude/claude-code.js";
import googleRuntime from "../../src/domains/providers/runtimes/cloud/google.js";
import anthropicCompatRuntime from "../../src/domains/providers/runtimes/protocol/anthropic-compat.js";
import litellmRuntime, {
	aggregateLiteLLMCapabilities,
	capabilitiesFromLiteLLMModelInfo,
} from "../../src/domains/providers/runtimes/protocol/litellm.js";
import {
	makeOpenAICompatRuntime,
	synthesizeOpenAICompatModel,
} from "../../src/domains/providers/runtimes/protocol/openai-compat.js";
import { resolveSideCallAuth } from "../../src/domains/providers/side-call-auth.js";
import { EMPTY_CAPABILITIES } from "../../src/domains/providers/types/capability-flags.js";
import type { ConnectionDescriptor } from "../../src/domains/providers/types/connection-descriptor.js";
import { extractLocalModelQuirks } from "../../src/domains/providers/types/local-model-quirks.js";
import type { RuntimeDescriptor } from "../../src/domains/providers/types/runtime-descriptor.js";
import { createAntigravityQuotaProvider } from "../../src/domains/quota/antigravity-provider.js";
import { createQuotaCache } from "../../src/domains/quota/cache.js";
import { createClaudeCodeQuotaProvider } from "../../src/domains/quota/claude-code-provider.js";
import { createCodexQuotaProvider } from "../../src/domains/quota/codex-provider.js";
import {
	COPILOT_QUOTA_PROVIDER_ID,
	createCopilotQuotaProvider,
	mapCopilotQuotaEntries,
} from "../../src/domains/quota/copilot-provider.js";
import { localQuotaSnapshot } from "../../src/domains/quota/presentation.js";
import { journalPolledQuota, quotaReadingFromSnapshot } from "../../src/domains/quota/reading.js";
import { quotaProviderIdForRuntime } from "../../src/domains/quota/registry.js";
import { createQuotaService } from "../../src/domains/quota/service.js";
import { createQuotaSummaryFeed } from "../../src/domains/quota/summary-feed.js";
import type { QuotaProvider, UsageSnapshot } from "../../src/domains/quota/types.js";
import type { CustomEntry } from "../../src/domains/session/entries.js";
import { callSettlementFromMessage } from "../../src/domains/telemetry/call-facts.js";
import { openCallJournal } from "../../src/domains/telemetry/call-journal.js";
import type { TelemetryContract, TelemetrySnapshot } from "../../src/domains/telemetry/index.js";
import { telemetryProcessId } from "../../src/domains/telemetry/process-journal.js";
import { quotaAccountDetails } from "../../src/domains/telemetry/read-model-quota.js";
import { createLiveTelemetryModel } from "../../src/domains/telemetry/telemetry-live.js";
import { openAICompletionsApiProvider } from "../../src/engine/apis/openai-completions.js";
import {
	parseCopilotQuotaResponse,
	readCopilotQuota,
	readCopilotSignedInAccount,
} from "../../src/engine/copilot/quota.js";
import { restoreTruncatedErrorBody } from "../../src/engine/provider-error-body.js";
import { retryOnce } from "../../src/engine/stream-relay.js";
import type { Component, OverlayHandle, OverlayOptions, TUI } from "../../src/engine/tui.js";
import { stripTerminalSequences, visibleWidth } from "../../src/engine/tui.js";
import type { AgentMessage } from "../../src/engine/types.js";
import { createWorkerCallTelemetry } from "../../src/engine/worker-call-telemetry.js";
import { createChatPanel } from "../../src/interactive/chat-panel.js";
import { rehydrateChatPanelFromTurns } from "../../src/interactive/chat-renderer.js";
import { dockTop } from "../../src/interactive/dock.js";
import { buildFooterDashboard } from "../../src/interactive/footer/dashboard.js";
import type { OverlayKeyDeps, OverlayState } from "../../src/interactive/overlay-key-routing.js";
import { routeOverlayKey } from "../../src/interactive/overlay-key-routing.js";
import { createOverlayModelSelectors } from "../../src/interactive/overlay-model-selectors.js";
import type { OpenModelScopeOverlayDeps } from "../../src/interactive/overlays/model-scope.js";
import { ModelOverlayView } from "../../src/interactive/overlays/model-selector.js";
import type { ModelRow } from "../../src/interactive/overlays/model-selector-model.js";
import { presentProviderError, providerErrorEvidence } from "../../src/interactive/renderers/provider-error.js";
import { formatRetryStatus } from "../../src/interactive/renderers/retry-status.js";
import { createSlashCommandAutocompleteProvider } from "../../src/interactive/slash-autocomplete.js";
import { openUsageOverlay } from "../../src/interactive/usage-overlay.js";
import { createWelcomeDashboard } from "../../src/interactive/welcome-dashboard.js";
import type { ChatLoopEvent } from "../../src/session-control/chat-loop.js";
import type { SlashCommandContext } from "../../src/session-control/slash-command-types.js";
import { parseSlashCommand } from "../../src/session-control/slash-commands.js";
import { dispatchSlashCommand } from "../../src/session-control/slash-dispatch.js";
import type { TurnContext } from "../../src/session-control/turn-context.js";
import type { TurnPersistence } from "../../src/session-control/turn-persistence.js";
import type { RetryStatusPayload } from "../../src/session-control/turn-recovery.js";
import { createTurnRecovery } from "../../src/session-control/turn-recovery.js";
import type { AgentRuntime } from "../../src/session-control/turn-state.js";
import { createTurnState } from "../../src/session-control/turn-state.js";
import { resolveWorkerRuntime } from "../../src/worker/runtime-registry.js";
import { jsonResponse, stubFetch } from "../harness/quota-fetch.js";
import type { IsolatedPancodeEnv } from "../harness/scratch-env.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";
import { telemetryCall, telemetryViewOf } from "../harness/telemetry-view.js";

function isolateEachTest(prefix: string): () => IsolatedPancodeEnv | undefined {
	let isolated: IsolatedPancodeEnv | undefined;
	beforeEach(async () => {
		isolated = await isolatePancodeEnv(prefix);
	});
	afterEach(() => {
		isolated?.restore();
		isolated = undefined;
	});
	return () => isolated;
}

async function withEnv<T>(names: readonly string[], fn: () => Promise<T> | T): Promise<T> {
	const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
	try {
		return await fn();
	} finally {
		for (const [n, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[n];
			else process.env[n] = v;
		}
	}
}

const has = (s: string, ...ps: RegExp[]) => {
	for (const p of ps) match(s, p);
};
const lacks = (s: string, ...ps: RegExp[]) => {
	for (const p of ps) doesNotMatch(s, p);
};

describe("provider error presentation", () => {
	const plain = (rows: readonly string[]) => stripVTControlCharacters(rows.join("\n"));
	const rowsOf = (p: ReturnType<typeof createChatPanel>, w: number) =>
		plain(p.render(w))
			.split("\n")
			.filter((l) => l.trim());
	const failure = (errorMessage: string): Extract<ChatLoopEvent, { type: "message_end" }> => ({
		type: "message_end",
		message: { role: "assistant", content: [], stopReason: "error", errorMessage } as unknown as AgentMessage,
	});
	const retryEv = (
		phase: RetryStatusPayload["phase"],
		errorMessage?: string,
		attempt = 1,
		maxAttempts = 3,
	): Extract<ChatLoopEvent, { type: "retry_status" }> => ({
		type: "retry_status",
		status: { phase, attempt, maxAttempts, ...(errorMessage ? { errorMessage } : {}) },
	});
	const customRetry = (data: RetryStatusPayload, turnId = "retry-fixture"): CustomEntry => ({
		kind: "custom",
		turnId,
		parentTurnId: null,
		timestamp: "2026-09-17T00:00:00Z",
		customType: "retryStatus",
		data,
	});
	const loadArt = async (p: ReturnType<typeof createChatPanel>, title?: string) => {
		const a = title ? p.inspectionArtifacts().find((x) => x.title === title) : p.inspectionArtifacts()[0];
		ok(a, "Expected diagnostic artifact");
		return (await a.load()).lines.join("\n");
	};
	const STYLES = ["compact", "standard", "detailed"] as const;

	test("panel bounds failures and retries while View and export retain redacted evidence", async () => {
		const raw = `HTTP 503 {"error":{"message":"Model unavailable. Check gateway health.","code":"unavailable"},"api_key":"fixture-secret-value","body":"${"payload ".repeat(10_000)}END-EVIDENCE"}`;
		const ev = failure(raw);
		const panel = createChatPanel();
		panel.applyEvent(ev);
		const out = plain(panel.render(80));
		has(out, /✗ HTTP 503/, /Model unavailable/);
		lacks(out, /\[error\]|fixture-secret-value|END-EVIDENCE/);
		ok(out.length < 1500);
		const evidence = await loadArt(panel, "Provider or terminal error");
		has(evidence, /END-EVIDENCE/);
		lacks(evidence, /fixture-secret-value/);
		const exp = createChatPanel({ unboundedToolBodies: true });
		exp.applyEvent(ev);
		const expOut = plain(exp.render(120));
		has(expOut, /END-EVIDENCE/);
		lacks(expOut, /fixture-secret-value/);
		strictEqual((ev.message as { errorMessage?: string }).errorMessage, raw);

		const rp = createChatPanel();
		const html = `HTTP 502 <!doctype html><html><title>Bad Gateway</title>${"<div>noise</div>".repeat(10_000)}</html>`;
		for (const phase of ["scheduled", "waiting", "retrying", "exhausted"] as const) rp.applyEvent(retryEv(phase, html));
		const rout = plain(rp.render(80));
		strictEqual((rout.match(/↻/g) ?? []).length, 1);
		lacks(rout, /\[retry\]/);
		has(rout, /^↻ provider retry exhausted/mu, /502/, /Bad Gateway/);
		ok(rout.length < 1000 && rp.inspectionArtifacts().length === 1);
		has(await loadArt(rp), /<div>noise<\/div>/);

		const rec = createChatPanel();
		rec.applyEvent(retryEv("retrying"));
		rec.applyEvent(retryEv("recovered"));
		strictEqual(plain(rec.render(80)).trim(), "↻ provider retry recovered after 1 attempt");
	});

	test("presentProviderError, providerErrorEvidence, and formatRetryStatus preserve precision, safety, and bounds", async () => {
		const prose = "Invalid model. Select a configured target with /model and try again.";
		strictEqual(presentProviderError(prose), prose);
		has(presentProviderError('HTTP 400 {"message":"ID 9007199254740993 is invalid","status":400}'), /9007199254740993/);
		const host = presentProviderError("HTTP 401\u001b[2J\u001b]52;c;clipboard\u0007\rDenied\u202e\nCheck credentials");
		lacks(host, /[\p{Cc}\p{Cf}]/u);
		has(host, /401.*Denied.*Check credentials/);
		lacks(providerErrorEvidence("Authorization: Bearer sk-abcdefghijklmnopqrstuv"), /sk-abcdefghijklmnopqrstuv/);
		for (const phase of ["cancelled", "recovered"] as const) {
			const txt = stripVTControlCharacters(formatRetryStatus({ phase, attempt: 2, maxAttempts: 3 }));
			has(txt, new RegExp(`provider retry ${phase}`));
		}
		for (const raw of ["x".repeat(5_000_000), '{"message":"unterminated'.repeat(100_000), "line\n".repeat(100_000)]) {
			const out = presentProviderError(raw);
			ok(out.length < 700);
			has(out, /available diagnostic/);
		}
		const seqs = [
			`\u001b]0;OSC_PAYLOAD_${"x".repeat(9000)}\u0007`,
			`\u001b]0;OSC_PAYLOAD_${"x".repeat(9000)}\u001b\\`,
			`\u009d0;OSC_PAYLOAD_${"x".repeat(9000)}\u009c`,
			`\u001b[${"1;".repeat(5000)}m`,
			`\u009b${"1;".repeat(5000)}m`,
		];
		for (const seq of seqs) {
			const raw = `HTTP 503 ${seq}AFTER_CONTROL`;
			lacks(presentProviderError(raw), /OSC_PAYLOAD|xxx|1;|AFTER_CONTROL/);
			strictEqual(providerErrorEvidence(raw), "HTTP 503 AFTER_CONTROL");
			const p = createChatPanel();
			p.applyEvent(failure(raw));
			const ev = await loadArt(p);
			has(ev, /AFTER_CONTROL/);
			lacks(ev, /OSC_PAYLOAD|xxx|1;/);
		}
		for (const s of ["\u001b]0;HIDDEN", "\u001b[123;", "\u009d0;HIDDEN", "\u001b"])
			strictEqual(providerErrorEvidence(`HTTP 503 ${s}`), "HTTP 503 ");

		const g = createChatPanel();
		g.applyEvent(failure('{"error":{"code":429,"message":"Quota exceeded. Retry after reset.","id":9007199254740993}}'));
		has(plain(g.render(100)), /429[\s\S]*Quota exceeded/);
		lacks(presentProviderError('{"message":"Invalid request","debug":{"code":429},"id":9007199254740993}'), /HTTP 429/);

		const avail = `503: {"message":"Backend unavailable. ${"x".repeat(3950)}... [truncated 380161 chars]`;
		const sp = createChatPanel({ unboundedToolBodies: true });
		sp.applyEvent(failure(avail));
		has(plain(sp.render(120)), /\[truncated 380161 chars\]/);
		has(await loadArt(sp), /\[truncated 380161 chars\]/);
		has(presentProviderError(avail), /available diagnostic/);

		const unfin = `503: {"message":"Backend is unavailable. ${"payload ".repeat(2000)}"}`;
		const proj = presentProviderError(unfin);
		has(proj, /Backend is unavailable/, /available diagnostic/);
		lacks(proj, /\{"message|full diagnostic/);
		for (const phase of ["waiting", "retrying"] as const) {
			const p = createChatPanel();
			p.applyEvent(retryEv(phase, unfin, 1, 2));
			const row = plain(p.render(43)).trim();
			ok(row.split("\n").length <= 2);
			lacks(row, /\{"message|payload payload/);
			has(await loadArt(p), /Backend/);
		}
	});

	test("row budgets, persisted replay, short-height retries, and LiteLLM wrapper projection", async () => {
		const raw503 = `HTTP 503 ${"Gateway unavailable; check the endpoint. ".repeat(80)}`;
		const replayRaw = `HTTP 503 ${"gateway failure ".repeat(2000)}\u001b]0;HIDDEN_TITLE\u0007 EVIDENCE_TAIL api_key=fixture-secret-value`;
		const entry = customRetry({ phase: "exhausted", attempt: 1, maxAttempts: 1, errorMessage: replayRaw });
		for (const style of STYLES) {
			const budget = style === "detailed" ? 12 : 4;
			for (const ev of [failure(raw503), retryEv("exhausted", raw503, 2, 2)]) {
				const p = createChatPanel({ getOutputStyle: () => style, getTerminalRows: () => 40 });
				p.applyEvent(ev);
				const rows = rowsOf(p, 43);
				ok(rows.length <= budget, `${style}: ${rows.length} > ${budget}`);
				has(rows.join("\n"), /503/, /\/view/);
				const full = createChatPanel({ getOutputStyle: () => style, unboundedToolBodies: true });
				full.applyEvent(ev);
				ok(plain(full.render(43)).split("\n").length > budget);
			}
			for (const msg of [
				"HTTP 401 Invalid credentials. Update /settings.",
				`HTTP 503 Gateway unavailable. ${"Long detail. ".repeat(100)}`,
			]) {
				const st: RetryStatusPayload = { phase: "exhausted", attempt: 1, maxAttempts: 1, errorMessage: msg };
				const live = createChatPanel({ getTerminalRows: () => 12, getOutputStyle: () => style });
				live.applyEvent({ type: "retry_status", status: st });
				const rep = createChatPanel({ getTerminalRows: () => 12, getOutputStyle: () => style });
				rehydrateChatPanelFromTurns(rep, [customRetry(st, "short-retry")]);
				const out = plain(live.render(43));
				strictEqual(plain(rep.render(43)), out);
				ok(out.split("\n").filter((r) => r.trim()).length <= 2);
				has(out, /exhausted/, /\/view/, msg.includes("401") ? /401.*Invalid credentials/ : /503.*Gateway unavailable/);
			}
			const rp = createChatPanel({ getOutputStyle: () => style });
			rehydrateChatPanelFromTurns(rp, [entry]);
			const rrows = rowsOf(rp, 43);
			ok(rrows.length <= budget);
			has(rrows.join("\n"), /\/view/);
			const ev = await loadArt(rp);
			has(ev, /EVIDENCE_TAIL/);
			lacks(ev, /HIDDEN_TITLE|fixture-secret-value/);
		}
		for (const flag of ["panel", "rehydrate"] as const) {
			const p = createChatPanel({ unboundedToolBodies: flag === "panel" });
			rehydrateChatPanelFromTurns(p, [entry], { unboundedToolBodies: flag === "rehydrate" });
			const out = plain(p.render(120));
			has(out, /EVIDENCE_TAIL/);
			lacks(out, /HIDDEN_TITLE|fixture-secret-value/);
		}
		strictEqual((entry.data as RetryStatusPayload).errorMessage, replayRaw);

		const bodies = [
			'HTTP 503 {"error":{"message":"Backend unavailable"}}',
			"HTTP 503 <html><title>Backend unavailable</title></html>",
		];
		for (const body of bodies) {
			const raw = liteLLMRouteFailureMessage(body, "local-target", "chosen-route");
			const p = createChatPanel();
			p.applyEvent(failure(raw));
			const out = plain(p.render(120));
			has(out, /503/, /\/model/, /chosen-route/);
			has(out.replace(/\s+/g, " "), /did not substitute another model/);
			const rep = createChatPanel();
			const msg = { stopReason: "error", errorMessage: raw, content: [] };
			rehydrateChatPanelFromTurns(rep, [
				{
					kind: "message",
					role: "assistant",
					turnId: "rf",
					parentTurnId: null,
					timestamp: "2026-09-17T00:00:00Z",
					payload: msg,
				},
			]);
			for (const w of [43, 120]) {
				for (const cur of [p, rep]) {
					const rows = rowsOf(cur, w);
					ok(rows.length <= 4);
					has(rows.join("\n"), /\/model/);
				}
			}
		}
	});

	test("thrown exhausted provider retry emits one bounded outcome and persists its full diagnostic", async () => {
		const raw = `HTTP 503 ${"gateway unavailable ".repeat(2000)}EVIDENCE_TAIL`;
		const statuses: RetryStatusPayload[] = [];
		const notices: string[] = [];
		const panel = createChatPanel();
		let calls = 0;
		const retryCfg = {
			enabled: true,
			maxRetries: 1,
			baseDelayMs: 0,
			maxDelayMs: 0,
			streamStallMs: 0,
			firstTokenStallMs: 0,
		};
		const recovery = createTurnRecovery({
			state: createTurnState(),
			persistence: {
				appendRetryStatus: (s: RetryStatusPayload) => statuses.push(s),
				wasPersisted: () => false,
			} as unknown as TurnPersistence,
			context: {} as TurnContext,
			retrySettings: () => retryCfg,
			markPersistedUserEcho: async () => undefined,
			emitRetryStatus: (status) => panel.applyEvent({ type: "retry_status", status }),
			emitFailureMessage: () => assert.fail("No synthetic assistant message should be introduced"),
			emitNotice: (m) => notices.push(m),
		});
		const runtime = {
			runtimeId: "native",
			agent: {
				state: { messages: [] },
				continue: async () => {
					calls++;
					throw new Error(raw);
				},
			},
		} as unknown as AgentRuntime;
		const handled = await recovery.runTransientRetryChain(runtime, "hello", { stopReason: "error", errorMessage: "503" });
		deepStrictEqual(
			[handled, calls, notices, statuses.map((s) => s.phase), statuses.at(-1)?.errorMessage],
			[true, 1, [], ["scheduled", "exhausted"], raw],
		);
		const rows = rowsOf(panel, 43);
		ok(rows.length <= 4);
		has(rows.join("\n"), /exhausted/);
		has(await loadArt(panel), /EVIDENCE_TAIL/);
	});
});

describe("provider oauth apikey env", () => {
	test("OAuth ignores apiKeyEnvVar while api-key targets keep it and isolate desktop stored env copies", async () => {
		const mk = (id: string, runtime: string, auth: RuntimeAuthMetadata["auth"], envVar?: string) =>
			resolveAuthConnection(
				{
					id,
					runtime,
					url: `https://${id}.example`,
					...(envVar ? { auth: { apiKeyEnvVar: envVar } } : {}),
				} as unknown as ConnectionDescriptor,
				{ id: runtime, tier: "cloud", auth },
			);
		const oauth = mk("codex", "openai-codex", "oauth", "CODEX_KEY");
		deepStrictEqual(
			[oauth.connectionEnvVar, oauth.explicitEnvVar, oauth.providerId],
			[undefined, undefined, "openai-codex"],
		);
		const apiKey = mk("o", "openai", "api-key", "MY_KEY");
		deepStrictEqual([apiKey.connectionEnvVar, apiKey.explicitEnvVar], ["MY_KEY", "MY_KEY"]);
		const conn = (id: string, envVar?: string) => mk(id, "openai-compat", "api-key", envVar);
		await withEnv(["A_KEY", "B_KEY"], async () => {
			const auth = new AuthStorage(new InMemoryAuthStorageBackend());
			auth.setApiKey("openai-compat", "sk-login");
			auth.storeEnvKeyCopy(conn("a", "A_KEY"), "sk-a");
			auth.storeEnvKeyCopy(conn("b", "B_KEY"), "sk-b");
			delete process.env.A_KEY;
			delete process.env.B_KEY;
			strictEqual((await auth.resolveForConnection(conn("a", "A_KEY"))).apiKey, "sk-a");
			strictEqual((await auth.resolveForConnection(conn("b", "B_KEY"))).apiKey, "sk-b");
			strictEqual((await auth.resolveForConnection(conn("c"))).apiKey, "sk-login");
			strictEqual(auth.statusForConnection(conn("a", "A_KEY")).detail, "A_KEY is not set; using its stored copy");
			process.env.A_KEY = "sk-a-rotated";
			strictEqual((await auth.resolveForConnection(conn("a", "A_KEY"))).apiKey, "sk-a-rotated");
		});
	});
});

describe("auth oauth refresh", () => {
	const realFetch = globalThis.fetch;
	const tokenResponse = (access: string, refresh = "refresh-new", expiresIn = 3600) =>
		jsonResponse({ access_token: access, refresh_token: refresh, expires_in: expiresIn });

	let root: string;
	let path: string;
	let calls: Array<{ url: string; body: string }>;
	const open = () => new AuthStorage(new FileAuthStorageBackend(path));
	const mockFetch = (fn: (url: string, init?: RequestInit) => Promise<Response>) => {
		globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
			calls.push({ url: String(url), body: String(init?.body) });
			return fn(String(url), init);
		}) as typeof fetch;
	};
	const seed = (
		expiresInMs: number,
		provider = "anthropic-max",
		access = "old-access",
		withMistral = provider === "anthropic-max",
	) => {
		const lines = [
			"version: 2",
			"entries:",
			`  ${provider}:`,
			"    type: oauth",
			`    access: ${access}`,
			"    refresh: refresh-old",
			`    expires: ${Date.now() + expiresInMs}`,
			"    updatedAt: 2026-01-01T00:00:00.000Z",
			...(withMistral ? ["  mistral:", "    type: api_key", '    key: "sk-keep"'] : []),
			"",
		];
		writeFileSync(path, lines.join("\n"), "utf8");
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pancode-oauth-refresh-"));
		path = join(root, "credentials.yaml");
		calls = [];
	});
	afterEach(() => {
		globalThis.fetch = realFetch;
		rmSync(root, { recursive: true, force: true });
	});

	it("handles expired, fresh, skew-window, server-rejected (#427), and Anthropic OAuth refreshes", async () => {
		seed(-1000);
		mockFetch(async () => tokenResponse("access-new"));
		const storage = open();
		strictEqual((await storage.resolveApiKey("anthropic-max")).apiKey, "access-new");
		strictEqual(calls.length, 1);
		ok(calls[0]?.body.includes('"grant_type":"refresh_token"'));
		const text = readFileSync(path, "utf8");
		ok(text.includes("access-new") && text.includes("refresh-new") && text.includes("sk-keep"), text);
		strictEqual(storage.damageReason(), null);
		const reopened = open().get("anthropic-max");
		strictEqual(reopened?.type, "oauth");
		ok(typeof reopened?.updatedAt === "string" && reopened.updatedAt !== "2026-01-01T00:00:00.000Z");

		seed(60 * 60_000);
		globalThis.fetch = (async () => {
			throw new Error("network must not be touched");
		}) as typeof fetch;
		strictEqual((await open().resolveApiKey("anthropic-max")).apiKey, "old-access");

		calls = [];
		mockFetch(async () => tokenResponse(`access-${calls.length}`));
		seed(2 * 60_000);
		strictEqual((await open().resolveApiKey("anthropic-max")).apiKey, "access-1");
		strictEqual(calls.length, 1);

		seed(60 * 60_000, "openai-codex", "codex-old");
		const codexAccess = `h.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-427" } })).toString("base64")}.s`;
		mockFetch(async () => jsonResponse({ access_token: codexAccess, refresh_token: "refresh-new", expires_in: 3600 }));
		const codexStore = open();
		const auth = {
			resolveForConnection: (c, r, o) =>
				codexStore.resolveForConnection(resolveAuthConnection(c, r), { includeFallback: false, ...o }),
		} as Pick<ProvidersContract["auth"], "resolveForConnection"> as ProvidersContract["auth"];
		const sideAuth = await resolveSideCallAuth(
			auth,
			{ id: "codex", runtime: "openai-codex" } as ConnectionDescriptor,
			{ id: "openai-codex", auth: "oauth" } as RuntimeDescriptor,
			"unused",
		);
		strictEqual(sideAuth.apiKey, "codex-old");
		strictEqual(calls.length, 1);
		const sent: string[] = [];
		strictEqual(
			await withOAuthRefresh(sideAuth, async ({ apiKey }) => {
				sent.push(String(apiKey));
				if (apiKey !== "codex-old") return "ok";
				const error = new Error("provider request failed");
				rememberOAuthCallFailure(error, { invoked: true, stage: "provider", httpStatus: 401, errorClass: "http" });
				throw error;
			}),
			"ok",
		);
		deepStrictEqual(sent, ["codex-old", codexAccess]);
		strictEqual(calls.length, 2);
		ok(calls[1]?.url.includes("auth.openai.com/oauth/token"), calls[1]?.url);
		ok(readFileSync(path, "utf8").includes(codexAccess));

		calls = [];
		seed(-1000, "anthropic-max", "sk-ant-oat01-old");
		mockFetch(async () =>
			jsonResponse({ access_token: "sk-ant-oat01-new", refresh_token: "refresh-new", expires_in: 3600 }),
		);
		strictEqual((await open().resolveApiKey("anthropic-max")).apiKey, "sk-ant-oat01-new");
		strictEqual(calls.length, 1);
		ok(calls[0]?.url.includes("oauth/token"), calls[0]?.url);
	});

	it("retries a worker round once on an auth rejection and otherwise keeps the round's own ending (#427)", async () => {
		type Message = Parameters<ReturnType<typeof createAssistantMessageEventStream>["end"]>[0] & object;
		const base = {
			role: "assistant",
			content: [],
			api: "openai-codex-responses",
			provider: "openai-codex",
			model: "m",
			timestamp: 1,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		const stream = (text: string | null, errorMessage?: string) => {
			const s = createAssistantMessageEventStream();
			const message = {
				...base,
				...(errorMessage === undefined ? { stopReason: "stop" } : { stopReason: "error", errorMessage }),
				content: text === null ? [] : [{ type: "text", text }],
			} as Message;
			queueMicrotask(() => {
				s.push({ type: "start", partial: message });
				if (text !== null) s.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
				s.push(
					errorMessage === undefined
						? { type: "done", reason: "stop", message }
						: { type: "error", reason: "error", error: message },
				);
				s.end(message);
			});
			return s;
		};
		const rejected = "Your authentication token has expired. Please try refreshing it.";
		const run = async (source: ReturnType<typeof stream>, recover: () => Promise<ReturnType<typeof stream> | null>) => {
			let recovers = 0;
			const out = retryOnce(
				source,
				(event, forwarded) =>
					!forwarded &&
					event.type === "error" &&
					event.reason === "error" &&
					isProviderAuthRejection(event.error.errorMessage)
						? true
						: null,
				() => {
					recovers++;
					return recover();
				},
				{
					failed: (cause, phase, event) =>
						phase === "again" && event?.type === "error"
							? {
									...event.error,
									stopReason: "error",
									errorMessage: cause instanceof Error ? cause.message : String(cause),
								}
							: undefined,
				},
			);
			const events: string[] = [];
			for await (const event of out) events.push(event.type);
			const result = await out.result();
			return {
				recovers,
				events,
				stopReason: result.stopReason,
				errorMessage: result.errorMessage,
				text: result.content[0]?.type === "text" ? result.content[0].text : null,
			};
		};
		const recovered = await run(stream(null, rejected), async () => stream("retried"));
		const frames: WorkerTelemetryFrame[] = [];
		const telemetry = createWorkerCallTelemetry(
			{ sessionId: null, runId: "auth-retry", agent: { role: "worker", id: "auth-retry" } },
			{
				connectionId: "fixture",
				runtimeId: "fixture",
				api: base.api,
				requestedModel: base.model,
				reportedModel: { kind: "unknown", reason: "not-observed" },
			},
			"none",
			(frame) => frames.push(frame),
		);
		strictEqual(frames[0]?.record.k, "process.started");
		try {
			const req = { roundKind: "normal", toolChoice: "auto" } as const;
			telemetry.begin(req);
			const observe = (src: ReturnType<typeof stream>) => {
				telemetry.attempt(req);
				return telemetry.observe(src, () => classifyCallFailure(rejected, { invoked: true, httpStatus: 401 }));
			};
			deepStrictEqual(await run(observe(stream(null, rejected)), async () => observe(stream("retried"))), recovered);
			telemetry.close({ stopReason: "error", callInvoked: false });
			const attempts = frames.flatMap(({ record }) => (record.k === "call.settled" ? [record.data] : []));
			strictEqual(attempts.length, 2);
			strictEqual(attempts[0]?.callId, attempts[1]?.callId);
			deepStrictEqual(
				attempts.map((a) => a.attempt),
				[0, 1],
			);
			deepStrictEqual(
				attempts.map((a) => a.stop.reason),
				["error", "stop"],
			);
			ok(attempts.every((a) => a.stages.send !== undefined));
			deepStrictEqual(
				attempts.map((a) => a.stages.firstToken !== undefined),
				[false, true],
			);
		} finally {
			telemetry.close({ stopReason: "error", callInvoked: false });
		}
		const remedy =
			"OAuth credential for target 'codex' could not be refreshed. Run pancode auth login openai-codex again.";
		const cases: Array<
			[ReturnType<typeof stream>, () => Promise<ReturnType<typeof stream> | null>, Awaited<ReturnType<typeof run>>]
		> = [
			[
				stream(null, rejected),
				async () => stream("retried"),
				{
					recovers: 1,
					events: ["start", "text_delta", "done"],
					stopReason: "stop",
					errorMessage: undefined,
					text: "retried",
				},
			],
			[
				stream(null, rejected),
				async () => null,
				{ recovers: 1, events: ["start", "error"], stopReason: "error", errorMessage: rejected, text: null },
			],
			[
				stream(null, rejected),
				async () => {
					throw new Error(remedy);
				},
				{ recovers: 1, events: ["start", "error"], stopReason: "error", errorMessage: remedy, text: null },
			],
			[
				stream(null, "503 Service Unavailable"),
				async () => stream("never"),
				{
					recovers: 0,
					events: ["start", "error"],
					stopReason: "error",
					errorMessage: "503 Service Unavailable",
					text: null,
				},
			],
			[
				stream("partial", rejected),
				async () => stream("never"),
				{
					recovers: 0,
					events: ["start", "text_delta", "error"],
					stopReason: "error",
					errorMessage: rejected,
					text: "partial",
				},
			],
		];
		for (const [src, rec, expected] of cases) deepStrictEqual(await run(src, rec), expected);
	});

	it("deduplicates racing refreshes, records auth.refreshed telemetry, and supports OAuth login", async () => {
		seed(-1000);
		mockFetch(async () => {
			await new Promise((r) => setTimeout(r, 30));
			return tokenResponse("access-recorded");
		});
		const records: PendingTelemetry[] = [];
		const release = registerTelemetrySink("auth-events", { enqueue: (r) => Boolean(records.push(r)) });
		let a: { apiKey?: string };
		let b: { apiKey?: string };
		try {
			[a, b] = await withTelemetryContext({ sessionId: "auth-events", agent: { role: "main", id: "auth-events" } }, () =>
				Promise.all([open().resolveApiKey("anthropic-max"), open().resolveApiKey("anthropic-max")]),
			);
		} finally {
			release();
		}
		strictEqual(a.apiKey, "access-recorded");
		strictEqual(b.apiKey, "access-recorded");
		strictEqual(calls.length, 1);
		const events = records.filter((r) => r.kind === "auth.refreshed");
		strictEqual(events.length, 2);
		for (const ev of events) ok(validPayload("auth.refreshed", ev.data), JSON.stringify(ev.data));
		const byOutcome = Object.fromEntries(events.map((e) => [(e.data as { outcome: string }).outcome, e.data]));
		deepStrictEqual(Object.keys(byOutcome).sort(), ["adopted", "refreshed"]);
		const refreshed = byOutcome.refreshed as { attempted: boolean; writerPid: number | null; updatedAtBefore?: string };
		strictEqual(refreshed.attempted, true);
		strictEqual(refreshed.writerPid, process.pid);
		strictEqual(refreshed.updatedAtBefore, "2026-01-01T00:00:00.000Z");
		strictEqual((byOutcome.adopted as { attempted: boolean }).attempted, false);
		ok(!JSON.stringify(events).includes("access-recorded") && !JSON.stringify(events).includes("refresh-"));

		seed(-1000);
		const processRecords: PendingTelemetry[] = [];
		const releaseProc = registerProcessTelemetrySink(
			{ sessionId: null, processId: "prc_auth-events", agent: { role: "main", id: "prc_auth-events" } },
			{ enqueue: (r) => Boolean(processRecords.push(r)) },
		);
		try {
			strictEqual((await open().resolveApiKey("anthropic-max")).apiKey, "access-recorded");
		} finally {
			releaseProc();
		}
		deepStrictEqual(
			processRecords.map((r) => r.kind),
			["auth.refreshed"],
		);

		calls = [];
		mockFetch(async () => tokenResponse("access-login"));
		const loginEvents: string[] = [];
		const storage = open();
		await storage.login("anthropic-max", {
			onAuth: ({ url }) => loginEvents.push(`auth:${new URL(url).hostname}`),
			onDeviceCode: () => loginEvents.push("device"),
			onPrompt: async () => {
				loginEvents.push("prompt");
				return "x";
			},
			onSelect: async () => {
				loginEvents.push("select");
				return "copy_code";
			},
			onManualCodeInput: async () => "abc123",
			onProgress: (m) => loginEvents.push(`progress:${m.slice(0, 10)}`),
		});
		deepStrictEqual(loginEvents, ["select", "auth:claude.ai", "progress:Exchanging"]);
		ok(calls[0]?.body.includes('"code":"abc123"'));
		strictEqual(storage.get("anthropic-max")?.type, "oauth");
		const loggedIn = open().get("anthropic-max");
		ok(loggedIn?.type === "oauth" && loggedIn.access === "access-login");
		strictEqual(storage.damageReason(), null);
		deepStrictEqual(
			storage.getOAuthProviders().map((p) => p.id),
			["anthropic-max", "openai-codex"],
		);
	});

	it("preserves credentials on rejection, network error, and write failure, and propagates abort", async () => {
		seed(-1000);
		const before = readFileSync(path, "utf8");
		mockFetch(async () => new Response("invalid_grant", { status: 400 }));
		const rejectedStore = open();
		const rejected = await rejectedStore.resolveApiKey("anthropic-max");
		deepStrictEqual(
			[rejected.apiKey, rejected.available, rejected.source, rejectedStore.status("anthropic-max").available],
			[undefined, false, "stored-oauth", false],
		);
		strictEqual(readFileSync(path, "utf8"), before);

		seed(-1000, "openai-codex");
		const beforeCodex = readFileSync(path, "utf8");
		mockFetch(async () => {
			const cause = Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
			const response = new Response("", { status: 200 });
			Object.defineProperty(response, "json", {
				value: async () => {
					throw new TypeError("fetch failed", { cause });
				},
			});
			return response;
		});
		const net = await open().resolveApiKey("openai-codex");
		strictEqual(net.available, false);
		ok(/network error/.test(net.detail ?? "") && !/again\./.test(net.detail ?? ""), String(net.detail));
		strictEqual(readFileSync(path, "utf8"), beforeCodex);
		writeFileSync(path, before, "utf8");

		mockFetch(async () => tokenResponse("access-unwritable"));
		const backend = new FileAuthStorageBackend(path);
		const unwritable = new AuthStorage({
			read: () => backend.read(),
			withLock: (fn) => backend.withLock(fn),
			withLockAsync: (fn, options) =>
				backend.withLockAsync(async (cur) => {
					const out = await fn(cur);
					if (out.next !== undefined) throw new Error("ENOSPC: no space left on device");
					return out;
				}, options),
		});
		strictEqual((await unwritable.resolveApiKey("anthropic-max")).apiKey, undefined);
		strictEqual(readFileSync(path, "utf8"), before);
		const kept = unwritable.get("anthropic-max");
		ok(kept?.type === "oauth" && kept.access === "old-access");

		const controller = new AbortController();
		globalThis.fetch = ((_u: unknown, init?: RequestInit) =>
			new Promise((_res, rej) => {
				init?.signal?.addEventListener("abort", () => rej(init.signal?.reason));
				controller.abort(new Error("operator cancelled"));
			})) as typeof fetch;
		await rejects(open().resolveApiKey("anthropic-max", { signal: controller.signal }), /operator cancelled/);
	});
});

describe("provider transport", () => {
	const temporaryDirectories: string[] = [];
	afterEach(() => {
		for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
	});

	const sseResponse = (chunks: ReadonlyArray<Record<string, unknown>>, headers?: Record<string, string>, done = true) =>
		new Response(
			[...chunks.map((c) => `data: ${JSON.stringify(c)}`), ...(done ? ["data: [DONE]"] : []), ""].join("\n\n"),
			{
				status: 200,
				headers: { "content-type": "text/event-stream", ...Object.fromEntries(new Headers(headers)) },
			},
		);
	const completionResponse = (text: string, headers?: Record<string, string>) =>
		sseResponse(
			[
				{ model: "wire-model", choices: [{ index: 0, delta: { content: text } }] },
				{
					model: "wire-model",
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				},
			],
			headers,
		);
	const helloContext = { messages: [{ role: "user", content: "hello", timestamp: 0 }] } as unknown as Context;
	const gatewayModel = (extra?: Record<string, unknown>) =>
		litellmRuntime.synthesizeModel(
			{ id: "gateway", runtime: "litellm", url: "http://gateway.example:4000", ...extra } as ConnectionDescriptor,
			"node-b/qwen3.8-27b",
			null,
		) as Model<"openai-completions">;
	const inertOverlayHandle = (onHide?: () => void): OverlayHandle => ({
		hide: () => onHide?.(),
		setHidden: () => undefined,
		isHidden: () => false,
		focus: () => undefined,
		unfocus: () => undefined,
		isFocused: () => true,
		getBounds: () => undefined,
	});
	// biome-ignore lint/suspicious/noControlCharactersInRegex: strips the picker's ANSI styling
	const ANSI_PATTERN = /\u001b\[[0-9;]*m/gu;

	async function startGeminiStub() {
		const requests: Array<{ path: string; key: string | undefined }> = [];
		const server = createServer((req, res) => {
			const key = req.headers["x-goog-api-key"];
			requests.push({ path: req.url ?? "", key: typeof key === "string" ? key : undefined });
			if (key !== "gem-test-key") {
				res.writeHead(403, "Forbidden").end();
				return;
			}
			const second = new URL(req.url ?? "/", "http://stub").searchParams.get("pageToken") === "page-2";
			const body = second
				? {
						models: [
							{
								name: "models/gemini-b",
								displayName: "Gemini B",
								supportedGenerationMethods: ["generateContent", "countTokens"],
							},
						],
					}
				: {
						models: [
							{ name: "models/gemini-a", supportedGenerationMethods: ["generateContent"] },
							{ name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
						],
						nextPageToken: "page-2",
					};
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;
		return {
			url: `http://127.0.0.1:${port}`,
			requests,
			close: () => new Promise<void>((resolve) => server.close(() => resolve())),
		};
	}

	async function captureStream(stream: NodeJS.WriteStream, run: () => Promise<number>) {
		const written: string[] = [];
		const original = stream.write.bind(stream);
		stream.write = ((chunk: string | Uint8Array) => {
			written.push(String(chunk));
			return true;
		}) as typeof stream.write;
		try {
			return { code: await run(), output: written.join("") };
		} finally {
			stream.write = original;
		}
	}

	it("applies model-picker selection on Enter and renders catalog fallback sourceNote in detailed tier", () => {
		const pickerRow = (): ModelRow => {
			const capabilities = { ...EMPTY_CAPABILITIES, chat: true, tools: true };
			return {
				value: "next-target/next-model",
				connection: "next-target",
				model: "next-model",
				runtime: "Contract",
				mark: null,
				rank: 0,
				short: true,
				connectionActive: false,
				price: "",
				funding: "no charge",
				dataClass: { class: "yours", source: "runtime" },
				contextWindow: 32768,
				caps: { tools: true, images: false, reasoning: false },
				thinkingLevels: [],
				selectable: true,
				runtimeName: "Contract runtime",
				bucket: "Yours",
				source: "configured",
				authText: "ready",
				available: true,
				reason: "",
				healthStatus: "healthy",
				healthText: "healthy",
				capabilities,
				capabilityDecisions: {
					chat: true,
					tools: true,
					reasoning: false,
					vision: false,
					streaming: true,
					contextWindow: 32768,
					maxTokens: 8192,
				},
				thinking: "off",
				thinkingNote: null,
				streaming: true,
				diagnostics: [],
				scoped: false,
			};
		};
		const settings = structuredClone(DEFAULT_SETTINGS) as PancodeSettings;
		settings.routes.main = "old-target/old-model";
		const transitions: { state: OverlayState; handle: OverlayHandle | null } = { state: "closed", handle: null };
		const captured: { modelView?: ModelOverlayView; scopeDeps?: OpenModelScopeOverlayDeps } = {};
		const selectors = createOverlayModelSelectors({
			tui: { requestRender: () => undefined } as TUI,
			transitions,
			providers: { list: () => [], catalogRevision: () => 0 } as unknown as ProvidersContract,
			bus: {} as TelemetryHub,
			refreshFooter: () => undefined,
			notify: () => undefined,
			closeOverlay: () => {
				if (transitions.state === "closed") return;
				const handle = transitions.handle;
				transitions.state = "closed";
				transitions.handle = null;
				handle?.hide();
			},
			getSettings: () => settings,
			onSelectModel: (ref, scope) => {
				strictEqual(scope, "session");
				settings.routes.main = `${ref.connection}/${ref.model}`;
			},
			openModelOverlay: (_tui, deps) => {
				captured.modelView = new ModelOverlayView(
					[pickerRow()],
					{ totalModels: 1, connections: 1, yoursModels: 1, hostedModels: 0, activeRef: "old-target/old-model" },
					deps.onSelect,
					deps.onToggleFavorite,
					deps.onClose,
				);
				return inertOverlayHandle(() => captured.modelView?.dispose());
			},
			openModelScopeOverlay: (_tui, deps) => {
				captured.scopeDeps = deps;
				return inertOverlayHandle();
			},
		});
		selectors.openModelOverlayState();
		strictEqual(transitions.state, "model");
		captured.modelView?.handleInput("\r");
		deepStrictEqual(
			[transitions.state, captured.scopeDeps, settings.routes.main],
			["closed", undefined, "next-target/next-model"],
		);

		const view = new ModelOverlayView(
			[{ ...pickerRow(), source: "catalog", sourceNote: "provider catalog, not verified live: HTTP 503" }],
			{ totalModels: 1, connections: 1, yoursModels: 0, hostedModels: 1, activeRef: "" },
			() => undefined,
			undefined,
			() => undefined,
		);
		const tier = presentationTier();
		setPresentationTier("detailed");
		try {
			const text = view.render(240).join("\n").replace(ANSI_PATTERN, "");
			ok(text.includes(" · provider catalog, not verified live: HTTP 503"), text);
		} finally {
			setPresentationTier(tier);
			view.dispose();
		}
	});

	it("registers canonical built-ins once, declares Claude CLI loop metadata, and projects engine model quirks", () => {
		const registry = createRuntimeRegistry();
		registerBuiltinRuntimes(registry);
		ok(registry.get("lmstudio") !== null && registry.get("ollama") !== null);
		strictEqual(registry.list().filter((r) => r.id === "lmstudio").length, 1);
		strictEqual(registry.get("not-installed"), null);
		deepStrictEqual(
			[
				claudeCodeRuntime.kind,
				claudeCodeRuntime.auth,
				isOrchestratorEligibleRuntime(claudeCodeRuntime),
				claudeCodeRuntime.externalAgentLoop,
			],
			[
				"subprocess",
				"claude-cli",
				false,
				{
					tools: "externally-governed-unobserved",
					network: "externally-governed-unobserved",
					budget: "external-one-shot",
					generatingRetry: "allowed",
				},
			],
		);
		const groups = new Map(listProviderSupportEntries(registry.list()).map((e) => [e.runtimeId, e.group]));
		deepStrictEqual([groups.get("claude-code"), groups.get("pi-cli")], ["subscription", "external-worker"]);
		deepStrictEqual(
			extractLocalModelQuirks({
				kvCache: { kQuant: "q8_0", vQuant: "q4_0" },
				sampling: { thinking: { temperature: 0.6, maxTokens: 32_768 }, instruct: { topP: 0.9, maxTokens: 4_096 } },
				thinking: { mechanism: "on-off" },
			}),
			{ sampling: { thinking: { temperature: 0.6 }, instruct: { topP: 0.9 } }, thinking: { mechanism: "on-off" } },
		);
	});

	it("handles OpenAI-compatible streaming, EOF errors, model/cache/timing observations, and settlement", async () => {
		const model = synthesizeOpenAICompatModel({
			connection: {
				id: "local",
				runtime: "openai-compat",
				url: "http://localhost:1234/v1/",
				auth: { headers: { "X-Contract": "provider-wire" } },
			},
			wireModelId: "wire-model",
			kb: null,
			defaultCapabilities: { ...EMPTY_CAPABILITIES, chat: true },
			provider: "openai-compat",
		}) as Model<"openai-completions">;
		strictEqual(model.baseUrl, "http://localhost:1234/v1");
		let requestUrl = "";
		let payload: Record<string, unknown> | undefined;
		const events: AssistantMessageEvent[] = [];
		for await (const event of openAICompletionsApiProvider.streamSimple(model, helloContext, {
			apiKey: "test-key",
			onPayload: (v) => {
				payload = v as Record<string, unknown>;
				return undefined;
			},
			fetch: async (input) => {
				requestUrl = String(input);
				return completionResponse("wire-ok");
			},
		}))
			events.push(event);
		strictEqual(requestUrl, "http://localhost:1234/v1/chat/completions");
		strictEqual(payload?.model, "wire-model");
		ok(Array.isArray(payload?.messages));
		const doneEv = events.find((e) => e.type === "done");
		ok(doneEv?.type === "done");
		deepStrictEqual(doneEv.message.content, [{ type: "text", text: "wire-ok" }]);

		const eofResult = await openAICompletionsApiProvider
			.streamSimple(
				litellmRuntime.synthesizeModel(
					{ id: "gateway", runtime: "litellm", url: "http://gateway.invalid:4000" },
					"wire-model",
					null,
				) as Model<"openai-completions">,
				helloContext,
				{
					apiKey: "test-key",
					fetch: async () =>
						sseResponse(
							[{ model: "wire-model", choices: [{ index: 0, delta: { content: "partial answer" } }] }],
							undefined,
							false,
						),
				},
			)
			.result();
		strictEqual(eofResult.stopReason, "error");
		ok(eofResult.errorMessage?.includes("response is incomplete"), eofResult.errorMessage);
		deepStrictEqual(eofResult.content, [{ type: "text", text: "partial answer" }]);

		const llamaModel = synthesizeOpenAICompatModel({
			connection: { id: "local", runtime: "llamacpp", url: "http://llama.invalid:8080", lifecycle: "user-managed" },
			wireModelId: "wire-model",
			kb: null,
			defaultCapabilities: { ...EMPTY_CAPABILITIES, chat: true },
			provider: "llamacpp",
		}) as Model<"openai-completions">;
		const runChunks = async (chunks: ReadonlyArray<Record<string, unknown>>, target = llamaModel) => {
			const res = await openAICompletionsApiProvider
				.streamSimple(target, helloContext, { apiKey: "test-key", fetch: async () => sseResponse(chunks) })
				.result();
			strictEqual(res.stopReason, "stop", res.errorMessage);
			return res;
		};
		const reportedChunks = [
			{ model: "served-model", choices: [{ index: 0, delta: { content: "ok" } }] },
			{
				model: "served-model",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: {
					prompt_tokens: 100,
					completion_tokens: 5,
					total_tokens: 105,
					prompt_tokens_details: { cached_tokens: 80 },
				},
				timings: { prompt_n: 20, prompt_ms: 40, predicted_n: 5, predicted_ms: 100, cache_n: 80 },
			},
		];
		const reported = await runChunks(reportedChunks);
		deepStrictEqual(reported.responseModelIdObservation, { state: "reported", reportedModelId: "served-model" });
		deepStrictEqual([reported.usage.cacheReadField, reported.usage.cacheWriteField], ["sent", "not-applicable"]);
		deepStrictEqual(reported.backendTimings, {
			promptTokens: 100,
			cachedTokens: 80,
			predictedTokens: 5,
			promptMs: 40,
			predictedMs: 100,
			source: "llamacpp-timings",
		});

		const silent = await runChunks([
			{ choices: [{ index: 0, delta: { content: "ok" } }] },
			{
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			},
		]);
		deepStrictEqual(silent.responseModelIdObservation, { state: "not-reported" });
		deepStrictEqual(
			[silent.usage.cacheReadField, silent.usage.cacheWriteField, silent.backendTimings],
			["omitted", "omitted", undefined],
		);

		const deepseek = await runChunks([
			{
				choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
				usage: { prompt_tokens: 10000, completion_tokens: 1, total_tokens: 10001, prompt_cache_hit_tokens: 8192 },
			},
		]);
		deepStrictEqual([deepseek.usage.cacheRead, deepseek.usage.cacheReadField], [8192, "sent"]);

		const localSettled = callSettlementFromMessage(reported, "none");
		deepStrictEqual(
			[
				localSettled.usage?.input,
				localSettled.usage?.cacheRead,
				localSettled.usage?.cacheWrite,
				localSettled.cache.verdict,
			],
			[
				{ kind: "measured", value: 20, source: "provider" },
				{ kind: "measured", value: 80, source: "provider" },
				{ kind: "measured", value: 0, source: "provider" },
				"hot",
			],
		);
		const gatewayOmitted = await runChunks(
			reportedChunks,
			litellmRuntime.synthesizeModel(
				{ id: "gateway", runtime: "litellm", url: "http://gateway.example:4000" },
				"node-a/qwen4-35b-a3b",
				null,
			) as Model<"openai-completions">,
		);
		strictEqual(gatewayOmitted.usage.cacheWriteField, "omitted");
		const gatewaySettled = callSettlementFromMessage(gatewayOmitted, "none");
		deepStrictEqual(
			[
				gatewaySettled.usage?.input,
				gatewaySettled.usage?.cacheRead,
				gatewaySettled.usage?.cacheWrite,
				gatewaySettled.usage?.total,
				gatewaySettled.cache.verdict,
			],
			[
				{ kind: "unknown", reason: "provider-omitted" },
				{ kind: "measured", value: 80, source: "provider" },
				{ kind: "unknown", reason: "provider-omitted" },
				{ kind: "measured", value: 105, source: "provider" },
				"unknown",
			],
		);
	});

	it("applies LiteLLM controls, route metadata, error restoration, and capability aggregation", async () => {
		let requestHeaders = new Headers();
		const events: AssistantMessageEvent[] = [];
		for await (const event of openAICompletionsApiProvider.streamSimple(
			gatewayModel({
				litellm: { request: { tags: ["lab"], timeoutSeconds: 90, streamTimeoutSeconds: 180, numRetries: 1 } },
			}),
			helloContext,
			{
				apiKey: "test-key",
				sessionId: "session-stable-1234",
				fetch: async (_input, init) => {
					requestHeaders = new Headers(init?.headers);
					return completionResponse("gateway-ok", {
						"x-litellm-call-id": "call-1",
						"x-litellm-model-group": "node-b/qwen3.8-27b",
						"x-litellm-model-name": "openai/qwen3.8-27b",
						"x-litellm-model-api-base": "http://user:secret@node-b.example:1234/v1?token=secret",
						"x-litellm-model-id": "deployment-1",
						"x-litellm-attempted-fallbacks": "0",
						"x-litellm-attempted-retries": "0",
						"x-litellm-overhead-duration-ms": "1.4",
					});
				},
			},
		))
			events.push(event);
		deepStrictEqual(
			[
				"x-litellm-tags",
				"x-litellm-session-id",
				"x-litellm-timeout",
				"x-litellm-stream-timeout",
				"x-litellm-num-retries",
			].map((h) => requestHeaders.get(h)),
			["pancode,lab", "session-stable-1234", "90", "180", "1"],
		);
		const done = events.find((e) => e.type === "done");
		ok(done?.type === "done");
		deepStrictEqual(done.message.gatewayRouting, {
			gateway: "litellm",
			callId: "call-1",
			modelGroup: "node-b/qwen3.8-27b",
			modelName: "openai/qwen3.8-27b",
			apiBaseHost: "node-b.example:1234",
			deploymentId: "deployment-1",
			attemptedFallbacks: 0,
			attemptedRetries: 0,
			overheadMs: 1.4,
		});

		const stream503 = async (message: string) => {
			let requests = 0;
			let failure = "";
			try {
				for await (const ev of openAICompletionsApiProvider.streamSimple(gatewayModel(), helloContext, {
					apiKey: "test-key",
					fetch: async () => {
						requests++;
						return jsonResponse({ error: { message, type: "server_error" } }, 503);
					},
				}))
					if (ev.type === "error") failure = ev.error.errorMessage ?? "";
			} catch (err) {
				failure = err instanceof Error ? err.message : String(err);
			}
			return { requests, failure };
		};
		const routeFail = await stream503("unavailable");
		strictEqual(routeFail.requests, 1);
		for (const needle of ["unavailable", "node-b/qwen3.8-27b", "connection 'gateway'", "/model", "did not substitute"])
			ok(routeFail.failure.includes(needle), routeFail.failure);

		const detail = `${"x".repeat(20_000)}TAIL-EVIDENCE`;
		const restored = await stream503(detail);
		ok(
			restored.failure.includes("TAIL-EVIDENCE") && !restored.failure.includes("[truncated"),
			restored.failure.slice(-300),
		);
		ok(presentProviderError(restored.failure).includes("select a different route with /model"));
		const capped = `503: ${"y".repeat(4000)}... [truncated 9 chars]`;
		strictEqual(restoreTruncatedErrorBody(capped, JSON.stringify({ error: { message: detail } })), capped);

		strictEqual(litellmRuntime.defaultCapabilities.structuredOutputs, "none");
		strictEqual(capabilitiesFromLiteLLMModelInfo({ max_tokens: 1_048_576 }).contextWindow, undefined);
		strictEqual(
			capabilitiesFromLiteLLMModelInfo({ max_tokens: 1_048_576, max_input_tokens: 880_128 }).contextWindow,
			880_128,
		);
		strictEqual(
			capabilitiesFromLiteLLMModelInfo({ max_input_tokens: 262_144, max_output_tokens: 262_144 }).maxTokens,
			undefined,
		);
		deepStrictEqual(
			aggregateLiteLLMCapabilities([
				capabilitiesFromLiteLLMModelInfo({
					mode: "chat",
					max_input_tokens: 262_144,
					max_output_tokens: 65_536,
					supports_function_calling: true,
					supports_vision: true,
					supports_response_schema: true,
				}),
				capabilitiesFromLiteLLMModelInfo({
					mode: "chat",
					max_input_tokens: 131_072,
					max_output_tokens: 32_768,
					supports_function_calling: true,
					supports_vision: false,
					supports_response_schema: false,
				}),
			]),
			{ chat: true, tools: true, vision: false, structuredOutputs: "none", contextWindow: 131_072, maxTokens: 32_768 },
		);
	});

	it("probes OpenAI/Anthropic-compat targets and loads runtime packages and directory plugins", async (t) => {
		const runtime = makeOpenAICompatRuntime({
			id: "contract-runtime",
			displayName: "Contract Runtime",
			provider: "contract",
			auth: "none",
			tier: "protocol",
			defaultCapabilities: { ...EMPTY_CAPABILITIES, chat: true },
		});
		const missing = await runtime.probe?.(
			{ id: "missing-url", runtime: runtime.id },
			{ credentialsPresent: new Set(), httpTimeoutMs: 100 },
		);
		strictEqual(missing?.ok, false);
		ok((missing?.error?.length ?? 0) > 0);
		strictEqual(missing?.models, undefined);

		t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
			const headers = new Headers(init.headers);
			deepStrictEqual(
				[headers.get("x-api-key"), headers.get("anthropic-version"), headers.get("authorization")],
				["target-test-key", "2023-06-01", null],
			);
			return jsonResponse({ data: [{ id: "claude-model" }] });
		});
		const conn = { id: "keyed", runtime: "anthropic-compat", url: "http://localhost:8080" };
		const ctx = { credentialsPresent: new Set<string>(), httpTimeoutMs: 100, authToken: "target-test-key" };
		strictEqual((await anthropicCompatRuntime.probe?.(conn, ctx))?.ok, true);
		deepStrictEqual(await anthropicCompatRuntime.probeModels?.(conn, ctx), ["claude-model"]);

		const pluginBody = (id: string) =>
			`{ id: "${id}", displayName: "${id}", kind: "http", apiFamily: "openai-completions", auth: "none", defaultCapabilities: { chat: true }, synthesizeModel: (_t, wireModelId) => ({ id: wireModelId, provider: "${id}" }) }`;
		const env = await isolatePancodeEnv("pancode-runtime-packages-");
		const workerRegistry = getRuntimeRegistry();
		const previous = workerRegistry.list();
		try {
			mkdirSync(join(pancodeConfigDir(), "runtimes"), { recursive: true });
			const packageFile = join(pancodeConfigDir(), "runtimes", "runtime-package.mjs");
			writeFileSync(packageFile, `export const pancodeRuntimes = [${pluginBody("contract-package")}];\n`);
			ensurePancodeState();
			updateSettings((s) => {
				s.integrations.providerPackages = [packageFile];
			});
			const reg = createRuntimeRegistry();
			deepStrictEqual(await loadPluginRuntimes(reg, readSettings()), ["contract-package"]);
			ok(reg.get("contract-package"));
			const workerRuntime = await resolveWorkerRuntime("contract-package");
			ok(workerRuntime);
			strictEqual(workerRuntime.synthesizeModel({ id: "target", runtime: workerRuntime.id }, "model", null).id, "model");
		} finally {
			workerRegistry.clear();
			for (const d of previous) workerRegistry.register(d);
			env.restore();
		}

		const dir = mkdtempSync(join(tmpdir(), "pancode-runtime-plugin-"));
		temporaryDirectories.push(dir);
		writeFileSync(join(dir, "contract-plugin.js"), `export default ${pluginBody("contract-plugin")};\n`, "utf8");
		const dirReg = createRuntimeRegistry();
		deepStrictEqual(await dirReg.loadFromDir(dir), ["contract-plugin"]);
		const plugin = dirReg.get("contract-plugin");
		ok(plugin !== null);
		strictEqual(plugin.synthesizeModel({ id: "target", runtime: plugin.id }, "model", null).id, "model");
	});

	it("probes Gemini live across pages and handles live vs catalog fallback across models, connections use, and configure", async () => {
		const stub = await startGeminiStub();
		try {
			await withEnv(["GOOGLE_API_KEY", "GEMINI_API_KEY"], async () => {
				const conn = { id: "gem", runtime: "google", url: `${stub.url}/v1beta` };
				const ctx = (authToken?: string) => ({
					credentialsPresent: new Set<string>(),
					httpTimeoutMs: 2000,
					...(authToken ? { authToken } : {}),
				});
				const listed = await googleRuntime.probe?.(conn, ctx("gem-test-key"));
				strictEqual(listed?.ok, true);
				deepStrictEqual(listed?.models, ["gemini-a", "gemini-b"]);
				deepStrictEqual(listed?.modelLabels, { "gemini-b": "Gemini B" });
				deepStrictEqual(stub.requests, [
					{ path: "/v1beta/models?pageSize=1000", key: "gem-test-key" },
					{ path: "/v1beta/models?pageSize=1000&pageToken=page-2", key: "gem-test-key" },
				]);
				const refused = await googleRuntime.probe?.(conn, ctx("bad-key"));
				deepStrictEqual(
					[refused?.ok, refused?.authFailed, refused?.failureKind, refused?.error],
					[false, true, "authentication", "the Gemini API refused the key (HTTP 403: Forbidden)"],
				);
				delete process.env.GOOGLE_API_KEY;
				delete process.env.GEMINI_API_KEY;
				const before = stub.requests.length;
				strictEqual((await googleRuntime.probe?.(conn, ctx()))?.failureKind, "missing");
				strictEqual(stub.requests.length, before);
			});

			const runIsolated = async (prefix: string, fn: () => Promise<void>) => {
				const env = await isolatePancodeEnv(prefix);
				try {
					await fn();
				} finally {
					env.restore();
				}
			};

			await runIsolated("pancode-models-fallback-", async () => {
				updateSettings((s) => {
					s.connections.push({ id: "gem", runtime: "google", url: `${stub.url}/v1beta`, defaultModel: "gemini-unlisted" });
				});
				process.env.GOOGLE_API_KEY = "bad-key";
				const refused = await captureStream(process.stdout, () => runModelsCommand(["--connection", "gem"]));
				ok(
					refused.output.includes("gemini-2.5-pro") &&
						refused.output.includes(
							"gem: provider catalog, not verified live: the Gemini API refused the key (HTTP 403: Forbidden)",
						),
					refused.output,
				);

				process.env.GOOGLE_API_KEY = "gem-test-key";
				const live = await captureStream(process.stdout, () => runModelsCommand(["--connection", "gem", "--json"]));
				const rows = JSON.parse(live.output) as Array<{
					connectionId: string;
					modelId: string;
					source: string;
					note?: string;
					thinkingLevels?: string[];
				}>;
				deepStrictEqual(
					rows.map((r) => [r.connectionId, r.modelId, r.source, r.note]),
					[
						["gem", "gemini-a", "live", undefined],
						["gem", "gemini-b", "live", undefined],
					],
				);
				ok(
					rows.every((r) => (r.thinkingLevels?.length ?? 0) > 0),
					live.output,
				);

				const loaded = await loadDomains([ConfigDomainModule, ProvidersDomainModule]);
				try {
					const providers = loaded.getContract("providers");
					await providers?.probeAllLive();
					const status = providers?.list().find((e) => e.connection.id === "gem");
					deepStrictEqual(
						[status?.health.status, status?.health.lastError],
						["degraded", "default model 'gemini-unlisted' is not advertised by the connection"],
					);
				} finally {
					await loaded.stop();
				}

				process.env.GOOGLE_API_KEY = "bad-key";
				const stale = await captureStream(process.stdout, () => runModelsCommand(["--connection", "gem"]));
				ok(
					stale.output.includes("gem: cached list, not verified live: the Gemini API refused the key (HTTP 403: Forbidden)"),
					stale.output,
				);
			});

			await runIsolated("pancode-targets-use-live-", async () => {
				updateSettings((s) => {
					for (const id of ["gem", "gem-refused"])
						s.connections.push({ id, runtime: "google", url: `${stub.url}/v1beta`, defaultModel: "gemini-a" });
				});
				process.env.GOOGLE_API_KEY = "gem-test-key";
				const unlisted = await captureStream(process.stderr, () =>
					runConnectionsCommand(["use", "gem", "--model", "gemini-2.5-pro"]),
				);
				strictEqual(unlisted.code, 1);
				ok(
					unlisted.output.includes("connection 'gem' does not list model 'gemini-2.5-pro' (probe inventory)"),
					unlisted.output,
				);
				strictEqual(
					(await captureStream(process.stderr, () => runConnectionsCommand(["use", "gem", "--model", "gemini-b"]))).code,
					0,
				);

				process.env.GOOGLE_API_KEY = "bad-key";
				const fallback = await captureStream(process.stderr, () =>
					runConnectionsCommand(["use", "gem-refused", "--model", "gemini-2.5-pro"]),
				);
				strictEqual(fallback.code, 0, fallback.output);
				ok(
					fallback.output.includes(
						"warning: model list for connection 'gem-refused' is the provider catalog, not verified live: the Gemini API refused the key (HTTP 403: Forbidden)",
					),
					fallback.output,
				);
			});

			await runIsolated("pancode-configure-live-", async () => {
				const configure = (id: string) =>
					captureStream(process.stderr, () =>
						runConfigureCommand([
							"--id",
							id,
							"--runtime",
							"google",
							"--url",
							`${stub.url}/v1beta`,
							"--api-key-env",
							"GOOGLE_API_KEY",
							"--model",
							"gemini-2.5-pro",
						]),
					);
				process.env.GOOGLE_API_KEY = "gem-test-key";
				const refused = await configure("gem");
				strictEqual(refused.code, 2, refused.output);
				ok(refused.output.includes("does not advertise model 'gemini-2.5-pro'"), refused.output);

				process.env.GOOGLE_API_KEY = "bad-key";
				const fallback = await configure("gem-offline");
				strictEqual(fallback.code, 0, fallback.output);
				ok(
					fallback.output.includes(
						"warning: model 'gemini-2.5-pro' was checked against the provider catalog, not verified live: the Gemini API refused the key (HTTP 403: Forbidden)",
					),
					fallback.output,
				);
				ok(!fallback.output.includes("is not set in this shell"), fallback.output);

				delete process.env.GOOGLE_API_KEY;
				const unset = await configure("gem-unset");
				strictEqual(unset.code, 0, unset.output);
				ok(
					unset.output.includes(
						"warning: GOOGLE_API_KEY is not set in this shell; export it before using connection gem-unset",
					),
					unset.output,
				);
			});
		} finally {
			await stub.close();
		}
	});
});

describe("quota tui", () => {
	const accounts = (): UsageSnapshot[] => [
		{
			providerId: "claude-code",
			displayName: "Claude Code",
			plan: "Max",
			status: "ok",
			windows: [
				{ key: "session", label: "5h", usedPct: 6, resetsAt: null },
				{ key: "weekly", label: "Weekly", usedPct: 9, resetsAt: "2026-09-27T15:00:00Z" },
			],
			credits: { display: "$30.41/$50.00", usedPct: 60.82 },
			fetchedAt: "2026-09-21T12:00:00Z",
		},
		{
			providerId: "codex",
			displayName: "Codex",
			plan: "Pro",
			status: "ok",
			windows: [{ key: "weekly", label: "Weekly", usedPct: 76, resetsAt: "2026-09-27T15:00:00Z" }],
			fetchedAt: "2026-09-21T12:00:00Z",
		},
		{
			providerId: "copilot",
			displayName: "Copilot",
			status: "ok",
			windows: [{ key: "weekly", label: "Weekly", usedPct: 73, resetsAt: null }],
			fetchedAt: "2026-09-21T12:00:00Z",
		},
		localQuotaSnapshot(),
	];
	const plain = (lines: readonly string[]) => lines.map(stripTerminalSequences).join("\n");
	const quotaRows = (
		snapshots: readonly UsageSnapshot[],
	): import("../../src/core/telemetry/dto.js").QuotaStateV1["providers"] =>
		snapshots.map((s) => ({
			provider: s.providerId,
			...quotaAccountDetails(quotaReadingFromSnapshot(s, s.fetchedAt ?? new Date(0).toISOString())),
			source: "poll",
			observedAt: s.fetchedAt,
			stale: s.stale ?? false,
			windows: s.windows.map((w) => ({
				key: w.key,
				scope: w.scope ?? null,
				label: `${w.scope ? `${w.scope} ` : ""}${w.label}`,
				usedPct: { fact: { kind: "measured", value: w.usedPct, source: "provider" }, display: `${w.usedPct}%` },
				resetsAt: w.resetsAt,
				unit: w.unit ?? null,
				durationSeconds: w.durationSeconds ?? null,
				access: w.access ?? "unknown",
			})),
		}));

	test("quota feed shares one lazy read, refreshes detail-only changes, and stops on disposal", async () => {
		let reads = 0;
		let updates = 0;
		let now = 0;
		let next = accounts();
		const feed = createQuotaSummaryFeed({
			service: {
				peek: () => [],
				detected: async () => [],
				read: async () => {
					reads++;
					return next;
				},
			},
			onUpdate: () => updates++,
			now: () => now,
			ttlMs: 100,
		});
		strictEqual(feed.peek(), null);
		deepStrictEqual(feed.peekSnapshots(), []);
		strictEqual(reads, 0);
		await setImmediate();
		deepStrictEqual([reads, updates], [1, 1]);
		const summary = feed.peek();
		match(summary ?? "", /Copilot.*Local \$0.00/);
		feed.peekSnapshots();
		await setImmediate();
		strictEqual(reads, 1);
		next = accounts().map((s) => ({ ...s, stale: true }));
		now = 101;
		feed.peek();
		feed.peekSnapshots();
		await setImmediate();
		deepStrictEqual([reads, feed.peek(), updates], [2, summary, 2]);
		ok(feed.peekSnapshots()[0]?.stale);
		now = 202;
		feed.peekSnapshots();
		feed.dispose();
		await setImmediate();
		deepStrictEqual([reads, updates], [2, 2]);
	});

	test("welcome usage row and footer dashboard meter accounts, fold cleanly, and follow selected runtime", () => {
		let quota: string | null = "Claude 5h 6%/wk 9% · Codex wk 76% · Copilot wk 73% · Local $0.00";
		let quotaReads = 0;
		const settings = structuredClone(DEFAULT_SETTINGS);
		const banner = createWelcomeDashboard({
			providers: { list: () => [] },
			getSettings: () => settings,
			getQuotaSummary: () => {
				quotaReads++;
				return quota;
			},
		});
		try {
			settings.interface.outputDetail = "compact";
			for (const w of [48, 120]) doesNotMatch(plain(banner.render(w)), /usage {2,}|Claude/);
			strictEqual(quotaReads, 0);
			for (const style of ["standard", "detailed"] as const) {
				settings.interface.outputDetail = style;
				for (const w of [48, 60, 80, 120, 160, 220]) {
					const rendered = banner.render(w);
					const text = plain(rendered);
					match(text, /usage {6}\S+ Claude 5h 6%\/wk 9%/u, `${style} at ${w}`);
					const usageRow = text.split("\n").find((l) => /usage {6}/u.test(l)) ?? "";
					ok(!usageRow.includes("…"), `${w}: ${usageRow}`);
					if (w >= 220) for (const name of ["Claude", "Codex", "Copilot", "Local $0.00"]) ok(text.includes(name));
					ok(text.search(/awareness {2}/u) < text.search(/usage {6}/u));
					ok(rendered.every((l) => visibleWidth(l) <= w));
				}
			}
			settings.interface.outputDetail = "detailed";
			for (const w of [36, 40]) ok(banner.render(w).every((l) => visibleWidth(l) <= w));
			quota = "Codex wk 81% · Local $0.00";
			match(plain(banner.render(120)), /81%/);
			const readsBeforeFold = quotaReads;
			settings.interface.outputDetail = "compact";
			doesNotMatch(plain(banner.render(120)), /usage {2,}|81%/);
			strictEqual(quotaReads, readsBeforeFold);
		} finally {
			banner.dispose();
		}

		let columns = 160;
		let notices: { key: string | null; id: string; level: "error"; text: string; addedAt: number; expiresAt: null }[] =
			[];
		const footer = buildFooterDashboard({
			providers: { list: () => [], catalogRevision: () => 0 } as never,
			getQuotaSnapshots: () => quotaRows(accounts()),
			getNotifications: () => notices,
			getTerminalColumns: () => columns,
			getTerminalRows: () => 48,
			resolveCurrentBranch: async () => null,
		});
		try {
			const compact = footer.view.render(160);
			strictEqual(compact.length, 2);
			doesNotMatch(plain(compact), /Claude|Codex|Copilot|weekly/);
			ok(plain(compact).includes(basename(process.cwd())));
			columns = 50;
			footer.refresh();
			const narrow = footer.view.render(50);
			strictEqual(narrow.length, 2);
			doesNotMatch(plain(narrow), /Codex|weekly/);
			ok(narrow.every((l) => visibleWidth(l) <= 50));
			columns = 160;
			notices = [
				{ key: null, id: "error", level: "error", text: "Connection lost", addedAt: Date.now(), expiresAt: null },
			];
			footer.refresh();
			match(plain(footer.view.render(160)), /Connection lost/);
			footer.toggleExpanded();
			const glance = plain(footer.view.render(160));
			doesNotMatch(glance, /Codex · Weekly|not reported by provider|\/cost/);
			match(glance, /Alt\+U fold/);
		} finally {
			footer.dispose();
		}

		let connection = "claude";
		const critical = () =>
			accounts().map((a) =>
				a.providerId === "claude-code"
					? { ...a, windows: a.windows.map((w) => (w.key === "weekly" ? { ...w, usedPct: 96 } : w)) }
					: a,
			);
		const boundFooter = buildFooterDashboard({
			providers: {
				list: () => [
					{
						connection: { id: "claude", runtime: "claude-code", defaultModel: "claude-opus" },
						runtime: { id: "claude-code" },
						capabilities: EMPTY_CAPABILITIES,
					},
					{
						connection: { id: "local", runtime: "ollama", defaultModel: "qwen" },
						runtime: { id: "ollama" },
						capabilities: EMPTY_CAPABILITIES,
					},
				],
				knowledgeBase: null,
				catalogRevision: () => 0,
			} as never,
			getSettings: () => ({
				...DEFAULT_SETTINGS,
				connections: [
					{ id: "claude", runtime: "claude-code", defaultModel: "claude-opus" },
					{ id: "local", runtime: "ollama", defaultModel: "qwen" },
				],
				routes: { main: connection },
			}),
			getQuotaSnapshots: () => quotaRows(critical()),
			getTerminalColumns: () => 160,
			getTerminalRows: () => 48,
			resolveCurrentBranch: async () => null,
		});
		try {
			match(plain(boundFooter.view.render(160)), /weekly 96% used/);
			doesNotMatch(plain(boundFooter.view.render(160)), /Codex|Copilot/);
			connection = "local";
			boundFooter.refresh();
			doesNotMatch(plain(boundFooter.view.render(160)), /weekly|Claude|Codex|Copilot/);
		} finally {
			boundFooter.dispose();
		}
	});

	test("usage replaces cost in parsing, dispatch, autocomplete, Escape routing, and overlay interaction", async () => {
		deepStrictEqual(parseSlashCommand("/usage"), { kind: "usage" });
		strictEqual(parseSlashCommand("/usage extra").kind, "usage-error");
		deepStrictEqual(parseSlashCommand("/cost"), { kind: "usage" });
		let opened = 0;
		await dispatchSlashCommand(parseSlashCommand("/usage"), { openUsage: () => void opened++ } as SlashCommandContext);
		strictEqual(opened, 1);
		const completions = createSlashCommandAutocompleteProvider({ fdPath: null });
		const result = await completions.getSuggestions(["/us"], 0, 3, { signal: new AbortController().signal });
		ok(result?.items.some((item) => item.value.includes("usage")));
		let closed = 0;
		const deps = { closeOverlay: () => void closed++ } as OverlayKeyDeps;
		strictEqual(
			routeOverlayKey("\x1b[B", "usage", deps, () => false),
			false,
		);
		strictEqual(
			routeOverlayKey("\x1b", "usage", deps, () => false),
			true,
		);
		strictEqual(closed, 1);

		let options: OverlayOptions | undefined;
		let rows = 100;
		let listener: ((snapshot: TelemetrySnapshot) => void) | undefined;
		let unsubscribed = 0;
		let hidden = 0;
		let renders = 0;
		const titles: string[] = [];
		let quota = accounts();
		const snapshot = {} as TelemetrySnapshot;
		let calls: TelemetryRecord[] = [];
		let view = telemetryViewOf("usage-session", calls);
		const updates = new Set<() => void>();
		const addCalls = (...more: TelemetryRecord[][]) => {
			calls = [...calls, ...more.flat()];
			view = telemetryViewOf("usage-session", calls);
			for (const u of updates) u();
		};
		const telemetry = {
			subscribe: (cb: typeof listener) => {
				listener = cb;
				cb?.(snapshot);
				return () => {
					unsubscribed++;
				};
			},
			read: {
				live: () => view,
				health: () => null,
				quota: () => ({ providers: quotaRows(quota) }),
				subscribe: (_topic: string, u: () => void) => {
					updates.add(u);
					return () => updates.delete(u);
				},
			},
		} as unknown as TelemetryContract;
		const tui = {
			terminal: {
				setTitle: (t: string) => titles.push(t),
				get rows() {
					return rows;
				},
			},
			requestRender: () => renders++,
			showOverlay: (_proxy: Component, supplied: OverlayOptions) => {
				options = supplied;
				return { hide: () => hidden++ };
			},
		} as unknown as TUI;

		await withEnv(["TERM_PROGRAM"], () => {
			delete process.env.TERM_PROGRAM;
			setPresentationTier("detailed");
			const handle = openUsageOverlay(tui, telemetry);
			const frame = dockTop(tui)?.frame as unknown as Component | undefined;
			const render = (w = 100, h = 100) => {
				rows = h;
				options?.visible?.(w, h);
				const lines = frame?.render(w) ?? [];
				ok(lines.length <= h && lines.every((l) => visibleWidth(l) <= w));
				return plain(lines);
			};
			const scrolled = () => {
				const pages = [render()];
				for (let p = 0; p < 20; p++) {
					frame?.handleInput?.("\x1b[6~");
					const next = render();
					if (next === pages.at(-1)) break;
					pages.push(next);
				}
				frame?.handleInput?.("\x1b[H");
				return pages.join("\n");
			};
			try {
				match(titles.at(-1) ?? "", /modal:usage/);
				match(render(), /Less .* More · last 182 days/);
				frame?.handleInput?.("2");
				const text = scrolled();
				match(text, /Claude Code · Max/);
				match(text, /Weekly .* 9% used/);
				match(text, /76% used/);
				doesNotMatch(text, /remaining/);
				doesNotMatch(text.slice(text.indexOf("Codex"), text.indexOf("Copilot")), /│ 5h · /);

				quota = accounts().map((e) =>
					e.providerId === "codex" ? { ...e, stale: true, message: "refresh failed", retryAfterSeconds: 30 } : e,
				);
				const staleText = scrolled();
				match(staleText, /STALE · Codex/);
				match(staleText, /retry after 30.0s/);
				const before = renders;
				listener?.(snapshot);
				ok(renders > before);

				frame?.handleInput?.("3");
				match(render(), /Session ─.* this session, every branch/);
				render(40, 12);
				frame?.handleInput?.("\x1b[F");
				match(render(40, 16), /no calls recorded/);
				frame?.handleInput?.("\x1b[H");
				match(render(40, 16), /Session ─/);
				frame?.handleInput?.("2");
				match(render(), /Account-wide limits/);
				frame?.handleInput?.("4");
				const rendersBefore = renders;
				addCalls(telemetryCall("usage-session", { model: "model-a", usage: { input: 1000, output: 234 }, usd: 0.25 }));
				ok(renders > rendersBefore);
				const live = render();
				match(live, /fixture\/model-a/);
				match(live, /1,234\s+tokens/);
				match(live, /\$0.25/);
				doesNotMatch(live, /no calls recorded/);

				addCalls(
					telemetryCall("usage-session", {
						role: "worker",
						model: "model-a",
						usage: { input: 50 },
						usd: 0.005,
						pricedBy: "catalog",
					}),
					telemetryCall("usage-session", {
						role: "worker",
						model: "model-a",
						usage: { input: 50 },
						usd: 0.005,
						pricedBy: "catalog",
					}),
					telemetryCall("usage-session", {
						role: "system-one",
						model: "model-a",
						usage: { input: null, output: null, cacheRead: null },
						usd: null,
					}),
				);
				frame?.handleInput?.("3");
				const combined = scrolled();
				for (const rx of [
					/workers 2/,
					/conversation 1/,
					/System One.*1/,
					/usage data\s+1 call had no usage data/,
					/cache read\s+≥0\s/,
				])
					match(combined, rx);

				quota = [
					{
						providerId: "copilot",
						displayName: "Copilot",
						status: "expired",
						windows: [],
						fetchedAt: null,
						message: "run copilot login",
					},
				];
				frame?.handleInput?.("2");
				match(render(), /Credentials expired.*run copilot login/);
				frame?.handleInput?.("5");
				match(render(), /No worker invocations/);
				frame?.handleInput?.("\t");
				match(render(), /Health/);
				frame?.handleInput?.("\t");
				match(render(), /Less .* More/);
			} finally {
				handle.hide();
				setPresentationTier("standard");
			}
		});
		deepStrictEqual([unsubscribed, hidden, titles.at(-1)], [1, 1, "pancode"]);
	});
});

describe("quota provider errors", () => {
	const isolatedEnv = isolateEachTest("pancode-quota-provider-errors-");
	const NOW = new Date("2026-01-01T00:00:00.000Z");
	type Provider = "claude-code" | "codex";

	const PROVIDERS: Record<Provider, (fetch: typeof globalThis.fetch, signedIn: boolean) => QuotaProvider> = {
		"claude-code": (fetch, signedIn) =>
			createClaudeCodeQuotaProvider({
				readCredentials: async () =>
					signedIn
						? {
								accessToken: "sk-oauth-test",
								subscriptionType: "max_5x",
								expiresAtMs: NOW.getTime() + 3_600_000,
								refreshTokenExpiresAtMs: NOW.getTime() + 86_400_000,
								hasRefreshToken: true,
							}
						: null,
				fetch,
				now: () => NOW,
			}),
		codex: (fetch, signedIn) =>
			createCodexQuotaProvider({
				readCredentials: async () =>
					signedIn
						? { accessToken: "sk-codex-test", accountId: "acct-123", expiresAtMs: null, hasRefreshToken: true }
						: null,
				fetch,
				now: () => NOW,
				timeoutMs: 100,
			}),
	};

	const FAULTS = {
		auth401: () => new Response("", { status: 401 }),
		auth403: () => new Response("", { status: 403 }),
		rateLimited: () => new Response("", { status: 429, headers: { "Retry-After": "42" } }),
		http503: () => new Response("", { status: 503 }),
		stalledBody: () => new Response(new ReadableStream({ start() {} }), { status: 200 }),
		badJson: () => new Response("not json{", { status: 200, headers: { "content-type": "application/json" } }),
		nonObject: () => jsonResponse([1, 2, 3]),
		transport: (): Response => {
			throw new Error("getaddrinfo ENOTFOUND quota.test");
		},
		noCreds: () => jsonResponse({}),
	} satisfies Record<string, () => Response>;

	const pq = (quotaId: string, extra: Record<string, unknown>) => ({
		quotaId,
		quantityKind: "authoritative_budget",
		observationKind: "account_snapshot",
		capacityState: "available",
		accessState: "allowed",
		...extra,
	});

	test("each quota provider reports an expired session, a failing read and missing credentials in its own words", async () => {
		type Expect = Partial<UsageSnapshot> & Pick<UsageSnapshot, "status" | "message">;
		const shared: Array<[keyof typeof FAULTS, Expect]> = [
			["rateLimited", { status: "error", message: "HTTP 429", retryAfterSeconds: 42 }],
			["http503", { status: "error", message: "HTTP 503" }],
			["badJson", { status: "error", message: "Unexpected usage response" }],
			["nonObject", { status: "error", message: "Unexpected usage response" }],
			["transport", { status: "error", message: "getaddrinfo ENOTFOUND quota.test" }],
		];
		const rows: Array<[Provider, keyof typeof FAULTS, Expect]> = [
			...(["claude-code", "codex"] as const).flatMap((p) =>
				shared.map(([f, e]): [Provider, keyof typeof FAULTS, Expect] => [p, f, e]),
			),
			...(["auth401", "auth403"] as const).map((f): [Provider, keyof typeof FAULTS, Expect] => [
				"claude-code",
				f,
				{ status: "expired", message: "Sign in with Claude Code again", windows: [] },
			]),
			...(["auth401", "auth403"] as const).map((f): [Provider, keyof typeof FAULTS, Expect] => [
				"codex",
				f,
				{ status: "expired", message: "Run pancode auth login openai-codex again", windows: [] },
			]),
			["codex", "stalledBody", { status: "error", message: "timeout after 100ms" }],
			["claude-code", "noCreds", { status: "no_credentials", message: "No Claude Code credentials found" }],
			["codex", "noCreds", { status: "no_credentials", message: "PanCode holds no OpenAI Codex OAuth credential" }],
		];
		for (const [providerId, fault, expect] of rows) {
			const label = `${providerId} ${fault}`;
			const { fetch, calls } = stubFetch(FAULTS[fault]);
			const signedIn = fault !== "noCreds";
			const provider = PROVIDERS[providerId](fetch, signedIn);
			if (!signedIn) assert.equal(await provider.detect(), false, label);
			const snapshot = await provider.fetch();
			for (const [k, v] of Object.entries(expect))
				assert.deepEqual(snapshot[k as keyof UsageSnapshot], v, `${label}: ${k}`);
			assert.equal(calls.length, signedIn ? 1 : 0, `${label}: requests`);
		}
	});

	test("copilot quota adapter maps finite requests, nano_aiu credits, combined buckets, advisory/admission states, and monthlyUsage units", async () => {
		assert.equal(quotaProviderIdForRuntime("copilot-sdk"), COPILOT_QUOTA_PROVIDER_ID);

		const finiteEntries = parseCopilotQuotaResponse({
			quotaSnapshots: {
				premium_interactions: {
					isUnlimitedEntitlement: false,
					entitlementRequests: 300,
					usedRequests: 120,
					remainingPercentage: 60,
					resetDate: "2026-11-22T06:34:34.688-08:00",
					usageAllowedWithExhaustedQuota: false,
					overage: 0,
					overageAllowedWithExhaustedQuota: false,
				},
				chat: {
					isUnlimitedEntitlement: true,
					entitlementRequests: 0,
					usedRequests: 0,
					remainingPercentage: 100,
					resetDate: "2026-11-22T06:34:34.688-08:00",
				},
			},
		});
		assert.ok(finiteEntries !== null);
		const provider = createCopilotQuotaProvider({
			readAccount: async () => ({ login: "octocat", host: "https://github.com" }),
			readQuota: async () => ({
				kind: "ok",
				account: { login: "octocat", host: "https://github.com" },
				accountScope: "scope-octocat",
				entries: finiteEntries,
			}),
			now: () => NOW,
		});
		assert.equal(await provider.detect(), true);
		const scopeA = await provider.credentialScope?.();
		assert.ok(scopeA && !scopeA.includes("octocat"));
		const snapshot = await provider.fetch();
		assert.deepEqual([snapshot.status, snapshot.plan, snapshot.credits?.usedPct], ["ok", null, 40]);
		assert.deepEqual(snapshot.windows, [
			{
				key: "premium_interactions",
				label: "Premium",
				short: "prem",
				usedPct: 40,
				resetsAt: "2026-11-22T14:34:34.688Z",
				unit: "premium-requests",
				access: "allowed",
				qualification: "authoritative",
			},
		]);
		assert.match(snapshot.credits?.display ?? "", /120\/300 premium requests used, 180 remaining \(authoritative/);
		assert.match(snapshot.credits?.display ?? "", /Chat: unlimited \(authoritative/);
		assert.equal(quotaReadingFromSnapshot(snapshot, NOW.toISOString()).status, "ok");

		const creditEntries = parseCopilotQuotaResponse({
			providerQuotas: [
				pq("premium_interactions", {
					compatibilityKey: "premium_interactions",
					unit: "nano_aiu",
					entitledQuantity: 500_000_000_000,
					availableQuantity: 375_000_000_000,
					budgetMetadata: {
						entitlement: 500_000_000_000,
						consumed: 125_000_000_000,
						unlimited: false,
						resetAtEpochMs: Date.parse("2026-12-01T00:00:00.000Z"),
					},
				}),
				pq("completions", { compatibilityKey: "completions", unit: "requests", entitledQuantity: -1 }),
			],
		});
		assert.ok(creditEntries !== null);
		const mappedCredits = mapCopilotQuotaEntries(creditEntries);
		assert.deepEqual(mappedCredits.windows, [
			{
				key: "premium_interactions",
				label: "Premium",
				short: "prem",
				usedPct: 25,
				resetsAt: "2026-12-01T00:00:00.000Z",
				unit: "nano-aiu",
				access: "allowed",
				qualification: "authoritative",
			},
		]);
		assert.match(mappedCredits.credits?.display ?? "", /125\/500 AI credits used, 375 remaining \(authoritative/);
		assert.match(mappedCredits.credits?.display ?? "", /Completions: unlimited \(authoritative\)/);

		const nonAuth = parseCopilotQuotaResponse({
			providerQuotas: [
				pq("advisory_credits", {
					unit: "ai_credits",
					quantityKind: "advisory_balance",
					entitledQuantity: 100,
					availableQuantity: 40,
					budgetMetadata: { entitlement: 100, consumed: 60, remainingPercentage: 40 },
				}),
				pq("admission_only", {
					unit: "requests",
					quantityKind: "none",
					observationKind: "admission_state",
					capacityState: "exhausted",
					accessState: "denied",
				}),
			],
			quotaSnapshots: {
				pct_only: { isUnlimitedEntitlement: false, entitlementRequests: 0, usedRequests: 0, remainingPercentage: 40 },
			},
		});
		assert.ok(nonAuth !== null);
		const mappedNonAuth = mapCopilotQuotaEntries(nonAuth);
		assert.deepEqual([mappedNonAuth.windows, mappedNonAuth.credits?.usedPct], [[], null]);
		assert.match(mappedNonAuth.credits?.display ?? "", /60\/100 AI credits used, 40 remaining \(advisory\)/);
		assert.match(mappedNonAuth.credits?.display ?? "", /Admission Only: exhausted \(admission state\)/);
		assert.doesNotMatch(mappedNonAuth.credits?.display ?? "", /Pct Only: unlimited/);

		const combined = parseCopilotQuotaResponse({
			providerQuotas: [
				pq("ai_credits_monthly", {
					compatibilityKey: "premium_interactions",
					unit: "nano_aiu",
					entitledQuantity: 500_000_000_000,
					availableQuantity: 375_000_000_000,
					budgetMetadata: {
						entitlement: 500_000_000_000,
						consumed: 125_000_000_000,
						remainingPercentage: 75,
						resetAtEpochMs: Date.parse("2026-12-01T00:00:00.000Z"),
					},
				}),
			],
			quotaSnapshots: {
				premium_interactions: {
					entitlementRequests: 300,
					usedRequests: 60,
					remainingPercentage: 80,
					resetDate: "2026-12-01",
				},
			},
		});
		assert.ok(combined !== null);
		assert.equal(combined.length, 2);
		const mappedCombined = mapCopilotQuotaEntries(combined);
		assert.deepEqual(
			mappedCombined.windows.map((w) => ({ key: w.key, label: w.label, usedPct: w.usedPct })),
			[
				{ key: "premium_interactions:credits", label: "Premium (AI credits)", usedPct: 25 },
				{ key: "premium_interactions:requests", label: "Premium (requests)", usedPct: 20 },
			],
		);
		assert.match(mappedCombined.credits?.display ?? "", /Premium \(AI credits\): 125\/500 AI credits used/);
		assert.match(mappedCombined.credits?.display ?? "", /Premium \(requests\): 60\/300 premium requests used/);

		const monthly = parseCopilotQuotaResponse({
			providerQuotas: [
				pq("nano_aiu_with_credit_monthly", {
					unit: "nano_aiu",
					entitledQuantity: 500_000_000_000,
					monthlyUsage: { state: "available", unit: "ai_credits", consumedQuantity: 125 },
				}),
				pq("credits_with_missing_monthly_unit", {
					unit: "ai_credits",
					entitledQuantity: 500,
					monthlyUsage: { state: "available", consumedQuantity: 125 },
				}),
				pq("credits_with_matching_monthly_unit", {
					unit: "ai_credits",
					entitledQuantity: 500,
					monthlyUsage: { state: "available", unit: "ai_credits", consumedQuantity: 125 },
				}),
			],
		});
		assert.ok(monthly !== null);
		assert.deepEqual(
			monthly.map((e) => e.used),
			[null, null, 125],
		);
		assert.deepEqual(
			mapCopilotQuotaEntries(monthly).windows.map((w) => ({ key: w.key, usedPct: w.usedPct })),
			[{ key: "credits_with_matching_monthly_unit", usedPct: 25 }],
		);
	});

	test("copilot quota RPC probe capability-detects absence, bounds timeout, and never retries errors in a loop", async () => {
		const cases: Array<{
			auth: { isAuthenticated: boolean; login?: string; statusMessage?: string };
			getQuota?: () => Promise<unknown>;
			timeoutMs?: number;
			kind: string;
			calls: number;
			msgRx?: RegExp;
		}> = [
			{ auth: { isAuthenticated: true, login: "octocat" }, kind: "unsupported", calls: 0 },
			{
				auth: { isAuthenticated: true, login: "octocat" },
				getQuota: async () => {
					throw Object.assign(new Error("Method not found"), { code: -32601 });
				},
				kind: "unsupported",
				calls: 1,
			},
			{
				auth: { isAuthenticated: true, login: "octocat" },
				getQuota: async () => {
					throw new Error("upstream 502");
				},
				kind: "error",
				calls: 1,
			},
			{
				auth: { isAuthenticated: true, login: "octocat" },
				getQuota: async () => new Promise(() => {}),
				timeoutMs: 25,
				kind: "error",
				calls: 1,
				msgRx: /timed out/i,
			},
			{
				auth: { isAuthenticated: false, statusMessage: "Not logged in" },
				getQuota: async () => ({}),
				kind: "no_credentials",
				calls: 0,
			},
		];
		for (const c of cases) {
			let calls = 0;
			const res = await readCopilotQuota({
				...(c.timeoutMs ? { timeoutMs: c.timeoutMs } : {}),
				client: async () => ({
					getAuthStatus: async () => c.auth,
					rpc: {
						account: c.getQuota
							? {
									getQuota: async () => {
										calls++;
										return c.getQuota?.();
									},
								}
							: {},
					},
				}),
			});
			assert.equal(res.kind, c.kind);
			assert.equal(calls, c.calls);
			if (c.msgRx && "message" in res) assert.match(res.message, c.msgRx);
			if (!c.getQuota) {
				const snap = await createCopilotQuotaProvider({
					readAccount: async () => ({ login: "octocat", host: "https://github.com" }),
					readQuota: async () => res,
					now: () => NOW,
				}).fetch();
				assert.deepEqual([snap.status, snap.plan, snap.windows, snap.credits], ["error", null, [], null]);
				assert.match(snap.message ?? "", /quota unknown/i);
			}
		}
	});

	test("copilot quota detect/credentialScope avoid spawning daemons, skip unconfigured targets, and hit shared-state cache", async () => {
		const env = isolatedEnv();
		assert.ok(env);
		delete process.env.PANCODE_INTEROP_HOME;
		const copilotHome = join(env.dir, "copilot-home");
		mkdirSync(copilotHome, { recursive: true });
		writeFileSync(join(copilotHome, "config.json"), JSON.stringify({ logged_in_users: [{ login: "octocat" }] }));
		process.env.COPILOT_HOME = copilotHome;
		assert.equal(await readCopilotSignedInAccount(), null);

		let unconfiguredReads = 0;
		const unconfigured = createCopilotQuotaProvider({
			hasConfiguredConnection: () => false,
			readQuota: async () => {
				unconfiguredReads++;
				return {
					kind: "ok",
					account: { login: "octocat", host: "https://github.com" },
					accountScope: "scope-octocat",
					entries: [],
				};
			},
			now: () => NOW,
		});
		assert.deepEqual(
			[
				await unconfigured.detect(),
				await unconfigured.credentialScope?.(),
				(await unconfigured.fetch()).status,
				unconfiguredReads,
			],
			[false, null, "no_credentials", 0],
		);

		const sharedStatePath = join(env.dir, "quota-shared-state.json");
		let clock = NOW.getTime();
		const entries = parseCopilotQuotaResponse({
			quotaSnapshots: {
				premium_interactions: {
					isUnlimitedEntitlement: false,
					entitlementRequests: 300,
					usedRequests: 30,
					remainingPercentage: 90,
					resetDate: "2026-02-01T00:00:00.000Z",
				},
			},
		});
		assert.ok(entries !== null);
		let process1Reads = 0;
		const provider1 = createCopilotQuotaProvider({
			hasConfiguredConnection: () => true,
			readQuota: async () => {
				process1Reads++;
				return {
					kind: "ok",
					account: { login: "octocat", host: "https://github.com" },
					accountScope: "scope-octocat",
					entries,
				};
			},
			now: () => new Date(clock),
		});
		assert.equal(await provider1.detect(), true);
		const scope1 = await provider1.credentialScope?.();
		assert.ok(scope1 !== null);
		assert.equal(process1Reads, 0);

		const snap1 = await createQuotaCache({ ttlMs: 60_000, now: () => clock, sharedStatePath }).resolve(provider1);
		assert.deepEqual([snap1.status, snap1.windows[0]?.usedPct, process1Reads], ["ok", 10, 1]);

		let process2Reads = 0;
		const provider2 = createCopilotQuotaProvider({
			hasConfiguredConnection: () => true,
			readQuota: async () => {
				process2Reads += 1;
				throw new Error("shared-state cache hit must not invoke readQuota");
			},
			now: () => new Date(clock),
		});
		assert.equal(await provider2.credentialScope?.(), scope1);
		const snap2 = await createQuotaCache({ ttlMs: 60_000, now: () => clock, sharedStatePath }).resolve(provider2);
		assert.deepEqual([snap2.status, snap2.windows[0]?.usedPct, process2Reads], ["ok", 10, 0]);

		let missReads = 0;
		const signedOut = createCopilotQuotaProvider({
			hasConfiguredConnection: () => true,
			readQuota: async () => {
				missReads++;
				return { kind: "no_credentials", message: "Not logged in" };
			},
			now: () => new Date(clock),
		});
		const missCache = createQuotaCache({ ttlMs: 60_000, now: () => clock });
		assert.equal((await missCache.resolve(signedOut)).status, "no_credentials");
		clock += 1_000;
		assert.equal((await missCache.resolve(signedOut)).status, "no_credentials");
		assert.equal(missReads, 1);
	});

	it("reads Antigravity plan limits from agy usage, names the agy update, and has no reading for a profile agy usage cannot reach", async () => {
		const home = mkdtempSync(join(tmpdir(), "pancode-agy-quota-"));
		try {
			const profile = join(home, ".gemini", "antigravity-cli");
			mkdirSync(profile, { recursive: true });
			for (const dir of [profile, home]) writeFileSync(join(dir, "antigravity-oauth-token"), "x");
			const usage = (output: string, exitCode: number, tokenDir = profile) =>
				createAntigravityQuotaProvider({
					tokenPath: join(tokenDir, "antigravity-oauth-token"),
					runUsage: async (usageHome) => {
						strictEqual(usageHome, home);
						return { exitCode, output };
					},
					now: () => NOW,
				}).fetch();
			const read = await usage(
				`{"status":"SUCCESS","command":{"data":{"groups":[{"name":"Gemini","buckets":[
					{"id":"gemini-5h","window":"5h","remaining_fraction":0.75,"reset_time":"2026-01-01T05:00:00Z"},
					{"id":"gemini-weekly","window":"weekly","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"}]}]}}}`,
				0,
			);
			deepStrictEqual(
				read.windows.map((w) => [w.key, w.label, w.usedPct, w.resetsAt, w.scope, w.durationSeconds]),
				[
					["gemini-5h", "5h", 25, "2026-01-01T05:00:00.000Z", "Gemini", 18_000],
					["gemini-weekly", "Weekly", 0, null, "Gemini", 604_800],
				],
			);
			const older = await usage('error: unexpected argument "usage"', 2);
			deepStrictEqual([older.status, older.windows], ["error", []]);
			match(older.message ?? "", /Update the Antigravity CLI \(agy\) to 1\.5\.22 or later/u);
			strictEqual((await usage("", 0, home)).status, "no_credentials");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});

describe("quota poll loop", () => {
	isolateEachTest("pancode-quota-poll-");
	const journaled = new Map<string, number>();
	before(() => {
		attachJournalRoute({
			journal(name, payload) {
				if (name === "quota.read") {
					const provider = (payload as { provider: string }).provider;
					journaled.set(provider, (journaled.get(provider) ?? 0) + 1);
				}
				return true;
			},
			dropped() {},
		});
	});

	function fakeProvider(
		id: string,
		state: { credential: boolean; status?: UsageSnapshot["status"]; retryAfterSeconds?: number; message?: string },
	) {
		let fetches = 0;
		const provider: QuotaProvider = {
			id,
			displayName: id,
			detect: async () => state.credential,
			fetch: async () => {
				fetches += 1;
				const status = state.credential ? (state.status ?? "ok") : "no_credentials";
				return {
					providerId: id,
					displayName: id,
					status,
					windows: status === "ok" ? [{ key: "primary", label: "Primary", usedPct: 10, resetsAt: null }] : [],
					message: state.message ?? (status === "ok" ? null : `${id} is ${status}`),
					...(state.retryAfterSeconds !== undefined ? { retryAfterSeconds: state.retryAfterSeconds } : {}),
					fetchedAt: state.retryAfterSeconds !== undefined ? null : new Date().toISOString(),
				};
			},
		};
		return { provider, fetches: () => fetches };
	}

	test("holds missing-credential, failed, and rate-limited reads; deduplicates failed journals", async () => {
		const noCredState = { credential: false };
		const noCred = fakeProvider("loop-no-credential", noCredState);
		const service = createQuotaService({ providers: [noCred.provider], includeLocal: false });
		for (let i = 0; i < 25; i++) await service.read();
		deepStrictEqual([noCred.fetches(), journaled.get("loop-no-credential")], [1, 1]);
		noCredState.credential = true;
		const [after] = await service.read();
		deepStrictEqual([noCred.fetches(), after?.status, journaled.get("loop-no-credential")], [2, "ok", 2]);

		let now = 1_000_000;
		const errState = { credential: true, status: "error" as UsageSnapshot["status"] };
		const errFake = fakeProvider("loop-error", errState);
		const cache = createQuotaCache({ now: () => now });
		for (let i = 0; i < 10; i++) await cache.resolve(errFake.provider);
		strictEqual(errFake.fetches(), 1);
		now += 60_000;
		errState.status = "ok";
		strictEqual((await cache.resolve(errFake.provider)).status, "ok");
		strictEqual(errFake.fetches(), 2);

		const rlFake = fakeProvider("loop-retry-after", {
			credential: true,
			status: "error",
			message: "HTTP 429",
			retryAfterSeconds: 600,
		});
		const rlCache = createQuotaCache({ now: () => now });
		await rlCache.resolve(rlFake.provider);
		now += 61_000;
		await rlCache.resolve(rlFake.provider);
		strictEqual(rlFake.fetches(), 1);
		now += 540_000;
		await rlCache.resolve(rlFake.provider);
		strictEqual(rlFake.fetches(), 2);

		const snap = (status: UsageSnapshot["status"], provider: string): UsageSnapshot => ({
			providerId: provider,
			displayName: provider,
			status,
			windows: status === "ok" ? [{ key: "primary", label: "Primary", usedPct: 10, resetsAt: null }] : [],
			message: status === "ok" ? null : "no credential",
			fetchedAt: null,
		});
		const start = Date.parse("2026-11-08T00:00:00.000Z");
		for (let poll = 0; poll < 3; poll++) {
			journalPolledQuota(snap("no_credentials", "fp-failed"), start + poll * 1000);
			journalPolledQuota(snap("ok", "fp-ok"), start + poll * 1000);
		}
		deepStrictEqual([journaled.get("fp-failed"), journaled.get("fp-ok")], [1, 3]);
	});

	test("a fresh process serves the shared reading and hold of the same credential only; holds clamp, text is redacted (C-19)", async () => {
		const sharedStatePath = join(mkdtempSync(join(tmpdir(), "pancode-quota-shared-")), "quota-cache.json");
		let now = 1_000_000;
		const as = (fake: ReturnType<typeof fakeProvider>, scope: string): QuotaProvider => ({
			...fake.provider,
			credentialScope: async () => scope,
		});
		const good = fakeProvider("shared-good", { credential: true });
		const limited = fakeProvider("shared-limited", { credential: true, status: "error" });
		const first = createQuotaCache({ now: () => now, sharedStatePath });
		await first.resolve(as(good, "acct-a"));
		await first.resolve(as(limited, "acct-a"));

		const second = createQuotaCache({ now: () => now, sharedStatePath });
		strictEqual((await second.resolve(as(good, "acct-a"))).status, "ok");
		await second.resolve(as(limited, "acct-a"));
		deepStrictEqual([good.fetches(), limited.fetches()], [1, 1]);
		await second.resolve(as(good, "acct-b"));
		await second.resolve(as(limited, "acct-b"));
		deepStrictEqual([good.fetches(), limited.fetches()], [2, 2]);

		const leaky = fakeProvider("shared-leaky", {
			credential: true,
			status: "error",
			message: "proxy https://quota-user:hunter2-secret@proxy.example/ refused",
		});
		await first.resolve(as(leaky, "acct-a"));
		strictEqual(readFileSync(sharedStatePath, "utf8").includes("hunter2-secret"), false);

		const miss = (storedAtMs: number, holdMs: number) => ({
			answer: { providerId: "x", displayName: "x", status: "error", windows: [], message: "HTTP 429", fetchedAt: null },
			status: "error",
			storedAtMs,
			holdMs,
			scope: "acct-a",
		});
		writeFileSync(
			sharedStatePath,
			JSON.stringify({
				version: 2,
				entries: {},
				misses: { "shared-good": miss(now, 1e15), "shared-other": miss(now + 3_600_000, 60_000) },
			}),
		);
		const future = fakeProvider("shared-other", { credential: true });
		await createQuotaCache({ now: () => now, sharedStatePath }).resolve(as(future, "acct-a"));
		strictEqual(future.fetches(), 1);
		now += 24 * 60 * 60_000;
		await createQuotaCache({ now: () => now, sharedStatePath }).resolve(as(good, "acct-a"));
		strictEqual(good.fetches(), 3);

		writeFileSync(sharedStatePath, "{not json");
		await createQuotaCache({ now: () => now, sharedStatePath }).resolve(as(good, "acct-a"));
		strictEqual(good.fetches(), 4);
	});

	test("a quota.read that repeats the account's newest failed reading moves no session topic", {
		timeout: 10_000,
	}, async () => {
		const stateDir = mkdtempSync(join(tmpdir(), "pancode-quota-loop-"));
		const sessionId = "quota-loop";
		const processId = telemetryProcessId();
		const processContext: TelemetryContext = { sessionId: null, processId, agent: { role: "main", id: processId } };
		const session = await openCallJournal({
			directory: telemetrySessionDirectory(stateDir, sessionId),
			context: { sessionId, agent: { role: "main", id: sessionId } },
			writer: { pancodeVersion: "test", piVersion: "test" },
		});
		const processJournal = await openCallJournal({
			directory: telemetryProcessDirectory(stateDir, processId),
			context: processContext,
			writer: { pancodeVersion: "test", piVersion: "test" },
		});
		const write = async (writer: typeof session, records: readonly TelemetryRecord[]) => {
			for (const r of records)
				writer.enqueue({
					kind: r.k,
					data: r.data,
					ctx: r.ctx,
					wallMs: Date.parse(r.t),
					mono: r.mono,
					recordId: r.id,
				} as PendingTelemetry);
			await writer.flush();
		};
		const reading = (at: string) =>
			makeTelemetryRecord(
				"quota.read",
				{
					provider: "codex",
					connectionId: "codex",
					source: "poll",
					observedAt: at,
					windows: [],
					displayName: "OpenAI Codex",
					status: "no_credentials",
					message: "PanCode holds no OpenAI Codex OAuth credential",
					access: "unknown",
					overage: "unknown",
				},
				processContext,
				{ t: at, mono: 0 },
			);
		const settle = () => new Promise((r) => setTimeout(r, 400));
		await write(session, telemetryCall(sessionId));
		const model = createLiveTelemetryModel({ stateDir: () => stateDir });
		try {
			model.bind(sessionId);
			let sessionUpdates = 0;
			const seeded = new Promise<void>((resolve) =>
				model.subscribe("session", () => {
					sessionUpdates += 1;
					if (model.live()?.seeding === false) resolve();
				}),
			);
			model.live();
			await seeded;
			model.quota("codex");
			await settle();
			const now = Date.now();
			await write(processJournal, [reading(new Date(now).toISOString())]);
			await settle();
			const afterFirst = sessionUpdates;
			strictEqual(afterFirst > 0, true);
			for (let poll = 1; poll <= 5; poll++) {
				await write(processJournal, [reading(new Date(now + poll * 117).toISOString())]);
				await settle();
			}
			strictEqual(sessionUpdates, afterFirst);
		} finally {
			model.stop();
			await session.close();
			await processJournal.close();
		}
	});
});
