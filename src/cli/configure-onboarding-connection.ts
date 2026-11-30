// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import chalk from "chalk";
import { readSettings, updateSettings } from "../core/config.js";
import { initializePancodeHome } from "../core/init.js";
import {
	CLAUDE_AGENT_SDK_PACKAGE,
	CLAUDE_AGENT_SDK_VERSION,
	ensureClaudeAgentSdk,
} from "../domains/install/claude-sdk-install.js";
import { COPILOT_SDK_PACKAGE, COPILOT_SDK_VERSION } from "../domains/install/copilot-sdk-install.js";
import { inspectRuntimeComponent } from "../domains/install/index.js";
import { authStoragePath } from "../domains/providers/auth/index.js";
import { prepareClaudeSdk } from "../domains/providers/claude-setup.js";
import { prepareCopilotSdk } from "../domains/providers/copilot-setup.js";
import { isOrchestratorEligibleRuntime } from "../domains/providers/index.js";
import { fingerprintNativeRuntime } from "../domains/providers/probe/fingerprint.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import { greetLmStudio } from "../domains/providers/runtimes/common/lmstudio-http.js";
import type { RuntimeDescriptor } from "../domains/providers/types/runtime-descriptor.js";
import { findExecutableOnPath } from "../lib/programs/resolve.js";
import {
	connectionUrlProblem,
	deriveConnectionId,
	isUntrustedCertificate,
	normalizeUrl,
	offeredUrlFor,
	PROTOCOL_COMPAT_RUNTIME_IDS,
	plainConnectionProblem,
	preferredModelFor,
	probeReadings,
	requiredUrlGuidance,
	resolveSupportedWireModels,
	runtimeProbe,
	runtimesForCategory,
} from "./configure-connection.js";
import { commitImport, describeImport, importChangesNothing, prepareImport } from "./configure-import.js";
import type { ConfigureCategory } from "./configure-layout.js";
import { CONFIGURE_CATEGORY_CHOICES } from "./configure-layout.js";
import { refusedCredential, warnRefused } from "./configure-onboarding-credential.js";
import { readModelCapabilities } from "./configure-onboarding-model.js";
import {
	type Answers,
	allEntries,
	asksWhatTheyHave,
	clearConnection,
	draftDescriptor,
	guidedFlow,
	type Have,
	type OfferedRoute,
	offeredRow,
	type Step,
	type StepOutcome,
	supportFor,
	type Wizard,
} from "./configure-onboarding-state.js";
import { offerCopilotSignIn } from "./copilot-sign-in.js";
import { shortenPath } from "./install-presenter.js";
import { inferKeyProvider } from "./key-prefix.js";
import { credentialFileProtection } from "./shared.js";

/** Register a detected Antigravity CLI as an ACP delegation peer only, never Panos or fleet. */
async function confirmAntigravityPeer(
	wizard: Wizard,
	route: Extract<OfferedRoute, { kind: "acp-peer" }>,
): Promise<"registered" | "back" | "quit"> {
	const command = [route.acpEntry.command, ...route.acpEntry.args].join(" ");
	const result = await wizard.select<"register" | "back">({
		heading: [
			"",
			chalk.bold("Register Antigravity as an ACP delegation peer"),
			route.accountLabel
				? `Antigravity CLI (agy) was found (${route.accountLabel}).`
				: "Antigravity CLI (agy) was found on this machine.",
			"Antigravity is an ACP peer for delegation only, never Panos chat or fleet, until third-party harness access opens.",
			`Command: ${command}`,
		],
		choices: [
			{
				value: "register",
				label: "Register ACP peer",
				hint: "adds antigravity to integrations.externalAgents.entries",
			},
			{ value: "back", label: "Not now", hint: "return without registering" },
		],
		initialIndex: 0,
		railPrefix: wizard.rail,
		backLabel: "back",
		clearOnExit: true,
		input: wizard.input,
		output: wizard.output,
	});
	if (result.kind === "quit") return "quit";
	if (result.kind === "back" || result.value === "back") return "back";
	initializePancodeHome();
	updateSettings((draft) => {
		if (!draft.integrations.externalAgents.entries.some((entry) => entry.id === route.acpEntry.id)) {
			draft.integrations.externalAgents.entries.push(structuredClone(route.acpEntry));
		}
	});
	wizard.presenter.completedStep("registered Antigravity as an ACP delegation peer (`/run antigravity <task>`)");
	wizard.answer("ACP peer", "antigravity (delegation only)");
	return "registered";
}

