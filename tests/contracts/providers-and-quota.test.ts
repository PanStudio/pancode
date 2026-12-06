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
import { registerPancodeOAuthProviders } from "../../src/engine/oauth.js";
import { retryStreamOnceOnAuthRejection } from "../../src/engine/oauth-retry-stream.js";
import { restoreTruncatedErrorBody } from "../../src/engine/provider-error-body.js";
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
import { selectableModelRow } from "../harness/packaged-model-catalog.js";
import { jsonResponse, stubFetch } from "../harness/quota-fetch.js";
import type { IsolatedPancodeEnv } from "../harness/scratch-env.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";
import { telemetryCall, telemetryViewOf } from "../harness/telemetry-view.js";

// Gives each test of the enclosing describe its own isolated PanCode env and returns a reader of the current one.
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

describe("provider error presentation", () => {
	const plain = (rows: readonly string[]) => stripVTControlCharacters(rows.join("\n"));
	function failure(errorMessage: string): Extract<ChatLoopEvent, { type: "message_end" }> {
		return {
			type: "message_end",
			message: { role: "assistant", content: [], stopReason: "error", errorMessage } as unknown as AgentMessage,
		};
	}

	test("production panel bounds a provider failure while View and export retain redacted evidence", async () => {
		const raw = `HTTP 503 {"error":{"message":"Model unavailable. Check gateway health.","code":"unavailable"},"api_key":"fixture-secret-value","body":"${"payload ".repeat(10_000)}END-EVIDENCE"}`;
		const event = failure(raw);
		const panel = createChatPanel();
		panel.applyEvent(event);
		const rendered = plain(panel.render(80));
		// The row's ✗ marks the failure; the store's `[error]` marker stays in /view.
		assert.match(rendered, /✗ HTTP 503/);
		assert.doesNotMatch(rendered, /\[error\]/);
		assert.match(rendered, /Model unavailable/);
		assert.ok(rendered.length < 1500);
		assert.doesNotMatch(rendered, /fixture-secret-value|END-EVIDENCE/);
		const artifact = panel.inspectionArtifacts().find((item) => item.title === "Provider or terminal error");
		assert.ok(artifact);
		const evidence = (await artifact.load()).lines.join("\n");
		assert.match(evidence, /END-EVIDENCE/);
		assert.doesNotMatch(evidence, /fixture-secret-value/);
		const exported = createChatPanel({ unboundedToolBodies: true });
		exported.applyEvent(event);
		assert.match(plain(exported.render(120)), /END-EVIDENCE/);
		assert.doesNotMatch(plain(exported.render(120)), /fixture-secret-value/);
		assert.equal((event.message as { errorMessage?: string }).errorMessage, raw);
	});

	test("retry countdown replaces its row and preserves a visible final failure", async () => {
		const panel = createChatPanel();
		const errorMessage = `HTTP 502 <!doctype html><html><title>Bad Gateway</title>${"<div>noise</div>".repeat(10_000)}</html>`;
		for (const phase of ["scheduled", "waiting", "retrying", "exhausted"] as const) {
			panel.applyEvent({ type: "retry_status", status: { phase, attempt: 1, maxAttempts: 3, errorMessage } });
		}
		const rendered = plain(panel.render(80));
		// One retry row, marked `↻` in the gutter; the mark replaces the old `[retry]` tag.
		assert.equal((rendered.match(/↻/g) ?? []).length, 1);
		assert.doesNotMatch(rendered, /\[retry\]/);
		assert.match(rendered, /^↻ provider retry exhausted/mu);
		const recovered = createChatPanel();
		recovered.applyEvent({ type: "retry_status", status: { phase: "retrying", attempt: 1, maxAttempts: 3 } });
		recovered.applyEvent({ type: "retry_status", status: { phase: "recovered", attempt: 1, maxAttempts: 3 } });
		assert.equal(plain(recovered.render(80)).trim(), "↻ provider retry recovered after 1 attempt");
		assert.match(rendered, /502/);
		assert.match(rendered, /Bad Gateway/);
		assert.ok(rendered.length < 1000);
		const artifacts = panel.inspectionArtifacts();
		assert.equal(artifacts.length, 1);
		const artifact = artifacts[0];
		assert.ok(artifact, "Expected a retry diagnostic artifact");
		assert.match((await artifact.load()).lines.join("\n"), /<div>noise<\/div>/);
	});

	test("ordinary remedies, source numeric precision and terminal trust are preserved", () => {
		const prose = "Invalid model. Select a configured target with /model and try again.";
		assert.equal(presentProviderError(prose), prose);
		assert.match(
			presentProviderError('HTTP 400 {"message":"ID 9007199254740993 is invalid","status":400}'),
			/9007199254740993/,
		);
		const hostile = "HTTP 401\u001b[2J\u001b]52;c;clipboard\u0007\rDenied\u202e\nCheck credentials";
		const display = presentProviderError(hostile);
		assert.doesNotMatch(display, /[\p{Cc}\p{Cf}]/u);
		assert.match(display, /401.*Denied.*Check credentials/);
		assert.doesNotMatch(
			providerErrorEvidence("Authorization: Bearer sk-abcdefghijklmnopqrstuv"),
			/sk-abcdefghijklmnopqrstuv/,
		);
		assert.match(
			stripVTControlCharacters(formatRetryStatus({ phase: "cancelled", attempt: 2, maxAttempts: 3 })),
			/provider retry cancelled/,
		);
		assert.match(
			stripVTControlCharacters(formatRetryStatus({ phase: "recovered", attempt: 2, maxAttempts: 3 })),
			/provider retry recovered/,
		);
	});

	test("huge malformed and multiline diagnostics stay bounded", () => {
		for (const raw of ["x".repeat(5_000_000), '{"message":"unterminated'.repeat(100_000), "line\n".repeat(100_000)]) {
			assert.ok(presentProviderError(raw).length < 700);
			assert.match(presentProviderError(raw), /available diagnostic/);
		}
	});

	test("43-column primary failures and retries obey style row budgets including inspection hints", () => {
		const raw = `HTTP 503 ${"Gateway unavailable; check the endpoint. ".repeat(80)}`;
		for (const style of ["compact", "standard", "detailed"] as const) {
			const budget = style === "detailed" ? 12 : 4;
			for (const event of [
				failure(raw),
				{ type: "retry_status", status: { phase: "exhausted", attempt: 2, maxAttempts: 2, errorMessage: raw } } as const,
			]) {
				const panel = createChatPanel({ getOutputStyle: () => style, getTerminalRows: () => 40 });
				panel.applyEvent(event);
				const rows = plain(panel.render(43))
					.split("\n")
					.filter((line) => line.trim());
				assert.ok(rows.length <= budget, `${style}: ${rows.length} > ${budget}`);
				assert.match(rows.join("\n"), /503/);
				assert.match(rows.join("\n"), /\/view/);
				const full = createChatPanel({ getOutputStyle: () => style, unboundedToolBodies: true });
				full.applyEvent(event);
				assert.ok(plain(full.render(43)).split("\n").length > budget);
			}
		}
	});

	test("OSC and CSI spanning the scan boundary cannot expose payloads in primary or full evidence", async () => {
		for (const sequence of [
			`\u001b]0;OSC_PAYLOAD_${"x".repeat(9000)}\u0007`,
			`\u001b]0;OSC_PAYLOAD_${"x".repeat(9000)}\u001b\\`,
			`\u009d0;OSC_PAYLOAD_${"x".repeat(9000)}\u009c`,
			`\u001b[${"1;".repeat(5000)}m`,
			`\u009b${"1;".repeat(5000)}m`,
		]) {
			const raw = `HTTP 503 ${sequence}AFTER_CONTROL`;
			assert.doesNotMatch(presentProviderError(raw), /OSC_PAYLOAD|xxx|1;|AFTER_CONTROL/);
			assert.equal(providerErrorEvidence(raw), "HTTP 503 AFTER_CONTROL");
			const panel = createChatPanel();
			panel.applyEvent(failure(raw));
			const artifact = panel.inspectionArtifacts()[0];
			assert.ok(artifact, "Expected a full diagnostic artifact");
			const evidence = (await artifact.load()).lines.join("\n");
			assert.match(evidence, /AFTER_CONTROL/);
			assert.doesNotMatch(evidence, /OSC_PAYLOAD|xxx|1;/);
		}
		for (const incomplete of ["\u001b]0;HIDDEN", "\u001b[123;", "\u009d0;HIDDEN", "\u001b"]) {
			assert.equal(providerErrorEvidence(`HTTP 503 ${incomplete}`), "HTTP 503 ");
		}
	});

	test("persisted retry replay bounds primary rows but View and both export flags retain full safe evidence", async () => {
		const raw = `HTTP 503 ${"gateway failure ".repeat(2000)}\u001b]0;HIDDEN_TITLE\u0007 EVIDENCE_TAIL api_key=fixture-secret-value`;
		const entry: CustomEntry = {
			kind: "custom",
			turnId: "retry-fixture",
			parentTurnId: null,
			timestamp: "2026-09-17T00:00:00Z",
			customType: "retryStatus",
			data: { phase: "exhausted", attempt: 1, maxAttempts: 1, errorMessage: raw },
		};
		for (const style of ["compact", "standard", "detailed"] as const) {
			const panel = createChatPanel({ getOutputStyle: () => style });
			rehydrateChatPanelFromTurns(panel, [entry]);
			const rows = plain(panel.render(43))
				.split("\n")
				.filter((line) => line.trim());
			assert.ok(rows.length <= (style === "detailed" ? 12 : 4));
			assert.match(rows.join("\n"), /\/view/);
			const artifact = panel.inspectionArtifacts()[0];
			assert.ok(artifact, "Expected a full diagnostic artifact");
			const evidence = (await artifact.load()).lines.join("\n");
			assert.match(evidence, /EVIDENCE_TAIL/);
			assert.doesNotMatch(evidence, /HIDDEN_TITLE|fixture-secret-value/);
		}
		for (const flag of ["panel", "rehydrate"] as const) {
			const panel = createChatPanel({ unboundedToolBodies: flag === "panel" });
			rehydrateChatPanelFromTurns(panel, [entry], { unboundedToolBodies: flag === "rehydrate" });
			const exported = plain(panel.render(120));
			assert.match(exported, /EVIDENCE_TAIL/);
			assert.doesNotMatch(exported, /HIDDEN_TITLE|fixture-secret-value/);
		}
		assert.equal((entry.data as RetryStatusPayload).errorMessage, raw);
	});

	test("thrown exhausted provider retry emits one bounded outcome and persists its full diagnostic", async () => {
		const raw = `HTTP 503 ${"gateway unavailable ".repeat(2000)}EVIDENCE_TAIL`;
		const statuses: RetryStatusPayload[] = [];
		const notices: string[] = [];
		const panel = createChatPanel();
		let calls = 0;
		const recovery = createTurnRecovery({
			state: createTurnState(),
			persistence: {
				appendRetryStatus: (status: RetryStatusPayload) => statuses.push(status),
				wasPersisted: () => false,
			} as unknown as TurnPersistence,
			context: {} as TurnContext,
			retrySettings: () => ({
				enabled: true,
				maxRetries: 1,
				baseDelayMs: 0,
				maxDelayMs: 0,
				streamStallMs: 0,
				firstTokenStallMs: 0,
			}),
			markPersistedUserEcho: async () => undefined,
			emitRetryStatus: (status) => panel.applyEvent({ type: "retry_status", status }),
			emitFailureMessage: () => assert.fail("No synthetic assistant message should be introduced"),
			emitNotice: (message) => notices.push(message),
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
		assert.equal(
			await recovery.runTransientRetryChain(runtime, "hello", {
				stopReason: "error",
				errorMessage: "503 service unavailable",
			}),
			true,
		);
		assert.equal(calls, 1);
		assert.deepEqual(notices, []);
		assert.deepEqual(
			statuses.map((status) => status.phase),
			["scheduled", "exhausted"],
		);
		assert.equal(statuses.at(-1)?.errorMessage, raw);
		const rows = plain(panel.render(43))
			.split("\n")
			.filter((line) => line.trim());
		assert.ok(rows.length <= 4);
		assert.match(rows.join("\n"), /exhausted/);
		const artifact = panel.inspectionArtifacts()[0];
		assert.ok(artifact, "Expected the exhausted retry diagnostic artifact");
		assert.match((await artifact.load()).lines.join("\n"), /EVIDENCE_TAIL/);
	});

	test("actual LiteLLM wrapper keeps route recovery and policy in primary JSON and HTML errors", () => {
		for (const body of [
			'HTTP 503 {"error":{"message":"Backend unavailable"}}',
			"HTTP 503 <html><title>Backend unavailable</title></html>",
		]) {
			const raw = liteLLMRouteFailureMessage(body, "local-target", "chosen-route");
			const panel = createChatPanel();
			panel.applyEvent(failure(raw));
			const output = plain(panel.render(120));
			assert.match(output, /503/);
			assert.match(output, /\/model/);
			assert.match(output.replace(/\s+/g, " "), /did not substitute another model/);
			assert.match(output, /chosen-route/);
			const replay = createChatPanel();
			rehydrateChatPanelFromTurns(replay, [
				{
					kind: "message",
					role: "assistant",
					turnId: "route-failure",
					parentTurnId: null,
					timestamp: "2026-09-17T00:00:00Z",
					payload: { stopReason: "error", errorMessage: raw, content: [] },
				},
			]);
			for (const width of [43, 120]) {
				for (const current of [panel, replay]) {
					const rows = plain(current.render(width))
						.split("\n")
						.filter((row) => row.trim());
					assert.ok(rows.length <= 4);
					assert.match(rows.join("\n"), /\/model/);
				}
			}
		}
	});

	test("Google numeric HTTP code survives production primary projection without numeric coercion", () => {
		const panel = createChatPanel();
		panel.applyEvent(
			failure(
				'{"error":{"code":429,"message":"Quota exceeded. Retry after reset.","status":"RESOURCE_EXHAUSTED","id":9007199254740993}}',
			),
		);
		const output = plain(panel.render(100));
		assert.match(output, /429/);
		assert.match(output, /Quota exceeded/);
	});

	test("short-height live and replay final retries keep diagnosis within the same two-row budget", () => {
		for (const style of ["compact", "standard", "detailed"] as const) {
			for (const errorMessage of [
				"HTTP 401 Invalid credentials. Update /settings.",
				`HTTP 503 Gateway unavailable. ${"Long detail. ".repeat(100)}`,
			]) {
				const status: RetryStatusPayload = { phase: "exhausted", attempt: 1, maxAttempts: 1, errorMessage };
				const live = createChatPanel({ getTerminalRows: () => 12, getOutputStyle: () => style });
				live.applyEvent({ type: "retry_status", status });
				const replay = createChatPanel({ getTerminalRows: () => 12, getOutputStyle: () => style });
				rehydrateChatPanelFromTurns(replay, [
					{
						kind: "custom",
						turnId: "short-retry",
						parentTurnId: null,
						timestamp: "2026-09-17T00:00:00Z",
						customType: "retryStatus",
						data: status,
					},
				]);
				const output = plain(live.render(43));
				assert.equal(plain(replay.render(43)), output);
				assert.ok(output.split("\n").filter((row) => row.trim()).length <= 2);
				assert.match(output, /exhausted/);
				assert.match(output, errorMessage.includes("401") ? /401.*Invalid credentials/ : /503.*Gateway unavailable/);
				assert.match(output, /\/view/);
			}
		}
	});

	test("unfinished JSON message projects useful prose and waiting/running do not repeat its body", async () => {
		const raw = `503: {"message":"Backend is unavailable. ${"payload ".repeat(2000)}"}`;
		const output = presentProviderError(raw);
		assert.match(output, /Backend is unavailable/);
		assert.doesNotMatch(output, /\{"message/);
		assert.match(output, /available diagnostic/);
		assert.doesNotMatch(output, /full diagnostic/);
		for (const phase of ["waiting", "retrying"] as const) {
			const panel = createChatPanel();
			panel.applyEvent({ type: "retry_status", status: { phase, attempt: 1, maxAttempts: 2, errorMessage: raw } });
			const row = plain(panel.render(43)).trim();
			// Two rows at most: the reason breaks between facts rather than mid-word (N3).
			assert.ok(row.split("\n").length <= 2);
			assert.doesNotMatch(row, /\{"message|payload payload/);
			const artifact = panel.inspectionArtifacts()[0];
			assert.ok(artifact);
			assert.match((await artifact.load()).lines.join("\n"), /Backend/);
		}
	});

	test("unrelated numeric fields do not become HTTP status and available evidence keeps SDK truncation", async () => {
		const raw = '{"message":"Invalid request","debug":{"code":429},"id":9007199254740993}';
		assert.doesNotMatch(presentProviderError(raw), /HTTP 429/);
		const available = `503: {"message":"Backend unavailable. ${"x".repeat(3950)}... [truncated 380161 chars]`;
		const panel = createChatPanel({ unboundedToolBodies: true });
		panel.applyEvent(failure(available));
		assert.match(plain(panel.render(120)), /\[truncated 380161 chars\]/);
		const artifact = panel.inspectionArtifacts()[0];
		assert.ok(artifact);
		assert.match((await artifact.load()).lines.join("\n"), /\[truncated 380161 chars\]/);
		assert.match(presentProviderError(available), /available diagnostic/);
	});
});

describe("provider oauth apikey env", () => {
	// A target's own key variable outranks a stored login, so on an OAuth target it would hand an API key to a
	// runtime that refuses anything but OAuth and leave the target unusable. The OAuth login must take effect.
	test("an OAuth target that also names apiKeyEnvVar resolves through its OAuth login", () => {
		const runtime: RuntimeAuthMetadata = { id: "openai-codex", tier: "cloud", auth: "oauth" };
		const connection = {
			id: "codex",
			runtime: "openai-codex",
			auth: { apiKeyEnvVar: "CODEX_KEY" },
		} as unknown as ConnectionDescriptor;
		const authConnection = resolveAuthConnection(connection, runtime);
		strictEqual(authConnection.connectionEnvVar, undefined);
		strictEqual(authConnection.explicitEnvVar, undefined);
		strictEqual(authConnection.providerId, "openai-codex");
	});

	test("an api-key target keeps its apiKeyEnvVar", () => {
		const runtime: RuntimeAuthMetadata = { id: "openai", tier: "cloud", auth: "api-key" };
		const connection = {
			id: "o",
			runtime: "openai",
			auth: { apiKeyEnvVar: "MY_KEY" },
		} as unknown as ConnectionDescriptor;
		const authConnection = resolveAuthConnection(connection, runtime);
		strictEqual(authConnection.connectionEnvVar, "MY_KEY");
		strictEqual(authConnection.explicitEnvVar, "MY_KEY");
	});

	// The desktop app's service cannot see the shell, so setup may store a copy of a target's key variable. Every
	// target of a runtime shares the runtime's slot (and `auth login` writes it), so the copy must not land there.
	test("a key stored for the desktop app is its variable's own, for two targets on one runtime", async () => {
		const runtime: RuntimeAuthMetadata = { id: "openai-compat", tier: "cloud", auth: "api-key" };
		const connection = (id: string, envVar?: string) =>
			resolveAuthConnection(
				{
					id,
					runtime: "openai-compat",
					url: `https://${id}.example`,
					...(envVar ? { auth: { apiKeyEnvVar: envVar } } : {}),
				} as unknown as ConnectionDescriptor,
				runtime,
			);
		const saved = { A_KEY: process.env.A_KEY, B_KEY: process.env.B_KEY };
		const auth = new AuthStorage(new InMemoryAuthStorageBackend());
		try {
			auth.setApiKey("openai-compat", "sk-login");
			auth.storeEnvKeyCopy(connection("a", "A_KEY"), "sk-a");
			auth.storeEnvKeyCopy(connection("b", "B_KEY"), "sk-b");
			delete process.env.A_KEY;
			delete process.env.B_KEY;

			strictEqual((await auth.resolveForConnection(connection("a", "A_KEY"))).apiKey, "sk-a");
			strictEqual((await auth.resolveForConnection(connection("b", "B_KEY"))).apiKey, "sk-b");
			strictEqual((await auth.resolveForConnection(connection("c"))).apiKey, "sk-login", "the auth login key is kept");
			strictEqual(auth.statusForConnection(connection("a", "A_KEY")).detail, "A_KEY is not set; using its stored copy");

			process.env.A_KEY = "sk-a-rotated";
			strictEqual(
				(await auth.resolveForConnection(connection("a", "A_KEY"))).apiKey,
				"sk-a-rotated",
				"the variable comes first",
			);
		} finally {
			for (const [name, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});
});

describe("auth oauth refresh", () => {
	/**
	 * Stored OAuth refresh, cross-store locking, failure handling and the login
	 * callback path had no coverage before the Pi credential-store adoption. These
	 * scenarios pin the behavior callers depend on, offline: `globalThis.fetch`
	 * answers with Globus- or Anthropic-shaped token responses and is restored
	 * after every test.
	 */
	// The engine registry is lazy and ALCF joins it only through this call, which
	// the providers extension and the configure and target CLI paths make.
	registerPancodeOAuthProviders();

	const realFetch = globalThis.fetch;

	function globusResponse(access: string, refresh = "refresh-new", expiresIn = 3600): Response {
		return new Response(
			JSON.stringify({
				access_token: "root-token-not-gateway",
				resource_server: "auth.globus.org",
				other_tokens: [
					{
						resource_server: "681c10cc-f684-4540-bcd7-0b4df3bc26ef",
						access_token: access,
						refresh_token: refresh,
						expires_in: expiresIn,
					},
				],
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	}

	describe("contracts/auth OAuth refresh", () => {
		let root: string;
		let path: string;
		let calls: Array<{ url: string; body: string }>;
		const open = (): AuthStorage => new AuthStorage(new FileAuthStorageBackend(path));

		function seed(expiresInMs: number): void {
			writeFileSync(
				path,
				[
					"version: 2",
					"entries:",
					"  alcf:",
					"    type: oauth",
					"    access: old-access",
					"    refresh: refresh-old",
					`    expires: ${Date.now() + expiresInMs}`,
					"    updatedAt: 2026-01-01T00:00:00.000Z",
					"  mistral:",
					"    type: api_key",
					'    key: "sk-keep"',
					"",
				].join("\n"),
				"utf8",
			);
		}

		beforeEach(() => {
			root = mkdtempSync(join(tmpdir(), "pancode-oauth-refresh-"));
			path = join(root, "credentials.yaml");
			calls = [];
		});
		afterEach(() => {
			globalThis.fetch = realFetch;
			rmSync(root, { recursive: true, force: true });
		});

		it("refreshes an expired credential, persists it, and returns the new key", async () => {
			seed(-1000);
			globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
				calls.push({ url: String(url), body: String(init?.body) });
				return globusResponse("access-new");
			}) as typeof fetch;
			const storage = open();
			const resolved = await storage.resolveApiKey("alcf");
			strictEqual(resolved.apiKey, "access-new");
			strictEqual(calls.length, 1);
			ok(calls[0]?.body.includes("grant_type=refresh_token"));
			const text = readFileSync(path, "utf8");
			ok(text.includes("access-new") && text.includes("refresh-new"), text);
			ok(text.includes("sk-keep"), "the other provider's key survives the rewrite");
			strictEqual(storage.damageReason(), null);
			const reopened = open().get("alcf");
			strictEqual(reopened?.type, "oauth");
			ok(typeof reopened?.updatedAt === "string" && reopened.updatedAt !== "2026-01-01T00:00:00.000Z");
		});

		it("does not call the network for a credential with more than five minutes left", async () => {
			seed(60 * 60_000);
			globalThis.fetch = (async () => {
				throw new Error("network must not be touched");
			}) as typeof fetch;
			strictEqual((await open().resolveApiKey("alcf")).apiKey, "old-access");
		});

		it("refreshes inside the skew window and on a server rejection of an unexpired token (#427)", async () => {
			globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
				calls.push({ url: String(url), body: String(init?.body) });
				return globusResponse(`access-${calls.length}`);
			}) as typeof fetch;
			// Two minutes left is inside the five-minute margin, so the token is refreshed before use.
			seed(2 * 60_000);
			strictEqual((await open().resolveApiKey("alcf")).apiKey, "access-1");
			strictEqual(calls.length, 1);

			// Codex has an hour left locally, but the server rejects it: one locked refresh, one same-call retry.
			writeFileSync(
				path,
				[
					"version: 2",
					"entries:",
					"  openai-codex:",
					"    type: oauth",
					"    access: codex-old",
					"    refresh: refresh-old",
					`    expires: ${Date.now() + 60 * 60_000}`,
					"    updatedAt: 2026-01-01T00:00:00.000Z",
					"",
				].join("\n"),
			);
			const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "acct-427" } };
			const codexAccess = `h.${Buffer.from(JSON.stringify(claims)).toString("base64")}.s`;
			globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
				calls.push({ url: String(url), body: String(init?.body) });
				return new Response(JSON.stringify({ access_token: codexAccess, refresh_token: "refresh-new", expires_in: 3600 }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}) as typeof fetch;
			const storage = open();
			// The same delegation the providers extension gives the auth contract.
			const auth = {
				resolveForConnection: (connection, runtime, options) =>
					storage.resolveForConnection(resolveAuthConnection(connection, runtime), { includeFallback: false, ...options }),
			} as Pick<ProvidersContract["auth"], "resolveForConnection"> as ProvidersContract["auth"];
			const sideAuth = await resolveSideCallAuth(
				auth,
				{ id: "codex", runtime: "openai-codex" } as ConnectionDescriptor,
				{ id: "openai-codex", auth: "oauth" } as RuntimeDescriptor,
				"unused",
			);
			strictEqual(sideAuth.apiKey, "codex-old");
			strictEqual(calls.length, 1, "a locally unexpired token is used without a refresh");
			const sent: string[] = [];
			const answer = await withOAuthRefresh(sideAuth, async ({ apiKey }) => {
				sent.push(String(apiKey));
				if (apiKey !== "codex-old") return "ok";
				// The message alone does not read as an auth rejection; only the recorded 401 does.
				const error = new Error("provider request failed");
				rememberOAuthCallFailure(error, { invoked: true, stage: "provider", httpStatus: 401, errorClass: "http" });
				throw error;
			});
			strictEqual(answer, "ok");
			deepStrictEqual(sent, ["codex-old", codexAccess]);
			strictEqual(calls.length, 2, "exactly one refresh for the rejection");
			ok(calls[1]?.url.includes("auth.openai.com/oauth/token"), calls[1]?.url);
			ok(readFileSync(path, "utf8").includes(codexAccess), "the forced rotation is persisted");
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
			const isAuth = (error: Message) => isProviderAuthRejection(error.errorMessage);
			const run = async (source: ReturnType<typeof stream>, recover: () => Promise<ReturnType<typeof stream> | null>) => {
				let recovers = 0;
				const out = retryStreamOnceOnAuthRejection(source, isAuth, () => {
					recovers++;
					return recover();
				});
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
			strictEqual(frames[0]?.record.k, "process.started", "announce canonical accounting before requests start");
			try {
				const request = { roundKind: "normal", toolChoice: "auto" } as const;
				telemetry.begin(request);
				const observe = (source: ReturnType<typeof stream>) => {
					telemetry.attempt(request);
					return telemetry.observe(source, () => classifyCallFailure(rejected, { invoked: true, httpStatus: 401 }));
				};
				deepStrictEqual(await run(observe(stream(null, rejected)), async () => observe(stream("retried"))), recovered);
				telemetry.close({ stopReason: "error", callInvoked: false });
				const attempts = frames.flatMap(({ record }) => (record.k === "call.settled" ? [record.data] : []));
				strictEqual(attempts.length, 2, "the rejected attempt survives the retry wrapper");
				strictEqual(attempts[0]?.callId, attempts[1]?.callId);
				deepStrictEqual(
					attempts.map((attempt) => attempt.attempt),
					[0, 1],
				);
				deepStrictEqual(
					attempts.map((attempt) => attempt.stop.reason),
					["error", "stop"],
				);
				// Each wire attempt hands its own request to Pi; only the retry generated a token (#434).
				ok(attempts.every((attempt) => attempt.stages.send !== undefined));
				deepStrictEqual(
					attempts.map((attempt) => attempt.stages.firstToken !== undefined),
					[false, true],
				);
			} finally {
				telemetry.close({ stopReason: "error", callInvoked: false });
			}
			deepStrictEqual(recovered, {
				recovers: 1,
				events: ["start", "text_delta", "done"],
				stopReason: "stop",
				errorMessage: undefined,
				text: "retried",
			});
			const noCredential = await run(stream(null, rejected), async () => null);
			deepStrictEqual(noCredential, {
				recovers: 1,
				events: ["start", "error"],
				stopReason: "error",
				errorMessage: rejected,
				text: null,
			});
			const remedy =
				"OAuth credential for target 'codex' could not be refreshed. Run pancode auth login openai-codex again.";
			const failedRefresh = await run(stream(null, rejected), async () => {
				throw new Error(remedy);
			});
			deepStrictEqual(failedRefresh, {
				recovers: 1,
				events: ["start", "error"],
				stopReason: "error",
				errorMessage: remedy,
				text: null,
			});
			const otherError = await run(stream(null, "503 Service Unavailable"), async () => stream("never"));
			deepStrictEqual(otherError, {
				recovers: 0,
				events: ["start", "error"],
				stopReason: "error",
				errorMessage: "503 Service Unavailable",
				text: null,
			});
			// A rejection after content already streamed is the round's own ending; the caller has seen output.
			const afterOutput = await run(stream("partial", rejected), async () => stream("never"));
			deepStrictEqual(afterOutput, {
				recovers: 0,
				events: ["start", "text_delta", "error"],
				stopReason: "error",
				errorMessage: rejected,
				text: "partial",
			});
		});

		it("refreshes once when two stores race on the same file", async () => {
			seed(-1000);
			globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
				calls.push({ url: String(url), body: String(init?.body) });
				await new Promise((resolve) => setTimeout(resolve, 30));
				return globusResponse("access-once");
			}) as typeof fetch;
			const [a, b] = await Promise.all([open().resolveApiKey("alcf"), open().resolveApiKey("alcf")]);
			strictEqual(a.apiKey, "access-once");
			strictEqual(b.apiKey, "access-once");
			strictEqual(calls.length, 1, "double-checked locking: the second store sees the first store's token");
		});

		it("records one auth.event per locked refresh, naming the writer and never a token (#427)", async () => {
			seed(-1000);
			globalThis.fetch = (async () => {
				await new Promise((resolve) => setTimeout(resolve, 30));
				return globusResponse("access-recorded");
			}) as typeof fetch;
			const records: PendingTelemetry[] = [];
			const release = registerTelemetrySink("auth-events", { enqueue: (record) => Boolean(records.push(record)) });
			try {
				await withTelemetryContext({ sessionId: "auth-events", agent: { role: "main", id: "auth-events" } }, () =>
					Promise.all([open().resolveApiKey("alcf"), open().resolveApiKey("alcf")]),
				);
			} finally {
				release();
			}
			const events = records.filter((record) => record.kind === "auth.refreshed");
			strictEqual(events.length, 2);
			for (const event of events) ok(validPayload("auth.refreshed", event.data), JSON.stringify(event.data));
			const byOutcome = Object.fromEntries(
				events.map((event) => [(event.data as { outcome: string }).outcome, event.data]),
			);
			deepStrictEqual(Object.keys(byOutcome).sort(), ["adopted", "refreshed"]);
			const refreshed = byOutcome.refreshed as { attempted: boolean; writerPid: number | null; updatedAtBefore?: string };
			strictEqual(refreshed.attempted, true);
			strictEqual(refreshed.writerPid, process.pid);
			strictEqual(refreshed.updatedAtBefore, "2026-01-01T00:00:00.000Z");
			strictEqual((byOutcome.adopted as { attempted: boolean }).attempted, false);
			ok(!JSON.stringify(events).includes("access-recorded") && !JSON.stringify(events).includes("refresh-"));
			// A refresh outside any session or run, such as model discovery's, is a process fact in the process journal.
			seed(-1000);
			const processRecords: PendingTelemetry[] = [];
			const releaseProcess = registerProcessTelemetrySink(
				{ sessionId: null, processId: "prc_auth-events", agent: { role: "main", id: "prc_auth-events" } },
				{ enqueue: (record) => Boolean(processRecords.push(record)) },
			);
			try {
				strictEqual((await open().resolveApiKey("alcf")).apiKey, "access-recorded");
			} finally {
				releaseProcess();
			}
			deepStrictEqual(
				processRecords.map((record) => record.kind),
				["auth.refreshed"],
			);
		});

		it("leaves the file byte-identical and reports no key when the refresh is rejected", async () => {
			seed(-1000);
			const before = readFileSync(path, "utf8");
			globalThis.fetch = (async () => new Response("invalid_grant", { status: 400 })) as typeof fetch;
			const storage = open();
			const resolved = await storage.resolveApiKey("alcf");
			strictEqual(resolved.apiKey, undefined);
			strictEqual(resolved.available, false);
			strictEqual(resolved.source, "stored-oauth");
			strictEqual(storage.status("alcf").available, false);
			strictEqual(readFileSync(path, "utf8"), before);
		});

		it("says a refresh that never reached the server was a network error and keeps the credential", async () => {
			seed(-1000);
			const before = readFileSync(path, "utf8");
			globalThis.fetch = (async () => {
				throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) });
			}) as typeof fetch;
			const storage = open();
			const resolved = await storage.resolveApiKey("alcf");
			strictEqual(resolved.available, false);
			ok(/network error/.test(resolved.detail ?? ""), String(resolved.detail));
			ok(!/again\./.test(resolved.detail ?? ""), String(resolved.detail));
			strictEqual(readFileSync(path, "utf8"), before);
		});

		it("keeps the committed credential when the refreshed token cannot be written", async () => {
			seed(-1000);
			globalThis.fetch = (async () => globusResponse("access-unwritable")) as typeof fetch;
			const committed = readFileSync(path, "utf8");
			const backend = new FileAuthStorageBackend(path);
			const storage = new AuthStorage({
				read: () => backend.read(),
				withLock: (fn) => backend.withLock(fn),
				withLockAsync: (fn, options) =>
					backend.withLockAsync(async (current) => {
						const out = await fn(current);
						if (out.next !== undefined) throw new Error("ENOSPC: no space left on device");
						return out;
					}, options),
			});
			const resolved = await storage.resolveApiKey("alcf");
			strictEqual(resolved.apiKey, undefined, "an unpersisted rotation is not advertised");
			strictEqual(readFileSync(path, "utf8"), committed);
			const kept = storage.get("alcf");
			ok(kept?.type === "oauth" && kept.access === "old-access", "the committed credential is still the one in memory");
		});

		it("propagates an abort instead of reporting a missing key", async () => {
			seed(-1000);
			const controller = new AbortController();
			globalThis.fetch = ((_url: unknown, init?: RequestInit) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
					controller.abort(new Error("operator cancelled"));
				})) as typeof fetch;
			await rejects(open().resolveApiKey("alcf", { signal: controller.signal }), /operator cancelled/);
		});

		it("logs in through ALCF using the callback shape the CLI and TUI implement", async () => {
			globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
				calls.push({ url: String(url), body: String(init?.body) });
				return globusResponse("access-login");
			}) as typeof fetch;
			const events: string[] = [];
			const storage = open();
			await storage.login("alcf", {
				onAuth: ({ url }) => events.push(`auth:${new URL(url).searchParams.get("client_id")}`),
				onDeviceCode: () => events.push("device"),
				onPrompt: async () => {
					events.push("prompt");
					return "x";
				},
				onSelect: async () => undefined,
				onManualCodeInput: async () => "https://auth.globus.org/v2/web/auth-code?code=abc123",
				onProgress: (message) => events.push(`progress:${message.slice(0, 10)}`),
			});
			deepStrictEqual(events, ["auth:58fdd3bc-e1c3-4ce5-80ea-8d6b87cfb944", "progress:Exchanging"]);
			ok(calls[0]?.body.includes("code=abc123"));
			const stored = storage.get("alcf");
			strictEqual(stored?.type, "oauth");
			strictEqual(storage.damageReason(), null);
			deepStrictEqual(
				storage.getOAuthProviders().map((p) => p.id),
				["alcf", "anthropic-max", "openai-codex"],
			);
		});

		it("refreshes Pi's own Anthropic OAuth the same way, offline", async () => {
			writeFileSync(
				path,
				[
					"version: 2",
					"entries:",
					"  anthropic-max:",
					"    type: oauth",
					"    access: sk-ant-oat01-old",
					"    refresh: refresh-old",
					`    expires: ${Date.now() - 1000}`,
					"    updatedAt: 2026-01-01T00:00:00.000Z",
					"",
				].join("\n"),
			);
			globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
				calls.push({ url: String(url), body: String(init?.body) });
				return new Response(
					JSON.stringify({ access_token: "sk-ant-oat01-new", refresh_token: "refresh-new", expires_in: 3600 }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}) as typeof fetch;
			const resolved = await open().resolveApiKey("anthropic-max");
			strictEqual(resolved.apiKey, "sk-ant-oat01-new");
			strictEqual(calls.length, 1);
			ok(calls[0]?.url.includes("oauth/token"), calls[0]?.url);
		});
	});
});

