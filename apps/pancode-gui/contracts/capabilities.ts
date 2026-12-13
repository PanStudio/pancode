// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	ACP_CONTROL_ANSWER_ELICITATION_METHOD,
	ACP_CONTROL_ANSWER_INTERVIEW_METHOD,
	ACP_CONTROL_DECIDE_PERMISSION_METHOD,
	ACP_CONTROL_ELIGIBILITY_METHOD,
	ACP_CONTROL_HANDOVER_METHOD,
	ACP_CONTROL_LINK_CLOSE_METHOD,
	ACP_CONTROL_LINK_OPEN_METHOD,
	ACP_CONTROL_RECLAIM_METHOD,
	ACP_CONTROL_RESCUE_METHOD,
	ACP_CONTROL_STATE_METHOD,
	ACP_CONTROL_STOP_METHOD,
	ACP_CONTROL_UPDATE_NOTIFICATION,
	ACP_SESSION_TRUST_METHOD,
	AcpConnectionsCapability,
	AcpRoutesCapability,
	AcpSettingsCapability,
	AcpCommandsCapability as CommandsCapability,
	AcpDecisionCapability as DecisionCapability,
	AcpEventsCapability as EventsCapability,
	AcpJobsCapability as JobsCapability,
	AcpQueueCapability as QueueCapability,
	AcpReadoutsCapability as ReadoutsCapability,
	AcpShellCapability as ShellCapability,
	AcpSteeringCapability as SteeringCapability,
	AcpToolProgressCapability as ToolProgressCapability,
} from "./wire.js";

export {
	CommandsCapability,
	DecisionCapability,
	EventsCapability,
	JobsCapability,
	QueueCapability,
	ReadoutsCapability,
	ShellCapability,
	SteeringCapability,
	ToolProgressCapability,
};

import { type Static, Type } from "typebox";
import { ArtifactsCapability } from "./artifacts.js";
import { AsideCapability } from "./aside.js";
import { BoardCapability } from "./board.js";
import { BranchesCapability } from "./branches.js";
import { CollectivesCapability } from "./collectives.js";
import { ContextCapability } from "./context-ledger.js";
import { ElicitationCapability } from "./elicitation.js";
import { ExtensionsCapability, HubCapability } from "./extensions.js";
import { FleetCapability } from "./fleet-run.js";
import { HandoffCapability } from "./handoff.js";
import { InterviewCapability } from "./interviews.js";
import { SnapshotsCapability } from "./rewind.js";
import { TelemetryCapability } from "./telemetry.js";

const closed = { additionalProperties: false };

/**
 * What the agent announced at `initialize`, projected to the parts this app
 * acts on. It is read once per session and kept, because every field here is a
 * property of the child process rather than of a request: re-asking over
 * separate control calls costs a round trip per answer and can disagree with
 * the peer that is actually serving the session.
 *
 * Every member is optional and defaults to off. An older engine announces
 * nothing under `_meta`, and the UI must degrade to the v1 surface rather than
 * refuse to open a session.
 */
