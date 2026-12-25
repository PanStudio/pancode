// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Generic child-process attribution used by agent-aware developer tools. */
export const AI_AGENT_NAME = "pancode";

/** Add PanCode's attribution without admitting any other environment variables. */
export function withPancodeAgentEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return { ...source, AI_AGENT: AI_AGENT_NAME };
}

let inherited: { value: string | undefined } | undefined;

/**
 * What the installed launcher (scripts/native-install.cjs), a relaunch and the web app start a long-lived PanCode
 * with. V8 grows the young generation to 128 MB within ten turns and keeps it resident; this limits it to 32 MB.
 */
export const LONG_LIVED_NODE_FLAGS: readonly string[] = ["--max-semi-space-size=16"];
/**
 * glibc raises the size above which a block gets its own mapping each time such a block is freed, up to 32 MB, so a
 * session's large buffers move into the heap and strand there. It is for this process alone: a tool command keeps the
 * allocator it would have had.
 */
const GLIBC_TUNABLES = "glibc.malloc.mmap_threshold=131072";

/** `source` for a process started with {@link LONG_LIVED_NODE_FLAGS}. The operator's own tunables win. */
export function longLivedProcessEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return process.platform === "linux" ? { GLIBC_TUNABLES, ...source } : { ...source };
}

/**
 * Marks this process as PanCode for every child it spawns. The value it
 * inherited is kept first, because PanCode marks itself unconditionally and the
 * marker would otherwise say the model ran every command.
 */
export function markPancodeAgentProcess(env: NodeJS.ProcessEnv = process.env): void {
	inherited ??= { value: env.AI_AGENT };
	env.AI_AGENT = AI_AGENT_NAME;
	if (env.GLIBC_TUNABLES === GLIBC_TUNABLES) delete env.GLIBC_TUNABLES;
}

/**
 * A terminal hands the program in its tab an OSC 7577 resume token. PanCode does not speak OSC 7577, so it drops the
 * token at boot; otherwise a worker or a tool command could sign a resume record for this tab.
 */
export function dropInheritedTerminalHandles(env: NodeJS.ProcessEnv = process.env): void {
	Reflect.deleteProperty(env, "OSC7577_TOKEN");
}

/** True when the environment this process started in already named PanCode, which means a PanCode session ran the command. */
export function startedUnderPancodeAgent(env: NodeJS.ProcessEnv = process.env): boolean {
	return (inherited ? inherited.value : env.AI_AGENT) === AI_AGENT_NAME;
}

/**
 * Run one synchronous write as the operator's own. The web app's write thread carries PanCode's marker for what it
 * spawns, so a click in an app the operator started would otherwise pass for an agent's.
 */
export function asOperator<T>(write: () => T): T {
	const kept = inherited;
	inherited = { value: undefined };
	try {
		return write();
	} finally {
		inherited = kept;
	}
}

/**
 * Environment for relaunching this same PanCode process (/restart, /trust restart, upgrade), or for starting the web
 * app's server from a session, which marks itself:
 * restores `AI_AGENT` to the value this process inherited (or deletes it when it was unset)
 * so the new image does not read our own `markPancodeAgentProcess()` marker as an agent parent.
 */
export function relaunchPancodeProcessEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env = longLivedProcessEnv(source);
	const prior = inherited ? inherited.value : source.AI_AGENT;
	if (prior === undefined) delete env.AI_AGENT;
	else env.AI_AGENT = prior;
	return env;
}