/** Screen 1 when PanCode found something: each route it found, best first, and a way out to the rest. */
export const OFFERED_STEP: Step = {
	id: "offered",
	applies: (answers) => asksWhatTheyHave(answers) && answers.offered.length > 0,
	run: async (wizard, answers) => {
		for (;;) {
			if (answers.offered.length === 0) return "next";
			const chosen = answers.detectedChatRoute;
			const previous = chosen
				? answers.offered.findIndex((route) => route.kind !== "acp-peer" && route.connection === chosen.connection)
				: -1;
			const result = await wizard.select<OfferedRoute | "other">({
				heading: ["", chalk.bold("PanCode found a way to reach a model:")],
				choices: [
					...answers.offered.map((route) => ({ value: route, ...offeredRow(route) })),
					{ value: "other" as const, label: "Set up something else", hint: "an API key, a subscription, or a server" },
				],
				// The row says where the route came from in full; the hint is only the model or role.
				maxLabelWidth: 56,
				initialIndex: previous >= 0 ? previous : answers.detectedChatRoute || answers.have ? answers.offered.length : 0,
				railPrefix: wizard.rail,
				backLabel: "cancel",
				clearOnExit: true,
				input: wizard.input,
				output: wizard.output,
			});
			if (result.kind === "quit") return "quit";
			if (result.kind === "back") return "back";
			if (result.value === "other") {
				if (answers.detectedChatRoute) clearConnection(answers);
				return "next";
			}
			const route = result.value;
			if (route.kind === "acp-peer") {
				const peerOutcome = await confirmAntigravityPeer(wizard, route);
				if (peerOutcome === "quit") return "quit";
				if (peerOutcome === "registered") {
					answers.offered = answers.offered.filter((entry) => entry !== route);
					if (answers.offered.length === 0) return "next";
				}
				continue;
			}
			clearConnection(answers);
			answers.have = undefined;
			answers.detectedChatRoute = route;
			answers.detectedBinary = route.detectedBinary;
			answers.detectedTier = route.detectedTier;
			answers.needsComponent = route.needsComponent;
			answers.runtime = route.runtime;
			answers.connectionId = route.connection.id;
			answers.url = route.connection.url;
			answers.model = route.model;
			answers.apiKeyEnv = route.connection.auth?.apiKeyEnvVar;
			answers.credential = answers.apiKeyEnv ? "env" : route.connection.auth?.apiKeyRef ? "keep" : undefined;
			answers.contextWindow = route.connection.capabilities?.contextWindow;
			answers.inventory =
				route.detectedModels && route.detectedModels.length > 0
					? { models: [...route.detectedModels], source: "probe" }
					: {
							models: route.model ? [route.model] : [],
							source: route.kind === "local-server" ? "probe" : "catalog",
						};
			// A detected Copilot or Claude CLI route installs its SDK component (with one confirm) and connects now.
			if (route.runtime.id === "copilot-sdk") {
				const ready = await runCopilotStep(wizard, prepareCopilotSdk, { answers, fromDetected: true });
				if (ready === "back") {
					clearConnection(answers);
					continue;
				}
				if (ready !== "next") return ready;
				const installedNow = route.needsComponent === "copilot-sdk";
				delete route.needsComponent;
				if (installedNow || !route.detectedModels?.length) {
					const live = await resolveSupportedWireModels(route.runtime, draftDescriptor(answers, route.runtime, false));
					if (live.models.length > 0) {
						answers.inventory = live;
						answers.model = preferredModelFor(live, supportFor(route.runtime)) ?? live.models[0] ?? answers.model;
					}
				}
			} else if (route.runtime.id === "claude-sdk") {
				const ready = await runClaudeSdkStep(wizard, prepareClaudeSdk, { answers });
				if (ready === "back") {
					clearConnection(answers);
					continue;
				}
				if (ready !== "next") return ready;
				delete route.needsComponent;
				const live = await resolveSupportedWireModels(route.runtime, draftDescriptor(answers, route.runtime, false));
				if (live.models.length > 0) {
					answers.inventory = live;
					answers.model = preferredModelFor(live, supportFor(route.runtime)) ?? live.models[0] ?? answers.model;
				}
			}
			wizard.answer("Using", offeredRow(route).label);
			// Detection read only the model list; the window the server publishes comes from the probe a typed address gets.
			if (route.kind === "local-server") await readModelCapabilities(answers, route.runtime);
			return "detected";
		}
	},
};

