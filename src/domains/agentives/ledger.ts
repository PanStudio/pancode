// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The agent ledger a session (or a sessionless fleet root) owns: the store, the fold over it, and the two ways an entry
 * gets in. `record` appends what a host authority already decided. `propose` admits a member's or main's coordination
 * entry: the principal comes from the ingress and never from the payload, the audience from the collective's policy,
 * every ref and addressee must be visible to the proposer, and discretionary traffic is budgeted (D9). Host entries
 * are never budgeted, so structure always fits.
 */

import { canonicalJson } from "../../core/canonical-json.js";
import type { FlowRestrictionSet } from "../../core/flow-restrictions.js";
import { createRedactionTally, redactSecretsDeep } from "../../lib/secrets/redact.js";
import type {
	HostBody,
	LedgerAuthor,
	LedgerBody,
	LedgerEntry,
	LedgerProposal,
	LedgerRefusalCode,
} from "../../lib/worker-wire/agentives.js";
import { isProposedKind, LEDGER_POSTS_PER_ATTEMPT, parseLedgerProposal } from "../../lib/worker-wire/agentives.js";
import { checkProposedBody, missing } from "./admission.js";
import type { LedgerReader } from "./audience.js";
import { assignAudience, keepsPreview, visibleTo } from "./audience.js";
import type { CollectiveView } from "./fold.js";
import { LedgerFold } from "./fold.js";
import { checkHostDraft } from "./host-admission.js";
import { clampMailRecord, type MailLine, type MailRecord } from "./mail-lines.js";
import type { LedgerSource, LedgerStore, LedgerStoreOptions, LedgerStoreState } from "./store.js";
import { AgentLedgerError, openLedgerStore } from "./store.js";
import type { LedgerCursor, LedgerDeltas, LedgerSnapshot, LedgerViewEntry } from "./view.js";
import { contestIsolated, deltas, snapshot, viewEntry } from "./view.js";

/** Discretionary bytes one recipient's inbox may hold, per collective. */
const LEDGER_INBOX_MAX_BYTES = 64 * 1024;
/** Discretionary bytes one collective may hold. */
const LEDGER_COLLECTIVE_MAX_BYTES = 1024 * 1024;

/** How a proposal arrived; it, not the payload, names the principal (spec 4). */
export type LedgerIngress =
	| { principal: "member"; collective: string; member: string; attempt: string; run: string; host?: string }
	| { principal: "main" | "operator" }
	| { principal: "acp-client" };

type LedgerAdmission = { ok: true; entry: LedgerViewEntry } | { ok: false; code: LedgerRefusalCode; reason: string };

function refuse(code: LedgerRefusalCode, reason: string): Extract<LedgerAdmission, { ok: false }> {
	return { ok: false, code, reason };
}

/** A host authority's decision, before stamping. The author defaults to the host. */
export interface HostEntryDraft {
	collective: string;
	body: HostBody;
	task?: string;
	refs?: string[];
	to?: string[];
	author?: LedgerAuthor;
	flowSet?: FlowRestrictionSet;
}

/** What one post spends of the byte budgets: its body's canonical bytes. */
function postCost(body: LedgerBody): number {
	return Buffer.byteLength(canonicalJson(body));
}

export class AgentLedger {
	private readonly fold = new LedgerFold();
	private readonly postsByRun = new Map<string, number>();
	private readonly bytesByInbox = new Map<string, number>();
	private readonly bytesByCollective = new Map<string, number>();
	private collectives = 0;
	private tasks = 0;
	private readonly listeners = new Set<() => void>();
	private notifyQueued = false;

	private constructor(private readonly store: LedgerStore) {
		for (const entry of store.entries) this.absorb(entry);
	}

	static async open(options: LedgerStoreOptions): Promise<AgentLedger> {
		return new AgentLedger(await openLedgerStore(options));
	}

	get source(): LedgerSource {
		return this.store;
	}

	get state(): LedgerStoreState {
		return this.store.state;
	}

