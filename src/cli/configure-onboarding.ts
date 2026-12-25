// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The first screen a new user sees.
 *
 * `pancode configure` on an unconfigured home used to be a column of
 * readline questions: a numbered category menu, a numbered runtime menu, four
 * typed values, a paragraph explaining four credential words before asking for
 * one of them, and a run of `[y/N]` questions with no way back. The settings
 * menus had already moved to the arrow-key picker and the lifecycle rail; this
 * is the same treatment for the path that comes before them.
 *
 * The flow is a list of steps with a cursor. Each step draws its prompt, erases
 * it once answered, and leaves one row on the rail saying what was chosen, so
 * the screen is the answers so far plus the question at hand. Escape moves the
 * cursor back one step and rewinds the rail to that step's row, which is what
 * keeps connection edits in a draft until Save. Browser sign-in stores credentials
 * when it succeeds; optional peer review has its own save after connection setup.
 *
 * Steps that do not apply are stepped over in whichever direction the cursor is
 * moving, so a runtime with no URL and no credential is three questions and a
 * model, and backing out of the model step lands on the runtime rather than on
 * a prompt that was never shown.
 */

import type { PancodeSettings } from "../core/config.js";
import { readSettings, settingsPath, updateSettings } from "../core/config.js";
import { initializePancodeHome } from "../core/init.js";
import { mainRoute, routeOf } from "../core/route-layers.js";
import { formatRouteTarget } from "../core/routes.js";
import { SettingsValidationError } from "../core/settings-issues.js";
import { validateSettings } from "../core/settings-validate.js";
import { openAuthStorage, resolveAuthConnection } from "../domains/providers/auth/index.js";
import {
	EMPTY_CAPABILITIES,
	isFleetDefaultEligibleRuntime,
	isOrchestratorEligibleRuntime,
	recordConnectionCheck,
	resolveModelCapabilities,
	runtimeEnforcement,
} from "../domains/providers/index.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import type { ConnectionDescriptor } from "../domains/providers/types/connection-descriptor.js";
import type { RuntimeDescriptor } from "../domains/providers/types/runtime-descriptor.js";
import type { SendChatTest } from "./chat-test.js";
import { sendChatTest } from "./chat-test.js";
import {
	applyConnection,
	assertOrchestratorReplacementEligible,
	contextWindowUndiscovered,
	deriveConnectionId,
	PROTOCOL_COMPAT_RUNTIME_IDS,
	railPrefix,
} from "./configure-connection.js";
import type { ConfigureWizardHost } from "./configure-host.js";
import {
	CATEGORY_STEP,
	COPILOT_STEP,
	DETECTED_RUNTIME_STEP,
	FILE_STEP,
	HAVE_STEP,
	KEY_STEP,
	OFFERED_STEP,
	RUNTIME_STEP,
	SDK_STEP,
	URL_STEP,
} from "./configure-onboarding-connection.js";
import { CREDENTIAL_STEP, CREDENTIAL_VALUE_STEP } from "./configure-onboarding-credential.js";
import { offerFirstRunInteropImport } from "./configure-onboarding-interop.js";
import { CONTEXT_STEP, MODEL_STEP, THINKING_STEP } from "./configure-onboarding-model.js";
import { REVIEW_STEP } from "./configure-onboarding-review.js";
import { offerRoleMapAssignment } from "./configure-onboarding-roles.js";
import {
	type Answers,
	draftDescriptor,
	guidedFlow,
	LABEL_WIDTH,
	type OfferedRoute,
	type OnboardingStreams,
	railWriter,
	type Step,
	type Wizard,
} from "./configure-onboarding-state.js";
import { discoverMachine, offerComputers, offerPhone } from "./discover-machine.js";
import type { InstallPresenter } from "./install-presenter.js";
import { createInstallPresenter, shortenPath } from "./install-presenter.js";
import { canSelect, promptSelect, promptText } from "./select.js";
import { credentialFileProtection, credentialWriteFailed } from "./shared.js";
import { terminalColumns, truncate } from "./text-layout.js";

