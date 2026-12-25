// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Context, Hono } from "hono";
import { routes } from "../../contracts/routes.js";
import type { Moved } from "../acp/supervisor/occupancy.js";
import type { ClientRecord } from "../services/clients.js";
import type { Commands } from "../services/commands.js";
import type { EventHub } from "../services/event-hub.js";
import { AppProblem } from "../services/problem.js";
import type { SessionControls } from "../services/session-control.js";
import type { SessionService } from "../services/sessions.js";
import { TranscriptDownload } from "../services/transcript-download.js";
import { requestClient } from "./auth.js";
import { requestControlGrant } from "./routes-control.js";
import { observeStream } from "./sse.js";
import { idempotencyKey, register } from "./validate.js";
export function sessionRoutes(
	app: Hono,
	hub: EventHub,
	sessions: SessionService,
	commands: Commands,
	controls: SessionControls,
	snapshotHold?: () => Promise<void>,
	bindStream?: (client: ClientRecord, end: () => void) => () => void,
) {
	const { supervisor, workspaces } = sessions;
	register(app, hub, routes.sessionInterview, ({ params }) => supervisor.interview(params.id));
	register(app, hub, routes.answerInterview, ({ params, body }, context) =>
		commands.run(`interview:${params.id}:${params.roundId}`, idempotencyKey(context), body, async () =>
			supervisor.answerInterview(params.id, params.roundId, body, requestControlGrant(context)),
		),
	);
	register(app, hub, routes.sessionElicitation, ({ params }) => supervisor.elicitation(params.id));
	register(app, hub, routes.answerElicitation, ({ params, body }, context) =>
		commands.run(`elicitation:${params.id}:${params.promptId}`, idempotencyKey(context), body, async () =>
			supervisor.answerElicitation(params.id, params.promptId, body, requestControlGrant(context)),
		),
	);
	register(app, hub, routes.permission, ({ params, body }, context) =>
		commands.run(`permission:${params.id}:${params.permissionId}`, idempotencyKey(context), body, async () =>
			supervisor.decide(params.id, params.permissionId, body.decision, requestControlGrant(context)),
		),
	);
	register(app, hub, routes.cancelTurn, ({ params }, context) =>
		commands.run(`cancel:${params.id}:${params.turnId}`, idempotencyKey(context), {}, () =>
			supervisor.cancel(params.id, params.turnId, requestControlGrant(context)),
		),
	);
	register(app, hub, routes.sessionCapabilities, ({ params }) => supervisor.capabilities(params.id));
	// Steering, interrupt and command invocation all mutate one live turn, so
	// each is keyed per session in the command ledger: a double-submitted steer
	// must queue once, not twice. The queue read is a plain GET.
	register(app, hub, routes.steerSession, ({ params, body }, context) =>
		commands.run(`steer:${params.id}`, idempotencyKey(context), body, () =>
			supervisor.steer(params.id, body, requestControlGrant(context)),
		),
	);
	register(app, hub, routes.sessionQueue, ({ params }) => supervisor.queue(params.id));
	register(app, hub, routes.clearSessionQueue, ({ params }, context) =>
		commands.run(`queue.clear:${params.id}`, idempotencyKey(context), {}, () =>
			supervisor.clearQueue(params.id, requestControlGrant(context)),
		),
	);
	register(app, hub, routes.editSessionQueue, ({ params, body }, context) =>
		commands.run(`queue.edit:${params.id}`, idempotencyKey(context), body, () =>
			supervisor.editQueue(params.id, body, requestControlGrant(context)),
		),
	);
	register(app, hub, routes.shellSession, ({ params, body }, context) =>
		commands.run(`shell:${params.id}`, idempotencyKey(context), body, async () =>
			supervisor.shell(params.id, body, requestControlGrant(context)),
		),
	);
	register(app, hub, routes.interruptSession, ({ params, body }, context) =>
		commands.run(`interrupt:${params.id}`, idempotencyKey(context), body, () =>
			supervisor.interrupt(params.id, body.reason, requestControlGrant(context)),
		),
	);
	register(app, hub, routes.steerDispatchRun, ({ params, body }, context) =>
		commands.run(`dispatch.steer:${params.id}:${body.runId}`, idempotencyKey(context), body, () =>
			supervisor.steerDispatchRun(params.id, body, requestControlGrant(context)),
		),
	);
	register(app, hub, routes.sessionBoard, ({ params }) => supervisor.board(params.id));
	register(app, hub, routes.sessionBoardViews, ({ params }) => sessions.board.views(params.id));
	register(app, hub, routes.loadSessionBoardView, ({ params, body }) =>
		sessions.board.load(params.id, body.view, body.open),
	);
	register(app, hub, routes.sessionBoardImage, ({ params, query }) => sessions.board.image(params.id, query));
	register(app, hub, routes.sessionBoardFigures, ({ params }) => sessions.board.figures(params.id));
	register(app, hub, routes.sessionBoardDataset, ({ params }) => sessions.board.dataset(params.id, params.word));
	// A retried supersede or proposal answers from the ledger; the agent also finds an already
	// superseded decision or an existing candidate rather than writing a second.
	register(app, hub, routes.supersedeDecision, ({ params, body }, context) =>
		commands.run(`decision.supersede:${params.id}`, idempotencyKey(context), body, () =>
			supervisor.supersedeDecision(params.id, body),
		),
	);
	register(app, hub, routes.proposeMemory, ({ params, body }, context) =>
		commands.run(`memory.propose:${params.id}`, idempotencyKey(context), body, () =>
			supervisor.proposeMemory(params.id, body),
		),
	);
	register(app, hub, routes.sessionTree, ({ params }) => supervisor.tree(params.id));
	// Workspace snapshots: a restore rewrites files, so a retried request answers from the command ledger.
	register(app, hub, routes.sessionSnapshots, ({ params }) => supervisor.snapshotList(params.id));
	register(app, hub, routes.sessionSnapshotPreview, ({ params }) =>
		supervisor.snapshotPreview(params.id, Number(params.n)),
	);
	register(app, hub, routes.sessionSnapshotRestore, ({ params, body }, context) =>
		commands.run(`snapshot.restore:${params.id}:${params.n}`, idempotencyKey(context), body, () =>
			supervisor.snapshotRestore(params.id, Number(params.n)),
		),
	);
	const transcripts = new TranscriptDownload(supervisor, workspaces);
	register(app, hub, routes.sessionTranscript, ({ params, query }) => transcripts.read(params.id, query.format));
	// The live child moves to a new session, and control goes with it to the client that asked.
	const move = async <R>(context: Context, parentId: string, change: (moved: Moved) => Promise<R>) => {
		const { clientId } = requestClient(context);
		let movedTo: string | undefined;
		const result = await change((sessionId, child) => {
			movedTo = sessionId;
			controls.onMoved(parentId, sessionId, clientId, child);
		});
		const owned = movedTo === undefined ? null : supervisor.activeChild(movedTo);
		if (movedTo !== undefined && owned) await controls.bindStarter(movedTo, owned.workspaceId, clientId, owned.client);
		return result;
	};
	// A branch change resets the conversation, so a retried request answers from
	// the command ledger instead of switching or forking a second time.
	register(app, hub, routes.switchSessionBranch, ({ params, body }, context) =>
		commands.run(`branch:${params.id}`, idempotencyKey(context), body, () =>
			supervisor.switchTurn(params.id, body.turnId),
		),
	);
	register(app, hub, routes.forkSession, ({ params, body }, context) =>
		commands.run(`fork:${params.id}`, idempotencyKey(context), body, () =>
			move(context, params.id, (moved) => supervisor.fork(params.id, body.turnId, moved)),
		),
	);
	register(app, hub, routes.sessionExtensions, ({ params }) => supervisor.extensions(params.id));
	register(app, hub, routes.reloadSessionExtensions, ({ params }, context) =>
		commands.run(`extensions.reload:${params.id}`, idempotencyKey(context), {}, () =>
			supervisor.reloadExtensions(params.id),
		),
	);
	register(app, hub, routes.sessionArtifacts, ({ params }) => supervisor.artifacts(params.id));
	register(app, hub, routes.sessionArtifact, ({ params, body }) => supervisor.artifact(params.id, body));
	register(app, hub, routes.sessionUsage, ({ params }) => supervisor.usage(params.id));
	// A retried side question or draft answers from the ledger instead of billing a second round.
	register(app, hub, routes.askAside, ({ params, body }, context) =>
		commands.run(`aside.ask:${params.id}`, idempotencyKey(context), body, () =>
			supervisor.askAside(params.id, body.question),
		),
	);
	register(app, hub, routes.draftAside, ({ params, body }, context) =>
		commands.run(`aside.draft:${params.id}`, idempotencyKey(context), body, () => supervisor.draftAside(params.id, body)),
	);
	register(app, hub, routes.cancelAside, ({ params }) => supervisor.cancelAside(params.id));
	register(app, hub, routes.sessionContext, ({ params }) => supervisor.contextLedger(params.id));
	register(app, hub, routes.sessionContextStatus, ({ params }) => supervisor.contextStatus(params.id));
	register(app, hub, routes.cancelSessionContext, ({ params, body }, context) =>
		commands.run(`context.cancel:${params.id}`, idempotencyKey(context), body, () =>
			supervisor.cancelContext(params.id, body.operationId),
		),
	);
	register(app, hub, routes.previewFleetRun, ({ params, body }) => supervisor.fleetPreview(params.id, body));
	// A retried start answers from the ledger rather than starting the plan twice.
	register(app, hub, routes.startFleetRun, ({ params, body }, context) =>
		commands.run(`fleet.run:${params.id}`, idempotencyKey(context), body, () => supervisor.fleetRun(params.id, body)),
	);
	register(app, hub, routes.sessionCollectives, ({ params }) => sessions.collectivesSnapshot(params.id));
	register(app, hub, routes.sessionCollectivesDeltas, ({ params, body }) => sessions.collectivesDeltas(params.id, body));
	// A retried draft answers from the ledger rather than spending a second model round.
	register(app, hub, routes.prepareHandoff, ({ params, body }, context) =>
		commands.run(`handoff:${params.id}`, idempotencyKey(context), body, () =>
			supervisor.prepareHandoff(params.id, body.goal),
		),
	);
	register(app, hub, routes.commitHandoff, ({ params, body }, context) =>
		commands.run(`handoff.commit:${params.id}`, idempotencyKey(context), body, () =>
			move(context, params.id, (moved) => supervisor.commitHandoff(params.id, body.handoffId, body.document, moved)),
		),
	);
	register(app, hub, routes.cancelHandoff, ({ params, body }, context) =>
		commands.run(`handoff.cancel:${params.id}`, idempotencyKey(context), body, () =>
			supervisor.cancelHandoff(params.id, body.handoffId),
		),
	);
	register(app, hub, routes.sessionCommands, ({ params }) => supervisor.commands(params.id));
	register(app, hub, routes.invokeSessionCommand, ({ params, body }, context) =>
		commands.run(`command:${params.id}:${body.command}`, idempotencyKey(context), body, () =>
			supervisor.invokeCommand(params.id, body, requestControlGrant(context)),
		),
	);
	register(app, hub, routes.sessionSettings, ({ params }) => supervisor.settings(params.id));
	register(app, hub, routes.setSessionConfig, ({ params, body }, context) =>
		commands.run(`config:${params.id}`, idempotencyKey(context), body, () => supervisor.setConfig(params.id, body)),
	);
	register(app, hub, routes.patchSessionSettings, ({ params, body }, context) =>
		commands.run(`settings:${params.id}`, idempotencyKey(context), body, () => supervisor.settings(params.id, body)),
	);
	register(app, hub, routes.sessionConnections, ({ params }) => supervisor.connections(params.id));
	register(app, hub, routes.sessionModels, ({ params }) => supervisor.models(params.id));
	register(app, hub, routes.probeSessionConnection, ({ params }, context) =>
		commands.run(`probe:${params.id}:${params.connectionId}`, idempotencyKey(context), {}, () =>
			supervisor.probe(params.id, params.connectionId),
		),
	);
	register(app, hub, routes.sessionAutonomy, ({ params }) => supervisor.autonomy(params.id));
	register(app, hub, routes.setSessionAutonomy, ({ params, body }, context) =>
		commands.run(`autonomy:${params.id}`, idempotencyKey(context), body, () =>
			supervisor.autonomy(params.id, body.level),
		),
	);
	register(app, hub, routes.labelSession, ({ params, body }, context) =>
		commands.run(`label:${params.id}`, idempotencyKey(context), body, () =>
			sessions.ledgerCommand(params.id, "label", body.workspaceId, body.label),
		),
	);
	register(app, hub, routes.deleteSession, ({ params, body }, context) =>
		commands.run(`delete:${params.id}`, idempotencyKey(context), body, async () => {
			const deleted = await sessions.ledgerCommand(params.id, "delete", body.workspaceId);
			controls.release(params.id);
			return deleted;
		}),
	);
	register(app, hub, routes.workspaces, () => workspaces.list());
	// Both register before routes.workspace: "complete" and "pick" would otherwise match its :id segment.
	register(app, hub, routes.workspacePathComplete, ({ query }) => workspaces.complete(query.input, query.hidden));
	register(app, hub, routes.workspacePick, (_input, context) =>
		// A browser on another machine (`--listen` or Tailscale) cannot see a dialog that opens on this machine's screen.
		context.get("pancodeListener") !== "loopback"
			? {
					status: "unavailable" as const,
					reason: "A folder dialog would open on the server's screen. Type the path instead.",
				}
			: workspaces.pick(context.req.raw.signal),
	);
	register(app, hub, routes.workspace, ({ params }) => workspaces.get(params.id));
	register(app, hub, routes.workspaceFiles, ({ params, query }) => workspaces.completeFile(params.id, query.input));
	register(app, hub, routes.workspaceFile, ({ params, query }) => workspaces.readFile(params.id, query.path));
	register(app, hub, routes.openWorkspace, ({ body }, context) =>
		commands.run("workspace.open", idempotencyKey(context), body, () => workspaces.open(body.path)),
	);
	register(app, hub, routes.sessionHistory, ({ params }, context) =>
		sessions.history(params.id, context.req.raw.signal),
	);
	register(app, hub, routes.newSession, ({ params }, context) =>
		commands.run(`session.new:${params.id}`, idempotencyKey(context), {}, async () => {
			const clientId = requestClient(context).clientId;
			return sessions.create(params.id, ({ sessionId, workspaceId, client }) =>
				controls.bindStarter(sessionId, workspaceId, clientId, client),
			);
		}),
	);
	register(app, hub, routes.startHostSession, ({ params, body }, context) => {
		const key = idempotencyKey(context);
		return commands.run(`session.host-start:${params.id}`, key, body, () =>
			sessions.startHost(params.id, {
				...(body.resume !== undefined ? { resume: body.resume } : {}),
				requestId: key,
				signal: context.req.raw.signal,
			}),
		);
	});
	register(app, hub, routes.storedTranscript, ({ params }) => sessions.transcript(params.id, params.sessionId));
	register(app, hub, routes.observeSession, async ({ params, query }, context) => {
		await workspaces.get(params.id);
		if (supervisor.knows(params.sessionId)) {
			throw new AppProblem("conflict", "Session is already open in this server.");
		}
		const client = requestClient(context);
		return observeStream(
			context,
			(send, signal) =>
				sessions.observe(params.id, params.sessionId, client.clientId, send, signal, {
					role: query.role ?? "observer",
					label: client.label,
				}),
			bindStream ? (end) => bindStream(client, end) : undefined,
		);
	});
	register(app, hub, routes.observeSessionAction, async ({ params, body }, context) => {
		const client = requestClient(context);
		await workspaces.get(params.id);
		// Validate live viewer + subscription + watch + real bound link BEFORE command-ledger reuse.
		const sub = sessions.requireObserveSubscription(
			params.id,
			params.sessionId,
			client.clientId,
			body.subscriptionId,
			body.linkId,
		);
		const scope = `observe.action:${params.id}:${params.sessionId}:${client.clientId}:${sub.subscriptionId}:${sub.watchId}:${sub.linkId}`;
		return commands.run(scope, idempotencyKey(context), body, () =>
			sessions.watchedAction(params.id, params.sessionId, client.clientId, body),
		);
	});
	register(app, hub, routes.loadSession, ({ params, body }, context) =>
		commands.run(`session.load:${params.id}`, idempotencyKey(context), body, async () => {
			const clientId = requestClient(context).clientId;
			// `onCreated` runs strictly when this call created a new non-parked child, never on a parked wake or competing load.
			return sessions.load(body.workspaceId, params.id, ({ sessionId, workspaceId, client }) =>
				controls.bindStarter(sessionId, workspaceId, clientId, client),
			);
		}),
	);
	register(app, hub, routes.sessions, () => supervisor.list());
	register(app, hub, routes.sessionOverview, () => supervisor.overview());
	register(app, hub, routes.session, async ({ params }, context) => {
		const snapshot = supervisor.get(params.id);
		context.header("X-Pancode-Revision", String(snapshot.revision));
		await snapshotHold?.();
		return snapshot;
	});
	register(app, hub, routes.sessionPresence, ({ params }) => ({ open: supervisor.knows(params.id) }));
	register(app, hub, routes.turn, ({ params, body }, context) =>
		commands.run(`turn:${params.id}`, idempotencyKey(context), body, async () =>
			supervisor.startTurn(params.id, body.text, body.images, body.files, requestControlGrant(context)),
		),
	);
	register(app, hub, routes.closeSession, ({ params }, context) =>
		commands.run(`session.close:${params.id}`, idempotencyKey(context), {}, async () => {
			const owned = supervisor.activeChild(params.id);
			const grant = requestControlGrant(context);
			if (owned?.client.capabilities.control) {
				if (!grant) throw new AppProblem("conflict", "A current host control grant is required to close this session.");
				await controls.stopOwned(params.id, owned.workspaceId, requestClient(context).clientId, owned.client, grant);
			}
			const closed = await supervisor.close(params.id);
			controls.release(params.id);
			return closed;
		}),
	);
	// A sighting is repeated on purpose and changes nothing durable, so it keeps no command record.
	// Never binds a starter link; parked wakes close their unbound starter and invalidate viewers via `onControlChildWoken`.
	register(app, hub, routes.viewSession, ({ params }) => supervisor.view(params.id));
}
