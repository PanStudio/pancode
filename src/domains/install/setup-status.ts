// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { unsetKeyVariableSentence } from "../../core/project-connection-urls.js";
import { missingRuntimeComponent, type RuntimeComponentId, runtimeComponentInstallCommand } from "./components.js";

/**
 * One answer to "can this home chat, and if not, what is the one missing thing?".
 *
 * Every surface that tells a user what to do next (first launch, `run`, `doctor`, the terminal's model
 * banner, a failed prompt and the desktop app's setup screen) reads this value and prints the fix through
 * `describeMissing`, so one condition has one sentence everywhere. Pure: callers gather the facts (settings,
 * credential presence, environment names, probe results) and pass them in, so it does no I/O and runs in
 * the desktop app's worker too.
 */

/** The chat route a home has chosen: the settings name a chat connection. */
interface RouteFact {
	connection: string;
	runtime: string;
	model?: string;
	url?: string;
}

export type Missing =
	/**
	 * No stored key or sign-in for the provider the connection authenticates as. With `projectUrl` the connection points at
	 * an address a project chose, which never receives the operator's keys, so only defining it in user settings helps.
	 * No key variable is suggested for it: the project picked the address, so naming the variable its settings or the
	 * runtime read would steer the operator's real key there. `redeclared` is the refusal for a project's redeclaration
	 * of a connection the user settings give a credential, naming that project file. With `sendsNone` the connection declares
	 * no credential, so its endpoint got PanCode's local placeholder key and refused it; `projectFile` is the project
	 * settings file that declares the connection, which user settings cannot change.
	 */
	| {
			kind: "credential";
			connection: string;
			provider: string;
			projectUrl?: string;
			redeclared?: string;
			sendsNone?: true;
			projectFile?: string;
			keyless?: true;
	  }
	/**
	 * The connection names the environment variable its key comes from, and it is not set. `projectFile` is the project
	 * settings file that declares the connection, when a caller that read the layers knows it.
	 */
	| { kind: "env"; connection: string; variable: string; projectFile?: string }
	| { kind: "unreachable"; connection: string; url: string; detail: string }
	/** With `model` the endpoint does not offer it; without one the connection has no chat model at all. */
	| { kind: "model"; connection: string; model?: string }
	/** The connection's runtime cannot drive a chat session. */
	| { kind: "runtime"; connection: string; runtime: string }
	/** The connection's runtime needs a separately installed component that is absent or broken. */
	| {
			kind: "component";
			connection: string;
			component: RuntimeComponentId;
			preparedPrefix?: string;
			broken?: string;
	  }
	| { kind: "untested"; connection: string };

/** A route PanCode found that the user has not chosen yet. `connection` is the draft entry choosing it would save. */
export interface Candidate<ConnectionDraft = unknown> {
	source: "env-key" | "stored-login" | "configured-connection" | "local-server" | "project";
	label: string;
	connection: ConnectionDraft;
	model?: string;
	/** Who runs the listener behind a local-server candidate, when it can be read. */
	owner?: string;
}

type SetupStatus<ConnectionDraft = unknown> =
	| { stage: "ready"; route: RouteFact }
	| { stage: "needs"; route: RouteFact; missing: Missing[] }
	| { stage: "choose"; candidates: Candidate<ConnectionDraft>[] };

/** What the caller knows about the chat connection, gathered without sending a prompt. */
export interface SetupConnectionFacts {
	id: string;
	runtime: string;
	url?: string;
	defaultModel?: string;
	/** False when the runtime is unknown or cannot drive the main agent. */
	drivesChat: boolean;
	/** Absent when the runtime needs no separate component. */
	component?: {
		id: RuntimeComponentId;
		available: boolean;
		preparedPrefix?: string;
		broken?: string;
	};
	/** Absent when the connection needs no credential. */
	credential?: {
		available: boolean;
		provider: string;
		envVariable?: string;
		projectUrl?: string;
		redeclared?: string;
	};
	/** The last reachability check, when one ran. */
	probe?: { ok: true } | { ok: false; detail: string };
	/** False when a check showed the endpoint does not offer the chat model. */
	modelOffered?: boolean;
	/** False when the route is known to have never answered a request. Absent means unknown, which is not a gap. */
	answered?: boolean;
}

export interface SetupFacts<ConnectionDraft = unknown> {
	chat: { connection?: string | null; model?: string | null };
	/** Facts for the connection `chat.connection` names; absent when it names none. */
	connection?: SetupConnectionFacts;
	candidates?: ReadonlyArray<Candidate<ConnectionDraft>>;
}

/**
 * A route is chosen when the settings name a chat connection (S-42's rule); the home's existence means nothing.
 * Missing items come in the order a user has to fix them: a route that cannot drive chat, then the model,
 * the credential, the address and finally the first answer.
 */
