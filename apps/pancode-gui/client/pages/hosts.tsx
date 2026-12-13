// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { RefObject } from "react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useSearchParams } from "react-router";
import type { Host, HostAdd, HostAttachment, HostCandidate, HostMutation } from "../../contracts/hosts.js";
import { routes } from "../../contracts/runtime-routes.js";
import type { Client } from "../api/client.js";
import { emptyInput } from "../api/client.js";
import { Icon } from "../design/icons.js";
import { StatusMark } from "../design/status.js";
import { setPageTitle } from "../interaction/announcer.js";
import { Dialog } from "../interaction/Dialog.js";
import { attachInstallCommand, attachmentStatus, openAction } from "../shell/host-switcher-model.js";
import { useMinuteClock } from "../shell/sessions.js";
import { useHostAttach } from "../shell/use-host-attach.js";
import { liveSearchWith, searchWith, useSearchDraft } from "../shell/use-search-draft.js";
import type { HostDraft, HostRequest, HostView } from "./hosts-model.js";
import {
	acceptHostRequest,
	candidateStatusLabel,
	draftFromCandidate,
	emptyHostDraft,
	filterHosts,
	HOST_FILTERS,
	hostAge,
	hostCheckLabels,
	hostDraft,
	hostSettingsInvalidations,
	hostStatus,
	hostSummary,
	pollsHostOperation,
	settleHostRequest,
	settlingHostOperation,
} from "./hosts-model.js";
import { useWorkspaceSelection, WorkspacePicker } from "./workspace-selection.js";
import "./hosts.css";
import { freshMeta, metaQuery } from "../api/queries.js";

type HostsDraft = {
	draft: HostDraft;
	adding: boolean;
	request: HostRequest | null;
	sending: boolean;
	error: string | null;
};
const machineDrafts = new WeakMap<Client, ReturnType<typeof createMachinesDraft>>();
function createMachinesDraft() {
	let value: HostsDraft = { draft: emptyHostDraft, adding: false, request: null, sending: false, error: null };
	const listeners = new Set<() => void>();
	return {
		read: () => value,
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		update: (change: (current: HostsDraft) => HostsDraft) => {
			value = change(value);
			for (const listener of listeners) listener();
		},
	};
}
// Like settings drafts, this safe editor state belongs to the client across route remounts.
// Requests stay in memory, including while an unmounted page awaits its acknowledgement.
function machinesDraft(client: Client) {
	let draft = machineDrafts.get(client);
	if (!draft) {
		draft = createMachinesDraft();
		machineDrafts.set(client, draft);
	}
	return draft;
}

function AddHost({
	busy,
	draft,
	onDraft,
	onAdd,
	inputRef,
}: {
	busy: boolean;
	draft: HostDraft;
	onDraft: (draft: HostDraft) => void;
	onAdd: (machine: HostAdd) => void;
	inputRef: RefObject<HTMLInputElement | null>;
}) {
	const [error, setError] = useState("");
	const field = (key: keyof HostDraft, value: string) => {
		setError("");
		onDraft({ ...draft, [key]: value });
	};
	return (
		<form
			className="machines-add"
			onSubmit={(event) => {
				event.preventDefault();
				const result = hostDraft(draft);
				if (result.error !== undefined) {
					setError(result.error);
					return;
				}
				setError("");
				onAdd(result.machine);
			}}
		>
			<p>Use an existing SSH alias or the address of a lab workstation or server. Registration saves user settings.</p>
			<fieldset disabled={busy} className="machines-fields">
				<label>
					Host ID
					<input
						ref={inputRef}
						required
						maxLength={64}
						value={draft.id}
						onChange={(e) => field("id", e.target.value)}
						placeholder="lab-workstation"
						autoComplete="off"
					/>
				</label>
				<label>
					SSH host or alias
					<input
						required
						maxLength={253}
						value={draft.host}
						onChange={(e) => field("host", e.target.value)}
						placeholder="workstation.example.edu"
						autoComplete="off"
					/>
				</label>
			</fieldset>
			<details className="machines-advanced">
				<summary>SSH options and worker capacity</summary>
				<fieldset disabled={busy} className="machines-fields">
					<label>
						SSH user <span>optional</span>
						<input
							maxLength={64}
							value={draft.user}
							onChange={(e) => field("user", e.target.value)}
							placeholder="From SSH configuration"
							autoComplete="off"
						/>
					</label>
					<label>
						SSH port <span>optional</span>
						<input
							type="number"
							min={1}
							max={65535}
							value={draft.port}
							onChange={(e) => field("port", e.target.value)}
							placeholder="From SSH configuration"
						/>
					</label>
					<label>
						Maximum workers
						<input
							required
							type="number"
							min={1}
							max={1024}
							value={draft.maxWorkers}
							onChange={(e) => field("maxWorkers", e.target.value)}
						/>
					</label>
					<label>
						Labels <span>optional, comma separated</span>
						<input
							value={draft.labels}
							onChange={(e) => field("labels", e.target.value)}
							placeholder="gpu, high-memory"
							maxLength={2048}
						/>
					</label>
				</fieldset>
			</details>
			<p className="machines-caption">
				SSH uses the configuration and available keys on the machine running PanCode. Labels are your declarations, not
				measured hardware. Adding a host does not connect to it.
			</p>
			{error && <p role="alert">{error}</p>}
			<button type="submit" className="machines-primary" disabled={busy}>
				<Icon name="plus" /> Register host
			</button>
		</form>
	);
}

