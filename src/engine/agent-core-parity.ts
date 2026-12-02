// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Compile-time proof that the agent types PanCode owns in `types.ts` are interchangeable with pi-agent-core
 * 1.7.0's, so Pi's Agent can run under them until PanCode's own loop replaces it. Each pair is assignable both ways;
 * the options and the agent surface are checked against the same members of Pi's, so PanCode declares nothing Pi
 * lacks. Nothing imports this file: the type check is the whole of it, and it goes with the dependency.
 */

import type * as Pi from "@earendil-works/pi-agent-core";
import type * as Own from "./types.js";

type Interchangeable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Holds<T extends true> = T;

export type AgentCoreParity = [
	Holds<Interchangeable<Own.AgentMessage, Pi.AgentMessage>>,
	Holds<Interchangeable<Own.AgentEvent, Pi.AgentEvent>>,
	Holds<Interchangeable<Own.AgentToolCall, Pi.AgentToolCall>>,
	Holds<Interchangeable<Own.AgentToolResult, Pi.AgentToolResult>>,
	Holds<Interchangeable<Own.AgentToolUpdateCallback, Pi.AgentToolUpdateCallback>>,
	Holds<Interchangeable<Own.AgentTool, Pi.AgentTool>>,
	Holds<Interchangeable<Own.AnyAgentTool, Pi.AgentState["tools"][number]>>,
	Holds<Interchangeable<Own.AgentContext, Pi.AgentContext>>,
	Holds<Interchangeable<Own.AgentState, Pi.AgentState>>,
	Holds<Interchangeable<Own.AgentState["thinkingLevel"], Pi.ThinkingLevel>>,
	Holds<Interchangeable<Own.ToolExecutionMode, Pi.ToolExecutionMode>>,
	Holds<Interchangeable<Own.QueueMode, Pi.QueueMode>>,
	Holds<Interchangeable<Own.StreamFn, Pi.StreamFn>>,
	Holds<Interchangeable<Own.BeforeToolCallContext, Pi.BeforeToolCallContext>>,
	Holds<Interchangeable<Own.BeforeToolCallResult, Pi.BeforeToolCallResult>>,
	Holds<Interchangeable<Own.AgentTurnContext, Pi.AgentTurnContext>>,
	Holds<Interchangeable<Own.AgentTurnDecision, Pi.AgentTurnDecision>>,
	Holds<Interchangeable<Own.FinishTurn, Pi.FinishTurn>>,
	Holds<Interchangeable<Own.AgentLoopTurnUpdate, Pi.AgentLoopTurnUpdate>>,
	Holds<Interchangeable<Own.PrepareNextTurnContext, Pi.PrepareNextTurnContext>>,
	Holds<Interchangeable<Own.PrepareNextTurn, NonNullable<Pi.AgentOptions["prepareNextTurn"]>>>,
	Holds<Interchangeable<Own.PrepareNextTurnWithContext, NonNullable<Pi.AgentOptions["prepareNextTurnWithContext"]>>>,
	Holds<Interchangeable<Own.AgentInitialState, Pi.AgentInitialState>>,
	Holds<Interchangeable<Own.AgentOptions, Pick<Pi.AgentOptions, keyof Own.AgentOptions>>>,
	Holds<Interchangeable<Own.EngineAgent, Pick<Pi.Agent, keyof Own.EngineAgent>>>,
];