const HAVE_CHOICES: ReadonlyArray<{ value: Have; label: string; hint: string }> = [
	{
		value: "key",
		label: "An API key",
		hint: "Anthropic, OpenAI, Google, OpenRouter, Groq, Mistral, DeepSeek, and others",
	},
	{ value: "subscription", label: "A subscription", hint: "ChatGPT Plus or Pro, Claude Pro or Max, GitHub Copilot" },
	{
		value: "server",
		label: "A model server or gateway",
		hint: "Ollama, LM Studio, llama.cpp, vLLM, LiteLLM, or any OpenAI-compatible address",
	},
	{ value: "file", label: "A setup file from my lab or team", hint: "a path or https address someone gave you" },
];

/** Add a connection only: the category list and every provider in it, including an installed coding agent as a worker. */
const LIST_CHOICE: { value: Have; label: string; hint: string } = {
	value: "list",
	label: "Every provider and app",
	hint: "choose by category, including an installed coding agent as a worker",
};

/** Screen 1 when PanCode found nothing, or the user wants something else: what they have, in their words. */
export const HAVE_STEP: Step = {
	id: "have",
	applies: (answers) => asksWhatTheyHave(answers) && answers.detectedChatRoute === undefined,
	run: async (wizard, answers) => {
		const choices = answers.mode === "add" ? [...HAVE_CHOICES, LIST_CHOICE] : HAVE_CHOICES;
		const previous = choices.findIndex((choice) => choice.value === answers.have);
		const result = await wizard.select<Have>({
			heading: ["", chalk.bold("What do you have?")],
			choices: choices.map((choice) => ({ ...choice })),
			initialIndex: Math.max(0, previous),
			railPrefix: wizard.rail,
			backLabel: answers.offered.length > 0 ? "back" : "cancel",
			clearOnExit: true,
			input: wizard.input,
			output: wizard.output,
		});
		if (result.kind === "quit") return "quit";
		if (result.kind === "back") return "back";
		if (answers.have !== result.value) {
			clearConnection(answers);
			answers.have = result.value;
		}
		const registry = getRuntimeRegistry();
		if (result.value === "subscription") answers.category = "subscription";
		if (result.value === "server") {
			const runtime = registry.get("openai-compat") ?? undefined;
			if (runtime && answers.runtime === undefined) {
				answers.runtime = runtime;
				answers.connectionId = deriveConnectionId(runtime.id, readSettings().connections);
			}
		}
		wizard.answer("You have", choices.find((choice) => choice.value === result.value)?.label ?? result.value);
		return "next";
	},
};

const ENV_REFERENCE = /^\$([A-Za-z_][A-Za-z0-9_]*)$/u;

/** The API-key path: one masked field; a known prefix names the provider, `$NAME` reads an environment variable. */
export const KEY_STEP: Step = {
	id: "key",
	applies: (answers) => guidedFlow(answers) && answers.have === "key",
	run: async (wizard, answers) => {
		const result = await wizard.text({
			heading: [
				"",
				chalk.bold("Paste your API key"),
				chalk.dim(
					`Saved to ${shortenPath(authStoragePath())} (${credentialFileProtection()}, not encrypted) when you save.`,
				),
			],
			initial: answers.apiKeyEnv !== undefined ? `$${answers.apiKeyEnv}` : "",
			hint: "or type $NAME to read the key from that environment variable instead",
			mask: true,
			validate: (value) =>
				value.trim().length === 0
					? "Paste a key, or type $NAME to use an environment variable."
					: value.startsWith("$") && !ENV_REFERENCE.test(value.trim())
						? "After $, an environment variable name holds only letters, digits and underscores."
						: null,
			railPrefix: wizard.rail,
			backLabel: "back",
			clearOnExit: true,
			input: wizard.input,
			output: wizard.output,
		});
		if (result.kind === "quit") return "quit";
		if (result.kind === "back") return "back";
		const value = result.value.trim();
		const variable = ENV_REFERENCE.exec(value)?.[1];
		const registry = getRuntimeRegistry();
		let provider: string | undefined;
		if (variable !== undefined) {
			answers.credential = "env";
			answers.apiKeyEnv = variable;
			answers.apiKeyLiteral = undefined;
			provider =
				inferKeyProvider(process.env[variable] ?? "") ??
				registry.list().find((runtime) => runtime.auth === "api-key" && runtime.credentialsEnvVar === variable)?.id;
			wizard.answer("Key", `$${variable}${process.env[variable] ? "" : chalk.dim("  (not set in this shell)")}`);
		} else {
			answers.credential = "stored";
			answers.apiKeyEnv = undefined;
			answers.apiKeyLiteral = value;
			provider = inferKeyProvider(value);
			wizard.answer("Key", "pasted, written on Save");
		}
		answers.keyGiven = true;
		answers.inventoryKey = undefined;
		const runtime = provider !== undefined ? (registry.get(provider) ?? undefined) : undefined;
		if (runtime && answers.runtime?.id !== runtime.id) {
			answers.model = undefined;
			answers.probe = undefined;
			answers.inventory = undefined;
		}
		answers.runtime = runtime;
		answers.keyProvider = runtime?.id;
		answers.connectionId = runtime ? deriveConnectionId(runtime.id, readSettings().connections) : undefined;
		if (runtime) wizard.answer("Provider", `${runtime.displayName}  ${chalk.dim("(from the key)")}`);
		return "next";
	},
};

