// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode arena` and `pancode climb`: they read their words with the grammar of `/arena` and `/climb`. Apart from
 * `contest.ts`, because a session loads that file and must not reach the host this one boots.
 */
import type { PancodeSettings } from "../core/config.js";
import { sandboxIsolation } from "../core/sandbox/availability.js";
import { type ContestSettings, readContests } from "../domains/agentives/index.js";
import type { PlayRequest } from "./contest.js";
import { answerContest, contestFacts, contestText, playContest } from "./contest.js";
import { helpRequested } from "./lib/help.js";
import { jsonDocument, writeCliFailure, writeJson } from "./lib/json-out.js";
import { installStopSignals } from "./stop-signals.js";

type ContestForm = ContestSettings["form"];

const split = (flag: string): string[] => [flag.slice(0, flag.indexOf("=")), flag.slice(flag.indexOf("=") + 1)];

/** What the shell reads: as `pancode run`, 124 for the deadline, 4 for a spend cap and 1 for a contest that failed. */
const EXIT = { finished: 0, deadline: 124, "cost-cap": 4, "noisy-measure": 1, failed: 1 } as const;

async function playInShell(request: PlayRequest): Promise<number> {
	const { form, json } = request;
	const say = (text: string): void => void process.stderr.write(`pancode ${form}: ${text}\n`);
	const [{ bootDispatchHost }, { createDispatchRunEventRegistry }] = await Promise.all([
		import("../entry/boot/dispatch-host.js"),
		import("../tools/dispatch-run-events.js"),
	]);
	let settings: PancodeSettings | undefined;
	const host = await bootDispatchHost({
		command: form,
		ensureState: true,
		promptsNoContextFiles: false,
		getSettings: () => settings,
		journalRunEvents: true,
		workerSteering: false,
	});
	// As `run --agent`: a settings file never hands a shell command yolo.
	settings = structuredClone(host.settings);
	settings.safety.autonomy = "default";
	const stop = new AbortController();
	const signals = installStopSignals(stop, () => say("stopping; this cleans up the round in progress"));
	let code = 1;
	try {
		const agents = host.loaded.getContract("agents");
		const refusal = await host.startWorkerHooks();
		if (host.dispatch === undefined || agents === undefined || refusal !== null)
			throw new Error(refusal ?? "dispatch is unavailable");
		const view = await playContest(request, {
			deps: {
				dispatch: host.dispatch,
				runEvents: createDispatchRunEventRegistry({ journal: null }),
				getAgentSpecs: () => agents.listSpecs(),
				getAutonomy: () => "default",
				getSandboxIsolation: () => sandboxIsolation(host.settings.safety.sandbox),
			},
			stop,
			words: `pancode ${form}`,
			on: (event) => say(`${event.type === "warning" ? "warning: " : ""}${event.text}`),
		});
		const reason = view.stop?.reason ?? "failed";
		code = reason === "canceled" ? signals.exitCode() : EXIT[reason];
		if (json) writeJson(process.stdout, jsonDocument({ ...contestFacts(view), exitCode: code }));
		else process.stdout.write(`${contestText(view, `pancode ${form}`)}\n`);
	} catch (error) {
		// Once a contest is open every end is in its record, so what throws is a refusal to start it.
		code = 2;
		const message = error instanceof Error ? error.message : String(error);
		writeCliFailure({ path: [form], slug: "admission_refused", message, json });
	} finally {
		signals.dispose();
		await host.stop({ exitCode: code });
	}
	return code;
}

export async function runContestCommand(form: ContestForm, argv: ReadonlyArray<string>): Promise<number> {
	if (helpRequested(argv)) {
		const { spec, leaves, notes } = await (form === "arena" ? import("./specs/arena.js") : import("./specs/climb.js"));
		const usage = [spec, ...leaves].map((each) => `pancode ${each.usage}`).join("\n       ");
		process.stdout.write(`usage: ${usage}\n\n${notes}`);
		return 0;
	}
	const { parseSlashArgv } = await import("../session-control/slash-commands.js");
	const end = argv.indexOf("--");
	// The session's grammar takes a flag's value as the next word; a shell also takes `--flag=value`.
	const words = argv.flatMap((arg, at) => ((end < 0 || at < end) && /^--[a-z-]+=/u.test(arg) ? split(arg) : [arg]));
	const command = parseSlashArgv(form, words);
	if (command.kind !== "contest") {
		const message = command.kind === "usage-error" ? (command.reason ?? "unknown words") : "unknown words";
		writeCliFailure({ path: [form], slug: "usage", message, json: argv.includes("--json") });
		return 2;
	}
	const { request } = command;
	if (request.act === "start" || request.act === "resume") return playInShell(request);
	try {
		const { text, document } = await answerContest(request, `pancode ${form}`);
		if (request.json) writeJson(process.stdout, jsonDocument(document));
		else process.stdout.write(`${text}\n`);
		return 0;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const missing = "id" in request && !readContests(form).some(({ id }) => id === request.id);
		writeCliFailure({ path: [form], slug: missing ? "not_found" : "admission_refused", message, json: request.json });
		return 1;
	}
}