const SessionCapability = Type.Object(
	{
		close: Type.Boolean(),
		list: Type.Boolean(),
		label: Type.Boolean(),
		delete: Type.Boolean(),
		autonomy: Type.Boolean(),
	},
	closed,
);
export const ControlCapability = Type.Object(
	{
		version: Type.Literal(1),
		state: Type.Literal(ACP_CONTROL_STATE_METHOD),
		linkOpen: Type.Literal(ACP_CONTROL_LINK_OPEN_METHOD),
		linkClose: Type.Literal(ACP_CONTROL_LINK_CLOSE_METHOD),
		eligibility: Type.Literal(ACP_CONTROL_ELIGIBILITY_METHOD),
		handover: Type.Literal(ACP_CONTROL_HANDOVER_METHOD),
		reclaim: Type.Literal(ACP_CONTROL_RECLAIM_METHOD),
		rescue: Type.Literal(ACP_CONTROL_RESCUE_METHOD),
		stop: Type.Literal(ACP_CONTROL_STOP_METHOD),
		decidePermission: Type.Literal(ACP_CONTROL_DECIDE_PERMISSION_METHOD),
		answerInterview: Type.Literal(ACP_CONTROL_ANSWER_INTERVIEW_METHOD),
		answerElicitation: Type.Literal(ACP_CONTROL_ANSWER_ELICITATION_METHOD),
		notification: Type.Literal(ACP_CONTROL_UPDATE_NOTIFICATION),
	},
	closed,
);
export const AgentCapabilities = Type.Object(
	{
		loadSession: Type.Boolean(),
		trustRefresh: Type.Optional(Type.Literal(ACP_SESSION_TRUST_METHOD)),
		session: Type.Optional(SessionCapability),
		settings: Type.Optional(AcpSettingsCapability),
		routes: Type.Optional(AcpRoutesCapability),
		connections: Type.Optional(AcpConnectionsCapability),
		steering: Type.Optional(SteeringCapability),
		/** Edit, reorder and send one waiting message. */
		queue: Type.Optional(QueueCapability),
		/** Live yolo, rate, skill and retry readouts, and the judge's hold on a tool call. */
		readouts: Type.Optional(ReadoutsCapability),
		/** Run a shell line as the operator, between turns. */
		shell: Type.Optional(ShellCapability),
		commands: Type.Optional(CommandsCapability),
		toolProgress: Type.Optional(ToolProgressCapability),
		decision: Type.Optional(DecisionCapability),
		events: Type.Optional(EventsCapability),
		board: Type.Optional(BoardCapability),
		/** Session tree, branch switch and fork. */
		branches: Type.Optional(BranchesCapability),
		/** List, preview and restore the workspace snapshots the engine took. */
		snapshots: Type.Optional(SnapshotsCapability),
		/** Draw up, review and commit a handoff to a new session. */
		handoff: Type.Optional(HandoffCapability),
		/** Preview a playbook and start only the approved plan. */
		fleet: Type.Optional(FleetCapability),
		/** Read-only audience-scoped collectives views and wake notice (spec 8, 13 V3). */
		collectives: Type.Optional(CollectivesCapability),
		/** The session's recurring jobs: a list to seed from, then `job.changed` events. */
		jobs: Type.Optional(JobsCapability),
		/** The context window accounting, read for the Context view. */
		context: Type.Optional(ContextCapability),
		/** Host-adjudicated single-holder session control over ACP. */
		control: Type.Optional(ControlCapability),
		artifacts: Type.Optional(ArtifactsCapability),
		/** The session's extensions and their reload. */
		extensions: Type.Optional(ExtensionsCapability),
		/** A side question and parallel drafts, answered beside the conversation. */
		aside: Type.Optional(AsideCapability),
		/** The conversation's spend and each provider's quota, read for the Usage view. */
		/** The telemetry read model over ACP and its coalesced update notification (#434). */
		telemetry: Type.Optional(TelemetryCapability),
		interviews: Type.Optional(InterviewCapability),
		/** MCP servers' forms and links, put to the person at this GUI. */
		elicitation: Type.Optional(ElicitationCapability),
		/** Plugin reload, so a hub change reaches an open session. */
		hub: Type.Optional(HubCapability),
		/** ACP promptCapabilities.image: the agent accepts image blocks with a request. */
		images: Type.Optional(Type.Boolean()),
		/** ACP promptCapabilities.embeddedContext: the agent accepts text files as embedded resources. */
		embeddedContext: Type.Optional(Type.Boolean()),
		/** True when the agent mediates every tool through its own safety policy. */
		mediatedTools: Type.Boolean(),
	},
	closed,
);
export type AgentCapabilities = Static<typeof AgentCapabilities>;
export const EMPTY_CAPABILITIES: AgentCapabilities = { loadSession: false, mediatedTools: false };