/** The setup-file path: the same import as `configure --import`, shown and confirmed on the rail. */
export const FILE_STEP: Step = {
	id: "setup-file",
	applies: (answers) => guidedFlow(answers) && answers.have === "file",
	run: async (wizard, answers) => {
		let problem: string | undefined;
		for (;;) {
			const result = await wizard.text({
				heading: [
					"",
					chalk.bold("Where is the setup file?"),
					...(problem ? problem.split("\n").map((line) => chalk.red(line)) : []),
				],
				initial: answers.setupSource ?? "",
				hint: "a path on this machine or an https:// address",
				validate: (value) => (value.trim().length === 0 ? "Type a path or an https:// address." : null),
				railPrefix: wizard.rail,
				backLabel: "back",
				clearOnExit: true,
				input: wizard.input,
				output: wizard.output,
			});
			if (result.kind === "quit") return "quit";
			if (result.kind === "back") return "back";
			const source = result.value.trim();
			answers.setupSource = source;
			const prepared = await prepareImport(source, false);
			if (!prepared.ok) {
				problem = prepared.error;
				continue;
			}
			problem = undefined;
			if (importChangesNothing(prepared.plan)) {
				wizard.answer("Setup file", `${source}  ${chalk.dim("(already imported)")}`);
				return "imported";
			}
			const confirm = await wizard.select<"apply" | "back">({
				heading: ["", chalk.bold("This setup file will:"), ...describeImport(prepared)],
				choices: [
					{ value: "apply", label: "Apply", hint: "save these connections to your PanCode settings" },
					{ value: "back", label: "Back", hint: "choose another file" },
				],
				railPrefix: wizard.rail,
				backLabel: "back",
				clearOnExit: true,
				input: wizard.input,
				output: wizard.output,
			});
			if (confirm.kind === "quit") return "quit";
			if (confirm.kind === "back" || confirm.value === "back") continue;
			try {
				const status = commitImport(prepared.file);
				wizard.answer("Setup file", source);
				for (const line of status) wizard.presenter.note(line.trim());
			} catch (err) {
				problem = err instanceof Error ? err.message : String(err);
				continue;
			}
			return "imported";
		}
	},
};

/** Add a connection's "Every provider and app": the source categories, then the providers in the one chosen. */
export const CATEGORY_STEP: Step = {
	id: "category",
	applies: (answers) => answers.mode === "add" && !answers.fixedRuntime && answers.have === "list",
	run: async (wizard, answers) => {
		const available = CONFIGURE_CATEGORY_CHOICES.filter(
			(choice) => runtimesForCategory(allEntries(), choice.category).length > 0,
		);
		const current = available.findIndex((choice) => choice.category === answers.category);
		const result = await wizard.select<ConfigureCategory>({
			heading: [
				"",
				chalk.bold("Where does your model come from?"),
				chalk.dim("Choose the description you recognize; PanCode shows the exact providers next."),
			],
			choices: available.map((choice) => ({
				value: choice.category,
				label: choice.label,
				hint: choice.summary,
			})),
			initialIndex: Math.max(0, current),
			railPrefix: wizard.rail,
			backLabel: "back",
			clearOnExit: true,
			input: wizard.input,
			output: wizard.output,
		});
		if (result.kind === "quit") return "quit";
		if (result.kind === "back") return "back";
		if (answers.category !== result.value) {
			answers.runtime = undefined;
			answers.detected = undefined;
		}
		answers.category = result.value;
		const choice = available.find((entry) => entry.category === result.value);
		wizard.answer("Source", choice?.label ?? result.value);
		return "next";
	},
};