function HostDetail({
	machine,
	view,
	busy,
	onAction,
	attachment,
	opening,
	onOpen,
}: {
	machine: Host;
	/** The clock and project the saved readiness is read against; no project means nothing to check. */
	view: HostView;
	busy: boolean;
	onAction: (mutation: HostMutation) => void;
	/** This app's attachment to the host's own GUI; undefined while the list has not answered. */
	attachment: HostAttachment | undefined;
	opening: boolean;
	/** Absent while this window already shows a host, whose registry is not this machine's. */
	onOpen: ((id: string, endpointKey: string) => void) | undefined;
}) {
	const [confirm, setConfirm] = useState<"check" | "remove" | null>(null);
	const { projectRoot } = view;
	const status = hostStatus(machine, view);
	const workerDestination = `${machine.user ? `${machine.user}@` : ""}${machine.host}${machine.port !== null ? ` · port ${machine.port}` : ""}`;
	// The status line already carries the service's reason for a blocked host.
	const detailReason = machine.reason && !status.next?.includes(machine.reason) ? machine.reason : null;
	const attachState = attachment?.state ?? "detached";
	const open = openAction(attachState, opening);
	const agrees = attachment !== undefined && attachment.endpointKey === machine.endpointKey;
	const attachStatus = attachmentStatus(opening ? "connecting" : attachState);
	const install = attachment ? attachInstallCommand(attachment) : null;
	return (
		<article className="machines-detail" aria-label={`Host ${machine.id}`}>
			<div className="machines-section-heading">
				<div>
					<span className="machines-kicker">{onOpen ? "Registered attachment destination" : "Worker destination"}</span>
					<h2>{machine.id}</h2>
				</div>
				<Icon name="system" />
			</div>
			<p className="machines-address">
				{onOpen ? (attachment?.destination ?? "No verified attachment destination") : workerDestination}
			</p>
			<dl className="machines-facts">
				<div>
					<dt>{projectRoot ? "Project worker destination" : "Worker destination"}</dt>
					<dd>{workerDestination}</dd>
				</div>
				<div>
					<dt>Worker capacity</dt>
					<dd>{machine.maxWorkers} concurrent</dd>
				</div>
				<div>
					<dt>Labels</dt>
					<dd>{machine.labels.join(" · ") || "None declared"}</dd>
				</div>
				<div>
					<dt>Last check</dt>
					<dd>
						{hostAge(machine, view)}
						{machine.checkedAt && <time dateTime={machine.checkedAt}>{machine.checkedAt}</time>}
					</dd>
				</div>
			</dl>
			{projectRoot === null ? (
				<div className="machines-evidence">
					<span className="machines-kicker">Workers for a project</span>
					<StatusMark tone={status.tone} label={status.label} />
					<p className="machines-caption">
						Whether a host can run workers is answered for one project at a time. {status.next}
					</p>
				</div>
			) : (
				<div className="machines-evidence">
					<span className="machines-kicker">Workers for this project</span>
					<StatusMark tone={status.tone} label={status.label} />
					{status.next ? <p className="machines-reason">{status.next}</p> : null}
					<p className="machines-path">{projectRoot}</p>
					<div className="machines-checks">
						{hostCheckLabels.map(([key, label]) => (
							<div key={key} data-confirmed={machine.checks?.[key] === true}>
								<Icon name={machine.checks?.[key] ? "success" : "unverified"} />
								<span>
									{label}
									<small>{machine.checks?.[key] ? "Confirmed" : machine.checks ? "Not confirmed" : "Not checked"}</small>
								</span>
							</div>
						))}
					</div>
					<p className="machines-caption">
						This is what the last test found, not a live connection. A result counts for one day; a change to the host or to
						PanCode can make it out of date sooner.
					</p>
					{machine.note || detailReason ? (
						<details className="machines-diagnostics">
							<summary>Readiness details</summary>
							{detailReason ? <p className="machines-reason">{detailReason}</p> : null}
							{machine.note ? <p className="machines-caption">{machine.note}</p> : null}
						</details>
					) : null}
					{machine.checks && (
						<dl className="machines-facts">
							<div>
								<dt>PanCode version</dt>
								<dd>
									Local {machine.localVersion ?? "unknown"} / remote {machine.remoteVersion ?? "unknown"}
								</dd>
							</div>
							<div>
								<dt>Project verification</dt>
								<dd>
									{machine.project?.kind ?? "Not recorded"}
									{machine.project?.head && <code>{machine.project.head}</code>}
								</dd>
							</div>
						</dl>
					)}
					{machine.project?.reason && <p className="machines-caption">{machine.project.reason}</p>}
				</div>
			)}
			{onOpen ? (
				<div className="machines-evidence">
					<span className="machines-kicker">Open its PanCode</span>
					{agrees ? (
						<StatusMark tone={attachStatus.tone} label={attachStatus.label} live={attachStatus.tone === "running"} />
					) : (
						<p className="machines-reason">
							Open is unavailable until the inventory and registered SSH destination agree. Refresh records after checking the
							settings.
						</p>
					)}
					<p className="machines-caption">
						Open switches this window to the PanCode installed on {machine.id}, with its own projects, tasks and settings. It
						works only once this host is reachable and runs this same PanCode build; the project readiness above does not show
						whether it will.
					</p>
					{attachment?.detail ? <p className="machines-reason">{attachment.detail}</p> : null}
					{install ? (
						<p className="machines-caption">
							<code>{install}</code>
						</p>
					) : null}
				</div>
			) : null}
			<div className="machines-actions">
				{onOpen ? (
					<button
						type="button"
						className="machines-primary"
						disabled={!agrees || open.disabled}
						onClick={() => {
							if (agrees) onOpen(attachment.id, attachment.endpointKey);
						}}
					>
						<Icon name="external" /> {open.label}
					</button>
				) : null}
				{projectRoot !== null && (
					<button type="button" className="machines-primary" disabled={busy} onClick={() => setConfirm("check")}>
						<Icon name="play" /> Test readiness
					</button>
				)}
				<button type="button" disabled={busy} onClick={() => setConfirm("remove")}>
					Remove host
				</button>
			</div>
			{confirm !== null ? (
				<Dialog
					title={confirm === "check" ? "Check this project over SSH?" : `Remove ${machine.id}?`}
					eyebrow="Host control"
					onClose={() => setConfirm(null)}
				>
					{confirm === "check" ? (
						<>
							<p>
								PanCode will contact <strong>{machine.host}</strong>, inspect its worker and model endpoints, and verify this
								project at the same absolute path. Recording the check updates local fleet eligibility and may create a
								temporary shared-storage marker in this workspace.
							</p>
							<p>
								PanCode may send currently authorized credentials for model connections pinned to this host over SSH. This check
								uses existing SSH access and does not install software.
							</p>
						</>
					) : (
						<p>
							This removes the user registry entry. Remote files remain in place. PanCode refuses removal while the host is a
							standing default or is pinned by a fleet profile.
						</p>
					)}
					<div className="machines-actions">
						<button
							type="button"
							className="machines-primary"
							disabled={busy}
							onClick={() => {
								onAction({ action: confirm, id: machine.id, confirmed: true });
								setConfirm(null);
							}}
						>
							{confirm === "check" ? "Run and record check" : "Confirm removal"}
						</button>
						<button type="button" disabled={busy} onClick={() => setConfirm(null)}>
							Cancel
						</button>
					</div>
				</Dialog>
			) : null}
		</article>
	);
}

