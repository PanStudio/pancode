// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { stdout as output } from "node:process";
import type { createInterface } from "node:readline/promises";
import chalk from "chalk";

import { readSettings } from "../core/config.js";
import {
	acceptInteropAgents,
	declineInteropAgents,
	detectInteropAgents,
	type InteropAgentId,
	type InteropProposal,
	interopProposals,
	interopUnofferedReasons,
	renderProposalEntry,
} from "../domains/interop/index.js";
import { printOk } from "./argv.js";
import { askYesNo } from "./ask.js";
import { railPrefix } from "./configure-connection.js";
import { createInstallPresenter, type InstallPresenter, shortenPath } from "./install-presenter.js";
import { canSelect, promptMultiSelect } from "./select.js";

const PEER_TRUST_NOTE =
	"A peer gets only the task text you give it, none of PanCode's project context. PanCode answers its permission requests under your policy, but cannot see every tool the peer runs on its own.";

function describe(proposal: InteropProposal): string {
	return [
		"",
		`${proposal.label} is installed and not configured as a delegation agent.`,
		"",
		renderProposalEntry(proposal),
		"",
		PEER_TRUST_NOTE,
		...(proposal.needsNetworkInstall
			? ["The pinned ACP adapter is not verified locally; npx may fetch it the first time you delegate."]
			: []),
		"",
	].join("\n");
}

function proposalHint(proposal: InteropProposal): string {
	const command = [proposal.entry.command, ...(proposal.entry.args ?? [])].join(" ");
	const where = proposal.binary === undefined ? "" : ` at ${shortenPath(proposal.binary)}`;
	return `${proposal.version === undefined ? "version unknown" : `v${proposal.version}`}${where}; runs ${command}`;
}

interface InteropReviewIo {
	rl: Pick<ReturnType<typeof createInterface>, "question"> | null;
	streams?: { in: NodeJS.ReadableStream; out: NodeJS.WritableStream };
	presenter?: InstallPresenter;
	rail?: string;
}

export async function runInteropReview(io: InteropReviewIo): Promise<number> {
	const report = await detectInteropAgents({ cwd: process.cwd() });
	const settings = readSettings();
	const proposals = interopProposals(report, settings);
	const unoffered = interopUnofferedReasons(report, settings);
	if (proposals.length === 0) {
		if (unoffered.length > 0) for (const reason of unoffered) output.write(`${reason}\n`);
		else output.write("No new coding agents to connect.\n");
		return 0;
	}
	const streams = io.streams;
	const interactive =
		streams !== undefined && canSelect(streams.in as NodeJS.ReadStream, streams.out as NodeJS.WriteStream);
	if (!interactive && io.rl === null) {
		for (const proposal of proposals) output.write(describe(proposal));
		output.write("\nRun `pancode configure --interop` on a terminal to connect any of these.\n");
		return 0;
	}

	const accepted: InteropAgentId[] = [];
	const declined: InteropAgentId[] = [];
	if (interactive && streams) {
		const presenter = io.presenter ?? createInstallPresenter({ stream: streams.out });
		for (const reason of unoffered) presenter.note(reason);
		presenter.note(
			`PanCode found ${proposals.length === 1 ? "one coding agent" : `${proposals.length} coding agents`} it can delegate to. ${PEER_TRUST_NOTE}${proposals.some((p) => p.needsNetworkInstall) ? " Adapters that run through npx are fetched the first time you delegate." : ""}`,
		);
		const result = await promptMultiSelect<InteropAgentId>({
			heading: ["", chalk.bold("Delegate to any of these?")],
			choices: proposals.map((p) => ({ value: p.kind, label: p.label, hint: proposalHint(p) })),
			railPrefix: io.rail ?? railPrefix(presenter.isPlain()),
			backLabel: "back",
			confirmLabel: "confirm",
			clearOnExit: true,
			input: streams.in as NodeJS.ReadStream,
			output: streams.out as NodeJS.WriteStream,
		});
		if (result.kind !== "selected") return 0;
		for (const p of proposals) (result.values.includes(p.kind) ? accepted : declined).push(p.kind);
	} else if (io.rl !== null) {
		for (const p of proposals) {
			output.write(describe(p));
			const yes = await askYesNo(io.rl, `Add ${p.label} as delegation agent \`${p.entry.id}\`?`, false);
			(yes ? accepted : declined).push(p.kind);
		}
	}

	if (accepted.length > 0) {
		const result = acceptInteropAgents(accepted, report);
		for (const diagnostic of result.diagnostics) {
			if (io.presenter) io.presenter.warn(diagnostic);
			else output.write(`note: ${diagnostic}\n`);
		}
		if (!io.presenter) for (const id of result.wired) printOk(`delegation agent ${id} added; use \`/run ${id} <task>\``);
	}
	if (declined.length > 0) {
		declineInteropAgents(declined, report);
		const line = `Declined ${declined.join(", ")}. PanCode remembers this choice for the current executable and adapter.`;
		if (io.presenter) io.presenter.note(line);
		else output.write(`${line}\n`);
	}
	return 0;
}