export const RUNTIME_STEP: Step = {
	id: "runtime",
	applies: (answers) =>
		!answers.fixedRuntime &&
		!(
			guidedFlow(answers) &&
			(answers.have === "server" || (answers.have === "key" && answers.keyProvider !== undefined))
		),
	run: async (wizard, answers) => {
		const registry = getRuntimeRegistry();
		const chatEntries = allEntries().filter((entry) => {
			const runtime = registry.get(entry.runtimeId);
			return runtime !== null && (answers.mode !== "first" || isOrchestratorEligibleRuntime(runtime));
		});
		// A key the prefix table did not place: the providers that take one.
		const entries =
			guidedFlow(answers) && answers.have === "key"
				? runtimesForCategory(chatEntries, "cloud-api").filter((entry) => registry.get(entry.runtimeId)?.auth === "api-key")
				: answers.category
					? runtimesForCategory(chatEntries, answers.category)
					: chatEntries;
		const usable = entries.length > 0 ? entries : chatEntries;
		const previous = usable.findIndex((entry) => entry.runtimeId === answers.runtime?.id);
		const featured = usable.findIndex((entry) => entry.featured);
		const result = await wizard.select<string>({
			heading: ["", chalk.bold("Which provider or app do you use?")],
			choices: usable.map((entry) => ({
				value: entry.runtimeId,
				label: entry.label,
				// A summary that only repeats the label says nothing the row does not already say, and the runtime's
				// internal id is a name for settings.yaml, not for this choice.
				...(entry.summary === entry.label ? {} : { hint: entry.summary }),
			})),
			initialIndex: previous >= 0 ? previous : featured >= 0 ? featured : 0,
			searchable: usable.length > 8,
			railPrefix: wizard.rail,
			backLabel: "back",
			clearOnExit: true,
			input: wizard.input,
			output: wizard.output,
		});
		if (result.kind === "quit") return "quit";
		if (result.kind === "back") return "back";
		const runtime = registry.get(result.value);
		if (!runtime) return "back";
		if (answers.runtime?.id !== runtime.id) {
			answers.connectionId =
				answers.mode === "edit" ? answers.existing?.id : deriveConnectionId(runtime.id, readSettings().connections);
			answers.url = undefined;
			answers.detected = undefined;
			// A key pasted on the first-run key screen belongs to whichever provider is picked for it.
			if (!answers.keyGiven) {
				answers.credential = undefined;
				answers.keyRequested = undefined;
				answers.apiKeyEnv = undefined;
				answers.apiKeyLiteral = undefined;
			}
			answers.model = undefined;
			answers.thinking = undefined;
			answers.contextWindow = undefined;
			answers.probe = undefined;
			answers.inventory = undefined;
			answers.inventoryKey = undefined;
		}
		answers.runtime = runtime;
		answers.connectionId ??= deriveConnectionId(runtime.id, readSettings().connections);
		wizard.answer("Provider", `${runtime.displayName}  ${chalk.dim(`(${runtime.id})`)}`);
		return "next";
	},
};

/** One-confirm Claude SDK component install and connect for both terminal and hosted (GUI) wizards. */
export async function runClaudeSdkStep(
	wizard: Wizard,
	prepare: typeof prepareClaudeSdk = prepareClaudeSdk,
	options: {
		answers?: Answers;
		inspectComponent?: typeof inspectRuntimeComponent;
		ensureSdk?: typeof ensureClaudeAgentSdk;
	} = {},
): Promise<StepOutcome> {
	const inspect = options.inspectComponent ?? inspectRuntimeComponent;
	let confirmedInstall = false;
	if (inspect("claude-sdk").state !== "installed") {
		const cliFound = Boolean(options.answers?.detectedBinary || findExecutableOnPath("claude"));
		const confirm = await wizard.select<boolean>({
			heading: [
				"",
				chalk.bold("Install Claude SDK component and connect"),
				cliFound
					? "Claude CLI was found on this machine."
					: "The claude-sdk runtime needs the official Claude Agent SDK component.",
				`Install ${CLAUDE_AGENT_SDK_PACKAGE}@${CLAUDE_AGENT_SDK_VERSION} as a separate PanCode component and connect your existing Claude login?`,
			],
			choices: [
				{ value: true, label: "Install and connect", hint: "installs the PanCode component and connects Claude SDK" },
				{ value: false, label: "Not now", hint: "go back without installing" },
			],
			initialIndex: 0,
			railPrefix: wizard.rail,
			backLabel: "back",
			clearOnExit: true,
			input: wizard.input,
			output: wizard.output,
		});
		if (confirm.kind === "quit") return "quit";
		if (confirm.kind === "back" || !confirm.value) return "back";
		confirmedInstall = true;
		wizard.presenter.step("Installing the Claude SDK component and connecting...");
		wizard.host?.waiting?.("Installing the Claude SDK component and connecting…");
	}
	const print = (text: string) => wizard.output.write(`${text}\n`);
	const ready = await prepare({
		...(confirmedInstall ? { confirm: async () => true } : {}),
		ensureSdk: options.ensureSdk ?? ensureClaudeAgentSdk,
		print,
	});
	if (ready.ok) return "next";
	wizard.presenter.fail(ready.message);
	return "cancel";
}

