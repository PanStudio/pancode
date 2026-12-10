// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	launchedChild,
	type MailDelivery,
	type MailHost,
	openMailHost,
	prepareSessionLaunch,
} from "../../src/domains/agentives/index.js";
import { liveRecordPath, liveSessionsDir } from "../../src/lib/heartbeat/heartbeat.js";
import type { Envelope } from "../../src/lib/mailbox/envelope.js";
import { openMailbox, postEnvelope, sweepMailboxes } from "../../src/lib/mailbox/store.js";
import { createMailDelivery } from "../../src/session-control/mail-delivery.js";

const tempRoots: string[] = [];
const openHosts: MailHost[] = [];
const writtenBeats: string[] = [];

function writeHeartbeat(id: string, createdBy?: string): void {
	mkdirSync(liveSessionsDir(), { recursive: true });
	const now = new Date().toISOString();
	const file = liveRecordPath(id);
	writeFileSync(
		file,
		JSON.stringify({
			schema: 1,
			id,
			cwd: "/workspace/app",
			cwdHash: "h",
			host: hostname(),
			pid: process.pid,
			birth: null,
			startedAt: now,
			at: now,
			surface: "tui",
			version: "0",
			user: "u",
			name: id,
			...(createdBy !== undefined ? { createdBy } : {}),
		}),
	);
	writtenBeats.push(file);
}

function makeSandbox(): { root: string; mailbox: string; ledger: string } {
	const root = mkdtempSync(path.join(tmpdir(), "pc-mail-"));
	tempRoots.push(root);
	return { root, mailbox: path.join(root, "mailbox"), ledger: path.join(root, "agentives") };
}

async function openTrackedHost(
	sessionId: string,
	roots: { mailbox: string; ledger: string },
	deliver: (delivery: MailDelivery) => void,
	fresh = false,
	interruptTask?: (task: string, notice: string) => Promise<string>,
): Promise<MailHost> {
	const host = await openMailHost({
		sessionId,
		fresh,
		deliver,
		...(interruptTask !== undefined ? { interruptTask } : {}),
		wake: { pollMs: 50 },
		root: roots,
	});
	openHosts.push(host);
	return host;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("timed out waiting for mail condition");
		await new Promise((resolve) => setTimeout(resolve, 15));
	}
}

async function launchChild(
	creator: MailHost,
	childId: string,
	roots: { mailbox: string; ledger: string },
	deliver: (delivery: MailDelivery) => void,
	first?: Parameters<typeof prepareSessionLaunch>[1],
	interruptTask?: (task: string, notice: string) => Promise<string>,
): Promise<MailHost> {
	const launch = await prepareSessionLaunch(creator.sessionId, first);
	process.env.PANCODE_MAIL_LAUNCH = launch.env.PANCODE_MAIL_LAUNCH;
	try {
		return await openTrackedHost(childId, roots, deliver, true, interruptTask);
	} finally {
		delete process.env.PANCODE_MAIL_LAUNCH;
	}
}