export function setupStatus<ConnectionDraft = unknown>(
	facts: SetupFacts<ConnectionDraft>,
): SetupStatus<ConnectionDraft> {
	const chosen = facts.chat.connection?.trim();
	const connection = facts.connection;
	if (!chosen || connection === undefined || connection.id !== chosen) {
		return { stage: "choose", candidates: [...(facts.candidates ?? [])] };
	}
	const model = facts.chat.model?.trim() || connection.defaultModel?.trim() || undefined;
	const route: RouteFact = {
		connection: connection.id,
		runtime: connection.runtime,
		...(model !== undefined ? { model } : {}),
		...(connection.url !== undefined ? { url: connection.url } : {}),
	};
	const missing: Missing[] = [];
	if (!connection.drivesChat) {
		missing.push({ kind: "runtime", connection: connection.id, runtime: connection.runtime });
	} else {
		const component = connection.component;
		if (component !== undefined && !component.available) {
			missing.push({
				kind: "component",
				connection: connection.id,
				component: component.id,
				...(component.preparedPrefix !== undefined ? { preparedPrefix: component.preparedPrefix } : {}),
				...(component.broken !== undefined ? { broken: component.broken } : {}),
			});
		}
		if (model === undefined) missing.push({ kind: "model", connection: connection.id });
		const credential = connection.credential;
		if (credential !== undefined && !credential.available) {
			missing.push(
				credential.redeclared !== undefined
					? {
							kind: "credential",
							connection: connection.id,
							provider: credential.provider,
							redeclared: credential.redeclared,
						}
					: credential.projectUrl !== undefined
						? {
								kind: "credential",
								connection: connection.id,
								provider: credential.provider,
								projectUrl: credential.projectUrl,
							}
						: credential.envVariable !== undefined
							? { kind: "env", connection: connection.id, variable: credential.envVariable }
							: { kind: "credential", connection: connection.id, provider: credential.provider },
			);
		}
		if (connection.probe !== undefined && !connection.probe.ok && connection.url !== undefined) {
			missing.push({
				kind: "unreachable",
				connection: connection.id,
				url: connection.url,
				detail: connection.probe.detail,
			});
		}
		if (connection.modelOffered === false && model !== undefined) {
			missing.push({ kind: "model", connection: connection.id, model });
		}
		if (missing.length === 0 && connection.answered === false)
			missing.push({ kind: "untested", connection: connection.id });
	}
	return missing.length > 0 ? { stage: "needs", route, missing } : { stage: "ready", route };
}

/**
 * The one sentence every surface prints for a missing item, and the command in it when there is one.
 * The sentences name the thing to fix and the way to fix it; no surface rewords them.
 */
export function describeMissing(
	missing: Missing,
	/**
	 * Inside the TUI: a missing sign-in also names /config, where Enter on the connection signs in, and an endpoint
	 * that did not answer is re-addressed there; a shell caller gets the `pancode` command instead.
	 */
	options: { inSession?: boolean } = {},
): { sentence: string; command?: string } {
	switch (missing.kind) {
		case "credential": {
			if (missing.sendsNone === true) {
				const cause = `${missing.connection} declares no credential, so PanCode sent none, and its endpoint asks for one.`;
				if (missing.keyless === true)
					return {
						sentence: `${missing.connection}'s runtime sends no credential, and its endpoint asks for one. ${
							options.inSession
								? "Switch to a route that sends one with /model."
								: "Run: pancode configure to choose a connection that sends one"
						}`,
						...(options.inSession ? {} : { command: "pancode configure" }),
					};
				// The project's list replaces the user's, so configure cannot reach this entry.
				if (missing.projectFile !== undefined)
					return { sentence: `${cause} Give ${missing.connection} auth.apiKeyEnvVar in ${missing.projectFile}.` };
				const command = `pancode configure --id ${missing.connection}`;
				return { sentence: `${cause} Run: ${command}`, command };
			}
			if (missing.redeclared !== undefined) return { sentence: missing.redeclared };
			if (missing.projectUrl !== undefined)
				return {
					sentence: `${missing.connection} points at ${missing.projectUrl}, an address this project chose, so PanCode sends it none of your keys. To use it, define ${missing.connection} in your user settings with its own key variable (auth.apiKeyEnvVar).`,
				};
			const command = `pancode auth login ${missing.provider}`;
			const sentence = `${missing.provider} has no key or sign-in stored. Run: ${command}`;
			return { sentence: options.inSession ? `${sentence} (or press Enter on /config)` : sentence, command };
		}
		case "env":
			return { sentence: unsetKeyVariableSentence(missing.connection, missing.variable, missing.projectFile) };
		case "unreachable": {
			const unanswered = `${missing.connection} at ${missing.url} did not answer (${missing.detail}). Start the server, or change the address`;
			if (options.inSession) return { sentence: `${unanswered} with /config.` };
			const command = "pancode configure";
			return { sentence: `${unanswered}. Run: ${command}`, command };
		}
		case "model": {
			if (missing.model === undefined) {
				const command = `pancode connections use ${missing.connection} --model <model>`;
				return { sentence: `Connection '${missing.connection}' has no chat model. Run: ${command}`, command };
			}
			const cause = `${missing.model} is not available on ${missing.connection}. Pick another`;
			if (options.inSession) return { sentence: `${cause} with /model.` };
			// The route names the model, so changing the connection's default would leave it in place.
			const command = `pancode routes set main ${missing.connection}/<model>`;
			return { sentence: `${cause}. Run: ${command}`, command };
		}
		case "runtime":
			return {
				sentence: `Connection '${missing.connection}' runs on '${missing.runtime}', which cannot drive the main agent.`,
			};
		case "component": {
			const command = runtimeComponentInstallCommand(missing.component);
			if (missing.preparedPrefix !== undefined) {
				return {
					sentence: `${missing.connection} needs the ${missing.component} component, which is missing from PANCODE_CLAUDE_SDK_DIR (${missing.preparedPrefix}). Ask its administrator to provision it, or unset PANCODE_CLAUDE_SDK_DIR and run: ${command}`,
					command,
				};
			}
			if (missing.broken !== undefined) {
				return {
					sentence: `${missing.connection} needs the ${missing.component} component, whose install is broken (${missing.broken}). Run: ${command}`,
					command,
				};
			}
			return {
				sentence: `${missing.connection} needs the ${missing.component} component, which is not installed. Run: ${command}`,
				command,
			};
		}
		case "untested":
			return { sentence: `${missing.connection} has not answered a request yet.` };
	}
}