export const SDK_STEP: Step = {
	id: "claude-sdk",
	applies: (answers) => answers.runtime?.id === "claude-sdk",
	run: (wizard, answers) => runClaudeSdkStep(wizard, prepareClaudeSdk, { answers }),
};

/** Copilot sign-in and one-confirm SDK component install for both terminal and hosted (GUI) wizards. */
export async function runCopilotStep(
	wizard: Wizard,
	prepare: typeof prepareCopilotSdk = prepareCopilotSdk,
	options: {
		answers?: Answers;
		fromDetected?: boolean;
		inspectComponent?: typeof inspectRuntimeComponent;
	} = {},
): Promise<StepOutcome> {
	const inspect = options.inspectComponent ?? inspectRuntimeComponent;
	let confirmedInstall = false;
	if (inspect("copilot-sdk").state !== "installed") {
		const cliFound = Boolean(options.answers?.detectedBinary || findExecutableOnPath("copilot"));
		const confirm = await wizard.select<boolean>({
			heading: [
				"",
				chalk.bold("Install Copilot SDK component and connect"),
				cliFound
					? "GitHub Copilot CLI was found on this machine."
					: "The copilot-sdk runtime needs the official GitHub Copilot SDK component.",
				`Install ${COPILOT_SDK_PACKAGE}@${COPILOT_SDK_VERSION} (about 180 MB) as a separate PanCode component and connect your existing Copilot login?`,
			],
			choices: [
				{
					value: true,
					label: "Install and connect",
					hint: "installs the PanCode component and connects your Copilot login",
				},
				{ value: false, label: "Not now", hint: "go back without installing" },
			],
			initialIndex: 0,
			railPrefix: wizard.rail,
			backLabel: "back",
			clearOnExit: true,
			input: wizard.input,
			output: wizard.output,
		});
		if (confirm.kind === "quit") return "quit";
		if (confirm.kind === "back" || !confirm.value) return "back";
		confirmedInstall = true;
		wizard.presenter.step("Installing the Copilot SDK component and connecting...");
		wizard.host?.waiting?.("Installing the Copilot SDK component and connecting…");
	}
	let aborted: "back" | "quit" | null = null;
	const choose = async <T>(
		heading: string[],
		choices: Array<{ value: T; label: string; hint?: string }>,
		initialIndex: number,
	): Promise<T | null> => {
		const result = await wizard.select<T>({
			heading,
			choices,
			initialIndex,
			railPrefix: wizard.rail,
			backLabel: "back",
			clearOnExit: true,
			input: wizard.input,
			output: wizard.output,
		});
		if (result.kind !== "selected") {
			aborted = result.kind;
			return null;
		}
		return result.value;
	};
	const ask = async (question: string, yes = false): Promise<boolean> =>
		(await choose(
			["", question],
			[
				{ value: true, label: "Yes" },
				{ value: false, label: "No" },
			],
			yes ? 0 : 1,
		)) === true;
	const print = (text: string) => wizard.output.write(`${text}\n`);
	let retryMessage: string | null = null;
	const hostedSignIn = async (): Promise<boolean> => {
		const command = findExecutableOnPath("copilot")
			? "copilot login"
			: findExecutableOnPath("gh")
				? "gh auth login"
				: "copilot login (or gh auth login)";
		// Avoid the "Sign in to " prefix, which the GUI wizard routes to its OAuth Connect-now/Later step.
		const picked = await choose<"check" | "back">(
			[
				"",
				chalk.bold("GitHub Copilot sign-in"),
				...(retryMessage ? [retryMessage] : []),
				`Run \`${command}\` in a terminal, then choose Check again.`,
				"PanCode uses your official Copilot or GitHub CLI login and stores no Copilot token.",
			],
			[
				{ value: "check", label: "Check again", hint: `after running \`${command}\` in a terminal` },
				{ value: "back", label: "Choose a different provider" },
			],
			0,
		);
		if (picked === "back") aborted = "back";
		return picked === "check";
	};
	for (;;) {
		aborted = null;
		let hostedRetried = false;
		const ready = await prepare({
			confirm: async () => confirmedInstall,
			// Screen-one detected routes never start a login or OAuth flow; a hosted wizard only asks the operator
			// to run the official CLI login in their own terminal and re-check.
			...(wizard.host
				? { signIn: async () => (hostedRetried = await hostedSignIn()) }
				: !options.fromDetected && wizard.input.isTTY
					? { signIn: () => offerCopilotSignIn({ confirm: (q) => ask(q, true), print }) }
					: {}),
			print,
		});
		if (ready.ok) return "next";
		if (aborted !== null) return aborted;
		if (wizard.host && hostedRetried) {
			retryMessage = ready.message;
			wizard.presenter.warn(ready.message);
			continue;
		}
		wizard.presenter.fail(ready.message);
		return "cancel";
	}
}

