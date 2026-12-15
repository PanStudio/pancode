// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * An engine over any connection whose runtime implements `decide()`, such as
 * a `systemone` server (`laya-serve`, `clm-serve`, or a hosted `/v1/systemone`
 * endpoint) or Inception's `mercury-decide`. The wire parsing lives in
 * `postSystemOne`; this converts what it returns into contract answers.
 */

import { classifyCallFailure } from "../../../core/call-failure.js";
import { telemetryCallInContext } from "../../../core/telemetry/producer.js";
import type { CallRouteOrigin } from "../../../core/telemetry/schemas.js";
import type { ConnectionDescriptor } from "../../providers/types/connection-descriptor.js";
import type { DecideResult, DecisionAnswer, DecisionQuestion } from "../../providers/types/inference.js";
import type { ProbeContext, RuntimeDescriptor } from "../../providers/types/runtime-descriptor.js";
import type { ProfileId } from "../profiles.js";
import { engineCapabilities, profileFor } from "../profiles.js";
import type { DecisionEngine, EngineReply, EngineRequest, Question } from "../types.js";
import type { EngineHost } from "./shared.js";
import { resolveToken } from "./shared.js";

interface SystemOneEngineInput {
	readonly name: string;
	readonly connection: ConnectionDescriptor;
	readonly runtime: RuntimeDescriptor;
	readonly model: string | null;
	readonly host: EngineHost;
	readonly profile?: ProfileId | undefined;
	readonly routeOrigin?: CallRouteOrigin;
}

/**
 * Ceiling for the HTTP layer only. The runner's deadline is the real bound and
 * arrives as the request signal, which the wire honors before this fires.
 */
const HTTP_CEILING_MS = 120_000;

function convert(raw: DecisionAnswer, question: Question): EngineReply["answers"][string] | null {
	if (raw.type !== question.type) return null;
	if (question.type === "noul") return raw.noul === undefined ? null : { type: "noul", noul: raw.noul };
	if (raw.probabilities === undefined) return null;
	if (question.type === "choice") {
		if (raw.choice === undefined) return null;
		return { type: "choice", choice: raw.choice, probabilities: raw.probabilities };
	}
	if (raw.score === undefined) return null;
	return { type: "score", score: raw.score, probabilities: raw.probabilities };
}

const NO_CREDENTIALS: ReadonlySet<string> = new Set();

export function createSystemOneEngine(input: SystemOneEngineInput): DecisionEngine {
	const { name, connection, runtime, model, host } = input;
	const decide = runtime.decide;
	if (decide === undefined) throw new Error(`runtime '${runtime.id}' does not answer typed decisions`);
	const asked = model ?? connection.defaultModel ?? null;
	const profile = profileFor(input.profile);
	// A profile's tokenizer counts options once it is cached; until then its byte proof applies.
	void profile.tokenizer?.load().catch(() => {
		// A tokenizer that will not load leaves the byte proof in force, which is the stricter bound.
	});
	return {
		name,
		kind: "systemone",
		profile: profile.id,
		capabilities: engineCapabilities(
			profile,
			connection.capabilities?.contextWindow ?? runtime.defaultCapabilities.contextWindow,
		),
		destination: {
			connectionId: connection.id,
			runtimeId: runtime.id,
			wireModelId: asked,
			...(connection.url !== undefined ? { url: connection.url } : {}),
		},
		async decide(request: EngineRequest): Promise<EngineReply> {
			// The same admission an LLM engine passes opens this round trip's journal call, so its tokens reach
			// telemetry, cost and usage readers and the decided event cites it (bt-33, #429).
			const recordUsage = await host.admitLlmRequest?.({
				engine: name,
				connectionId: connection.id,
				model: asked ?? "default",
				...(input.routeOrigin !== undefined ? { route: input.routeOrigin } : {}),
				signal: request.signal,
			});
			let sent = false;
			const send = async (): Promise<DecideResult> => {
				const call = telemetryCallInContext();
				call?.stage("auth", "start");
				const authToken = await resolveToken(host, connection, runtime, request.signal);
				call?.stage("auth", "end");
				request.signal.throwIfAborted();
				const ctx: ProbeContext = {
					// The runtimes read this set only to find an env key when no token
					// resolved, and building it reparses the auth store, which a question
					// asked on every tool call must not pay for.
					credentialsPresent: authToken !== undefined ? NO_CREDENTIALS : host.credentialsPresent(),
					httpTimeoutMs: HTTP_CEILING_MS,
					signal: request.signal,
					...(authToken !== undefined ? { authToken } : {}),
				};
				sent = true;
				call?.stage("send", "start");
				return decide.call(
					runtime,
					connection,
					{
						state: request.state,
						questions: request.questions as Record<string, DecisionQuestion>,
						...(model !== null ? { model } : {}),
						signal: request.signal,
					},
					ctx,
				);
			};
			let result: DecideResult;
			try {
				result = await (recordUsage?.withContext ? recordUsage.withContext(send) : send());
			} catch (error) {
				const aborted = request.signal.aborted;
				recordUsage?.(null, {
					callOutcome: aborted ? "aborted" : "error",
					failure: classifyCallFailure(error, { invoked: sent, aborted }),
				});
				throw error;
			}
			// The typed decisions wire has no prompt cache: its input count is the whole prompt, so the call read and
			// wrote no cache, a known zero, and a session's fresh/cached split stays whole (bt-42).
			const tokens = result.tokensUsed;
			recordUsage?.(
				tokens === undefined
					? null
					: {
							providerReported: true,
							input: tokens.input,
							output: tokens.output,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: tokens.input + tokens.output,
						},
				{ callOutcome: "success" },
			);
			const answers: Record<string, EngineReply["answers"][string]> = {};
			for (const [id, raw] of Object.entries(result.answers)) {
				const question = request.questions[id];
				if (question === undefined) continue;
				const answer = convert(raw, question);
				if (answer !== null) answers[id] = answer;
			}
			if (Object.keys(answers).length === 0) {
				throw new Error(`System One (${connection.id}) returned no usable answer`);
			}
			// The wire reports "unknown" when a server names no model. The requested
			// id is no substitute: a server that does not echo its build could be anything.
			const reported = result.model.trim();
			const build = reported.length > 0 && reported !== "unknown" ? reported : `${connection.id}/${asked ?? "default"}`;
			return {
				build,
				answers,
				...(result.tokensUsed !== undefined ? { usage: result.tokensUsed } : {}),
				...(result.roundTripMs !== undefined ? { roundTripMs: result.roundTripMs } : {}),
			};
		},
	};
}