	get appended(): boolean {
		return this.store.appended;
	}

	get damage(): string | null {
		return this.store.damage;
	}

	/** Bind the canonical workspace root on this writer once known. */
	bindWorkspace(cwd: string): void {
		this.store.bindWorkspace(cwd);
	}

	nextCollectiveId(): string {
		return `c${this.collectives + 1}`;
	}

	/** Fresh task ids for one graph edit; ids are unique across the ledger. */
	nextTaskIds(count: number): string[] {
		return Array.from({ length: count }, (_, index) => `t${this.tasks + index + 1}`);
	}

	nextSeat(collective: string): string {
		const seats = this.fold.collective(collective)?.members ?? [];
		return `m${seats.reduce((max, seat) => Math.max(max, Number(seat.id.slice(1))), 0) + 1}`;
	}

	/** The coordinator's view of one collective, for the authorities that decide host entries. */
	collective(id: string): CollectiveView | undefined {
		const view = this.fold.collective(id);
		return view === undefined ? undefined : structuredClone(view);
	}

	/** The coordinator's view of every collective opened on this ledger, in open order. */
	collectiveViews(): CollectiveView[] {
		return this.fold.state().collectives;
	}

	snapshot(reader: LedgerReader): LedgerSnapshot {
		return snapshot(this.store, reader);
	}

	deltas(reader: LedgerReader, from: LedgerCursor, maxBytes?: number): LedgerDeltas {
		return deltas(this.store, reader, from, maxBytes);
	}