describe("provider transport", () => {
	const temporaryDirectories: string[] = [];

	afterEach(() => {
		for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
	});

	function completionResponse(text: string, headers?: Record<string, string>): Response {
		const chunks = [
			{ model: "wire-model", choices: [{ index: 0, delta: { content: text } }] },
			{
				model: "wire-model",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			},
		];
		const body = [...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}`), "data: [DONE]", ""].join("\n\n");
		return new Response(body, {
			status: 200,
			headers: { "content-type": "text/event-stream", ...Object.fromEntries(new Headers(headers)) },
		});
	}

	function inertOverlayHandle(onHide?: () => void): OverlayHandle {
		return {
			hide: () => onHide?.(),
			setHidden: () => undefined,
			isHidden: () => false,
			focus: () => undefined,
			unfocus: () => undefined,
			isFocused: () => true,
			getBounds: () => undefined,
		};
	}

	// biome-ignore lint/suspicious/noControlCharactersInRegex: strips the picker's ANSI styling
	const ANSI_PATTERN = /\u001b\[[0-9;]*m/gu;

	interface GeminiStub {
		url: string;
		requests: Array<{ path: string; key: string | undefined }>;
		close(): Promise<void>;
	}

	/** A local Gemini model listing: two pages for "gem-test-key", 403 for any other key. */
	async function startGeminiStub(): Promise<GeminiStub> {
		const requests: GeminiStub["requests"] = [];
		const server = createServer((request, response) => {
			const key = request.headers["x-goog-api-key"];
			requests.push({ path: request.url ?? "", key: typeof key === "string" ? key : undefined });
			if (key !== "gem-test-key") {
				response.writeHead(403, "Forbidden").end();
				return;
			}
			const secondPage = new URL(request.url ?? "/", "http://stub").searchParams.get("pageToken") === "page-2";
			const body = secondPage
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
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address() as AddressInfo;
		return {
			url: `http://127.0.0.1:${address.port}`,
			requests,
			close: () => new Promise((resolve) => server.close(() => resolve())),
		};
	}

	async function captureStream(
		stream: NodeJS.WriteStream,
		run: () => Promise<number>,
	): Promise<{ code: number; output: string }> {
		const written: string[] = [];
		const original = stream.write.bind(stream);
		stream.write = ((chunk: string | Uint8Array) => {
			written.push(String(chunk));
			return true;
		}) as typeof stream.write;
		try {
			const code = await run();
			return { code, output: written.join("") };
		} finally {
			stream.write = original;
		}
	}

	const captureStdout = (run: () => Promise<number>) => captureStream(process.stdout, run);
	const captureStderr = (run: () => Promise<number>) => captureStream(process.stderr, run);

	describe("provider transport boundary", () => {
		it("applies a model-picker selection for the session on Enter", () => {
			const settings = structuredClone(DEFAULT_SETTINGS) as PancodeSettings;
			settings.chat.connection = "old-target";
			settings.chat.model = "old-model";
			const transitions: { state: OverlayState; handle: OverlayHandle | null } = { state: "closed", handle: null };
			const captured: { modelView?: ModelOverlayView; scopeDeps?: OpenModelScopeOverlayDeps } = {};
			const closeOverlay = (): void => {
				if (transitions.state === "closed") return;
				const handle = transitions.handle;
				transitions.state = "closed";
				transitions.handle = null;
				handle?.hide();
			};
			const selectors = createOverlayModelSelectors({
				tui: { requestRender: () => undefined } as TUI,
				transitions,
				providers: { list: () => [] } as unknown as ProvidersContract,
				bus: {} as TelemetryHub,
				refreshFooter: () => undefined,
				notify: () => undefined,
				closeOverlay,
				getSettings: () => settings,
				onSelectModel: (ref, scope) => {
					strictEqual(scope, "session");
					settings.chat.connection = ref.connection;
					settings.chat.model = ref.model;
				},
				openModelOverlay: (_tui, deps) => {
					captured.modelView = new ModelOverlayView(
						[selectableModelRow()],
						{ totalModels: 1, connections: 1, localModels: 1, cloudModels: 0, activeRef: "old-target/old-model" },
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
			strictEqual(transitions.state, "closed", "Enter must apply without a scope card");
			strictEqual(captured.scopeDeps, undefined);
			strictEqual(settings.chat.connection, "next-target");
			strictEqual(settings.chat.model, "next-model");
		});

		it("selects canonical built-in runtimes once", () => {
			const registry = createRuntimeRegistry();
			registerBuiltinRuntimes(registry);
			ok(registry.get("lmstudio") !== null);
			ok(registry.get("ollama") !== null);
			strictEqual(registry.list().filter((runtime) => runtime.id === "lmstudio").length, 1);
			strictEqual(registry.get("not-installed"), null);
		});

		it("declares the Claude CLI agent loop without changing its subscription identity", () => {
			strictEqual(claudeCodeRuntime.kind, "subprocess");
			strictEqual(claudeCodeRuntime.auth, "claude-cli");
			strictEqual(isOrchestratorEligibleRuntime(claudeCodeRuntime), false);
			strictEqual(claudeCodeRuntime.externalAgentLoop?.tools, "externally-governed-unobserved");
			strictEqual(claudeCodeRuntime.externalAgentLoop?.network, "externally-governed-unobserved");
			strictEqual(claudeCodeRuntime.externalAgentLoop?.budget, "external-one-shot");
			strictEqual(claudeCodeRuntime.externalAgentLoop?.generatingRetry, "allowed");
			const registry = createRuntimeRegistry();
			registerBuiltinRuntimes(registry);
			const groups = new Map(listProviderSupportEntries(registry.list()).map((entry) => [entry.runtimeId, entry.group]));
			strictEqual(groups.get("claude-code"), "subscription");
			strictEqual(groups.get("pi-cli"), "external-worker");
		});

		it("projects only model quirks consumed by the engine", () => {
			deepStrictEqual(
				extractLocalModelQuirks({
					kvCache: { kQuant: "q8_0", vQuant: "q4_0" },
					sampling: {
						thinking: { temperature: 0.6, maxTokens: 32_768 },
						instruct: { topP: 0.9, maxTokens: 4_096 },
					},
					thinking: { mechanism: "on-off" },
				}),
				{
					sampling: {
						thinking: { temperature: 0.6 },
						instruct: { topP: 0.9 },
					},
					thinking: { mechanism: "on-off" },
				},
			);
		});

		it("sends one normalized OpenAI-compatible request and returns the streamed answer", async () => {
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
			const context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] } as unknown as Context;
			for await (const event of openAICompletionsApiProvider.streamSimple(model, context, {
				apiKey: "test-key",
				onPayload: (value) => {
					payload = value as Record<string, unknown>;
					return undefined;
				},
				fetch: async (input) => {
					requestUrl = String(input);
					return completionResponse("wire-ok");
				},
			})) {
				events.push(event);
			}
			strictEqual(requestUrl, "http://localhost:1234/v1/chat/completions");
			strictEqual(payload?.model, "wire-model");
			ok(Array.isArray(payload?.messages));
			const done = events.find((event) => event.type === "done");
			ok(done?.type === "done");
			deepStrictEqual(done.message.content, [{ type: "text", text: "wire-ok" }]);
		});

		it("fails a partial-text stream that reaches EOF without a finish reason", async () => {
			const model = litellmRuntime.synthesizeModel(
				{ id: "gateway", runtime: "litellm", url: "http://gateway.invalid:4000" },
				"wire-model",
				null,
			) as Model<"openai-completions">;
			const context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] } as unknown as Context;
			const chunk = { model: "wire-model", choices: [{ index: 0, delta: { content: "partial answer" } }] };
			const result = await openAICompletionsApiProvider
				.streamSimple(model, context, {
					apiKey: "test-key",
					fetch: async () =>
						new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
							status: 200,
							headers: { "content-type": "text/event-stream" },
						}),
				})
				.result();
			strictEqual(result.stopReason, "error");
			ok(result.errorMessage?.includes("response is incomplete"), result.errorMessage);
			deepStrictEqual(result.content, [{ type: "text", text: "partial answer" }]);
		});

		it("reports the response model id, cache-read count and llama.cpp timings only when the stream carried them", async () => {
			const done = async (chunks: ReadonlyArray<Record<string, unknown>>, model?: Model<"openai-completions">) => {
				const target =
					model ??
					(synthesizeOpenAICompatModel({
						connection: { id: "local", runtime: "llamacpp", url: "http://llama.invalid:8080", lifecycle: "user-managed" },
						wireModelId: "wire-model",
						kb: null,
						defaultCapabilities: { ...EMPTY_CAPABILITIES, chat: true },
						provider: "llamacpp",
					}) as Model<"openai-completions">);
				const context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] } as unknown as Context;
				const body = [...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}`), "data: [DONE]", ""].join("\n\n");
				const result = await openAICompletionsApiProvider
					.streamSimple(target, context, {
						apiKey: "test-key",
						fetch: async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
					})
					.result();
				strictEqual(result.stopReason, "stop", result.errorMessage);
				return result;
			};
			const reported = await done([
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
			]);
			deepStrictEqual(reported.responseModelIdObservation, { state: "reported", reportedModelId: "served-model" });
			strictEqual(reported.usage.cacheReadField, "sent");
			strictEqual(reported.usage.cacheWriteField, "not-applicable");
			deepStrictEqual(reported.backendTimings, {
				promptTokens: 100,
				cachedTokens: 80,
				predictedTokens: 5,
				promptMs: 40,
				predictedMs: 100,
				source: "llamacpp-timings",
			});
			const silent = await done([
				{ choices: [{ index: 0, delta: { content: "ok" } }] },
				{
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				},
			]);
			deepStrictEqual(silent.responseModelIdObservation, { state: "not-reported" });
			strictEqual(silent.usage.cacheReadField, "omitted");
			strictEqual(silent.usage.cacheWriteField, "omitted");
			strictEqual(silent.backendTimings, undefined);
			// Astra r1-6: Pi normalizes DeepSeek's prompt_cache_hit_tokens, so presence must count it too.
			const deepseek = await done([
				{
					choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 10000, completion_tokens: 1, total_tokens: 10001, prompt_cache_hit_tokens: 8192 },
				},
			]);
			deepStrictEqual([deepseek.usage.cacheRead, deepseek.usage.cacheReadField], [8192, "sent"]);
			// Direct no-write local runtimes settle an omitted cache_write_tokens as a proven zero (never wire-sent);
			// gateways stay unknown on omission with provider total retained, and measure zero only when sent on wire.
			const omittedWriteChunks = [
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
				},
			];
			const localDirect = await done(omittedWriteChunks);
			strictEqual(localDirect.usage.cacheWriteField, "not-applicable");
			const localSettled = callSettlementFromMessage(localDirect, "none");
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
			const gatewayModel = litellmRuntime.synthesizeModel(
				{ id: "blade", runtime: "litellm", url: "http://blade.example:4000" },
				"mini/qwen4-35b-a3b",
				null,
			) as Model<"openai-completions">;
			const gatewayOmitted = await done(omittedWriteChunks, gatewayModel);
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
			const gatewayExplicitZero = await done(
				[
					{ model: "served-model", choices: [{ index: 0, delta: { content: "ok" } }] },
					{
						model: "served-model",
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
						usage: {
							prompt_tokens: 100,
							completion_tokens: 5,
							total_tokens: 105,
							prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 0 },
						},
					},
				],
				gatewayModel,
			);
			strictEqual(gatewayExplicitZero.usage.cacheWriteField, "sent");
			const gatewayExplicitSettled = callSettlementFromMessage(gatewayExplicitZero, "none");
			deepStrictEqual(
				[
					gatewayExplicitSettled.usage?.input,
					gatewayExplicitSettled.usage?.cacheRead,
					gatewayExplicitSettled.usage?.cacheWrite,
					gatewayExplicitSettled.cache.verdict,
				],
				[
					{ kind: "measured", value: 20, source: "provider" },
					{ kind: "measured", value: 80, source: "provider" },
					{ kind: "measured", value: 0, source: "provider" },
					"hot",
				],
			);
		});

		it("applies LiteLLM request controls and records its physical route", async () => {
			const model = litellmRuntime.synthesizeModel(
				{
					id: "blade",
					runtime: "litellm",
					url: "http://blade.example:4000",
					litellm: {
						request: {
							tags: ["homelab"],
							timeoutSeconds: 90,
							streamTimeoutSeconds: 180,
							numRetries: 1,
						},
					},
				},
				"dynamo/qwen3.8-27b",
				null,
			) as Model<"openai-completions">;
			let requestHeaders = new Headers();
			const events: AssistantMessageEvent[] = [];
			const context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] } as unknown as Context;
			for await (const event of openAICompletionsApiProvider.streamSimple(model, context, {
				apiKey: "test-key",
				sessionId: "session-stable-1234",
				fetch: async (_input, init) => {
					requestHeaders = new Headers(init?.headers);
					return completionResponse("gateway-ok", {
						"x-litellm-call-id": "call-1",
						"x-litellm-model-group": "dynamo/qwen3.8-27b",
						"x-litellm-model-name": "openai/qwen3.8-27b",
						"x-litellm-model-api-base": "http://user:secret@dynamo.example:1234/v1?token=secret",
						"x-litellm-model-id": "deployment-1",
						"x-litellm-attempted-fallbacks": "0",
						"x-litellm-attempted-retries": "0",
						"x-litellm-overhead-duration-ms": "1.4",
					});
				},
			})) {
				events.push(event);
			}
			strictEqual(requestHeaders.get("x-litellm-tags"), "pancode,homelab");
			strictEqual(requestHeaders.get("x-litellm-session-id"), "session-stable-1234");
			strictEqual(requestHeaders.get("x-litellm-timeout"), "90");
			strictEqual(requestHeaders.get("x-litellm-stream-timeout"), "180");
			strictEqual(requestHeaders.get("x-litellm-num-retries"), "1");
			const done = events.find((event) => event.type === "done");
			ok(done?.type === "done");
			deepStrictEqual(done.message.gatewayRouting, {
				gateway: "litellm",
				callId: "call-1",
				modelGroup: "dynamo/qwen3.8-27b",
				modelName: "openai/qwen3.8-27b",
				apiBaseHost: "dynamo.example:1234",
				deploymentId: "deployment-1",
				attemptedFallbacks: 0,
				attemptedRetries: 0,
				overheadMs: 1.4,
			});
		});

		it("fails a LiteLLM physical route once with an actionable model-selection error", async () => {
			const model = litellmRuntime.synthesizeModel(
				{ id: "blade", runtime: "litellm", url: "http://blade.example:4000" },
				"dynamo/qwen3.8-27b",
				null,
			) as Model<"openai-completions">;
			let requests = 0;
			let failure = "";
			const context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] } as unknown as Context;
			try {
				for await (const event of openAICompletionsApiProvider.streamSimple(model, context, {
					apiKey: "test-key",
					fetch: async () => {
						requests += 1;
						return new Response(JSON.stringify({ error: { message: "unavailable", type: "server_error" } }), {
							status: 503,
							headers: { "content-type": "application/json" },
						});
					},
				})) {
					if (event.type === "error") failure = event.error.errorMessage ?? "";
				}
			} catch (error) {
				failure = error instanceof Error ? error.message : String(error);
			}
			strictEqual(requests, 1);
			ok(failure.includes("unavailable"), failure);
			ok(failure.includes("dynamo/qwen3.8-27b"), failure);
			ok(failure.includes("connection 'blade'"), failure);
			ok(failure.includes("/model"), failure);
			ok(failure.includes("did not substitute"), failure);
		});

		it("restores the provider error body that the SDK truncated and keeps route advice visible", async () => {
			const model = litellmRuntime.synthesizeModel(
				{ id: "blade", runtime: "litellm", url: "http://blade.example:4000" },
				"dynamo/qwen3.8-27b",
				null,
			) as Model<"openai-completions">;
			const detail = `${"x".repeat(20_000)}TAIL-EVIDENCE`;
			let failure = "";
			const context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] } as unknown as Context;
			for await (const event of openAICompletionsApiProvider.streamSimple(model, context, {
				apiKey: "test-key",
				fetch: async () =>
					new Response(JSON.stringify({ error: { message: detail, type: "server_error" } }), {
						status: 503,
						headers: { "content-type": "application/json" },
					}),
			})) {
				if (event.type === "error") failure = event.error.errorMessage ?? "";
			}
			ok(failure.includes("TAIL-EVIDENCE"), failure.slice(-300));
			ok(!failure.includes("[truncated"), failure.slice(-300));
			ok(presentProviderError(failure).includes("select a different route with /model"));
			// A body that is not the one the SDK truncated never rewrites its diagnostic.
			const capped = `503: ${"y".repeat(4000)}... [truncated 9 chars]`;
			strictEqual(restoreTruncatedErrorBody(capped, JSON.stringify({ error: { message: detail } })), capped);
		});

		it("does not claim structured output when LiteLLM publishes no capability metadata", () => {
			strictEqual(litellmRuntime.defaultCapabilities.structuredOutputs, "none");
		});

		it("uses only a gateway route's max_input_tokens as its serving window", () => {
			strictEqual(capabilitiesFromLiteLLMModelInfo({ max_tokens: 1_048_576 }).contextWindow, undefined);
			strictEqual(
				capabilitiesFromLiteLLMModelInfo({ max_tokens: 1_048_576, max_input_tokens: 880_128 }).contextWindow,
				880_128,
			);
			// PV-7: an output limit equal to the window is the gateway's filler, not the model's limit.
			strictEqual(
				capabilitiesFromLiteLLMModelInfo({ max_input_tokens: 262_144, max_output_tokens: 262_144 }).maxTokens,
				undefined,
			);
		});

		it("aggregates a LiteLLM alias to capabilities guaranteed by every deployment", () => {
			const strong = capabilitiesFromLiteLLMModelInfo({
				mode: "chat",
				max_input_tokens: 262_144,
				max_output_tokens: 65_536,
				supports_function_calling: true,
				supports_vision: true,
				supports_response_schema: true,
			});
			const narrow = capabilitiesFromLiteLLMModelInfo({
				mode: "chat",
				max_input_tokens: 131_072,
				max_output_tokens: 32_768,
				supports_function_calling: true,
				supports_vision: false,
				supports_response_schema: false,
			});
			deepStrictEqual(aggregateLiteLLMCapabilities([strong, narrow]), {
				chat: true,
				tools: true,
				vision: false,
				structuredOutputs: "none",
				contextWindow: 131_072,
				maxTokens: 32_768,
			});
		});

		it("reports an unavailable probe instead of inventing a healthy target", async () => {
			const runtime = makeOpenAICompatRuntime({
				id: "contract-runtime",
				displayName: "Contract Runtime",
				provider: "contract",
				auth: "none",
				tier: "protocol",
				defaultCapabilities: { ...EMPTY_CAPABILITIES, chat: true },
			});
			const result = await runtime.probe?.(
				{ id: "missing-url", runtime: runtime.id },
				{ credentialsPresent: new Set(), httpTimeoutMs: 100 },
			);
			strictEqual(result?.ok, false);
			ok((result?.error?.length ?? 0) > 0);
			strictEqual(result?.models, undefined);
		});

		it("authenticates Anthropic-compatible setup probes with the resolved target key", async (t) => {
			t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
				const headers = new Headers(init.headers);
				strictEqual(headers.get("x-api-key"), "target-test-key");
				strictEqual(headers.get("anthropic-version"), "2023-06-01");
				strictEqual(headers.get("authorization"), null);
				return new Response(JSON.stringify({ data: [{ id: "claude-model" }] }));
			});
			const connection = { id: "keyed", runtime: "anthropic-compat", url: "http://localhost:8080" };
			const ctx = { credentialsPresent: new Set<string>(), httpTimeoutMs: 100, authToken: "target-test-key" };
			strictEqual((await anthropicCompatRuntime.probe?.(connection, ctx))?.ok, true);
			deepStrictEqual(await anthropicCompatRuntime.probeModels?.(connection, ctx), ["claude-model"]);
		});

		it("loads configured runtime packages for providers and worker rehydration", async () => {
			const env = await isolatePancodeEnv("pancode-runtime-packages-");
			const workerRegistry = getRuntimeRegistry();
			const previous = workerRegistry.list();
			try {
				mkdirSync(join(pancodeConfigDir(), "runtimes"), { recursive: true });
				const packageFile = join(pancodeConfigDir(), "runtimes", "runtime-package.mjs");
				writeFileSync(
					packageFile,
					`export const pancodeRuntimes = [{
				id: "contract-package", displayName: "Contract Package", kind: "http",
				apiFamily: "openai-completions", auth: "none", defaultCapabilities: { chat: true },
				synthesizeModel: (_target, wireModelId) => ({ id: wireModelId, provider: "contract-package" })
			}];\n`,
				);
				ensurePancodeState();
				updateSettings((settings) => {
					settings.integrations.providerPackages = [packageFile];
				});
				const registry = createRuntimeRegistry();
				deepStrictEqual(await loadPluginRuntimes(registry, readSettings()), ["contract-package"]);
				ok(registry.get("contract-package"));
				const workerRuntime = await resolveWorkerRuntime("contract-package");
				ok(workerRuntime);
				strictEqual(workerRuntime.synthesizeModel({ id: "target", runtime: workerRuntime.id }, "model", null).id, "model");
			} finally {
				workerRegistry.clear();
				for (const descriptor of previous) workerRegistry.register(descriptor);
				env.restore();
			}
		});

		it("loads a valid runtime plugin from a directory", async () => {
			const directory = mkdtempSync(join(tmpdir(), "pancode-runtime-plugin-"));
			temporaryDirectories.push(directory);
			writeFileSync(
				join(directory, "contract-plugin.js"),
				`export default {
				id: "contract-plugin", displayName: "Contract Plugin", kind: "http",
				apiFamily: "openai-completions", auth: "none",
				defaultCapabilities: { chat: true },
				synthesizeModel: (_target, wireModelId) => ({ id: wireModelId, provider: "contract-plugin" })
			};\n`,
				"utf8",
			);
			const registry = createRuntimeRegistry();
			deepStrictEqual(await registry.loadFromDir(directory), ["contract-plugin"]);
			const plugin = registry.get("contract-plugin");
			ok(plugin !== null);
			strictEqual(plugin.synthesizeModel({ id: "target", runtime: plugin.id }, "model", null).id, "model");
		});
		it("lists only the Gemini models a key can generate with, across pages, and sends nothing without a key", async () => {
			const stub = await startGeminiStub();
			const saved = { GOOGLE_API_KEY: process.env.GOOGLE_API_KEY, GEMINI_API_KEY: process.env.GEMINI_API_KEY };
			try {
				const connection = { id: "gem", runtime: "google", url: `${stub.url}/v1beta` };
				const ctx = (authToken?: string) => ({
					credentialsPresent: new Set<string>(),
					httpTimeoutMs: 2000,
					...(authToken ? { authToken } : {}),
				});
				const listed = await googleRuntime.probe?.(connection, ctx("gem-test-key"));
				strictEqual(listed?.ok, true);
				deepStrictEqual(listed?.models, ["gemini-a", "gemini-b"]);
				deepStrictEqual(listed?.modelLabels, { "gemini-b": "Gemini B" });
				deepStrictEqual(stub.requests, [
					{ path: "/v1beta/models?pageSize=1000", key: "gem-test-key" },
					{ path: "/v1beta/models?pageSize=1000&pageToken=page-2", key: "gem-test-key" },
				]);

				const refused = await googleRuntime.probe?.(connection, ctx("bad-key"));
				strictEqual(refused?.ok, false);
				strictEqual(refused?.authFailed, true);
				strictEqual(refused?.failureKind, "authentication");
				strictEqual(refused?.error, "the Gemini API refused the key (HTTP 403: Forbidden)");

				delete process.env.GOOGLE_API_KEY;
				delete process.env.GEMINI_API_KEY;
				const before = stub.requests.length;
				const keyless = await googleRuntime.probe?.(connection, ctx());
				strictEqual(keyless?.failureKind, "missing");
				strictEqual(stub.requests.length, before, "a keyless listing must not reach the API");
			} finally {
				for (const [name, value] of Object.entries(saved)) {
					if (value === undefined) delete process.env[name];
					else process.env[name] = value;
				}
				await stub.close();
			}
		});

		it("words the catalog fallback in `models` and lets a live Gemini list replace the catalog", async () => {
			const env = await isolatePancodeEnv("pancode-models-fallback-");
			const stub = await startGeminiStub();
			try {
				updateSettings((settings) => {
					settings.connections.push({
						id: "gem",
						runtime: "google",
						url: `${stub.url}/v1beta`,
						defaultModel: "gemini-unlisted",
					});
				});
				process.env.GOOGLE_API_KEY = "bad-key";
				const refused = await captureStdout(() => runModelsCommand(["--connection", "gem"]));
				ok(refused.output.includes("gemini-2.5-pro"), `the catalog is the fallback:\n${refused.output}`);
				ok(
					refused.output.includes(
						"gem: provider catalog, not verified live: the Gemini API refused the key (HTTP 403: Forbidden)",
					),
					refused.output,
				);

				process.env.GOOGLE_API_KEY = "gem-test-key";
				const live = await captureStdout(() => runModelsCommand(["--connection", "gem", "--json"]));
				const rows = JSON.parse(live.output) as Array<{
					connectionId: string;
					modelId: string;
					source: string;
					note?: string;
					thinkingLevels?: string[];
				}>;
				deepStrictEqual(
					rows.map((row) => [row.connectionId, row.modelId, row.source, row.note]),
					[
						["gem", "gemini-a", "live", undefined],
						["gem", "gemini-b", "live", undefined],
					],
				);
				// Each row names the thinking levels its route offers, as ACP advertises them (bt-20 papercut 1).
				ok(
					rows.every((row) => (row.thinkingLevels?.length ?? 0) > 0),
					live.output,
				);

				// A live list judges the default model too, where the catalog used to excuse it.
				const loaded = await loadDomains([ConfigDomainModule, ProvidersDomainModule]);
				try {
					const providers = loaded.getContract("providers");
					await providers?.probeAllLive();
					const status = providers?.list().find((entry) => entry.connection.id === "gem");
					strictEqual(status?.health.status, "degraded");
					strictEqual(status?.health.lastError, "default model 'gemini-unlisted' is not advertised by the connection");
				} finally {
					await loaded.stop();
				}

				process.env.GOOGLE_API_KEY = "bad-key";
				const stale = await captureStdout(() => runModelsCommand(["--connection", "gem"]));
				ok(
					stale.output.includes("gem: cached list, not verified live: the Gemini API refused the key (HTTP 403: Forbidden)"),
					stale.output,
				);
			} finally {
				await stub.close();
				env.restore();
			}
		});

		it("checks a `connections use` model against the key's live list and words the catalog fallback", async () => {
			const env = await isolatePancodeEnv("pancode-targets-use-live-");
			const stub = await startGeminiStub();
			try {
				updateSettings((settings) => {
					for (const id of ["gem", "gem-refused"]) {
						settings.connections.push({ id, runtime: "google", url: `${stub.url}/v1beta`, defaultModel: "gemini-a" });
					}
				});
				process.env.GOOGLE_API_KEY = "gem-test-key";
				const unlisted = await captureStderr(() => runConnectionsCommand(["use", "gem", "--model", "gemini-2.5-pro"]));
				strictEqual(unlisted.code, 1);
				ok(
					unlisted.output.includes("connection 'gem' does not list model 'gemini-2.5-pro' for chat (probe inventory)"),
					unlisted.output,
				);
				strictEqual((await captureStderr(() => runConnectionsCommand(["use", "gem", "--model", "gemini-b"]))).code, 0);

				process.env.GOOGLE_API_KEY = "bad-key";
				const fallback = await captureStderr(() =>
					runConnectionsCommand(["use", "gem-refused", "--model", "gemini-2.5-pro"]),
				);
				strictEqual(fallback.code, 0, fallback.output);
				ok(
					fallback.output.includes(
						"warning: model list for connection 'gem-refused' is the provider catalog, not verified live: the Gemini API refused the key (HTTP 403: Forbidden)",
					),
					fallback.output,
				);
			} finally {
				await stub.close();
				env.restore();
			}
		});

		it("refuses a configure model the key's live list lacks, and says when only the catalog checked it", async () => {
			const env = await isolatePancodeEnv("pancode-configure-live-");
			const stub = await startGeminiStub();
			const configure = (id: string) =>
				captureStderr(() =>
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
			try {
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
			} finally {
				await stub.close();
				env.restore();
			}
		});

		it("puts the fallback note where the model picker names a row's source", () => {
			const view = new ModelOverlayView(
				[{ ...selectableModelRow(), source: "catalog", sourceNote: "provider catalog, not verified live: HTTP 503" }],
				{ totalModels: 1, connections: 1, localModels: 0, cloudModels: 1, activeRef: "" },
				() => undefined,
				undefined,
				() => undefined,
			);
			// The runtime fact, where the source is named, is part of the picker's full detail pane.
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
	});
});

describe("quota tui", () => {
	function accounts(): UsageSnapshot[] {
		return [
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
	}
	const plain = (lines: readonly string[]) => lines.map(stripTerminalSequences).join("\n");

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
		strictEqual(reads, 0, "render stack must not invoke a provider");
		await setImmediate();
		strictEqual(reads, 1);
		strictEqual(updates, 1);
		const summary = feed.peek();
		match(summary ?? "", /Copilot.*Local \$0.00/);
		feed.peekSnapshots();
		await setImmediate();
		strictEqual(reads, 1, "clock zero is a valid successful read time");
		next = accounts().map((snapshot) => ({ ...snapshot, stale: true }));
		now = 101;
		feed.peek();
		feed.peekSnapshots();
		await setImmediate();
		strictEqual(reads, 2);
		strictEqual(feed.peek(), summary);
		strictEqual(updates, 2, "staleness must repaint even when the percentage summary is unchanged");
		ok(feed.peekSnapshots()[0]?.stale);
		now = 202;
		feed.peekSnapshots();
		feed.dispose();
		await setImmediate();
		strictEqual(reads, 2);
		strictEqual(updates, 2);
	});

	test("the welcome usage row meters connected accounts and folds in compact and narrow layouts", () => {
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
			for (const width of [48, 120]) doesNotMatch(plain(banner.render(width)), /usage {2,}|Claude/);
			strictEqual(quotaReads, 0, "compact does not read hidden subscription data");
			for (const style of ["standard", "detailed"] as const) {
				settings.interface.outputDetail = style;
				for (const width of [48, 60, 80, 120, 160, 220]) {
					const rendered = banner.render(width);
					const text = plain(rendered);
					// The usage row leads with a meter and names accounts until the row is full, dropping whole accounts.
					match(text, /usage {6}\S+ Claude 5h 6%\/wk 9%/u, `${style} at ${width} columns`);
					const usageRow = text.split("\n").find((line) => /usage {6}/u.test(line)) ?? "";
					ok(!usageRow.includes("…"), `${width}: no account is cut mid-word: ${usageRow}`);
					if (width >= 220)
						for (const name of ["Claude", "Codex", "Copilot", "Local $0.00"]) ok(text.includes(name), `${width}: ${text}`);
					ok(text.search(/awareness {2}/u) < text.search(/usage {6}/u), "usage follows awareness");
					ok(rendered.every((line) => visibleWidth(line) <= width));
				}
			}
			settings.interface.outputDetail = "detailed";
			for (const width of [36, 40]) {
				const rendered = banner.render(width);
				ok(rendered.every((line) => visibleWidth(line) <= width));
			}
			quota = "Codex wk 81% · Local $0.00";
			match(plain(banner.render(120)), /81%/);
			const readsBeforeFold = quotaReads;
			settings.interface.outputDetail = "compact";
			doesNotMatch(plain(banner.render(120)), /usage {2,}|81%/);
			strictEqual(quotaReads, readsBeforeFold);
		} finally {
			banner.dispose();
		}
	});

	test("footer keeps unassociated accounts out of compact rows and the dashboard", () => {
		let columns = 160;
		let notices: { key: string | null; id: string; level: "error"; text: string; addedAt: number; expiresAt: null }[] =
			[];
		const footer = buildFooterDashboard({
			providers: { list: () => [] } as never,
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
			// Standard keeps its hint row from 44 columns up, so the composer does not move.
			strictEqual(narrow.length, 2);
			doesNotMatch(plain(narrow), /Codex|weekly/);
			ok(narrow.every((line) => visibleWidth(line) <= 50));
			columns = 160;
			notices = [
				{ key: null, id: "error", level: "error", text: "Connection lost", addedAt: Date.now(), expiresAt: null },
			];
			footer.refresh();
			match(plain(footer.view.render(160)), /Connection lost/);
			footer.toggleExpanded();
			const glance = plain(footer.view.render(160));
			// Account limits live in /usage; the open deck never leaks unassociated accounts and keeps Alt+U fold.
			doesNotMatch(glance, /Codex · Weekly|not reported by provider|\/cost/);
			match(glance, /Alt\+U fold/);
		} finally {
			footer.dispose();
		}
	});

	test("usage replaces cost in parsing, dispatch, autocomplete, and Escape routing", async () => {
		deepStrictEqual(parseSlashCommand("/usage"), { kind: "usage" });
		strictEqual(parseSlashCommand("/usage extra").kind, "usage-error");
		deepStrictEqual(parseSlashCommand("/cost"), { kind: "usage" });
		let opened = 0;
		await dispatchSlashCommand(parseSlashCommand("/usage"), {
			openUsage: () => {
				opened++;
			},
		} as SlashCommandContext);
		strictEqual(opened, 1);
		const completions = createSlashCommandAutocompleteProvider({ fdPath: null });
		const result = await completions.getSuggestions(["/us"], 0, 3, { signal: new AbortController().signal });
		ok(result?.items.some((item) => item.value.includes("usage")));
		let closed = 0;
		const deps = {
			closeOverlay: () => {
				closed++;
			},
		} as OverlayKeyDeps;
		strictEqual(
			routeOverlayKey("\x1b[B", "usage", deps, () => false),
			false,
			"scroll keys reach the overlay",
		);
		strictEqual(
			routeOverlayKey("\x1b", "usage", deps, () => false),
			true,
		);
		strictEqual(closed, 1);
	});

	test("usage overlay shows account details and live session totals, scrolls, resizes, and releases ownership", () => {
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
			for (const update of updates) update();
		};
		const telemetry = {
			subscribe: (callback: typeof listener) => {
				listener = callback;
				callback?.(snapshot);
				return () => {
					unsubscribed++;
				};
			},
			read: {
				live: () => view,
				health: () => null,
				quota: () => ({ providers: quotaRows(quota) }),
				subscribe: (_topic: string, update: () => void) => {
					updates.add(update);
					return () => updates.delete(update);
				},
			},
		} as unknown as TelemetryContract;
		const tui = {
			terminal: {
				setTitle: (title: string) => titles.push(title),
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
		// /usage reads the tier from the policy table.
		setPresentationTier("detailed");
		const handle = openUsageOverlay(tui, telemetry);
		// The engine overlay is a zero-row focus proxy; the composer draws the
		// docked frame, so the test renders the dock's top entry at the terminal height.
		const frame = dockTop(tui)?.frame as unknown as Component | undefined;
		const render = (width = 100, height = 100) => {
			rows = height;
			options?.visible?.(width, height);
			const lines = frame?.render(width) ?? [];
			ok(lines.length <= height);
			ok(lines.every((line) => visibleWidth(line) <= width));
			return plain(lines);
		};
		// The dock holds 16 body rows, so the accounts list is read page by page.
		const scrolled = (): string => {
			const pages = [render()];
			for (let page = 0; page < 20; page++) {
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

			const codex = text.slice(text.indexOf("Codex"), text.indexOf("Copilot"));
			// The row label, not any "5h": a weekly reset rendered as "4d 15h" also contains it.
			doesNotMatch(codex, /│ 5h · /);
			quota = accounts().map((entry) =>
				entry.providerId === "codex" ? { ...entry, stale: true, message: "refresh failed", retryAfterSeconds: 30 } : entry,
			);
			match(scrolled(), /STALE · Codex/);
			match(scrolled(), /retry after 30.0s/);
			const before = renders;
			listener?.(snapshot);
			ok(renders > before);
			frame?.handleInput?.("3");
			match(render(), /Session ─.* this session, every branch/);
			render(40, 12);
			// Twelve rows leave the dock five body rows, one of them content, so the
			// End and Home checks read a 16-row terminal.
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
					// A gateway that settles with usage but omits the cache read, as litellm did in the battle test.
					usage: { input: null, output: null, cacheRead: null },
					usd: null,
				}),
			);
			frame?.handleInput?.("3");
			const combined = scrolled();
			match(combined, /workers 2/);
			match(combined, /conversation 1/);
			match(combined, /System One.*1/);
			match(combined, /usage data\s+1 call had no usage data/);
			// An unreported cache read is unknown on this tab, never 0 (#434).
			match(combined, /cache read\s+≥0\s/);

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
		strictEqual(unsubscribed, 1);
		strictEqual(hidden, 1);
		strictEqual(titles.at(-1), "pancode");
	});

	test("footer producer follows selected runtime changes instead of picking the busiest account", () => {
		let connection = "claude";
		const criticalAccounts = (): UsageSnapshot[] =>
			accounts().map((account) =>
				account.providerId === "claude-code"
					? {
							...account,
							windows: account.windows.map((window) => (window.key === "weekly" ? { ...window, usedPct: 96 } : window)),
						}
					: account,
			);
		const footer = buildFooterDashboard({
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
			} as never,
			getSettings: () => ({
				...DEFAULT_SETTINGS,
				chat: { ...DEFAULT_SETTINGS.chat, connection: connection, model: null },
			}),
			getQuotaSnapshots: () => quotaRows(criticalAccounts()),
			getTerminalColumns: () => 160,
			getTerminalRows: () => 48,
			resolveCurrentBranch: async () => null,
		});
		try {
			match(plain(footer.view.render(160)), /weekly 96% used/);
			doesNotMatch(plain(footer.view.render(160)), /Codex|Copilot/);
			connection = "local";
			footer.refresh();
			doesNotMatch(plain(footer.view.render(160)), /weekly|Claude|Codex|Copilot/);
		} finally {
			footer.dispose();
		}
	});

	function quotaRows(
		snapshots: readonly UsageSnapshot[],
	): import("../../src/core/telemetry/dto.js").QuotaStateV1["providers"] {
		return snapshots.map((snapshot) => ({
			provider: snapshot.providerId,
			...quotaAccountDetails(quotaReadingFromSnapshot(snapshot, snapshot.fetchedAt ?? new Date(0).toISOString())),
			source: "poll",
			observedAt: snapshot.fetchedAt,
			stale: snapshot.stale ?? false,
			windows: snapshot.windows.map((window) => ({
				key: window.key,
				scope: window.scope ?? null,
				label: `${window.scope ? `${window.scope} ` : ""}${window.label}`,
				usedPct: { fact: { kind: "measured", value: window.usedPct, source: "provider" }, display: `${window.usedPct}%` },
				resetsAt: window.resetsAt,
				unit: window.unit ?? null,
				durationSeconds: window.durationSeconds ?? null,
				access: window.access ?? "unknown",
			})),
		}));
	}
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

	interface Row {
		name: string;
		provider: Provider;
		fault: keyof typeof FAULTS;
		expect: Partial<UsageSnapshot> & Pick<UsageSnapshot, "status" | "message">;
	}

	const CLAUDE_EXPIRED: Row["expect"] = { status: "expired", message: "Sign in with Claude Code again", windows: [] };
	const CODEX_EXPIRED: Row["expect"] = {
		status: "expired",
		message: "Run pancode auth login openai-codex again",
		windows: [],
	};
	const UNEXPECTED = { status: "error", message: "Unexpected usage response" } as const;
	const TRANSPORT = { status: "error", message: "getaddrinfo ENOTFOUND quota.test" } as const;
	const statuses = "reports other failing statuses and malformed JSON as errors";

	const rows: Row[] = [
		{ name: "maps 401 and 403 to an expired session", provider: "claude-code", fault: "auth401", expect: CLAUDE_EXPIRED },
		{ name: "maps 401 and 403 to an expired session", provider: "claude-code", fault: "auth403", expect: CLAUDE_EXPIRED },
		{ name: "maps 401 and 403 to an expired session", provider: "codex", fault: "auth401", expect: CODEX_EXPIRED },
		{ name: "maps 401 and 403 to an expired session", provider: "codex", fault: "auth403", expect: CODEX_EXPIRED },
		{
			name: "captures Retry-After when the usage endpoint rate limits the read",
			provider: "claude-code",
			fault: "rateLimited",
			expect: { status: "error", message: "HTTP 429", retryAfterSeconds: 42 },
		},
		{
			name: "captures Retry-After when the usage endpoint rate limits the read",
			provider: "codex",
			fault: "rateLimited",
			expect: { status: "error", message: "HTTP 429", retryAfterSeconds: 42 },
		},
		{
			name: "times out a body that stalls after the headers",
			provider: "codex",
			fault: "stalledBody",
			expect: { status: "error", message: "timeout after 100ms" },
		},
		{ name: statuses, provider: "claude-code", fault: "http503", expect: { status: "error", message: "HTTP 503" } },
		{ name: statuses, provider: "codex", fault: "http503", expect: { status: "error", message: "HTTP 503" } },
		{ name: statuses, provider: "claude-code", fault: "badJson", expect: UNEXPECTED },
		{ name: statuses, provider: "codex", fault: "badJson", expect: UNEXPECTED },
		{ name: statuses, provider: "claude-code", fault: "nonObject", expect: UNEXPECTED },
		{ name: statuses, provider: "codex", fault: "nonObject", expect: UNEXPECTED },
		{ name: statuses, provider: "claude-code", fault: "transport", expect: TRANSPORT },
		{ name: statuses, provider: "codex", fault: "transport", expect: TRANSPORT },
		{
			name: "reports missing credentials without spending a network call",
			provider: "claude-code",
			fault: "noCreds",
			expect: { status: "no_credentials", message: "No Claude Code credentials found" },
		},
		{
			name: "reports missing credentials without spending a network call",
			provider: "codex",
			fault: "noCreds",
			expect: { status: "no_credentials", message: "PanCode holds no OpenAI Codex OAuth credential" },
		},
	];

	test("each quota provider reports an expired session, a failing read and missing credentials in its own words", async () => {
		for (const row of rows) {
			const label = `${row.provider} ${row.fault}: ${row.name}`;
			const { fetch, calls } = stubFetch(FAULTS[row.fault]);
			const signedIn = row.fault !== "noCreds";
			const provider = PROVIDERS[row.provider](fetch, signedIn);
			if (!signedIn) assert.equal(await provider.detect(), false, label);
			const snapshot = await provider.fetch();
			for (const [key, value] of Object.entries(row.expect))
				assert.deepEqual(snapshot[key as keyof UsageSnapshot], value, `${label}: ${key}`);
			assert.equal(calls.length, signedIn ? 1 : 0, `${label}: requests`);
		}
	});

	test("copilot quota adapter maps finite requests, nano_aiu credits, per-bucket unlimited, and advisory vs authoritative honestly", async () => {
		assert.equal(quotaProviderIdForRuntime("copilot-sdk"), COPILOT_QUOTA_PROVIDER_ID);

		// 1. Finite authoritative premium requests + local timezone offset normalized to UTC ISO.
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
		assert.equal(snapshot.status, "ok");
		assert.equal(snapshot.plan, null);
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
		assert.equal(snapshot.credits?.usedPct, 40);
		assert.match(snapshot.credits?.display ?? "", /120\/300 premium requests used, 180 remaining \(authoritative/);
		assert.match(snapshot.credits?.display ?? "", /Chat: unlimited \(authoritative/);
		const reading = quotaReadingFromSnapshot(snapshot, NOW.toISOString());
		assert.equal(reading.status, "ok");

		// 2. nano_aiu credits scale by 1e9 with no legacy multiplier; -1 sentinel marks only that bucket unlimited.
		const creditEntries = parseCopilotQuotaResponse({
			providerQuotas: [
				{
					quotaId: "premium_interactions",
					compatibilityKey: "premium_interactions",
					unit: "nano_aiu",
					quantityKind: "authoritative_budget",
					observationKind: "account_snapshot",
					capacityState: "available",
					accessState: "allowed",
					entitledQuantity: 500_000_000_000,
					availableQuantity: 375_000_000_000,
					budgetMetadata: {
						entitlement: 500_000_000_000,
						consumed: 125_000_000_000,
						unlimited: false,
						resetAtEpochMs: Date.parse("2026-12-01T00:00:00.000Z"),
					},
				},
				{
					quotaId: "completions",
					compatibilityKey: "completions",
					unit: "requests",
					quantityKind: "authoritative_budget",
					observationKind: "account_snapshot",
					capacityState: "available",
					accessState: "allowed",
					entitledQuantity: -1,
				},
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

		// 3. Advisory balances, admission-state observations, and zero-denominator / percent-only snapshots never compute percent or claim unlimited.
		const nonAuthoritative = parseCopilotQuotaResponse({
			providerQuotas: [
				{
					quotaId: "advisory_credits",
					unit: "ai_credits",
					quantityKind: "advisory_balance",
					observationKind: "account_snapshot",
					capacityState: "available",
					accessState: "allowed",
					entitledQuantity: 100,
					availableQuantity: 40,
					budgetMetadata: { entitlement: 100, consumed: 60, remainingPercentage: 40 },
				},
				{
					quotaId: "admission_only",
					unit: "requests",
					quantityKind: "none",
					observationKind: "admission_state",
					capacityState: "exhausted",
					accessState: "denied",
				},
			],
			quotaSnapshots: {
				pct_only: {
					isUnlimitedEntitlement: false,
					entitlementRequests: 0,
					usedRequests: 0,
					remainingPercentage: 40,
				},
			},
		});
		assert.ok(nonAuthoritative !== null);
		const mappedNonAuth = mapCopilotQuotaEntries(nonAuthoritative);
		assert.deepEqual(mappedNonAuth.windows, []);
		assert.equal(mappedNonAuth.credits?.usedPct, null);
		assert.match(mappedNonAuth.credits?.display ?? "", /60\/100 AI credits used, 40 remaining \(advisory\)/);
		assert.match(mappedNonAuth.credits?.display ?? "", /Admission Only: exhausted \(admission state\)/);
		assert.doesNotMatch(mappedNonAuth.credits?.display ?? "", /Pct Only: unlimited/);
	});

	test("copilot quota RPC probe capability-detects absence, bounds timeout, and never retries errors in a loop", async () => {
		// Absent getQuota capability -> unsupported -> provider reports error/unknown without guessing.
		const absent = await readCopilotQuota({
			client: async () => ({
				getAuthStatus: async () => ({ isAuthenticated: true, login: "octocat" }),
				rpc: { account: {} },
			}),
		});
		assert.equal(absent.kind, "unsupported");
		const absentSnap = await createCopilotQuotaProvider({
			readAccount: async () => ({ login: "octocat", host: "https://github.com" }),
			readQuota: async () => absent,
			now: () => NOW,
		}).fetch();
		assert.equal(absentSnap.status, "error");
		assert.equal(absentSnap.plan, null);
		assert.deepEqual(absentSnap.windows, []);
		assert.equal(absentSnap.credits, null);
		assert.match(absentSnap.message ?? "", /quota unknown/i);

		// Method-not-found JSON-RPC error -> unsupported, called exactly once.
		let methodCalls = 0;
		const methodNotFound = await readCopilotQuota({
			client: async () => ({
				getAuthStatus: async () => ({ isAuthenticated: true, login: "octocat" }),
				rpc: {
					account: {
						getQuota: async () => {
							methodCalls += 1;
							throw Object.assign(new Error("Method not found"), { code: -32601 });
						},
					},
				},
			}),
		});
		assert.equal(methodNotFound.kind, "unsupported");
		assert.equal(methodCalls, 1);

		// Runtime error -> error, called once (never retried in a loop).
		let errorCalls = 0;
		const failed = await readCopilotQuota({
			client: async () => ({
				getAuthStatus: async () => ({ isAuthenticated: true, login: "octocat" }),
				rpc: {
					account: {
						getQuota: async () => {
							errorCalls += 1;
							throw new Error("upstream 502");
						},
					},
				},
			}),
		});
		assert.equal(failed.kind, "error");
		assert.equal(errorCalls, 1);

		// Bounded timeout -> error, called once (never retried).
		let hungCalls = 0;
		const timedOut = await readCopilotQuota({
			timeoutMs: 25,
			client: async () => ({
				getAuthStatus: async () => ({ isAuthenticated: true, login: "octocat" }),
				rpc: {
					account: {
						getQuota: async () => {
							hungCalls += 1;
							await new Promise(() => {});
						},
					},
				},
			}),
		});
		assert.equal(timedOut.kind, "error");
		assert.match(timedOut.message, /timed out/i);
		assert.equal(hungCalls, 1);

		// Signed out -> no_credentials without invoking getQuota.
		let authCalls = 0;
		const signedOut = await readCopilotQuota({
			client: async () => ({
				getAuthStatus: async () => ({ isAuthenticated: false, statusMessage: "Not logged in" }),
				rpc: {
					account: {
						getQuota: async () => {
							authCalls += 1;
							return {};
						},
					},
				},
			}),
		});
		assert.equal(signedOut.kind, "no_credentials");
		assert.equal(authCalls, 0);
	});

	test("copilot quota keeps combined credit and legacy request buckets distinct and rejects mismatched monthlyUsage units", () => {
		// 1. Combined payload: providerQuotas credit bucket + legacy quotaSnapshots request bucket sharing compatibilityKey.
		const combined = parseCopilotQuotaResponse({
			providerQuotas: [
				{
					quotaId: "ai_credits_monthly",
					compatibilityKey: "premium_interactions",
					unit: "nano_aiu",
					quantityKind: "authoritative_budget",
					observationKind: "account_snapshot",
					capacityState: "available",
					accessState: "allowed",
					entitledQuantity: 500_000_000_000,
					availableQuantity: 375_000_000_000,
					budgetMetadata: {
						entitlement: 500_000_000_000,
						consumed: 125_000_000_000,
						remainingPercentage: 75,
						resetAtEpochMs: Date.parse("2026-12-01T00:00:00.000Z"),
					},
				},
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
		assert.equal(combined.length, 2, "credit and legacy request buckets sharing a key must both be retained");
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

		// 2. monthlyUsage.consumedQuantity fallback requires monthlyUsage.unit === entry.unit (never scales or mixes units).
		const mismatchedMonthly = parseCopilotQuotaResponse({
			providerQuotas: [
				{
					quotaId: "nano_aiu_with_credit_monthly",
					unit: "nano_aiu",
					quantityKind: "authoritative_budget",
					observationKind: "account_snapshot",
					capacityState: "available",
					accessState: "allowed",
					entitledQuantity: 500_000_000_000,
					monthlyUsage: {
						state: "available",
						unit: "ai_credits",
						consumedQuantity: 125,
					},
				},
				{
					quotaId: "credits_with_missing_monthly_unit",
					unit: "ai_credits",
					quantityKind: "authoritative_budget",
					observationKind: "account_snapshot",
					capacityState: "available",
					accessState: "allowed",
					entitledQuantity: 500,
					monthlyUsage: {
						state: "available",
						consumedQuantity: 125,
					},
				},
				{
					quotaId: "credits_with_matching_monthly_unit",
					unit: "ai_credits",
					quantityKind: "authoritative_budget",
					observationKind: "account_snapshot",
					capacityState: "available",
					accessState: "allowed",
					entitledQuantity: 500,
					monthlyUsage: {
						state: "available",
						unit: "ai_credits",
						consumedQuantity: 125,
					},
				},
			],
		});
		assert.ok(mismatchedMonthly !== null);
		assert.equal(mismatchedMonthly[0]?.used, null, "mismatched monthlyUsage.unit must leave used unknown");
		assert.equal(mismatchedMonthly[1]?.used, null, "missing monthlyUsage.unit must leave used unknown");
		assert.equal(mismatchedMonthly[2]?.used, 125, "matching monthlyUsage.unit may supply used");
		const mappedMonthly = mapCopilotQuotaEntries(mismatchedMonthly);
		assert.deepEqual(
			mappedMonthly.windows.map((w) => ({ key: w.key, usedPct: w.usedPct })),
			[{ key: "credits_with_matching_monthly_unit", usedPct: 25 }],
		);
	});

	test("copilot quota detect/credentialScope avoid spawning daemons, skip unconfigured targets, and hit shared-state cache", async () => {
		const env = isolatedEnv();
		assert.ok(env);
		delete process.env.PANCODE_INTEROP_HOME;
		const copilotHome = join(env.dir, "copilot-home");
		mkdirSync(copilotHome, { recursive: true });
		writeFileSync(join(copilotHome, "config.json"), JSON.stringify({ logged_in_users: [{ login: "octocat" }] }));
		process.env.COPILOT_HOME = copilotHome;

		// Without a running Copilot client, readCopilotSignedInAccount must return null without spawning.
		assert.equal(await readCopilotSignedInAccount(), null);

		// Without a configured copilot-sdk target, detect/credentialScope/fetch do zero discovery and zero RPCs.
		let unconfiguredReads = 0;
		const unconfigured = createCopilotQuotaProvider({
			hasConfiguredConnection: () => false,
			readQuota: async () => {
				unconfiguredReads += 1;
				return {
					kind: "ok",
					account: { login: "octocat", host: "https://github.com" },
					accountScope: "scope-octocat",
					entries: [],
				};
			},
			now: () => NOW,
		});
		assert.equal(await unconfigured.detect(), false);
		assert.equal(await unconfigured.credentialScope?.(), null);
		assert.equal((await unconfigured.fetch()).status, "no_credentials");
		assert.equal(unconfiguredReads, 0);

		// With a configured copilot-sdk target, shared-state cache hits never call readQuota or spawn a daemon.
		const sharedStatePath = join(env.dir, "quota-shared-state.json");
		let clock = NOW.getTime();
		let process1Reads = 0;
		const provider1 = createCopilotQuotaProvider({
			hasConfiguredConnection: () => true,
			readQuota: async () => {
				process1Reads += 1;
				return {
					kind: "ok",
					account: { login: "octocat", host: "https://github.com" },
					accountScope: "scope-octocat",
					entries: [
						{
							key: "premium_interactions",
							unit: "requests",
							quantityKind: "authoritative_budget",
							observationKind: "account_snapshot",
							unlimited: false,
							entitlement: 300,
							used: 30,
							remaining: 270,
							overage: null,
							remainingPercentage: 90,
							exhausted: false,
							tokenBasedBilling: false,
							usageAllowedWhenExhausted: null,
							overageAllowedWhenExhausted: null,
							resetsAt: "2026-02-01T00:00:00.000Z",
							reason: null,
							accessState: null,
							hasQuota: null,
							acquisition: null,
							periodSeconds: null,
						},
					],
				};
			},
			now: () => new Date(clock),
		});
		assert.equal(await provider1.detect(), true);
		const scope1 = await provider1.credentialScope?.();
		assert.ok(scope1 !== null);
		assert.equal(process1Reads, 0, "detect() and credentialScope() must not invoke readQuota");

		const cache1 = createQuotaCache({ ttlMs: 60_000, now: () => clock, sharedStatePath });
		const snap1 = await cache1.resolve(provider1);
		assert.equal(snap1.status, "ok");
		assert.equal(snap1.windows[0]?.usedPct, 10);
		assert.equal(process1Reads, 1);

		// Fresh provider + fresh cache simulating a second process: shared-state hit with zero readQuota calls.
		let process2Reads = 0;
		const provider2 = createCopilotQuotaProvider({
			hasConfiguredConnection: () => true,
			readQuota: async () => {
				process2Reads += 1;
				throw new Error("shared-state cache hit must not invoke readQuota");
			},
			now: () => new Date(clock),
		});
		const scope2 = await provider2.credentialScope?.();
		assert.equal(scope2, scope1);
		const cache2 = createQuotaCache({ ttlMs: 60_000, now: () => clock, sharedStatePath });
		const snap2 = await cache2.resolve(provider2);
		assert.equal(snap2.status, "ok");
		assert.equal(snap2.windows[0]?.usedPct, 10);
		assert.equal(process2Reads, 0);

		// Repeated no_credentials with unchanged local stamp does not re-trigger fetch via detect().
		let missReads = 0;
		const signedOutProvider = createCopilotQuotaProvider({
			hasConfiguredConnection: () => true,
			readQuota: async () => {
				missReads += 1;
				return { kind: "no_credentials", message: "Not logged in" };
			},
			now: () => new Date(clock),
		});
		const missCache = createQuotaCache({ ttlMs: 60_000, now: () => clock });
		assert.equal((await missCache.resolve(signedOutProvider)).status, "no_credentials");
		clock += 1_000;
		assert.equal((await missCache.resolve(signedOutProvider)).status, "no_credentials");
		assert.equal(missReads, 1, "unchanged local stamp must hold no_credentials without re-polling");
	});
});

describe("quota poll loop", () => {
	isolateEachTest("pancode-quota-poll-");

	// Every quota.read the hub journals, per provider. The route attaches only when this suite starts, so the
	// suites before it keep the hub's own routing.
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

	function fakeProvider(id: string, state: { credential: boolean; status?: UsageSnapshot["status"] }) {
		let fetches = 0;
		const provider: QuotaProvider = {
			id,
			displayName: id,
			async detect() {
				return state.credential;
			},
			async fetch() {
				fetches += 1;
				const status = state.credential ? (state.status ?? "ok") : "no_credentials";
				return {
					providerId: id,
					displayName: id,
					status,
					windows: status === "ok" ? [{ key: "primary", label: "Primary", usedPct: 10, resetsAt: null }] : [],
					message: status === "ok" ? null : `${id} is ${status}`,
					fetchedAt: new Date().toISOString(),
				};
			},
		};
		return { provider, fetches: () => fetches };
	}

	test("repeated reads of a provider without a credential fetch and journal once, and a login is picked up (gui-quota-poll-loop)", async () => {
		const state = { credential: false };
		const fake = fakeProvider("loop-no-credential", state);
		const service = createQuotaService({ providers: [fake.provider], includeLocal: false });
		// The GUI re-read quota on every journal update; each read used to fetch and journal again.
		for (let read = 0; read < 25; read += 1) await service.read();
		strictEqual(fake.fetches(), 1);
		strictEqual(journaled.get("loop-no-credential"), 1);
		// A credential appearing (auth login, in this process or another) ends the hold on the next read.
		state.credential = true;
		const [after] = await service.read();
		strictEqual(fake.fetches(), 2);
		strictEqual(after?.status, "ok");
		strictEqual(journaled.get("loop-no-credential"), 2);
	});

	test("a failed read is held for the failure backoff, then asked again", async () => {
		let now = 1_000_000;
		const state = { credential: true, status: "error" as UsageSnapshot["status"] };
		const fake = fakeProvider("loop-error", state);
		const cache = createQuotaCache({ now: () => now });
		for (let read = 0; read < 10; read += 1) await cache.resolve(fake.provider);
		strictEqual(fake.fetches(), 1);
		now += 60_000;
		state.status = "ok";
		strictEqual((await cache.resolve(fake.provider)).status, "ok");
		strictEqual(fake.fetches(), 2);
	});

	test("a rate-limited read is held for its Retry-After when that outlasts the failure backoff (C-19)", async () => {
		let now = 1_000_000;
		let fetches = 0;
		const provider: QuotaProvider = {
			id: "loop-retry-after",
			displayName: "loop-retry-after",
			async detect() {
				return true;
			},
			async fetch() {
				fetches += 1;
				return {
					providerId: "loop-retry-after",
					displayName: "loop-retry-after",
					status: "error",
					windows: [],
					message: "HTTP 429",
					retryAfterSeconds: 600,
					fetchedAt: null,
				};
			},
		};
		const cache = createQuotaCache({ now: () => now });
		await cache.resolve(provider);
		now += 61_000;
		await cache.resolve(provider);
		strictEqual(fetches, 1, "a 600 s Retry-After must outlast the 60 s backoff");
		now += 540_000;
		await cache.resolve(provider);
		strictEqual(fetches, 2);
	});

	test("a fresh process serves the shared reading and hold of the same credential only; holds clamp, clears stick, text is redacted (C-19)", async () => {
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

		// Another process: a new cache over the same file, inside the TTL and the failure hold.
		const second = createQuotaCache({ now: () => now, sharedStatePath });
		strictEqual((await second.resolve(as(good, "acct-a"))).status, "ok");
		await second.resolve(as(limited, "acct-a"));
		strictEqual(good.fetches(), 1, "a fresh process must not re-poll a fresh shared reading");
		strictEqual(limited.fetches(), 1, "the shared hold covers a process that never polled");
		// Another login sharing the state directory gets neither the reading nor the hold.
		await second.resolve(as(good, "acct-b"));
		await second.resolve(as(limited, "acct-b"));
		strictEqual(good.fetches(), 2);
		strictEqual(limited.fetches(), 2);

		// A clear travels with the file: the first process still holds the old miss, and its next write must not revive it.
		now += 1;
		second.clear("shared-limited");
		now += 1;
		await first.resolve(as(fakeProvider("shared-other", { credential: true }), "acct-a"));
		await createQuotaCache({ now: () => now, sharedStatePath }).resolve(as(limited, "acct-a"));
		strictEqual(limited.fetches(), 3, "a cleared hold is never written back");

		// Stored text is redacted like the telemetry journal.
		const leaky: QuotaProvider = {
			id: "shared-leaky",
			displayName: "shared-leaky",
			credentialScope: async () => "acct-a",
			detect: async () => true,
			fetch: async () => ({
				providerId: "shared-leaky",
				displayName: "shared-leaky",
				status: "error",
				windows: [],
				message: "proxy https://quota-user:hunter2-secret@proxy.example/ refused",
				fetchedAt: null,
			}),
		};
		await first.resolve(leaky);
		strictEqual(readFileSync(sharedStatePath, "utf8").includes("hunter2-secret"), false);

		// A stored hold past the cap, or stamped ahead of the clock, never holds past the cap.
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
				cleared: {},
			}),
		);
		const future = fakeProvider("shared-other", { credential: true });
		await createQuotaCache({ now: () => now, sharedStatePath }).resolve(as(future, "acct-a"));
		strictEqual(future.fetches(), 1, "a stamp ahead of the clock reads as expired");
		now += 24 * 60 * 60_000;
		await createQuotaCache({ now: () => now, sharedStatePath }).resolve(as(good, "acct-a"));
		strictEqual(good.fetches(), 3, "a stored hold is clamped to the 24 h cap");

		writeFileSync(sharedStatePath, "{not json");
		await createQuotaCache({ now: () => now, sharedStatePath }).resolve(as(good, "acct-a"));
		strictEqual(good.fetches(), 4, "a corrupt shared file reads as empty, which means poll");
	});

	test("an unchanged failed poll is journaled once, while each successful poll still marks freshness", () => {
		const snapshot = (status: UsageSnapshot["status"], provider: string): UsageSnapshot => ({
			providerId: provider,
			displayName: provider,
			status,
			windows: status === "ok" ? [{ key: "primary", label: "Primary", usedPct: 10, resetsAt: null }] : [],
			message: status === "ok" ? null : "no credential",
			fetchedAt: null,
		});
		const start = Date.parse("2026-11-08T00:00:00.000Z");
		for (let poll = 0; poll < 3; poll += 1)
			journalPolledQuota(snapshot("no_credentials", "fp-failed"), start + poll * 1000);
		strictEqual(journaled.get("fp-failed"), 1);
		for (let poll = 0; poll < 3; poll += 1) journalPolledQuota(snapshot("ok", "fp-ok"), start + poll * 1000);
		strictEqual(journaled.get("fp-ok"), 3);
	});

	test("a quota.read that repeats the account's newest failed reading moves no session topic", {
		timeout: 10_000,
	}, async () => {
		const stateDir = mkdtempSync(join(tmpdir(), "pancode-quota-loop-"));
		const sessionId = "quota-loop";
		const session = await openCallJournal({
			directory: telemetrySessionDirectory(stateDir, sessionId),
			context: { sessionId, agent: { role: "main", id: sessionId } },
			writer: { pancodeVersion: "test", piVersion: "test" },
		});
		const processId = telemetryProcessId();
		const processContext: TelemetryContext = { sessionId: null, processId, agent: { role: "main", id: processId } };
		const processJournal = await openCallJournal({
			directory: telemetryProcessDirectory(stateDir, processId),
			context: processContext,
			writer: { pancodeVersion: "test", piVersion: "test" },
		});
		const write = async (writer: typeof session, records: readonly TelemetryRecord[]) => {
			for (const record of records)
				writer.enqueue({
					kind: record.k,
					data: record.data,
					ctx: record.ctx,
					wallMs: Date.parse(record.t),
					mono: record.mono,
					recordId: record.id,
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
		const settle = () => new Promise((resolve) => setTimeout(resolve, 400));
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
			// A quota reader starts following this process's journal.
			model.quota("codex");
			await settle();
			const now = Date.now();
			await write(processJournal, [reading(new Date(now).toISOString())]);
			await settle();
			const afterFirst = sessionUpdates;
			strictEqual(afterFirst > 0, true, "the first reading reaches the session view");
			for (let poll = 1; poll <= 5; poll += 1) {
				await write(processJournal, [reading(new Date(now + poll * 117).toISOString())]);
				await settle();
			}
			strictEqual(sessionUpdates, afterFirst, "a repeated failed reading must not re-dirty the session");
		} finally {
			model.stop();
			await session.close();
			await processJournal.close();
		}
	});
});