/**
 * The first missing item for a connection the providers domain has already checked, for the terminal's model banner.
 * Reads only the status fields: `reason` is the domain's `missing auth (ENV or store:PROVIDER)` text. `unlistedModel` is
 * the chat model when the connection's list rules it out.
 */
export function missingFromConnectionStatus(
	status: {
		connection: { id: string; url?: string; auth?: { apiKeyEnvVar?: string } };
		available: boolean;
		reason: string;
		health: { status: string; lastError: string | null };
	},
	unlistedModel?: string,
): Missing | null {
	const connection = status.connection;
	if (!status.available) {
		const component = missingRuntimeComponent(status.reason);
		if (component !== null) return { kind: "component", connection: connection.id, component };
		const provider = /^missing auth \((?:\S+ or )?store:([^)\s]+)\)$/u.exec(status.reason.trim())?.[1];
		if (provider === undefined) return null;
		const variable = connection.auth?.apiKeyEnvVar?.trim();
		return variable
			? { kind: "env", connection: connection.id, variable }
			: { kind: "credential", connection: connection.id, provider };
	}
	// An HTTP status is an answer, so a check that ended with one never reads as "did not answer".
	const replied = /\bHTTP \d{3}\b/u.test(status.health.lastError ?? "");
	if (status.health.status === "down" && connection.url !== undefined && !replied) {
		return {
			kind: "unreachable",
			connection: connection.id,
			url: connection.url,
			detail: status.health.lastError ?? "no reply",
		};
	}
	return unlistedModel !== undefined ? { kind: "model", connection: connection.id, model: unlistedModel } : null;
}

/**
 * A request that never reached the endpoint, reached it with no credential, or named a model the endpoint refused by
 * name, from the route record a failed call carries. A connection that dropped after the reply began is not an unreachable endpoint and gives null.
 */
export function missingFromFailedCall(route: {
	connectionId: string;
	url?: string;
	stage: string;
	errorClass: string;
	partialReply?: boolean;
	noCredential?: boolean;
	projectFile?: string;
	keyless?: boolean;
	unknownModel?: string;
}): Missing | null {
	if (route.unknownModel !== undefined)
		return { kind: "model", connection: route.connectionId, model: route.unknownModel };
	if (route.stage === "auth" && route.noCredential === true && /^http_\d{3}$/u.test(route.errorClass))
		return {
			kind: "credential",
			connection: route.connectionId,
			provider: route.connectionId,
			sendsNone: true,
			...(route.keyless === true
				? { keyless: true }
				: route.projectFile !== undefined
					? { projectFile: route.projectFile }
					: {}),
		};
	if (route.stage !== "transport" || route.url === undefined || route.partialReply === true) return null;
	if (route.errorClass !== "network_error" && route.errorClass !== "timeout") return null;
	const detail = route.errorClass === "timeout" ? "timed out" : "connection failed";
	return { kind: "unreachable", connection: route.connectionId, url: route.url, detail };
}
