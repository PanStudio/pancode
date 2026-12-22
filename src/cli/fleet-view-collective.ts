// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode fleet view` for agentives collectives (spec §8, V1).
 *
 * Reads `<state>/agentives/<ledgerId>/<n>.seg` directly through `src/session-control/collectives-view.ts` (no hub
 * needed). `--follow` reads whole framed lines as they land via the kernel reader's `deltas` + `resync` loop.
 *
 * Trust rules: every untrusted worker or operator string is sanitized and bounded before rendering. Views never carry
 * directive text, grant arguments, restriction set details, or raw chain links.
 */
import { readdirSync } from "node:fs";
import { GLYPH } from "../core/glyphs.js";
import { pancodeStateDir } from "../core/xdg.js";
import {
	agentivesRoot,
	BLIND_RUNS_NOTE,
	formatVerdictScores,
	formatVerdictWinner,
} from "../domains/agentives/index.js";
import { wrapTextWithAnsi } from "../engine/tui-primitives.js";
import { followViewOwner, type ViewOwner } from "../lib/panterm/view-owner.js";
import type {
	CollectivesSnapshot,
	CollectivesViewScope,
	LedgerViewEntry,
	ScopedCollectiveView,
} from "../session-control/collectives-view.js";
import {
	createCollectivesViewFollower,
	createCollectivesViewService,
	isCollectiveSettled,
	resolveSessionCollectivesScope,
} from "../session-control/collectives-view.js";
import {
	DEFAULT_WIDTH,
	DETAIL_MAX_WIDTH,
	MIN_WIDTH,
	sanitizeBounded,
	TASK_MAX_WIDTH,
	truncatePlain,
} from "./fleet-view-model.js";
import { wrapViewerValue } from "./fleet-view-render.js";

const COLLECTIVE_ID_RE = /^c[1-9][0-9]*$/;
const FOLLOW_POLL_MS = 250;
const QUIT_CTRL_C = String.fromCharCode(3);
const QUIT_ESCAPE = String.fromCharCode(27);

interface ParsedCollectiveTarget {
	readonly ledgerInput: string;
	readonly collectiveId?: string;
}

/** Split `<ledgerId>:<collectiveId>` when the suffix is a collective id (`c1`, `c2`, ...). */
export function parseCollectiveTarget(raw: string): ParsedCollectiveTarget {
	const colon = raw.lastIndexOf(":");
	if (colon > 0) {
		const suffix = raw.slice(colon + 1);
		if (COLLECTIVE_ID_RE.test(suffix)) {
			return { ledgerInput: raw.slice(0, colon), collectiveId: suffix };
		}
	}
	return { ledgerInput: raw };
}

export function isCollectiveIdToken(value: string): boolean {
	return COLLECTIVE_ID_RE.test(value);
}