afterEach(async () => {
	delete process.env.PANCODE_MAIL_LAUNCH;
	while (openHosts.length > 0) {
		await openHosts.pop()?.close();
	}
	while (writtenBeats.length > 0) {
		const file = writtenBeats.pop();
		if (file) rmSync(file, { force: true });
	}
	while (tempRoots.length > 0) {
		const dir = tempRoots.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("agentives cross-session mail", () => {
	it("claims each envelope id once across resends", () => {
		const { mailbox } = makeSandbox();
		const box = openMailbox("sess-claim", () => undefined, { nudge: false, watch: false, pollMs: 60_000 }, mailbox);
		try {
			const envelope: Envelope = {
				v: 1,
				id: randomUUID(),
				from: "session:sess-sender",
				to: "session:sess-claim",
				kind: "message",
				body: { text: "hello once" },
				createdAt: new Date().toISOString(),
			};
			assert.equal(postEnvelope(envelope, mailbox), null);
			const first = box.take();
			assert.equal(first.length, 1);
			assert.equal(first[0]?.id, envelope.id);
			// Re-posting the same id while claimed leaves one claimed record, not two.
			assert.equal(postEnvelope(envelope, mailbox), null);
			const resend = box.take();
			assert.equal(resend.length, 1);
			assert.equal(resend[0]?.id, envelope.id);
			box.release(envelope.id);
			assert.equal(box.take().length, 0);
		} finally {
			box.close(true);
		}
	});

	it("refuses posting to a dead owner and sweeps its leftover mailbox", () => {
		const { mailbox } = makeSandbox();
		const deadDir = path.join(mailbox, "sess-dead");
		mkdirSync(path.join(deadDir, "incoming"), { recursive: true });
		writeFileSync(
			path.join(deadDir, "owner.json"),
			JSON.stringify({
				v: 1,
				sessionId: "sess-dead",
				pid: 999_999_999,
				birth: null,
				host: hostname(),
				openedAt: new Date().toISOString(),
			}),
		);
		const envelope: Envelope = {
			v: 1,
			id: randomUUID(),
			from: "session:sess-live",
			to: "session:sess-dead",
			kind: "message",
			body: { text: "anyone home" },
			createdAt: new Date().toISOString(),
		};
		const problem = postEnvelope(envelope, mailbox);
		assert.match(problem ?? "", /exited/u);
		assert.equal(existsSync(path.join(deadDir, "incoming", `${envelope.id}.json`)), false);
		sweepMailboxes(mailbox);
		assert.equal(existsSync(deadDir), false);
	});

	it("admits only the ownership graph and preserves it across reopen", async () => {
		const roots = makeSandbox();
		const parentInbox: MailDelivery[] = [];
		const childInbox: MailDelivery[] = [];
		const foreignInbox: MailDelivery[] = [];

		const parent = await openTrackedHost("sess-parent", roots, (d) => parentInbox.push(d));
		const child = await launchChild(parent, "sess-child", roots, (d) => childInbox.push(d));
		const foreign = await openTrackedHost("sess-foreign", roots, (d) => foreignInbox.push(d));

		const refused = await foreign.send({ to: "session:sess-child", text: "impersonate" });
		assert.equal(refused.status, "refused");
		assert.equal(childInbox.length, 0);

		// A raw forged post directly into child's mailbox from foreign is refused at receiver admission.
		const forged: Envelope = {
			v: 1,
			id: randomUUID(),
			from: "session:sess-foreign",
			to: "session:sess-child",
			kind: "message",
			body: { text: "forged" },
			createdAt: new Date().toISOString(),
		};
		assert.equal(postEnvelope(forged, roots.mailbox), null);
		await new Promise((resolve) => setTimeout(resolve, 120));
		assert.equal(childInbox.length, 0);

		const sent = await parent.send({ to: "session:sess-child", text: "ping from creator" });
		assert.equal(sent.status, "accepted");
		await waitFor(() => childInbox.length === 1);
		assert.match(childInbox[0]?.text ?? "", /ping from creator/u);

		// Close and reopen child: ownership graph survives from its own agent ledger.
		await child.close();
		openHosts.splice(openHosts.indexOf(child), 1);
		const reopened = await openTrackedHost("sess-child", roots, (d) => childInbox.push(d));
		const reply = await reopened.reply({ inReplyTo: sent.id, text: "pong after reopen" });
		assert.equal(reply.status, "accepted");
		await waitFor(() => parentInbox.length === 1);
		assert.match(parentInbox[0]?.text ?? "", /pong after reopen/u);
	});

	it("enforces dependsOn locally, forwards settled deps across sessions, and fails on failed dep", async () => {
		const roots = makeSandbox();
		const parentInbox: MailDelivery[] = [];
		const childAInbox: MailDelivery[] = [];
		const childBInbox: MailDelivery[] = [];

		const parent = await openTrackedHost("sess-dep-p", roots, (d) => parentInbox.push(d));
		const childA = await launchChild(parent, "sess-dep-a", roots, (d) => childAInbox.push(d));
		await launchChild(parent, "sess-dep-b", roots, (d) => childBInbox.push(d));

		assert.equal(
			(await parent.assign({ to: "session:sess-dep-a", taskId: "a", title: "Step A", note: "do A" })).status,
			"accepted",
		);
		assert.equal(
			(
				await parent.assign({
					to: "session:sess-dep-a",
					taskId: "b-local",
					title: "Local after A",
					note: "do B locally",
					dependsOn: ["a"],
				})
			).status,
			"accepted",
		);
		assert.equal(
			(
				await parent.assign({
					to: "session:sess-dep-b",
					taskId: "b-remote",
					title: "Forwarded after A",
					note: "do B on child B",
					dependsOn: ["a"],
				})
			).status,
			"accepted",
		);

		await waitFor(() => childAInbox.some((d) => d.task?.endsWith("\na")));
		// Dependent tasks stay gated before A is done.
		assert.equal(
			childAInbox.some((d) => d.task?.endsWith("\nb-local")),
			false,
		);
		assert.equal(childBInbox.length, 0);

		const doneA = await childA.report({ taskId: "a", state: "done", note: "A finished" });
		assert.equal(doneA.reason, null);
		assert.equal(doneA.receipt?.status, "accepted");

		// Both the local dependent and the forwarded cross-session dependent open.
		await waitFor(() => childAInbox.some((d) => d.task?.endsWith("\nb-local")));
		await waitFor(() => childBInbox.some((d) => d.task?.endsWith("\nb-remote")));

		// Failed dependency fails its dependent without starting it.
		assert.equal(
			(await parent.assign({ to: "session:sess-dep-a", taskId: "x", title: "Will fail", note: "fail X" })).status,
			"accepted",
		);
		assert.equal(
			(
				await parent.assign({
					to: "session:sess-dep-b",
					taskId: "y",
					title: "Depends on X",
					note: "should never start",
					dependsOn: ["x"],
				})
			).status,
			"accepted",
		);
		await waitFor(() => childAInbox.some((d) => d.task?.endsWith("\nx")));
		await childA.report({ taskId: "x", state: "failed", note: "boom" });

		await waitFor(() => parent.tasks().assigned.find((t) => t.taskId === "y")?.state === "failed");
		assert.equal(
			childBInbox.some((d) => d.task?.endsWith("\ny")),
			false,
		);
	});

	it("fires deadline timeout receipts and filters notifications by notifyOn", async () => {
		const roots = makeSandbox();
		const parentInbox: MailDelivery[] = [];
		const childInbox: MailDelivery[] = [];

		const parent = await openTrackedHost("sess-dl-p", roots, (d) => parentInbox.push(d));
		const child = await launchChild(parent, "sess-dl-c", roots, (d) => childInbox.push(d));

		const deadlineAt = new Date(Date.now() + 80).toISOString();
		const assigned = await parent.assign({
			to: "session:sess-dl-c",
			taskId: "slow",
			title: "Timed task",
			note: "exceeds deadline",
			deadlineAt,
			notifyOn: ["timeout"],
		});
		assert.equal(assigned.status, "accepted");
		await waitFor(() => childInbox.some((d) => d.task?.endsWith("\nslow")));
		// Marking claimed must not emit a receipt because notifyOn omits "claimed".
		child.claimed(childInbox[0]?.task ?? "");
		await waitFor(() => parent.tasks().assigned.find((t) => t.taskId === "slow")?.state === "timeout");

		const receipts = parentInbox.filter((d) => d.text.includes("task: slow"));
		assert.equal(receipts.length, 1);
		assert.match(receipts[0]?.text ?? "", /state: timeout/u);
		assert.equal(
			parentInbox.some((d) => d.text.includes("state: claimed")),
			false,
		);
	});

	it("claims a staged launch once and only by a fresh session", async () => {
		const roots = makeSandbox();
		const parent = await openTrackedHost("sess-ln-p", roots, () => undefined);
		const launch = await prepareSessionLaunch(parent.sessionId, {
			kind: "message",
			body: { text: "first boot message" },
		});

		// A resumed session (fresh: false) ignores the token and does not consume the launch record.
		const resumedInbox: MailDelivery[] = [];
		process.env.PANCODE_MAIL_LAUNCH = launch.env.PANCODE_MAIL_LAUNCH;
		const resumed = await openTrackedHost("sess-ln-resumed", roots, (d) => resumedInbox.push(d), false);
		assert.equal(process.env.PANCODE_MAIL_LAUNCH, undefined);
		assert.equal(resumedInbox.length, 0);
		assert.equal((await resumed.send({ to: "creator", text: "nope" })).status, "refused");

		// The first fresh child claims the launch, gets the first mail, and can reach its creator.
		const childInbox: MailDelivery[] = [];
		const pendingChild = launchedChild(parent.sessionId, launch.token, 2000);
		process.env.PANCODE_MAIL_LAUNCH = launch.env.PANCODE_MAIL_LAUNCH;
		const child = await openTrackedHost("sess-ln-child", roots, (d) => childInbox.push(d), true);
		assert.equal(await pendingChild, "session:sess-ln-child");
		assert.equal(await launchedChild(parent.sessionId, launch.token, 50), "session:sess-ln-child");
		await waitFor(() => childInbox.length === 1);
		assert.match(childInbox[0]?.text ?? "", /first boot message/u);
		assert.equal((await child.send({ to: "creator", text: "claimed it" })).status, "accepted");

		// A second fresh session given the same token cannot claim it again.
		const secondInbox: MailDelivery[] = [];
		process.env.PANCODE_MAIL_LAUNCH = launch.env.PANCODE_MAIL_LAUNCH;
		const second = await openTrackedHost("sess-ln-second", roots, (d) => secondInbox.push(d), true);
		assert.equal(secondInbox.length, 0);
		assert.equal((await second.send({ to: "creator", text: "second claim" })).status, "refused");
	});

	it("enforces one-hop reach across a three-level tree, assigner-only receipts, operator mail, and orphan visibility", async () => {
		const roots = makeSandbox();
		const mainIn: MailDelivery[] = [];
		const childIn: MailDelivery[] = [];
		const grandIn: MailDelivery[] = [];
		const sibIn: MailDelivery[] = [];

		const main = await openTrackedHost("sess-rt-main", roots, (d) => mainIn.push(d));
		const child = await launchChild(main, "sess-rt-child", roots, (d) => childIn.push(d));
		const grand = await launchChild(child, "sess-rt-grand", roots, (d) => grandIn.push(d));
		const sibling = await launchChild(main, "sess-rt-sib", roots, (d) => sibIn.push(d));
		writeHeartbeat("sess-rt-main");
		writeHeartbeat("sess-rt-child", "session:sess-rt-main");
		writeHeartbeat("sess-rt-grand", "session:sess-rt-child");
		writeHeartbeat("sess-rt-sib", "session:sess-rt-main");

		// One hop only: main -> grandchild refused naming child; grandchild -> main refused; child cannot assign boss.
		const down = await main.send({ to: "session:sess-rt-grand", text: "skip child" });
		assert.equal(down.status, "refused");
		assert.match(down.reason, /instruct session:sess-rt-child, which owns session:sess-rt-grand/u);
		assert.equal((await main.assign({ to: "session:sess-rt-grand", title: "Direct", note: "nope" })).status, "refused");
		const up = await grand.send({ to: "session:sess-rt-main", text: "skip child" });
		assert.equal(up.status, "refused");
		assert.match(up.reason, /session:sess-rt-child/u);
		assert.equal((await child.assign({ to: "session:sess-rt-main", title: "Up", note: "nope" })).status, "refused");
		assert.equal((await grand.send({ to: "session:sess-rt-sib", text: "cross" })).status, "refused");
		assert.equal((await sibling.send({ to: "session:sess-rt-grand", text: "cross" })).status, "refused");
		// Forged multi-hop posts are refused by the receiver too.
		assert.equal(
			postEnvelope(
				{
					v: 1,
					id: randomUUID(),
					from: "session:sess-rt-main",
					to: "session:sess-rt-grand",
					kind: "message",
					body: { text: "forged down" },
					createdAt: new Date().toISOString(),
				},
				roots.mailbox,
			),
			null,
		);
		await new Promise((resolve) => setTimeout(resolve, 120));
		assert.equal(grandIn.length, 0);

		// Receipts go only to the assigner: reportTo naming main is refused.
		assert.equal(
			(
				await child.assign({
					to: "session:sess-rt-grand",
					taskId: "g-bad",
					title: "Wrong reportTo",
					note: "nope",
					reportTo: "session:sess-rt-main",
				})
			).status,
			"refused",
		);

		// Relay works one hop at a time: main instructs child, child assigns grandchild; claimed silent, done wakes child.
		assert.equal((await main.send({ to: "session:sess-rt-child", text: "tell grand" })).status, "accepted");
		await waitFor(() => childIn.some((d) => d.text.includes("tell grand")));
		const relay = await child.assign({
			to: "session:sess-rt-grand",
			taskId: "g1",
			title: "Relayed task",
			note: "do it",
		});
		assert.equal(relay.status, "accepted");
		await waitFor(() => grandIn.some((d) => d.task?.endsWith("\ng1") === true));
		grand.claimed("session:sess-rt-child\ng1");
		await waitFor(() => child.list().find((l) => l.address === "session:sess-rt-grand")?.task?.state === "claimed");
		assert.equal(
			childIn.some((d) => d.text.includes("state: claimed")),
			false,
		);
		assert.equal((await grand.report({ taskId: "g1", state: "done", note: "done" })).receipt?.status, "accepted");
		await waitFor(() => childIn.some((d) => d.text.includes("task: g1") && d.text.includes("state: done")));

		// Operator rail message reaches grandchild across hops.
		const opMsg = await main.operatorSend({ to: "session:sess-rt-grand", text: "operator ping" });
		assert.equal(opMsg.status, "accepted");
		await waitFor(() => grandIn.some((d) => d.text.includes("operator ping")));

		// Full tree is visible read-only; once child ends, grandchild surfaces as orphaned.
		assert.equal(main.list().find((l) => l.address === "session:sess-rt-grand")?.orphaned, undefined);
		await child.close();
		openHosts.splice(openHosts.indexOf(child), 1);
		rmSync(liveRecordPath("sess-rt-child"), { force: true });
		const orphan = main.list().find((l) => l.address === "session:sess-rt-grand");
		assert.equal(orphan?.orphaned, true);
		assert.equal(orphan?.createdBy, "session:sess-rt-child");
		assert.equal(orphan?.reachable, false);
	});

	it("interrupts a claimed task at its deadline and carries the cancel note in the timeout receipt", async () => {
		const roots = makeSandbox();
		const mainIn: MailDelivery[] = [];
		const childIn: MailDelivery[] = [];
		const interrupted: string[] = [];

		const main = await openTrackedHost("sess-di-main", roots, (d) => mainIn.push(d));
		const child = await launchChild(
			main,
			"sess-di-child",
			roots,
			(d) => childIn.push(d),
			undefined,
			async (task, notice) => {
				interrupted.push(`${task}|${notice}`);
				return "the assignee cancelled the turn working on it";
			},
		);

		const assigned = await main.assign({
			to: "session:sess-di-child",
			taskId: "slow",
			title: "Slow",
			note: "sleep",
			deadlineAt: new Date(Date.now() + 120).toISOString(),
		});
		assert.equal(assigned.status, "accepted");
		await waitFor(() => childIn.some((d) => d.task?.endsWith("\nslow") === true));
		child.claimed("session:sess-di-main\nslow");
		await waitFor(() => mainIn.some((d) => d.text.includes("task: slow") && d.text.includes("state: timeout")));
		assert.equal(interrupted.length, 1);
		assert.match(interrupted[0] ?? "", /reached its deadline/u);
		assert.match(mainIn.find((d) => d.text.includes("task: slow"))?.text ?? "", /cancelled the turn/u);
	});
	it("keeps a deadline-stopped turn's sibling task open and hands it back to the model", async () => {
		// `run`: both tasks are queued into an operator's run. `turn`: a machine turn carries the sibling.
		for (const scenario of ["run", "turn"] as const) {
			const mainIn: string[] = [];
			const receipts = (): string[] =>
				mainIn.flatMap((text) => {
					const match = /task: (\w+)\nstate: (\w+)/u.exec(text);
					return match === null ? [] : [`${match[1]}=${match[2]}`];
				});
			const main = await openMailHost({
				sessionId: `sess-sp-${scenario}-main`,
				fresh: false,
				deliver: (d) => mainIn.push(d.text),
				wake: { pollMs: 50 },
			});
			openHosts.push(main);
			const launch = await prepareSessionLaunch(main.sessionId);
			process.env.PANCODE_MAIL_LAUNCH = launch.env.PANCODE_MAIL_LAUNCH;

			let streaming = scenario === "run";
			let listener: ((event: unknown) => void) | null = null;
			let active: ((status: string) => void) | null = null;
			const turns: Array<{ text: string; finish(status: string): void }> = [];
			const endRun = (): void => {
				streaming = false;
				listener?.({
					type: "agent_end",
					messages: [{ role: "assistant", stopReason: "aborted", errorMessage: "cancelled" }],
				});
			};
			const api = {
				onEvent(cb: (event: unknown) => void) {
					listener = cb;
					return () => undefined;
				},
				queueEntries: () => [],
				removeQueuedEntry: () => null,
				cancel: () => (active ?? endRun)("cancelled"),
				machineTurnAvailable: () => !streaming,
				submitMachineTurn(request: { text: string; onStarting(): boolean }) {
					request.onStarting();
					streaming = true;
					return new Promise((resolve) => {
						const finish = (status: string): void => {
							active = null;
							if (streaming) endRun();
							resolve({ status, turnId: "t" });
						};
						active = finish;
						turns.push({ text: request.text, finish });
					});
				},
			};
			const child = `sess-sp-${scenario}-child`;
			const created = new Date().toISOString();
			let queued = 0;
			const dispose = createMailDelivery({
				sessionId: () => child,
				sessionCreatedAt: () => created,
				api: () => api as never,
				isStreaming: () => streaming,
				queueFollowUp: () => `q${queued++}`,
				steer: () => null,
				headless: false,
				emitNotice: () => undefined,
			});
			try {
				assert.equal(await launchedChild(main.sessionId, launch.token, 5000), `session:${child}`);
				const assign = async (taskId: string, deadlineAt?: string): Promise<void> => {
					const sent = await main.assign({
						to: `session:${child}`,
						taskId,
						title: taskId,
						note: "work",
						...(deadlineAt !== undefined ? { deadlineAt } : {}),
					});
					assert.equal(sent.status, "accepted");
				};
				await assign("tB");
				await waitFor(() => (scenario === "run" ? queued : turns.length) === 1);
				await assign("tC", new Date(Date.now() + 400).toISOString());
				const followUpIndex = scenario === "run" ? 0 : 1;
				await waitFor(() => receipts().includes("tC=timeout") && turns.length > followUpIndex);
				assert.deepEqual(receipts(), ["tC=timeout"]);
				const followUp = turns[followUpIndex];
				assert.match(followUp?.text ?? "", /Task tB is still open/u);
				followUp?.finish("succeeded");
				await waitFor(() => receipts().includes("tB=done"));
				assert.deepEqual(receipts(), ["tC=timeout", "tB=done"]);
			} finally {
				dispose();
			}
		}
	});
});