	/** Called once after each burst of appends, never inside one. Returns the unsubscribe. */
	onAppend(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	flush(): Promise<void> {
		return this.store.flush();
	}

	close(): Promise<void> {
		return this.store.close();
	}

	/** This session's cross-session mail lines, in order. */
	get mail(): readonly MailLine[] {
		return this.store.mail;
	}

	/** Append one mail line (`mail-lines.ts`). Mail never touches a collective, so no fold or budget applies. */
	recordMail(rec: MailRecord): MailLine {
		return this.store.appendMail(clampMailRecord(redactSecretsDeep(rec, createRedactionTally())));
	}

	/** Append what a host authority decided. Throws `AgentLedgerError` (`refused`) when the fact contradicts the ledger. */
	record(draft: HostEntryDraft): LedgerEntry {
		this.store.assertWritable();
		const view = this.fold.collective(draft.collective);
		const checked = checkHostDraft(view, draft, (id) => this.entry(id));
		if (typeof checked === "string") throw new AgentLedgerError("refused", checked);
		const author = draft.author ?? { principal: "host" };
		const audience = assignAudience({
			policy: view?.policy.audience ?? (draft.body.kind === "collective.open" ? draft.body.audience : "all"),
			round: view?.round ?? 1,
			author,
			body: draft.body,
			to: draft.to,
		});
		let body: LedgerBody = redactSecretsDeep(draft.body, createRedactionTally());
		if (body.kind === "attempt.end" && !keepsPreview(audience)) {
			const { preview: _, ...rest } = body;
			body = rest;
		}
		return this.commit({
			collective: draft.collective,
			author,
			aud: audience,
			body,
			...checked,
			...(draft.refs === undefined ? {} : { refs: draft.refs }),
			...(draft.to === undefined ? {} : { to: draft.to }),
			...(draft.flowSet === undefined ? {} : { flowSet: draft.flowSet }),
		});
	}

	/** Check whether one proposal would be admitted, without appending anything. */
	validateProposal(ingress: LedgerIngress, raw: unknown): Extract<LedgerAdmission, { ok: false }> | null {
		const checked = this.checkIngressProposal(ingress, raw);
		return "ok" in checked ? checked : null;
	}

	/** Admit one proposal. A refusal is a reason the proposer can act on; nothing is appended. */
	propose(ingress: LedgerIngress, raw: unknown, flowSet?: FlowRestrictionSet): LedgerAdmission {
		const checked = this.checkIngressProposal(ingress, raw);
		if ("ok" in checked) return checked;
		return this.admit(checked.proposal, checked.view, checked.author, flowSet);
	}

	private checkIngressProposal(
		ingress: LedgerIngress,
		raw: unknown,
	): Extract<LedgerAdmission, { ok: false }> | { proposal: LedgerProposal; view: CollectiveView; author: LedgerAuthor } {
		if (ingress.principal === "acp-client") return refuse("invalid", "an ACP client may not post to the agent ledger");
		if (this.store.state !== "open") return refuse("unavailable", `the agent ledger is ${this.store.state}`);
		const parsed = parseLedgerProposal(raw);
		if (!parsed.ok) return refuse("invalid", parsed.reason);
		const proposal = parsed.value;
		const view = this.fold.collective(proposal.collective);
		if (view === undefined || (ingress.principal === "member" && ingress.collective !== proposal.collective)) {
			return refuse("invalid", missing(proposal.collective));
		}
		const refused = this.checkProposal(ingress, proposal, view);
		if (refused !== null) return refused;
		const author: LedgerAuthor =
			ingress.principal === "member"
				? {
						principal: "member",
						member: ingress.member,
						run: ingress.run,
						...(ingress.host === undefined ? {} : { host: ingress.host }),
					}
				: { principal: ingress.principal };
		const refs = (proposal.refs ?? []).map((id) => this.entry(id) as LedgerEntry);
		const kindProblem = checkProposedBody(view, proposal.body, refs, author);
		if (kindProblem !== null) return refuse("invalid", kindProblem);
		return { proposal, view, author };
	}

	private checkProposal(
		ingress: Exclude<LedgerIngress, { principal: "acp-client" }>,
		proposal: LedgerProposal,
		view: CollectiveView,
	): Extract<LedgerAdmission, { ok: false }> | null {
		if (view.close !== undefined) return refuse("closed", `collective ${view.id} is closed`);
		const reader: LedgerReader =
			ingress.principal === "member" ? { role: "member", collective: view.id, member: ingress.member } : { role: "coord" };
		if (ingress.principal === "member") {
			const attempt = view.attempts.find(
				(candidate) => candidate.id === ingress.attempt && candidate.member === ingress.member,
			);
			if (attempt === undefined || !attempt.joined)
				return refuse("invalid", `attempt ${ingress.attempt} is not admitted in ${view.id}`);
			if (attempt.end !== undefined)
				return refuse("closed", `attempt ${ingress.attempt} has ended; the ledger takes no more posts from it`);
			if ((this.postsByRun.get(ingress.run) ?? 0) >= LEDGER_POSTS_PER_ATTEMPT) {
				return refuse("budget", `post budget spent: ${LEDGER_POSTS_PER_ATTEMPT} posts per attempt`);
			}
		}
		for (const name of proposal.to ?? []) {
			if (name === "main") continue;
			if (ingress.principal === "member" && view.policy.audience !== "all") {
				return refuse("invalid", `a member of a ${view.policy.form} collective may address only main`);
			}
			if (!view.members.some((seat) => seat.id === name)) return refuse("invalid", missing(name));
		}
		for (const id of proposal.refs ?? []) {
			const target = this.entry(id);
			if (target === undefined || !this.visible(reader, target)) return refuse("invalid", missing(id));
		}
		for (const id of proposal.body.kind === "submit" ? (proposal.body.builtOn ?? []) : []) {
			const target = this.entry(id);
			if (target === undefined || !this.visible(reader, target)) return refuse("invalid", missing(id));
			if (target.body.kind !== "submission")
				return refuse("invalid", `${id} is not a submission; builtOn may cite only submission entries`);
		}
		if (proposal.task !== undefined && !view.tasks.some((task) => task.id === proposal.task))
			return refuse("invalid", missing(proposal.task));
		return null;
	}

	private visible(reader: LedgerReader, entry: LedgerEntry): boolean {
		if (
			reader.role === "member" &&
			entry.collective !== reader.collective &&
			contestIsolated(this.store.entries, reader.collective, entry.collective)
		) {
			return false;
		}
		const targetView = this.fold.collective(entry.collective);
		const barriers = new Map([[entry.collective, targetView === undefined ? 0 : targetView.round - 1]]);
		return visibleTo(reader, entry, barriers, this.store.flows);
	}

	private admit(
		proposal: LedgerProposal,
		view: CollectiveView,
		author: LedgerAuthor,
		flowSet?: FlowRestrictionSet,
	): LedgerAdmission {
		const body = redactSecretsDeep(proposal.body, createRedactionTally());
		const aud = assignAudience({ policy: view.policy.audience, round: view.round, author, body, to: proposal.to });
		const task = proposal.task === undefined ? undefined : view.tasks.find((candidate) => candidate.id === proposal.task);
		const draft = {
			collective: proposal.collective,
			author,
			aud,
			body,
			...(task === undefined ? {} : { task: task.id, rev: task.rev }),
			...(proposal.refs === undefined ? {} : { refs: proposal.refs }),
			...(proposal.to === undefined ? {} : { to: proposal.to }),
		};
		const budget = this.checkBudget(draft);
		if (budget !== null) return refuse("full", budget);
		try {
			return { ok: true, entry: viewEntry(this.commit({ ...draft, ...(flowSet === undefined ? {} : { flowSet }) })) };
		} catch (err) {
			if (err instanceof AgentLedgerError) return refuse("unavailable", err.message);
			throw err;
		}
	}

	private checkBudget(draft: { collective: string; body: LedgerBody; to?: string[] }): string | null {
		const cost = postCost(draft.body);
		if ((this.bytesByCollective.get(draft.collective) ?? 0) + cost > LEDGER_COLLECTIVE_MAX_BYTES) {
			return `collective ${draft.collective} is at its ${LEDGER_COLLECTIVE_MAX_BYTES / 1024} KiB of posts`;
		}
		for (const name of draft.to ?? []) {
			if ((this.bytesByInbox.get(`${draft.collective}/${name}`) ?? 0) + cost > LEDGER_INBOX_MAX_BYTES) {
				return `${name}'s inbox in ${draft.collective} is full (${LEDGER_INBOX_MAX_BYTES / 1024} KiB)`;
			}
		}
		return null;
	}

	private commit(draft: Parameters<LedgerStore["append"]>[0]): LedgerEntry {
		const entry = this.store.append(draft);
		this.absorb(entry);
		this.queueNotify();
		return entry;
	}

	private queueNotify(): void {
		if (this.notifyQueued || this.listeners.size === 0) return;
		this.notifyQueued = true;
		queueMicrotask(() => {
			this.notifyQueued = false;
			for (const listener of [...this.listeners]) {
				try {
					listener();
				} catch {
					// A listener's failure is its own; the next append notifies the rest again.
				}
			}
		});
	}

	/** Fold one entry and count it against the budgets it spends. */
	private absorb(entry: LedgerEntry): void {
		this.fold.add(entry);
		const { body } = entry;
		if (body.kind === "collective.open") this.collectives = Math.max(this.collectives, Number(entry.collective.slice(1)));
		if (body.kind === "graph.revise") {
			for (const { task } of body.add) this.tasks = Math.max(this.tasks, Number(task.slice(1)));
		}
		if (!isProposedKind(body.kind)) return;
		const cost = postCost(body);
		if (entry.author.run !== undefined)
			this.postsByRun.set(entry.author.run, (this.postsByRun.get(entry.author.run) ?? 0) + 1);
		this.bytesByCollective.set(entry.collective, (this.bytesByCollective.get(entry.collective) ?? 0) + cost);
		for (const name of entry.to ?? []) {
			const inbox = `${entry.collective}/${name}`;
			this.bytesByInbox.set(inbox, (this.bytesByInbox.get(inbox) ?? 0) + cost);
		}
	}

	private entry(id: string): LedgerEntry | undefined {
		const seq = Number(id.slice(1));
		return this.store.entries[seq - 1];
	}
}