/** Copilot: the SDK component and the `copilot login` check; the signed-in account is the authorization. */
export const COPILOT_STEP: Step = {
	id: "copilot-sdk",
	applies: (answers) => answers.runtime?.id === "copilot-sdk",
	run: (wizard, answers) => runCopilotStep(wizard, prepareCopilotSdk, { answers }),
};

export const URL_STEP: Step = {
	id: "url",
	applies: (answers) => answers.runtime !== undefined && supportFor(answers.runtime).supportsCustomUrl,
	run: async (wizard, answers) => {
		const serverPath = guidedFlow(answers) && answers.have === "server";
		// The guided server path asks on the generic runtime and moves to the native one the address turns out to be.
		if (serverPath && answers.runtime?.id !== "openai-compat") {
			answers.runtime = getRuntimeRegistry().get("openai-compat") ?? answers.runtime;
			answers.detected = undefined;
		}
		const runtime = answers.runtime;
		if (!runtime) return "back";
		const local = supportFor(runtime).group === "local-http";
		const required = runtime.requiredUrl;
		const offered = serverPath ? undefined : offeredUrlFor(runtime);
		const found = serverPath
			? answers.offered.filter(
					(route): route is Exclude<OfferedRoute, { kind: "acp-peer" }> => route.kind === "local-server",
				)
			: [];
		const recheck = answers.recheckUrl === true && !wizard.goingBack && answers.url !== undefined;
		answers.recheckUrl = undefined;
		const result: Awaited<ReturnType<Wizard["text"]>> = recheck
			? { kind: "value", value: answers.url ?? "" }
			: await wizard.text({
					heading: [
						"",
						chalk.bold(
							serverPath
								? "What is the server's address?"
								: (required?.label ?? (local ? "Where is the server?" : "Base URL")),
						),
						...(serverPath ? [] : requiredUrlGuidance(runtime).map((line) => chalk.dim(line))),
						...found.map((route) =>
							chalk.dim(`found: ${route.connection.url ?? route.source} (${route.runtime.displayName})`),
						),
					],
					// An offered address is a placeholder, so a typed one replaces it instead of being appended to it.
					...(answers.url !== undefined
						? { initial: answers.url }
						: offered !== undefined
							? wizard.host
								? { initial: offered }
								: { placeholder: offered }
							: {}),
					hint: required
						? "paste the whole URL, scheme and path included"
						: "host:port is enough; PanCode fills in the scheme and the port it knows",
					railPrefix: wizard.rail,
					backLabel: "back",
					clearOnExit: true,
					validate: (value) =>
						value.length === 0
							? required
								? `the ${required.label} is required`
								: "a URL is required for this runtime"
							: connectionUrlProblem(value),
					input: wizard.input,
					output: wizard.output,
				});
		if (result.kind === "quit") return "quit";
		if (result.kind === "back") return "back";
		const url = normalizeUrl(result.value, runtime.id);
		const bareHost = !/^[a-z][a-z0-9+.-]*:\/\//iu.test(result.value.trim());
		if (answers.url !== url) {
			answers.inventoryKey = undefined;
			answers.detected = undefined;
		}
		answers.url = url;
		if (!recheck) wizard.answer("URL", url);
		const authenticated = await reportReachability(wizard, answers, runtime, url, bareHost);
		if (!authenticated && runtime.auth === "api-key") {
			answers.keyRequested = true;
			answers.recheckUrl = true;
			answers.inventoryKey = undefined;
			if (answers.credential === "skip") answers.credential = undefined;
			return "credential";
		}
		return "next";
	},
};

/**
 * Keep offline setup possible, but repair rejected authentication before discovery.
 *
 * The readline wizard treated an unreachable endpoint as a question ("save this
 * connection anyway?") and an LM Studio URL that did not greet back as a hard
 * refusal. Neither belongs in a first run: the server is frequently not started
 * yet, and the fix is one `pancode configure --url` away.
 */
