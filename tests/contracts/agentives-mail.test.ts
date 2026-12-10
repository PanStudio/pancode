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
import type { Envelope } from "../../src/lib/mailbox/envelope.js";
import { openMailbox, postEnvelope, sweepMailboxes } from "../../src/lib/mailbox/store.js";

const tempRoots: string[] = [];
const openHosts: MailHost[] = [];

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
): Promise<MailHost> {
	const host = await openMailHost({
		sessionId,
		fresh,
		deliver,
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
): Promise<MailHost> {
	const launch = await prepareSessionLaunch(creator.sessionId, first);
	process.env.PANCODE_MAIL_LAUNCH = launch.env.PANCODE_MAIL_LAUNCH;
	try {
		return await openTrackedHost(childId, roots, deliver, true);
	} finally {
		delete process.env.PANCODE_MAIL_LAUNCH;
	}
}

afterEach(async () => {
	delete process.env.PANCODE_MAIL_LAUNCH;
	while (openHosts.length > 0) {
		await openHosts.pop()?.close();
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
});
