// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Compile-time proof that the agent types PanCode owns in `types.ts` are interchangeable with pi-agent-core
 * 1.7.0's, so Pi's Agent can run under them until PanCode's own loop replaces it. Each pair is assignable both ways.
 * Each object type also declares no key Pi's lacks and the same readonly keys, which assignability alone lets
 * drift; the options and the agent surface are held against the same members of Pi's. Nothing imports this file:
 * the type check is the whole of it, and it goes with the dependency.
 */

import type * as Pi from "@earendil-works/pi-agent-core";
import type * as Own from "./types.js";

type Interchangeable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Identical<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type ReadonlyKeys<T> = {
	[K in keyof T]-?: Identical<{ [Q in K]: T[K] }, { -readonly [Q in K]: T[K] }> extends true ? never : K;
}[keyof T];
/** Interchangeable, with no key B lacks and the same readonly keys. */
type SameShape<A, B> =
	Interchangeable<A, B> extends true
		? [Exclude<keyof A, keyof B>] extends [never]
			? Interchangeable<ReadonlyKeys<A>, ReadonlyKeys<B>>
			: false
		: false;
type Holds<T extends true> = T;

export type AgentCoreParity = [
	Holds<Interchangeable<Own.AgentMessage, Pi.AgentMessage>>,
	Holds<Interchangeable<Own.AgentEvent, Pi.AgentEvent>>,
	Holds<Interchangeable<Own.AgentToolCall, Pi.AgentToolCall>>,
	Holds<SameShape<Own.AgentToolResult, Pi.AgentToolResult>>,
	Holds<Interchangeable<Own.AgentToolUpdateCallback, Pi.AgentToolUpdateCallback>>,
	Holds<SameShape<Own.AgentTool, Pi.AgentTool>>,
	Holds<SameShape<Own.AnyAgentTool, Pi.AgentState["tools"][number]>>,
	Holds<SameShape<Own.AgentContext, Pi.AgentContext>>,
	Holds<SameShape<Own.AgentState, Pi.AgentState>>,
	Holds<Interchangeable<Own.AgentState["thinkingLevel"], Pi.ThinkingLevel>>,
	Holds<Interchangeable<Own.ToolExecutionMode, Pi.ToolExecutionMode>>,
	Holds<Interchangeable<Own.QueueMode, Pi.QueueMode>>,
	Holds<Interchangeable<Own.StreamFn, Pi.StreamFn>>,
	Holds<SameShape<Own.BeforeToolCallContext, Pi.BeforeToolCallContext>>,
	Holds<SameShape<Own.BeforeToolCallResult, Pi.BeforeToolCallResult>>,
	Holds<SameShape<Own.AgentTurnContext, Pi.AgentTurnContext>>,
	Holds<Interchangeable<Own.AgentTurnDecision, Pi.AgentTurnDecision>>,
	Holds<Interchangeable<Own.FinishTurn, Pi.FinishTurn>>,
	Holds<SameShape<Own.AgentLoopTurnUpdate, Pi.AgentLoopTurnUpdate>>,
	Holds<SameShape<Own.PrepareNextTurnContext, Pi.PrepareNextTurnContext>>,
	Holds<Interchangeable<Own.PrepareNextTurn, NonNullable<Pi.AgentOptions["prepareNextTurn"]>>>,
	Holds<Interchangeable<Own.PrepareNextTurnWithContext, NonNullable<Pi.AgentOptions["prepareNextTurnWithContext"]>>>,
	Holds<SameShape<Own.AgentInitialState, Pi.AgentInitialState>>,
	Holds<SameShape<Own.AgentOptions, Pick<Pi.AgentOptions, keyof Own.AgentOptions>>>,
	Holds<SameShape<Own.EngineAgent, Pick<Pi.Agent, keyof Own.EngineAgent>>>,
];