async function reportReachability(
	wizard: Wizard,
	answers: Answers,
	runtime: RuntimeDescriptor,
	url: string,
	bareHost = false,
): Promise<boolean> {
	wizard.host?.waiting?.(`Checking ${url}…`);
	const draft = draftDescriptor(answers, runtime, false);
	// A freshly typed "store the key" answer is not on disk yet (that write
	// happens at the end of the wizard), so it has to ride along as an explicit
	// token the same way the model step already does; env and stored-from-before
	// credentials resolve on their own through the descriptor's auth fields.
	let probe = await runtimeProbe(runtime, draft, answers.apiKeyLiteral);
	answers.unreachable = undefined;
	// A bare host was read as http only because normalizeUrl had to pick. An https-only host must not read as down.
	if (probe !== null && !probe.ok && !refusedCredential(probe) && bareHost && url.startsWith("http://")) {
		const secure = url.replace(/^http:/u, "https:");
		wizard.host?.waiting?.(`Checking ${secure}…`);
		const retried = await runtimeProbe(runtime, { ...draft, url: secure }, answers.apiKeyLiteral);
		if (retried !== null && (retried.ok || refusedCredential(retried) || isUntrustedCertificate(retried.error))) {
			probe = retried;
			answers.url = secure;
			answers.inventoryKey = undefined;
			wizard.presenter.step(`${url} did not answer and https did, so PanCode uses ${secure}`);
		}
	}
	if (probe !== null) {
		if (probe.ok) {
			const readings = probeReadings(probe);
			wizard.presenter.step(
				`${runtime.id === "alcf" ? "ALCF catalog reachable; inference URL not checked" : "reachable"}, ${readings.length > 0 ? readings.join(", ") : "no model list offered"}`,
			);
		} else if (refusedCredential(probe)) {
			warnRefused(wizard, answers);
			return false;
		} else if (isUntrustedCertificate(probe.error)) {
			wizard.presenter.warn(
				`The server answered, but PanCode does not trust its certificate: ${probe.error}. Point NODE_EXTRA_CA_CERTS at its CA, or change the address.`,
			);
			answers.unreachable = probe.error;
		} else {
			const problem = plainConnectionProblem(probe.error ?? "no reply");
			wizard.presenter.warn(`not reachable: ${problem}`);
			answers.unreachable = probe.error ?? "no reply";
		}
	}
	if (probe?.ok && runtime.id === "lmstudio") {
		const greeting = await greetLmStudio(draft, { credentialsPresent: new Set(), httpTimeoutMs: 750 });
		if (!greeting.ok) wizard.presenter.warn(`${url} answered, but not with the LM Studio greeting`);
	}
	if (PROTOCOL_COMPAT_RUNTIME_IDS.has(runtime.id)) {
		const fingerprint = await fingerprintNativeRuntime(url);
		if (fingerprint && getRuntimeRegistry().get(fingerprint.runtimeId)) {
			answers.detected = { runtimeId: fingerprint.runtimeId, displayName: fingerprint.displayName };
		}
	}
	return true;
}

export const DETECTED_RUNTIME_STEP: Step = {
	id: "detected-runtime",
	applies: (answers) => answers.mode !== "edit" && answers.detected !== undefined && answers.runtime !== undefined,
	run: async (wizard, answers) => {
		const detected = answers.detected;
		const runtime = answers.runtime;
		if (!detected || !runtime) return "next";
		const native = getRuntimeRegistry().get(detected.runtimeId);
		if (!native) return "next";
		// The guided server path takes what the address is serving; the generic runtime stays a configure choice.
		if (guidedFlow(answers)) {
			if (wizard.goingBack) return "back";
			answers.runtime = native;
			answers.inventoryKey = undefined;
			wizard.answer("Server", detected.displayName);
			return "next";
		}
		const result = await wizard.select<boolean>({
			heading: ["", chalk.bold(`That URL is serving ${detected.displayName}.`)],
			choices: [
				{
					value: true,
					label: `Use ${native.id}`,
					hint: "its own runtime, with resident-model lifecycle and its real capabilities",
				},
				{ value: false, label: `Keep ${runtime.id}`, hint: "the generic protocol runtime you picked" },
			],
			initialIndex: 0,
			railPrefix: wizard.rail,
			backLabel: "back",
			clearOnExit: true,
			input: wizard.input,
			output: wizard.output,
		});
		if (result.kind === "quit") return "quit";
		if (result.kind === "back") return "back";
		if (result.value) {
			answers.runtime = native;
			answers.inventoryKey = undefined;
			wizard.answer("Detected", `${detected.displayName}, using runtime ${native.id}`);
		} else {
			wizard.answer("Detected", `${detected.displayName}, keeping runtime ${runtime.id}`);
		}
		return "next";
	},
};