/**
 * Whether the wizard can run at all. Without a terminal on both ends there is
 * nothing to read a keypress from, and the caller keeps the numbered readline
 * flow, exactly as the settings menus do.
 */
export function canRunOnboarding(streams: OnboardingStreams): boolean {
	return canSelect(streams.in as NodeJS.ReadStream, streams.out as NodeJS.WriteStream);
}

/** Where "Change the key or address" goes: the key screen, else the credential question, else the address. */
function fixStep(answers: Answers): Step {
	if (KEY_STEP.applies(answers)) return KEY_STEP;
	if (answers.runtime?.auth === "api-key") {
		answers.keyGiven = undefined;
		return CREDENTIAL_STEP;
	}
	return URL_STEP.applies(answers) ? URL_STEP : REVIEW_STEP;
}

// Credential steps come before the URL step: a runtime that needs or may need a
// key (litellm, every cloud runtime, keyed openai-compat) has to have one in
// hand before the URL step probes reachability, or the probe reads as
// unreachable when the gateway is live and only the key was missing. A runtime
// with no credential at all skips both credential steps and keeps this order
// exactly as it was.
const STEPS: ReadonlyArray<Step> = [
	OFFERED_STEP,
	HAVE_STEP,
	FILE_STEP,
	KEY_STEP,
	CATEGORY_STEP,
	RUNTIME_STEP,
	SDK_STEP,
	COPILOT_STEP,
	CREDENTIAL_STEP,
	CREDENTIAL_VALUE_STEP,
	URL_STEP,
	DETECTED_RUNTIME_STEP,
	MODEL_STEP,
	THINKING_STEP,
	CONTEXT_STEP,
	REVIEW_STEP,
];

/** Write everything the wizard collected, in one settings update. */
function applyAnswers(
	settings: PancodeSettings,
	answers: Answers,
	descriptor: ConnectionDescriptor,
	chatEligible: boolean,
): void {
	const current = settings.connections.find((connection) => connection.id === descriptor.id);
	if (answers.mode === "edit") {
		if (JSON.stringify(current) !== JSON.stringify(answers.existing))
			throw new Error("This connection changed during setup; reopen Edit to keep those changes.");
	} else if (current && JSON.stringify(current) !== JSON.stringify(answers.detectedChatRoute?.connection)) {
		throw new Error(`Connection '${descriptor.id}' already exists; use Edit a connection.`);
	}
	// The first connection is the one everything points at. A second connection is a
	// choice, and that is what the settings menu is for; asking a new user
	// which of their one connection should answer chat is not a question. A connection
	// added while chat is unrouted takes chat too: otherwise the save the bare `pancode`
	// start waited on leaves chat unrouted and startup stops (#53). A main set to `off`
	// is the operator's own choice and stays.
	const takesChat =
		chatEligible &&
		(answers.mode === "first" || (answers.mode === "add" && routeOf(settings, "main").status === "unrouted"));
	assertOrchestratorReplacementEligible(settings, descriptor);
	applyConnection(settings, descriptor);
	const model = answers.model ?? descriptor.defaultModel ?? null;
	const thinkingLevel = answers.thinking ?? null;
	if (takesChat) {
		settings.routes.main = formatRouteTarget({ connection: descriptor.id, model, thinkingLevel });
	}
	const runtime = answers.runtime;
	if (answers.mode === "first" && runtime !== undefined && isFleetDefaultEligibleRuntime(runtime)) {
		settings.routes.agents = formatRouteTarget({ connection: descriptor.id, model, thinkingLevel });
	}
}