/** List ledger directories currently present under `<state>/agentives` (sorted). */
function listAgentLedgerIds(root: string = agentivesRoot()): string[] {
	try {
		return readdirSync(root, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
}

/** Resolve a ledger id by exact match or unique prefix, matching `resolveRunId` and `resolveFleetRootId`. */
export function resolveAgentLedgerId(
	input: string,
	root: string = agentivesRoot(),
): { ledgerId: string } | { candidates: string[] } {
	const ids = listAgentLedgerIds(root);
	if (ids.includes(input)) return { ledgerId: input };
	const matches = ids.filter((id) => id.startsWith(input));
	if (matches.length === 1 && matches[0] !== undefined) return { ledgerId: matches[0] };
	return { candidates: matches };
}

function filterSnapshot(snapshot: CollectivesSnapshot, collectiveId?: string): CollectivesSnapshot {
	return collectiveId === undefined
		? snapshot
		: { ...snapshot, collectives: snapshot.collectives.filter((c) => c.id === collectiveId) };
}

function formatAuthor(author: LedgerViewEntry["author"]): string {
	const parts: string[] = [author.principal];
	if (author.member !== undefined) parts.push(author.member);
	if (author.run !== undefined) parts.push(`run:${author.run}`);
	return parts.join("/");
}

function formatSettle(policy: ScopedCollectiveView["policy"]): string {
	switch (policy.settle.kind) {
		case "all":
			return "all";
		case "gate":
			return `gate(cycles=${policy.settle.cycles})`;
		case "winner":
			return `winner(confirm=${policy.settle.confirm}${policy.settle.select === "score" ? ", select=score" : ""})`;
		case "synthesis":
			return `synthesis(${policy.settle.synthesis})`;
	}
}

const CAP_KEYS = ["hostFacts", "readBoard", "propose", "peerData", "directive", "abort"] as const;

function formatCaps(caps: NonNullable<ScopedCollectiveView["members"][number]["join"]>["capabilities"]): string {
	return CAP_KEYS.map((name) => `${name}=${caps[name] ? "yes" : "no"}`).join(" ");
}

function renderBoard(collective: ScopedCollectiveView, columns: number): string[] {
	const { claims, findings, reviews, messages, proposals } = collective.board;
	const total = claims.length + findings.length + reviews.length + messages.length + proposals.length;
	if (total === 0) return [];
	const lines: string[] = ["board (untrusted peer data; PanCode has not verified it):"];
	for (const claim of claims) {
		const state = claim.active ? "active" : claim.released !== undefined ? `released:${claim.released}` : "inactive";
		const scope = claim.scope.map((item) => sanitizeBounded(item, 80)).join(", ");
		lines.push(
			...wrapViewerValue(
				`  claim ${claim.id} [${state}] `,
				`${formatAuthor(claim.author)} scope=[${scope}] ${sanitizeBounded(claim.intent, DETAIL_MAX_WIDTH)}`,
				columns,
			),
		);
	}
	for (const finding of findings) {
		const loc =
			finding.path !== undefined
				? `${sanitizeBounded(finding.path, 120)}${finding.line !== undefined ? `:${finding.line}` : ""} `
				: "";
		lines.push(
			...wrapViewerValue(
				`  finding ${finding.id} `,
				`${formatAuthor(finding.author)} ${loc}${sanitizeBounded(finding.claim, DETAIL_MAX_WIDTH)}`,
				columns,
			),
		);
	}
	for (const review of reviews) {
		lines.push(
			...wrapViewerValue(
				`  review ${review.id} `,
				`${formatAuthor(review.author)} -> ${review.target} ${review.passed ? "passed" : "failed"}: ${sanitizeBounded(review.evidence, DETAIL_MAX_WIDTH)}`,
				columns,
			),
		);
	}
	for (const msg of messages) {
		const target = msg.to !== undefined && msg.to.length > 0 ? ` -> ${msg.to.join(",")}` : "";
		const refs = msg.refs !== undefined && msg.refs.length > 0 ? ` refs=[${msg.refs.join(",")}]` : "";
		lines.push(
			...wrapViewerValue(
				`  message ${msg.id} `,
				`${formatAuthor(msg.author)}${target}${refs}: ${sanitizeBounded(msg.text, TASK_MAX_WIDTH)}`,
				columns,
			),
		);
	}
	for (const proposal of proposals) {
		const keys = proposal.tasks
			.map((task) => `${sanitizeBounded(task.key, 32)}:${sanitizeBounded(task.title, 60)}`)
			.join("; ");
		lines.push(...wrapViewerValue(`  proposal ${proposal.id} `, `${formatAuthor(proposal.author)} [${keys}]`, columns));
	}
	return lines;
}

function renderOneCollective(collective: ScopedCollectiveView, columns: number): string[] {
	const lines: string[] = [];
	const inheritedTag =
		collective.inheritedFrom !== undefined
			? `  [inherited from ${collective.inheritedFrom.ledger}${collective.inheritedFrom.cutoffAt ? ` @ ${collective.inheritedFrom.cutoffAt}` : ""}]`
			: "";
	lines.push(
		truncatePlain(
			`collective ${collective.id}  form ${collective.policy.form}  status ${collective.status}  audience ${collective.policy.audience}  round ${collective.round}  isolation ${collective.policy.isolation}${inheritedTag}`,
			columns,
		),
	);
	lines.push(
		...wrapViewerValue(
			"policy    ",
			`settle=${formatSettle(collective.policy)}  failure=${collective.policy.failure}  carry=${collective.policy.carry}  limits=workers:${collective.policy.limits.workers},writers:${collective.policy.limits.writers}  origin=${sanitizeBounded(collective.policy.origin, 120)}`,
			columns,
		),
	);
	if (collective.inheritedFrom !== undefined || !collective.rights.control) {
		lines.push(
			truncatePlain(
				`rights    read=${collective.rights.read ? "yes" : "no"}  collect=${collective.rights.collect ? "yes" : "no"}  control=${collective.rights.control ? "yes" : "no"}`,
				columns,
			),
		);
	}

	if (collective.blind) lines.push(truncatePlain(`blind     ${BLIND_RUNS_NOTE}`, columns));
	if (collective.tasks.length > 0) {
		lines.push(`tasks (${collective.tasks.length}):`);
		for (const task of collective.tasks) {
			const deps = task.def.dependsOn.length > 0 ? `  deps=${task.def.dependsOn.join(",")}` : "";
			const skip = task.skipped !== undefined ? `  skipped=${task.skipped}` : "";
			const attempts = task.attempts.length > 0 ? `  attempts=${task.attempts.length}` : "";
			lines.push(
				...wrapViewerValue(
					`  ${task.id} r${task.rev} [${task.state}] `,
					`${sanitizeBounded(task.def.title, TASK_MAX_WIDTH)}${deps}${attempts}${skip}`,
					columns,
				),
			);
		}
	}

	if (collective.members.length > 0) {
		lines.push(`seats (${collective.members.length}):`);
		for (const member of collective.members) {
			const state = member.live ? "live" : "idle";
			if (member.join !== undefined) {
				lines.push(
					...wrapViewerValue(
						`  ${member.id} [${state}] `,
						`agent=${sanitizeBounded(member.join.agent, 80)} role=${sanitizeBounded(member.join.role, 40)} run=${member.join.run} host=${sanitizeBounded(member.join.host, 60)} route=${sanitizeBounded(member.join.route.connection, 60)}/${sanitizeBounded(member.join.route.model, 80)}`,
						columns,
					),
				);
				lines.push(...wrapViewerValue("    caps: ", formatCaps(member.join.capabilities), columns));
			} else {
				lines.push(truncatePlain(`  ${member.id} [${state}]  attempts=${member.attempts.length}`, columns));
			}
		}
	}

	if (collective.attempts.length > 0) {
		lines.push(`attempts (${collective.attempts.length}):`);
		for (const attempt of collective.attempts) {
			const taskTag =
				attempt.task !== undefined ? `${attempt.task}${attempt.rev !== undefined ? `@r${attempt.rev}` : ""}` : "-";
			const runId = attempt.run ?? attempt.end?.run;
			const lifecycle = runId !== undefined ? collective.runLifecycles?.[runId] : undefined;
			const runTag = runId !== undefined ? ` run=${runId}${lifecycle !== undefined ? `(${lifecycle.view})` : ""}` : "";
			const slotTag = attempt.slot !== undefined ? ` slot=${attempt.slot}` : "";
			const endTag =
				attempt.end !== undefined
					? ` -> ${attempt.end.outcome}${attempt.end.noRun !== undefined ? ` (${attempt.end.noRun})` : ""}${attempt.end.settlement !== undefined ? ` settlement=${attempt.end.settlement.slice(0, 12)}` : ""}${attempt.end.command !== undefined ? ` command=${sanitizeBounded(attempt.end.command.journal, 32)}:${attempt.end.command.digest.slice(0, 12)}` : ""}${attempt.end.evidence !== undefined ? ` ${sanitizeBounded(attempt.end.evidence, DETAIL_MAX_WIDTH)}` : ""}`
					: attempt.joined
						? " (running)"
						: " (assigned)";
			lines.push(
				...wrapViewerValue(`  ${attempt.id} `, `${attempt.member} ${taskTag}${slotTag}${runTag}${endTag}`, columns),
			);
		}
	}

	if (collective.barriers.length > 0) {
		lines.push(`barriers (${collective.barriers.length}):`);
		for (const barrier of collective.barriers) {
			const missing =
				barrier.missing.length > 0
					? `  missing=[${barrier.missing.map((m) => `${m.member}:${sanitizeBounded(m.reason, 60)}`).join(", ")}]`
					: "";
			lines.push(
				...wrapViewerValue(`  round ${barrier.round}: `, `present=[${barrier.present.join(",")}]${missing}`, columns),
			);
		}
	}

	const submissions = collective.board.submissions;
	if (submissions.length > 0) {
		lines.push(`submissions (${submissions.length}):`);
		for (const sub of submissions) {
			const kind = sub.midRun === true ? "mid-run " : "";
			const ret = sub.retention !== undefined ? ` (${sub.retention})` : "";
			const chk =
				sub.check === undefined
					? ""
					: ` check=${sanitizeBounded(sub.check.id, 64)}:${sub.check.status}${sub.check.value !== undefined ? `(${sub.check.metric ?? "value"}=${sub.check.value})` : ""}`;
			lines.push(
				...wrapViewerValue(
					`  ${sub.id} `,
					`${kind}${sub.member}${sub.run === undefined ? "" : ` run=${sub.run}`} commit=${sub.commit.slice(0, 12)}${ret}${chk}`,
					columns,
				),
			);
		}
	}

	if (collective.verdicts.length > 0) {
		lines.push(`verdicts (${collective.verdicts.length}):`);
		for (const verdict of collective.verdicts) {
			const winner = formatVerdictWinner(verdict);
			const task = verdict.task !== undefined ? ` task=${verdict.task}` : "";
			const scores = formatVerdictScores(verdict.scores);
			const decisions =
				verdict.decisions.length > 0 ? ` decisions=[${verdict.decisions.map((d) => `${d.id}:${d.act}`).join(",")}]` : "";
			lines.push(
				...wrapViewerValue(
					`  ${verdict.id} [${verdict.outcome}] `,
					`cycle=${verdict.cycle}${task}${winner !== null ? ` ${winner}` : ""}${scores !== null ? ` ${scores}` : ""} ${sanitizeBounded(verdict.decision, DETAIL_MAX_WIDTH)}${decisions}`,
					columns,
				),
			);
		}
	}

	if (collective.directives.length > 0) {
		lines.push(`directives (${collective.directives.length}):`);
		for (const directive of collective.directives) {
			const reason = directive.reason !== undefined ? ` (${sanitizeBounded(directive.reason, DETAIL_MAX_WIDTH)})` : "";
			lines.push(
				truncatePlain(
					`  ${directive.id} -> ${directive.target} #${directive.sequence} (${directive.bytes}B) [${directive.status}]${reason}`,
					columns,
				),
			);
		}
	}

	if (collective.grants.length > 0) {
		lines.push(`grants (${collective.grants.length}):`);
		for (const grant of collective.grants) {
			lines.push(
				truncatePlain(
					`  ${grant.request} ${grant.member} ${sanitizeBounded(grant.tool, 80)} (${sanitizeBounded(grant.actionClass, 40)}) [${grant.state}]`,
					columns,
				),
			);
		}
	}

	if (collective.stops.length > 0) {
		lines.push(`stops (${collective.stops.length}):`);
		for (const stop of collective.stops) {
			lines.push(
				...wrapViewerValue(
					`  ${stop.id} `,
					`target=${stop.target} by=${formatAuthor(stop.author)} ${sanitizeBounded(stop.reason, DETAIL_MAX_WIDTH)}`,
					columns,
				),
			);
		}
	}

	lines.push(...renderBoard(collective, columns));

	if (collective.close !== undefined) {
		lines.push(
			...wrapViewerValue(
				"closed    ",
				`${collective.close.outcome}  manifest=${collective.close.manifest.slice(0, 12)}`,
				columns,
			),
		);
	}
	if (collective.collectedBy !== undefined) {
		lines.push(truncatePlain(`collected by ${collective.collectedBy}`, columns));
	}
	if (collective.told) {
		lines.push("notified  owning session told");
	}
	return lines;
}

function contestTeamsByParent(collectives: ReadonlyArray<ScopedCollectiveView>): {
	teamsByContest: Map<string, Array<{ slot: number | undefined; collective: ScopedCollectiveView }>>;
	nestedIds: Set<string>;
} {
	const contestByRoot = new Map<string, ScopedCollectiveView>();
	for (const collective of collectives) {
		if (collective.policy.form === "competitors" && collective.policy.root !== undefined) {
			contestByRoot.set(collective.policy.root, collective);
		}
	}
	const teamsByContest = new Map<string, Array<{ slot: number | undefined; collective: ScopedCollectiveView }>>();
	const nestedIds = new Set<string>();
	for (const collective of collectives) {
		if (collective.policy.form !== "peers" || collective.policy.root === undefined) continue;
		const parent = contestByRoot.get(collective.policy.root);
		if (parent === undefined || parent.id === collective.id) continue;
		const list = teamsByContest.get(parent.id) ?? [];
		list.push({ slot: collective.attempts.find((attempt) => attempt.slot !== undefined)?.slot, collective });
		teamsByContest.set(parent.id, list);
		nestedIds.add(collective.id);
	}
	for (const list of teamsByContest.values()) {
		list.sort((left, right) => (left.slot ?? Number.MAX_SAFE_INTEGER) - (right.slot ?? Number.MAX_SAFE_INTEGER));
	}
	return { teamsByContest, nestedIds };
}

/** Pure renderer over a `CollectivesSnapshot` (spec §8). */
function renderCollectivesView(
	snapshot: CollectivesSnapshot,
	options: { collectiveId?: string; width?: number; recentEntries?: ReadonlyArray<LedgerViewEntry> } = {},
): string[] {
	const columns = Math.max(MIN_WIDTH, options.width ?? DEFAULT_WIDTH);
	const rule = GLYPH.rule.repeat(columns);
	const filtered = filterSnapshot(snapshot, options.collectiveId);
	const { teamsByContest, nestedIds } = contestTeamsByParent(
		options.collectiveId === undefined ? filtered.collectives : [],
	);
	const topLevel = filtered.collectives.filter((collective) => !nestedIds.has(collective.id));
	const lines: string[] = [];

	lines.push(
		truncatePlain(
			`ledger ${filtered.ledger}  epoch ${filtered.cursor.epoch}  seq ${filtered.cursor.seq}  collectives ${filtered.collectives.length}`,
			columns,
		),
	);
	if (filtered.damage !== undefined) {
		for (const [ledgerId, reason] of Object.entries(filtered.damage)) {
			lines.push(
				...wrapTextWithAnsi(
					`INTEGRITY WARNING (${ledgerId}): ${sanitizeBounded(reason, DETAIL_MAX_WIDTH)} (read-only; entries after damage omitted)`,
					columns,
				),
			);
		}
	}
	lines.push(rule);

	if (topLevel.length === 0) {
		lines.push(
			options.collectiveId !== undefined
				? `collective '${options.collectiveId}' not found in ledger ${filtered.ledger}.`
				: `no collectives recorded in ledger ${filtered.ledger}.`,
		);
	} else {
		for (const [index, collective] of topLevel.entries()) {
			if (index > 0) lines.push(rule);
			lines.push(...renderOneCollective(collective, columns));
			const teams = teamsByContest.get(collective.id);
			if (teams !== undefined) {
				lines.push(`teams (${teams.length}):`);
				for (const team of teams) {
					const header =
						team.slot !== undefined ? `  team slot ${team.slot} (${team.collective.id}):` : `  team ${team.collective.id}:`;
					lines.push(truncatePlain(header, columns));
					for (const teamLine of renderOneCollective(team.collective, Math.max(MIN_WIDTH, columns - 4))) {
						lines.push(`    ${teamLine}`);
					}
				}
			}
		}
	}

	if (options.recentEntries !== undefined && options.recentEntries.length > 0) {
		lines.push(rule);
		lines.push("recent ledger lines:");
		const blind = new Set(filtered.collectives.filter((each) => each.blind).map((each) => each.id));
		for (const entry of options.recentEntries.slice(-6)) {
			const author = blind.has(entry.collective) ? entry.author.principal : formatAuthor(entry.author);
			const restricted = entry.restricted === true ? " [restricted]" : "";
			lines.push(
				truncatePlain(
					`  ${entry.id} seq=${entry.seq} ${entry.collective} ${entry.body.kind} by=${author}${restricted}`,
					columns,
				),
			);
		}
	}

	return lines;
}

interface RunCollectiveViewOptions {
	readonly owner?: ViewOwner | undefined;
	readonly ledgerId: string;
	readonly collectiveId?: string;
	readonly follow: boolean;
	readonly json: boolean;
	readonly width: number;
	readonly root?: string;
	readonly stateDir?: string;
}

/** Print or follow an agentives ledger from disk without any live hub. */
export async function runCollectiveView(options: RunCollectiveViewOptions): Promise<number> {
	const stateDir = options.stateDir ?? pancodeStateDir();
	const scope = resolveSessionCollectivesScope(stateDir, options.ledgerId, { role: "coord" });
	const service = createCollectivesViewService({
		...(options.root !== undefined ? { root: options.root } : {}),
	});
	const initial = filterSnapshot(service.snapshot(scope), options.collectiveId);
	if (options.collectiveId !== undefined && initial.collectives.length === 0) {
		process.stderr.write(
			`pancode fleet view: collective '${options.collectiveId}' not found in ledger '${options.ledgerId}'\n`,
		);
		return 2;
	}
	if (options.json) {
		process.stdout.write(`${JSON.stringify(initial, null, 2)}\n`);
		return 0;
	}
	if (!options.follow || process.stdout.isTTY !== true || process.stdin.isTTY !== true) {
		if (options.follow) {
			process.stderr.write("pancode fleet view: --follow needs an interactive terminal; printing a snapshot\n");
		}
		process.stdout.write(
			`${renderCollectivesView(initial, {
				...(options.collectiveId !== undefined ? { collectiveId: options.collectiveId } : {}),
				width: options.width,
			}).join("\n")}\n`,
		);
		return 0;
	}
	return followCollectivesView(service, scope, options);
}

/**
 * Alternate-screen follow loop reading whole framed lines directly from disk via `createCollectivesViewFollower`
 * (no hub needed; auto-resyncs on epoch changes).
 */
async function followCollectivesView(
	service: ReturnType<typeof createCollectivesViewService>,
	scope: CollectivesViewScope,
	{ collectiveId, owner }: RunCollectiveViewOptions,
): Promise<number> {
	const recent: LedgerViewEntry[] = [];
	const follower = createCollectivesViewFollower(service, scope, {
		onUpdate: (update) => {
			if (update.kind === "deltas") {
				recent.push(...update.entries);
				if (recent.length > 12) recent.splice(0, recent.length - 12);
			}
		},
	});

	const allOwnedSettled = (snap: CollectivesSnapshot): boolean => {
		const target = filterSnapshot(snap, collectiveId).collectives.filter((c) => c.inheritedFrom === undefined);
		return target.length > 0 && target.every((c) => isCollectiveSettled(c));
	};

	return followBoard({
		owner,
		pull: () => follower.pull(),
		stop: () => follower.stop(),
		render(width: number): string[] {
			const snap = follower.snapshot();
			const lines = renderCollectivesView(snap, {
				...(collectiveId !== undefined ? { collectiveId } : {}),
				width,
				recentEntries: recent,
			});
			lines.push("");
			const settled = allOwnedSettled(snap);
			lines.push(
				settled
					? `collectives settled (epoch ${snap.cursor.epoch} seq ${snap.cursor.seq}). q to quit`
					: `following${GLYPH.ellipsis} (epoch ${snap.cursor.epoch} seq ${snap.cursor.seq}) q to quit`,
			);
			return lines;
		},
	});
}

export async function followBoard(view: {
	owner: ViewOwner | undefined;
	title?: string;
	closeOnLeft?: boolean;
	render(width: number): string[];
	pull(): boolean;
	stop?(): void;
}): Promise<number> {
	const { isKeyRelease, isKeyRepeat, matchesKey, PassiveProcessTerminal, TuiAltScreen } = await import(
		"../engine/tui-primitives.js"
	);
	const terminal = new PassiveProcessTerminal();
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		copySelection: (text) =>
			import("../engine/clipboard.js")
				.then(({ copyToSystemClipboard }) => copyToSystemClipboard(text, (sequence) => terminal.write(sequence)))
				.catch(() => "Copy failed: clipboard module did not load"),
	});
	tui.addChild({ render: view.render, invalidate() {} });

	return await new Promise<number>((resolve) => {
		let finished = false;
		const timer = setInterval(() => {
			if (view.pull()) tui.requestRender();
		}, FOLLOW_POLL_MS);
		const finish = (): void => {
			if (finished) return;
			finished = true;
			clearInterval(timer);
			stopOwner();
			removeInput();
			view.stop?.();
			tui.stop();
			resolve(0);
		};
		const removeInput = tui.addInputListener((data: string) => {
			if (
				data === "q" ||
				data === QUIT_CTRL_C ||
				data === QUIT_ESCAPE ||
				(view.closeOnLeft === true && !isKeyRelease(data) && !isKeyRepeat(data) && matchesKey(data, "left"))
			) {
				finish();
				return { consume: true };
			}
			return undefined;
		});
		const stopOwner = followViewOwner(view.owner, finish);
		tui.start();
		if (view.title) terminal.write(`\u001B]0;${sanitizeBounded(view.title, 44)}\u0007`);
		tui.requestRender();
	});
}