export function HostsPage({ client, local }: { client: Client; local: Client }) {
	useEffect(() => {
		setPageTitle("Hosts");
		return () => setPageTitle(null);
	}, []);
	const queries = useQueryClient();
	// Open belongs to this machine's app; a window already showing a host lists that host's registry.
	const attach = useHostAttach(local, client.machine === null);
	const selection = useWorkspaceSelection(client);
	const { id } = selection;
	// Only re-renders so ages advance; the server-offset value it returns never enters an age.
	useMinuteClock();
	const [search, setSearch] = useSearchParams();
	const selectedId = search.get("host") ?? "";
	const query = search.get("q") ?? "";
	const searchBox = useSearchDraft(query, (value) => {
		const next = liveSearchWith("q", value);
		next.delete("host");
		setSearch(next, { replace: true });
	});
	const filter = HOST_FILTERS.find((item) => item === search.get("status")) ?? "all";
	const set = (key: string, value: string) =>
		setSearch(
			(previous) => {
				const next = searchWith(previous, key, value);
				if (key !== "host") next.delete("host");
				return next;
			},
			{ replace: true },
		);
	const addField = useRef<HTMLInputElement>(null);
	const recovery = useRef<HTMLDivElement>(null);
	const operationResult = useRef<HTMLDivElement>(null);
	const store = useMemo(() => machinesDraft(client), [client]);
	const saved = useSyncExternalStore(store.subscribe, store.read, store.read);
	const { adding, request } = saved;
	const setAdding = (adding: boolean) => store.update((current) => ({ ...current, adding }));
	const [forgetConfirm, setForgetConfirm] = useState(false);
	const operationScope = request?.operationId
		? { id: request.operationId, workspaceId: request.workspaceId, action: request.body.action }
		: null;
	const meta = useQuery({
		...metaQuery(client),
		refetchOnMount: "always",
		retry: false,
	});
	const epochChanged = !!request?.epoch && !!meta.data && request.epoch !== meta.data.epoch;
	// With no workspace open the registry still lists and accepts machines; readiness needs a project.
	const resolved = !selection.workspaces.isPending && !selection.missing;
	const inventory = useQuery({
		queryKey: ["hosts", id],
		enabled: resolved,
		queryFn: ({ signal }) =>
			id
				? client.call(routes.hosts, { ...emptyInput, params: { id } }, undefined, signal)
				: client.call(routes.installationHosts, emptyInput, undefined, signal),
		staleTime: 30_000,
		retry: false,
		meta: { errorSurface: "inline" },
	});
	const operation = useQuery({
		queryKey: ["operation", operationScope?.id ?? null],
		enabled: operationScope !== null && !epochChanged,
		queryFn: ({ signal }) =>
			client.call(routes.operation, { ...emptyInput, params: { id: operationScope?.id ?? "" } }, undefined, signal),
		refetchInterval: (query) => (pollsHostOperation(query.state.data, epochChanged) ? 1000 : false),
		retry: false,
	});
	const discover = useMutation({
		meta: { errorSurface: "inline" },
		mutationFn: () => client.call(routes.hostCandidates, emptyInput),
		retry: false,
	});
	useEffect(() => {
		if (adding) return;
		const target = saved.error
			? recovery
			: operation.data?.status === "failed" || operation.data?.status === "cancelled"
				? operationResult
				: null;
		if (!target) return;
		// The dialog first restores its opener and the shell removes inert. Land on the recovery
		// message after that handoff, so the disabled opener cannot swallow the failure feedback.
		let landing = 0;
		const frame = requestAnimationFrame(() => {
			landing = requestAnimationFrame(() => target.current?.focus());
		});
		return () => {
			cancelAnimationFrame(frame);
			cancelAnimationFrame(landing);
		};
	}, [adding, saved.error, operation.data?.status]);
	const mutation = useMutation({
		meta: { errorSurface: "inline" },
		mutationFn: async (sent: HostRequest) => {
			try {
				// Read the epoch for every explicit attempt. A restart loses server idempotency records.
				const currentMeta = await freshMeta(client, queries);
				if (sent.epoch !== null && sent.epoch !== currentMeta.epoch)
					throw new Error("PanCode restarted. Review the original workspace's records before making a new request.");
				store.update((current) => ({
					...current,
					request: current.request?.key === sent.key ? { ...current.request, epoch: currentMeta.epoch } : current.request,
				}));
				const accepted =
					sent.workspaceId === null
						? await client.call(
								routes.installationHostMutation,
								{ ...emptyInput, body: sent.body },
								sent.key,
								undefined,
								currentMeta.epoch,
							)
						: await client.call(
								routes.hostMutation,
								{ ...emptyInput, params: { id: sent.workspaceId }, body: sent.body },
								sent.key,
								undefined,
								currentMeta.epoch,
							);
				store.update((current) => ({
					...current,
					request: acceptHostRequest(current.request, sent.key, accepted.operationId),
				}));
			} catch (error) {
				store.update((current) => ({
					...current,
					adding: current.request?.key === sent.key && sent.body.action === "add" ? false : current.adding,
					error:
						current.request?.key === sent.key ? (error instanceof Error ? error.message : String(error)) : current.error,
				}));
				throw error;
			} finally {
				store.update((current) => ({ ...current, sending: false }));
			}
		},
		retry: false,
	});
	useEffect(() => {
		const settling = settlingHostOperation(request, operation.data, epochChanged);
		if (!request || !settling) return;
		// Registration is user-wide; readiness is scoped to the checked workspace.
		void queries.invalidateQueries({ queryKey: ["hosts"] });
		store.update((current) => settleHostRequest(current, request, settling.status));
		for (const key of hostSettingsInvalidations(request, settling.status))
			void queries.invalidateQueries({ queryKey: [key] });
	}, [operation.data, request, epochChanged, queries, store]);
	const busy = saved.sending || (request !== null && !request.settled);
	const machines = inventory.data?.hosts ?? [];
	const registered = new Map(attach.attachments.map((row) => [row.id, row]));
	// The server's ageMs plus the time held, both ends on this browser's clock, as dataUpdatedAt is.
	const heldMs = inventory.dataUpdatedAt > 0 ? Date.now() - inventory.dataUpdatedAt : 0;
	const view: HostView = { heldMs, projectRoot: inventory.data?.projectRoot ?? null };
	const shown = filterHosts(machines, query, filter, view);
	const selected = shown.find((machine) => machine.id === selectedId) ?? shown[0];
	const summary = hostSummary(machines, view);
	const send = (sent: HostRequest) => {
		if (store.read().sending || sent.operationId !== null) return;
		store.update((current) => ({ ...current, request: sent, sending: true, error: null }));
		mutation.mutate(sent);
	};
	const act = (body: HostMutation) => {
		const current = store.read();
		if (!resolved || current.sending || (current.request && !current.request.settled)) return;
		send({
			workspaceId: id || null,
			body: structuredClone(body),
			key: crypto.randomUUID(),
			epoch: null,
			operationId: null,
			settled: false,
		});
	};
	const addCandidate = (candidate: HostCandidate) => {
		const takenIds = new Set(machines.map((machine) => machine.id));
		store.update((current) => ({
			...current,
			adding: true,
			draft: draftFromCandidate(candidate, takenIds),
		}));
	};
	return (
		<section className="machines-page">
			<header className="machines-heading">
				<div>
					<span className="machines-kicker">Research infrastructure / SSH fleet</span>
					<h1>Hosts</h1>
					<p>
						{client.machine === null
							? "Machines registered with this PanCode for SSH: to run a project's workers there, or to open the PanCode installed there."
							: `These are the hosts registered in the PanCode on ${client.machine}, for its own projects. The host menu lists the hosts registered where this address is served.`}
					</p>
				</div>
				<div className="machines-actions">
					<button type="button" disabled={!resolved || discover.isPending} onClick={() => discover.mutate()}>
						<Icon name="search" /> {discover.isPending ? "Finding machines…" : "Find my machines"}
					</button>
					<button
						type="button"
						className="machines-primary"
						disabled={!resolved || busy}
						aria-expanded={adding}
						onClick={() => setAdding(!adding)}
					>
						<Icon name="plus" /> Add host
					</button>
				</div>
			</header>
			<div className="machines-scope">
				<WorkspacePicker selection={selection} />
				<p>
					{id
						? "A registered host is available to every project. Whether it can run workers is answered for the selected workspace."
						: "A registered host is available to every project. Whether it can run workers is answered per project, so open a workspace first."}
				</p>
			</div>
			{attach.error && <p role="alert">{attach.error.message}</p>}
			{inventory.error && (
				<div className="machines-operation" role="alert">
					<p>The saved host registry could not be read. {inventory.error.message}</p>
					<button type="button" disabled={inventory.isFetching} onClick={() => void inventory.refetch()}>
						Retry registry
					</button>
				</div>
			)}
			{saved.error && (!request || request.settled) && <p role="alert">{saved.error}</p>}
			{request && !request.settled && (
				<div className="machines-operation" role="status" ref={recovery} tabIndex={-1}>
					{saved.error ? <p role="alert">{saved.error}</p> : null}
					<strong>
						Original request: {request.body.action} {request.body.action === "add" ? request.body.host.id : request.body.id}
					</strong>
					<p>
						Workspace:{" "}
						{request.workspaceId === null
							? "none open"
							: (selection.workspaces.data?.find((workspace) => workspace.id === request.workspaceId)?.path ??
								request.workspaceId)}
					</p>
					{epochChanged ? (
						<p>
							PanCode restarted. This request will not be replayed. Its earlier outcome may be unknown; review the original
							workspace's records.
						</p>
					) : request.operationId ? (
						<p>
							Accepted operation: {request.operationId}. Status recovery uses this operation; it does not submit another
							request.
						</p>
					) : (
						<p>
							{saved.sending
								? "Submitting the saved request…"
								: "No acceptance was confirmed. An explicit retry uses the original workspace, body and request key."}
						</p>
					)}
					{!request.operationId && !epochChanged && (
						<button type="button" disabled={saved.sending || meta.isPending || meta.isError} onClick={() => send(request)}>
							Retry original request
						</button>
					)}
					{meta.error && (
						<button type="button" onClick={() => void meta.refetch()}>
							Refresh server status
						</button>
					)}
					{!saved.sending &&
						(saved.error || operation.error || epochChanged) &&
						(forgetConfirm ? (
							<>
								<p>
									Only forget tracking after reviewing the saved host records. The earlier operation may have run; a new request
									can repeat its effects.
								</p>
								<button
									type="button"
									onClick={() => {
										store.update((current) =>
											current.request?.key === request.key && !current.sending
												? { ...current, request: null, error: null }
												: current,
										);
										setForgetConfirm(false);
									}}
								>
									I reviewed the records; forget tracking
								</button>
								<button type="button" onClick={() => setForgetConfirm(false)}>
									Keep tracking
								</button>
							</>
						) : (
							<button type="button" onClick={() => setForgetConfirm(true)}>
								Review forgetting this request
							</button>
						))}
				</div>
			)}
			{operationScope && (
				<div className="machines-operation" role="status" ref={operationResult} tabIndex={-1}>
					{request?.settled ? (
						<button
							type="button"
							className="machines-operation__dismiss"
							aria-label="Dismiss completed host operation"
							onClick={() =>
								store.update((current) =>
									current.request?.settled && current.request.key === request.key
										? { ...current, request: null, error: null }
										: current,
								)
							}
						>
							<Icon name="close" />
						</button>
					) : null}
					<strong>
						Host {operationScope.action} · {operation.data?.status ?? "awaiting status"}
					</strong>
					{(operationScope.workspaceId ?? "") !== id && (
						<p>This operation belongs to the workspace selected when it was started.</p>
					)}
					{operation.data?.status === "succeeded" && <p>{operation.data.result.message}</p>}
					{operation.data?.status === "failed" && (
						<p>
							{operation.data.problem.detail} Refresh the registry before retrying; a timed-out operation may have changed
							state.
						</p>
					)}
					{operation.data?.status === "running" && (
						<p>{operation.data.progress.at(-1)?.message ?? "Waiting for the serial operation lane…"}</p>
					)}
					{operation.error && (
						<p>
							Operation status is unavailable: {operation.error.message}{" "}
							<button type="button" disabled={epochChanged} onClick={() => void operation.refetch()}>
								Retry status
							</button>
						</p>
					)}
				</div>
			)}
			{(discover.isPending || discover.error || discover.data) && (
				<section className="machines-candidates" aria-label="Discovered machines">
					<div className="machines-section-heading">
						<div>
							<span className="machines-kicker">Tailscale and SSH configuration</span>
							<h2>Other computers</h2>
						</div>
						<div className="machines-actions">
							<button type="button" disabled={discover.isPending} onClick={() => discover.mutate()}>
								{discover.isPending ? "Finding…" : "Refresh"}
							</button>
							<button type="button" disabled={discover.isPending} onClick={() => discover.reset()}>
								Hide
							</button>
						</div>
					</div>
					{discover.isPending ? <p role="status">Finding your computers from Tailscale and SSH configuration…</p> : null}
					{discover.error ? (
						<div className="machines-operation" role="alert">
							<p>Could not find your machines. {discover.error.message}</p>
							<button type="button" disabled={discover.isPending} onClick={() => discover.mutate()}>
								Retry
							</button>
						</div>
					) : null}
					{discover.data ? (
						<>
							{discover.data.self !== null ? (
								<p className="machines-caption">
									This computer: <code>{discover.data.self.dnsName ?? "local"}</code>
									{discover.data.self.os ? ` (${discover.data.self.os})` : ""}
									{discover.data.phones > 0
										? ` · ${discover.data.phones} ${discover.data.phones === 1 ? "phone" : "phones"} on your tailnet`
										: ""}
								</p>
							) : null}
							{discover.data.reason ? <p className="machines-reason">{discover.data.reason}</p> : null}
							{discover.data.candidates.length === 0 ? (
								<p className="machines-caption">
									No other computers found. You can still add an SSH alias or address directly.
								</p>
							) : (
								<>
									<p className="machines-caption">SSH access and worker readiness are not checked automatically.</p>
									<ul className="machines-candidates-list" aria-label="Machine candidates">
										{discover.data.candidates.map((candidate) => (
											<li key={`${candidate.source}:${candidate.address}:${candidate.name}`} className="machines-candidate">
												<div className="machines-candidate-main">
													<div className="machines-candidate-heading">
														<strong>{candidate.name}</strong>
														<span className="machines-candidate-status">{candidateStatusLabel(candidate)}</span>
													</div>
													<code className="machines-candidate-address">{candidate.address}</code>
													{candidate.note ? <p className="machines-caption">{candidate.note}</p> : null}
												</div>
												<div className="machines-candidate-action">
													{candidate.registeredAs !== null ? (
														<span className="machines-candidate-badge">Registered as {candidate.registeredAs}</span>
													) : (
														<button type="button" disabled={busy} onClick={() => addCandidate(candidate)}>
															<Icon name="plus" /> Add
														</button>
													)}
												</div>
											</li>
										))}
									</ul>
								</>
							)}
						</>
					) : null}
				</section>
			)}
			{adding && (
				<Dialog
					title="Add an SSH host"
					eyebrow="Connect your research infrastructure"
					size="wide"
					className="machines-add-dialog"
					initialFocus={addField}
					onClose={() => setAdding(false)}
				>
					<AddHost
						busy={busy}
						draft={saved.draft}
						onDraft={(draft) => store.update((current) => ({ ...current, draft }))}
						onAdd={(host) => act({ action: "add", host })}
						inputRef={addField}
					/>
				</Dialog>
			)}
			{selection.missing ? null : !resolved || inventory.isPending ? (
				<p role="status">Reading the saved host registry…</p>
			) : (
				inventory.data && (
					<>
						<section className="machines-summary" aria-label="Recorded fleet readiness">
							<div>
								<strong>{machines.length}</strong>
								<span>Registered</span>
							</div>
							{id && (
								<>
									<div data-tone="ready">
										<strong>{summary.ready}</strong>
										<span>Project ready</span>
									</div>
									<div data-tone="attention">
										<strong>{summary.attention}</strong>
										<span>Blocked for this project</span>
									</div>
									<div>
										<strong>{summary.unchecked}</strong>
										<span>Never checked</span>
									</div>
								</>
							)}
							<p>
								Saved evidence
								<br />
								<span>No automatic SSH checks</span>
							</p>
						</section>
						<div className="machines-section-heading machines-registry-heading">
							<h2>Registered hosts</h2>
							<button
								type="button"
								disabled={inventory.isFetching}
								onClick={() => {
									void inventory.refetch();
									void queries.invalidateQueries({ queryKey: ["host-attachments"] });
								}}
							>
								{inventory.isFetching ? "Refreshing…" : "Refresh records"}
							</button>
						</div>
						{machines.length > 0 ? (
							<div className="machines-toolbar">
								<label className="machines-search">
									<Icon name="search" />
									<span className="sr-only">Search hosts</span>
									<input
										type="search"
										value={searchBox.value}
										maxLength={256}
										onChange={searchBox.onChange}
										placeholder="Search host, SSH address or label…"
									/>
								</label>
								<label>
									<span className="sr-only">Filter host readiness</span>
									<select
										value={filter}
										onChange={(event) => set("status", event.target.value === "all" ? "" : event.target.value)}
									>
										<option value="all">All hosts</option>
										<option value="ready">Project ready</option>
										<option value="attention">Blocked for this project</option>
										<option value="unchecked">{id ? "Never checked" : "No project open"}</option>
									</select>
								</label>
							</div>
						) : null}
						{machines.length === 0 ? (
							<div className="machines-empty">
								<Icon name="system" />
								<h2>Connect the lab to your workflow.</h2>
								<p>
									{id
										? "Register a workstation or server, then explicitly check that it can run PanCode for this project."
										: "Register a workstation or server. Open a workspace to check that it can run PanCode for that project."}
								</p>
								<button type="button" disabled={busy} onClick={() => setAdding(true)}>
									Add your first host
								</button>
							</div>
						) : shown.length === 0 ? (
							<div className="machines-empty">
								<Icon name="search" />
								<h2>No hosts match this view</h2>
								<p>Try another name, SSH address, label or readiness filter.</p>
								<button
									type="button"
									onClick={() =>
										setSearch(
											(previous) => {
												const next = new URLSearchParams(previous);
												for (const key of ["q", "status", "host"]) next.delete(key);
												return next;
											},
											{ replace: true },
										)
									}
								>
									Clear filters
								</button>
							</div>
						) : (
							<div className="machines-workbench">
								<nav className="machines-list" aria-label="Registered hosts">
									{shown.map((machine) => {
										const status = hostStatus(machine, view);
										return (
											<button
												type="button"
												className="machines-row"
												key={machine.id}
												aria-current={selected?.id === machine.id ? "true" : undefined}
												onClick={() => set("host", machine.id)}
											>
												<span className="machines-row-title">
													<Icon name="system" />
													<strong>{machine.id}</strong>
													<span>
														{machine.maxWorkers} {machine.maxWorkers === 1 ? "worker" : "workers"}
													</span>
												</span>
												<span className="machines-row-host">
													{client.machine
														? machine.host
														: (registered.get(machine.id)?.destination ?? "No verified attachment destination")}
												</span>
												<StatusMark tone={status.tone} label={status.label} />
												<span className="machines-row-age">{hostAge(machine, view)}</span>
											</button>
										);
									})}
								</nav>
								{selected && (
									<HostDetail
										key={`${id}:${selected.id}`}
										machine={selected}
										view={view}
										busy={busy}
										onAction={act}
										attachment={!inventory.error ? registered.get(selected.id) : undefined}
										opening={attach.pending === selected.id}
										onOpen={
											client.machine === null
												? (hostId, endpointKey) => attach.open(hostId, endpointKey, id || undefined)
												: undefined
										}
									/>
								)}
							</div>
						)}
					</>
				)
			)}
		</section>
	);
}