export async function runOnboardingWizard(
	streams: OnboardingStreams,
	options:
		| {
				mode: "first" | "add";
				runtime?: RuntimeDescriptor;
				startsChat?: boolean;
				/** Send one short test request before Save; a function replaces the real request in tests. */
				verify?: boolean | SendChatTest;
		  }
		| { mode: "edit"; connection: ConnectionDescriptor } = {
		mode: "first",
	},
	host?: ConfigureWizardHost,
): Promise<number> {
	const writer = host
		? { stream: streams.out, mark: () => 0, rewindTo: () => host.clearMessages() }
		: railWriter(streams.out);
	const presenter = createInstallPresenter({ stream: writer.stream, ...(host ? { plain: true } : {}) });
	const rail = railPrefix(presenter.isPlain());
	const columns = terminalColumns(streams.out as { columns?: number | undefined });
	const wizard: Wizard = {
		goingBack: false,
		select: host?.select.bind(host) ?? promptSelect,
		text: host?.text.bind(host) ?? promptText,
		...(host ? { host } : {}),
		streams,
		presenter,
		rail,
		input: streams.in as NodeJS.ReadStream,
		output: streams.out as NodeJS.WriteStream,
		startsChat: options.mode !== "edit" && options.startsChat === true,
		answer: (label, value) => {
			presenter.fields([[label.padEnd(LABEL_WIDTH), truncate(value, Math.max(12, columns - LABEL_WIDTH - 6))]]);
		},
		sendTest:
			options.mode === "edit" || options.verify === undefined || options.verify === false
				? null
				: options.verify === true
					? sendChatTest
					: options.verify,
		refusalShown: false,
	};

	presenter.header(
		options.mode === "edit"
			? `Edit connection: ${options.connection.id}`
			: options.mode === "first"
				? "Welcome to PanCode"
				: "Add a connection",
		"configure",
	);
	// A short terminal keeps the welcome and the line about Esc above the first question: at 15 rows this
	// sentence pushed the header, and the reason setup started, off the top of the screen.
	const rows = (streams.out as { rows?: number }).rows ?? 24;
	if (rows >= 20)
		presenter.note(
			"Choose what you already use. PanCode checks the endpoint and model list when the provider allows it.",
		);
	if (wizard.sendTest)
		presenter.note(
			"Before saving, PanCode sends the model one short test message (a few tokens; paid providers bill it).",
		);
	// "Nothing is saved" read as false to a first-run user who then found the
	// settings.yaml template the home bootstrap writes. It holds no choice of
	// theirs; the sentence is about the choices.
	// Under 20 rows the selector's own legend names Esc, so this sentence gives its rows to the header above.
	if (rows >= 20)
		presenter.note(
			`Esc goes back a step, and from the first step leaves without saving. Your choices are written to your PanCode settings only ${wizard.sendTest ? "after the test message" : "at the review"}, except a browser sign-in you complete.`,
		);

	const existing = options.mode === "edit" ? options.connection : undefined;
	const offered: OfferedRoute[] = [];
	let machine: Answers["machine"];
	const discovery = new AbortController();
	if (options.mode === "first") {
		const settings = readSettings();
		if (host === undefined) presenter.note("Looking for models and agents on this computer...");
		const discover = discoverMachine(discovery.signal).catch((error: unknown) => {
			presenter.warn(`Could not inspect this computer: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		});
		if (!options.runtime) {
			const { classifyDefaultConnection } = await import("./default-connection.js");
			// Readiness reads the projected route; discovery below gets the saved settings, so nothing projected is persisted.
			if (classifyDefaultConnection(settings).kind !== "usable") {
				const { collectOnboardingRoutes } = await import("./detect-chat-routes.js");
				offered.push(...(await collectOnboardingRoutes(settings)));
			}
		}
		machine = await discover;
	}
	const answers: Answers = {
		mode: options.mode,
		offered,
		machine,
		existing,
		runtime: existing
			? (getRuntimeRegistry().get(existing.runtime) ?? undefined)
			: options.mode !== "edit"
				? options.runtime
				: undefined,
		fixedRuntime: options.mode !== "edit" && options.runtime !== undefined,
		connectionId:
			existing?.id ??
			(options.mode !== "edit" && options.runtime
				? deriveConnectionId(options.runtime.id, readSettings().connections)
				: undefined),
		url: existing?.url,
		model: existing?.defaultModel,
		credential: existing?.auth?.apiKeyEnvVar ? "env" : existing?.auth?.apiKeyRef ? "keep" : undefined,
		apiKeyEnv: existing?.auth?.apiKeyEnvVar,
		contextWindow: existing?.capabilities?.contextWindow,
		thinking: existing?.capabilities?.reasoning === false ? "off" : undefined,
	};
	if (existing && !answers.runtime) {
		presenter.fail(`Unknown runtime: ${existing.runtime}`);
		return 2;
	}
	const stop = (quit = false): number => {
		// The Tailscale read outlives the first question; a cancelled setup does not wait for it.
		discovery.abort();
		return cancel(presenter, answers, { quit, advise: host === undefined });
	};
	const marks = new Array<number>(STEPS.length).fill(writer.mark());
	const asked = new Set<number>();
	let cursor = 0;
	let direction = 1;

	while (cursor < STEPS.length) {
		if (host?.cancelled()) return stop(true);
		const step = STEPS[cursor];
		if (step === undefined) break;
		if (!step.applies(answers)) {
			cursor += direction;
			if (cursor < 0) return stop();
			continue;
		}
		marks[cursor] = writer.mark();
		asked.add(cursor);
		wizard.goingBack = direction < 0;
		const outcome = await step.run(wizard, answers);
		if (outcome === "quit" || outcome === "cancel") return stop(outcome === "quit");
		// A hosted wizard keeps its last message up under every later prompt, so an answered refusal
		// read as a failure the new credential had not fixed. The terminal rail keeps it as history.
		if (step === CREDENTIAL_STEP && outcome !== "back" && wizard.refusalShown) {
			wizard.refusalShown = false;
			host?.clearMessages();
		}
		if (outcome === "imported") {
			await finishDiscovery(wizard, answers);
			presenter.done("Done");
			return 0;
		}
		if (outcome === "model") {
			const modelStep = STEPS.indexOf(MODEL_STEP);
			answers.chooseModel = true;
			// The model row is replaced in place when the flow drew one; a found route went straight to the review.
			if (asked.has(modelStep)) writer.rewindTo(marks[modelStep] ?? writer.mark());
			direction = 1;
			cursor = modelStep;
			continue;
		}
		if (outcome === "detected" || (answers.detectedChatRoute && step === MODEL_STEP && outcome === "next")) {
			direction = 1;
			cursor = STEPS.indexOf(answers.model ? REVIEW_STEP : MODEL_STEP);
			continue;
		}
		if (outcome === "credential") {
			direction = 1;
			cursor = STEPS.indexOf(CREDENTIAL_STEP);
			continue;
		}
		if (outcome === "fix") {
			direction = 1;
			cursor = STEPS.indexOf(fixStep(answers));
			continue;
		}
		// Leaving the list "Choose a different model" opened returns to the review with the model unchanged.
		if (outcome === "back" && step === MODEL_STEP && answers.chooseModel && guidedFlow(answers)) {
			answers.chooseModel = undefined;
			if (answers.model !== undefined) wizard.answer("Model", answers.model);
			cursor = STEPS.indexOf(REVIEW_STEP);
			continue;
		}
		if (outcome === "back") {
			if (answers.detectedChatRoute) {
				cursor = 0;
				writer.rewindTo(marks[0] ?? writer.mark());
				continue;
			}
			direction = -1;
			cursor -= 1;
			// Rewind past the row the step we are returning to left behind, so it
			// can ask again in the same place rather than under its own answer.
			while (cursor >= 0 && !(STEPS[cursor]?.applies(answers) ?? false)) cursor -= 1;
			if (cursor < 0) return stop();
			writer.rewindTo(marks[cursor] ?? writer.mark());
			continue;
		}
		direction = 1;
		cursor += 1;
	}

	if (host?.cancelled()) return stop(true);
	return finish(wizard, answers);
}

function cancel(
	presenter: InstallPresenter,
	answers: Answers,
	options: { quit?: boolean; advise?: boolean } = {},
): number {
	// A first-run cancel really does leave PanCode unconfigured, which is why this
	// exits 130 where leaving the settings menu exits 0. It is still the user's
	// choice and not a failure, so the rail says it once and nothing follows on
	// stderr; the closing line used to be chased by `error: configuration cancelled`.
	if (answers.signInLater !== undefined && !options.quit) {
		presenter.commandAdvice("Nothing was saved. When you are ready:", `${answers.signInLater}, then pancode`);
		presenter.done("Nothing was saved");
		return answers.mode === "first" ? 130 : 0;
	}
	if (answers.mode === "first" && options.advise !== false)
		presenter.commandAdvice(
			"PanCode cannot start until a model is set up. When you are ready, run:",
			"pancode configure",
		);
	presenter.done("Canceled; nothing was saved");
	return answers.mode === "first" || options.quit === true ? 130 : 0;
}

async function finish(wizard: Wizard, answers: Answers): Promise<number> {
	const runtime = answers.runtime;
	// The id was derived when the runtime was chosen; another window can have taken it since.
	if (answers.mode !== "edit" && answers.runtime && answers.connectionId !== undefined) {
		const taken = readSettings().connections;
		if (taken.some((connection) => connection.id === answers.connectionId))
			answers.connectionId = deriveConnectionId(answers.runtime.id, taken);
	}
	const connectionId = answers.connectionId;
	if (!runtime || connectionId === undefined)
		return cancel(wizard.presenter, answers, { advise: wizard.host === undefined });
	const presenter = wizard.presenter;

	const reasoning =
		PROTOCOL_COMPAT_RUNTIME_IDS.has(runtime.id) && answers.thinking !== undefined
			? answers.thinking !== "off"
			: undefined;
	const descriptor = draftDescriptor(answers, runtime, true);
	descriptor.capabilities = { ...descriptor.capabilities };
	if (reasoning !== undefined) descriptor.capabilities.reasoning = reasoning;
	// Clearing the field removes only that capability override.
	if (answers.contextWindow === undefined) delete descriptor.capabilities.contextWindow;
	else descriptor.capabilities.contextWindow = answers.contextWindow;
	const chatEligible = isOrchestratorEligibleRuntime(runtime);

	try {
		const preview = readSettings();
		applyAnswers(preview, answers, descriptor, chatEligible);
		const validated = validateSettings(preview);
		if (validated.issues.length) throw new SettingsValidationError(validated.issues);
		initializePancodeHome();

		if (answers.apiKeyLiteral !== undefined && descriptor.auth?.apiKeyRef) {
			const auth = openAuthStorage();
			auth.setApiKey(descriptor.auth.apiKeyRef, answers.apiKeyLiteral);
			// The settings write is still ahead of us, so refusing here leaves the
			// whole run without an effect rather than half of one.
			if (
				wizard.host
					? auth.damageReason() !== null
					: credentialWriteFailed(
							auth,
							`credential for ${runtime.id} was not stored; connection '${connectionId}' not saved`,
						)
			) {
				if (wizard.host) presenter.fail("Credential not stored", auth.damageReason() ?? "unknown");
				presenter.done("Nothing written");
				return 1;
			}
			// Inside the TUI the flag is not something the operator can type; the credential step's choice is.
			presenter.warn(
				wizard.host
					? `API key stored unencrypted (${credentialFileProtection()}). Any process running as you can read it. Edit the connection and choose Environment variable to keep the key off disk.`
					: `API key stored unencrypted (${credentialFileProtection()}). Any process running as you can read it. Use --api-key-env <VAR> to keep the key off disk.`,
			);
		}

		const appKey = answers.storeKeyForApp && answers.apiKeyEnv ? process.env[answers.apiKeyEnv] : undefined;
		const appConnection = resolveAuthConnection(descriptor, runtime);
		if (appKey && appConnection.connectionEnvVar) {
			const auth = openAuthStorage();
			// The copy is the variable's own entry, never the runtime's slot that other connections and `auth login` share.
			auth.storeEnvKeyCopy(appConnection, appKey);
			if (
				wizard.host
					? auth.damageReason() !== null
					: credentialWriteFailed(
							auth,
							`${answers.apiKeyEnv} was not stored for the desktop app; connection '${connectionId}' not saved`,
						)
			) {
				if (wizard.host) presenter.fail("Credential not stored", auth.damageReason() ?? "unknown");
				presenter.done("Nothing written");
				return 1;
			}
			presenter.warn(
				`${answers.apiKeyEnv} stored unencrypted (${credentialFileProtection()}) for the desktop app. Any process running as you can read it. ${connectionId} still reads the variable first.`,
			);
		}

		updateSettings((settings) => applyAnswers(settings, answers, descriptor, chatEligible));
		if (typeof answers.tested === "object" && answers.model !== undefined)
			recordConnectionCheck(descriptor, answers.model, answers.tested.latencyMs);
		wizard.host?.onConnectionSaved?.();
	} catch (error) {
		presenter.fail("settings were not written", error instanceof Error ? error.message : String(error));
		presenter.done("Connection settings not saved");
		return 1;
	}

	presenter.completedStep(`connection ${connectionId} saved, runtime ${runtime.id}`);
	if (answers.mode !== "edit" && chatEligible && mainRoute(readSettings())?.connection === connectionId)
		presenter.completedStep(`chat runs on ${connectionId}${answers.model ? `, model ${answers.model}` : ""}`);
	else if (!chatEligible)
		presenter.completedStep(`${runtime.id} cannot answer chat; ${connectionId} is registered for dispatch only`);
	if (!runtimeEnforcement(runtime).perCallMediation) {
		const defaultTrusted = runtime.id === "claude-code" || runtime.id === "codex-cli";
		presenter.note(
			defaultTrusted
				? `PanCode does not gate ${runtime.displayName}'s tool calls; write workers are trusted by default (set trustedUnmediated: false on ${connectionId} in settings.yaml to opt out).`
				: `PanCode does not gate ${runtime.displayName}'s tool calls; write workers require trustedUnmediated: true on ${connectionId} in settings.yaml.`,
		);
	}
	if (answers.mode === "first") presenter.completedStep(`fleet default is ${connectionId}`);
	else presenter.note("Use Settings → Chat, Fleet, or Context & Memory to change model defaults.");
	if (answers.mode === "first" && answers.thinking !== undefined)
		presenter.completedStep(`thinking level ${answers.thinking}`);
	presenter.completedStep(`settings written to ${shortenPath(settingsPath())}`);
	if (typeof answers.tested === "object")
		presenter.completedStep(
			answers.mode === "first"
				? "Change the model any time with /model or /config."
				: "Saved. The model answered its test request.",
		);
	else if (answers.tested === "skipped") presenter.warn(`${connectionId} was saved without a passed test request.`);

	if (contextWindowUndiscovered(descriptor, answers.probe ?? null)) {
		presenter.warn(
			wizard.host
				? `${connectionId} reported no context window, so PanCode compacts at its token budget instead. Set the real one in Settings → Connections: select ${connectionId} and choose Edit.`
				: `${connectionId} reported no context window, so PanCode compacts at its token budget instead. Set the real one with \`pancode configure --id ${connectionId} --runtime ${runtime.id} --context-window <N>\`.`,
		);
	}

	if ((answers.mode === "first" || answers.mode === "add") && !wizard.host?.cancelled()) {
		await offerRoleMapAssignment(wizard, answers, descriptor, runtime);
	}

	if (answers.mode === "first" && answers.machine && !wizard.host?.cancelled()) {
		const cw = resolveModelCapabilities(
			{
				connection: descriptor,
				runtime,
				capabilities: EMPTY_CAPABILITIES,
				probeCapabilities: answers.probe?.discoveredCapabilities ?? null,
				probeModelCapabilities: answers.probe?.modelCapabilities ?? null,
				probeModelId: descriptor.defaultModel ?? null,
			},
			descriptor.defaultModel,
			null,
		).contextWindow;
		await finishDiscovery(wizard, answers, cw);
	}

	if (!wizard.host) {
		if (!wizard.startsChat) presenter.commandAdvice("Start PanCode:", "pancode");
		presenter.commandAdvice("Change any of this later:", "pancode configure");
	}
	presenter.done("Done");
	return 0;
}

async function finishDiscovery(wizard: Wizard, answers: Answers, contextWindow?: number): Promise<void> {
	if (!answers.machine || wizard.host?.cancelled()) return;
	await offerFirstRunInteropImport(wizard, answers.machine.report, contextWindow);
	if (!wizard.host) await offerPhone(wizard, "suggest");
	await offerComputers(wizard, (await answers.machine.machines).computers);
}
