// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Reusable in-memory SessionContract stub and DEFAULT_SETTINGS + createChatLoop
 * fixture shared across chat-loop contract tests (turn-and-session, yolo-sandbox,
 * autonomy-and-loop, compaction-core, telemetry-core, extensions-host).
 */

import type { PancodeSettings } from "../../src/core/config.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import type { DomainContext } from "../../src/core/domain-loader.js";
import type { TelemetryHub } from "../../src/core/telemetry/hub.js";
import type { ProvidersContract } from "../../src/domains/providers/index.js";
import type { ConnectionDescriptor } from "../../src/domains/providers/types/connection-descriptor.js";
import type { SessionContract, SessionEntryInput, SessionMeta, TurnInput } from "../../src/domains/session/contract.js";
import type { SessionEntry } from "../../src/domains/session/entries.js";
import { type ChatLoop, type CreateChatLoopDeps, createChatLoop } from "../../src/session-control/chat-loop.js";
import { type DispatchStubOptions, dispatchStubContext } from "./dispatch-stub-context.js";

export interface MemorySessionStubOptions {
	/** Session id reported by `current()`. Defaults to `"test-session"`. */
	readonly id?: string;
	/** Working directory reported by `current()`. Defaults to `process.cwd()`. */
	readonly cwd?: string;
	/** Cwd hash reported by `current()`. Defaults to `"test-repo"`. */
	readonly cwdHash?: string;
	/** Optional pre-seeded entry buffer (mutated in place by `append` / `appendEntry`). */
	readonly entries?: SessionEntry[];
	/** Initial leaf turn id. Defaults to the last seeded entry's `turnId`, or `null`. */
	readonly leafId?: string | null;
	/** Optional overrides merged onto the returned `SessionContract` stub. */
	readonly overrides?: Partial<SessionContract>;
}

export interface MemorySessionStub {
	readonly session: SessionContract;
	readonly entries: SessionEntry[];
	readonly getLeafId: () => string | null;
}

/**
 * Compact in-memory `SessionContract` stub backing `current`, `pendingCreate`,
 * `tree`, `leafId`, `readEntries`, `append`, `appendEntry`, `replaceEntries`,
 * `checkpoint`, and `close`.
 */
export function createMemorySessionStub(options: MemorySessionStubOptions = {}): MemorySessionStub {
	const entries: SessionEntry[] = options.entries ?? [];
	let leaf: string | null = options.leafId !== undefined ? options.leafId : (entries.at(-1)?.turnId ?? null);
	const meta: Pick<SessionMeta, "id" | "cwd" | "cwdHash"> = {
		id: options.id ?? "test-session",
		cwd: options.cwd ?? process.cwd(),
		cwdHash: options.cwdHash ?? "test-repo",
	};
	const session = {
		current: () => meta as SessionMeta,
		readEntries: () => entries,
		pendingCreate: () => null,
		tree: () => ({ leafId: leaf }),
		leafId: () => leaf,
		append(turn: TurnInput) {
			const id = turn.id ?? `turn-${entries.length + 1}`;
			const at = turn.at ?? new Date().toISOString();
			leaf = id;
			entries.push({
				kind: "message",
				turnId: id,
				parentTurnId: turn.parentId,
				timestamp: at,
				role: turn.kind,
				payload: turn.payload,
			} as SessionEntry);
			return { ...turn, id, at };
		},
		appendEntry(entry: SessionEntryInput) {
			const row = {
				...entry,
				turnId: entry.turnId ?? `entry-${entries.length + 1}`,
				timestamp: entry.timestamp ?? new Date().toISOString(),
			} as SessionEntry;
			entries.push(row);
			return row;
		},
		replaceEntries(next: ReadonlyArray<SessionEntry>) {
			entries.splice(0, entries.length, ...next);
		},
		checkpoint: async () => {},
		close: async () => {},
		...options.overrides,
	} as unknown as SessionContract;

	return {
		session,
		entries,
		getLeafId: () => leaf,
	};
}

/**
 * Clone `DEFAULT_SETTINGS` with `chat.prewarm = false` and optional caller mutations.
 */
export function createLoopTestSettings(configure?: (settings: PancodeSettings) => void): PancodeSettings {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.chat.prewarm = false;
	configure?.(settings);
	return settings;
}

export interface SessionLoopFixtureOptions {
	/** Pre-built settings; otherwise clones `DEFAULT_SETTINGS` with `chat.prewarm = false`. */
	readonly settings?: PancodeSettings;
	/** Mutate the cloned settings before `dispatchStubContext` synthesizes providers. */
	readonly configureSettings?: (settings: PancodeSettings) => void;
	/** Extra options forwarded to `dispatchStubContext` (such as `runtime` or `scheduling`). */
	readonly stub?: Omit<DispatchStubOptions, "settings">;
	/** Options for the in-memory `SessionContract` stub (used unless `deps.session` overrides it). */
	readonly session?: MemorySessionStubOptions;
	/** Overrides merged into `createChatLoop(...)` dependencies. */
	readonly deps?: Partial<CreateChatLoopDeps>;
}

export interface SessionLoopFixture {
	readonly loop: ChatLoop;
	readonly settings: PancodeSettings;
	readonly context: DomainContext;
	readonly connection: ConnectionDescriptor;
	readonly providers: ProvidersContract;
	readonly session: SessionContract;
	readonly entries: SessionEntry[];
	readonly bus: TelemetryHub;
	readonly dispose: () => Promise<void>;
}

/**
 * Build a ready-to-submit `ChatLoop` wired with cloned `DEFAULT_SETTINGS`,
 * `dispatchStubContext`, and an in-memory `SessionContract` stub.
 */
export function createSessionLoopFixture(options: SessionLoopFixtureOptions = {}): SessionLoopFixture {
	const settings = options.settings ?? createLoopTestSettings(options.configureSettings);
	if (options.settings !== undefined) options.configureSettings?.(settings);
	const context = dispatchStubContext({ ...options.stub, settings });
	const connection = settings.connections[0];
	if (!connection) throw new Error("session-loop fixture requires at least one connection");
	settings.chat.connection ??= connection.id;
	settings.chat.model ??= connection.defaultModel ?? "gpt-4o";
	const providers = options.deps?.providers ?? context.getContract("providers");
	if (!providers) throw new Error("session-loop fixture requires a providers contract");
	const memory = createMemorySessionStub(options.session);
	const session = options.deps?.session ?? memory.session;
	const loop = createChatLoop({
		getSettings: () => settings,
		providers,
		knownConnections: () => new Set(settings.connections.map((entry) => entry.id)),
		session,
		bus: context.bus,
		readSessionEntries: () => (options.deps?.session !== undefined ? session.readEntries() : memory.entries),
		...options.deps,
	});
	return {
		loop,
		settings,
		context,
		connection,
		providers,
		session,
		entries: memory.entries,
		bus: context.bus,
		async dispose() {
			loop.dispose();
			await loop.whenSettled();
		},
	};
}
