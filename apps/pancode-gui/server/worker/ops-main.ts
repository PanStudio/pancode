// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { workerData } from "node:worker_threads";
import { restrictNetwork } from "../network-policy.js";
import { closeHosts, mutateHost } from "../pancode/adapters/hosts.js";
import { hubActionsAdapter } from "../pancode/adapters/hub-actions.js";
import { programDownloader, programsAdapter } from "../pancode/adapters/programs.js";
import { runtimeInfo } from "../pancode/adapters/runtime.js";
import { recoverSession } from "../pancode/adapters/sessions.js";
import { markPancodeAgentProcess } from "../pancode/http-shims.js";
import { AppProblem } from "../services/problem.js";
import type { WorkerSettings } from "./protocol.js";
import { serveWorker } from "./serve.js";

const settings = workerData as WorkerSettings;
declare const __PANCODE_GUI_BUNDLED__: boolean;
// This thread starts with the value the web app inherited, so the trust rule tells his click from an agent's; what it
// spawns still carries the marker.
markPancodeAgentProcess();
const download = restrictNetwork();
const fixture =
	(typeof __PANCODE_GUI_BUNDLED__ === "undefined" || !__PANCODE_GUI_BUNDLED__) && settings.fixture
		? await import("../../tests/fixtures/programs.js")
		: undefined;
const adapter = programsAdapter(fixture?.fixtureOptions(settings) ?? { fetcher: programDownloader(download) });
const hub = hubActionsAdapter();
serveWorker(async (call, progress) => {
	if (call.method === "hosts.mutate") return mutateHost(call.params.cwd, call.params.mutation);
	if (call.method === "runtime.info" && process.env.NODE_ENV === "test") return runtimeInfo(import.meta.url);
	if (call.method === "sessions.recover")
		return recoverSession(call.params.cwd, call.params.sessionId, call.params.pid, call.params.birth);
	if (call.method === "programs.install") return adapter.install(call.params.id, call.params.force, progress);
	if (call.method === "programs.remove") return adapter.remove(call.params.id);
	if (call.method === "hub.plan") return hub.plan(call.params.cwd, call.params.request);
	if (call.method === "hub.apply") return hub.apply(call.params.cwd, call.params.planId);
	if (call.method === "hub.release") return hub.release(call.params.cwd, call.params.planId);
	if (call.method === "interop.decide") {
		const { decideInterop } = await import("../pancode/adapters/system.js");
		return decideInterop(call.params.cwd, call.params.kind, call.params.decision, settings.fixture);
	}
	if (call.method === "routing.write") {
		const { writeRouting } = await import("../pancode/adapters/routing.js");
		return writeRouting(call.params.cwd ?? null, call.params.request);
	}
	if (call.method === "settings.write") {
		const { writeSettingControl } = await import("../pancode/adapters/settings-controls.js");
		const written = writeSettingControl(call.params.cwd ?? null, call.params.write);
		const only =
			call.params.write.path === "interface.openAtLogin"
				? ("openAtLogin" as const)
				: call.params.write.path === "interface.windowStartState"
					? ("windowStartState" as const)
					: null;
		if (only !== null) {
			let notice: string | null = null;
			try {
				notice = await (await import("../launcher/login-entry.js")).syncWindowSettings({ only });
			} catch (error) {
				notice = `PanCode could not update window settings: ${error instanceof Error ? error.message : String(error)}`;
			}
			if (notice !== null) return { ...written, notice };
		}
		return written;
	}
	if (call.method.startsWith("reports.")) {
		const { reportDialog } = await import("../pancode/adapters/report.js");
		if (call.method === "reports.plan") return reportDialog.plan(call.params.cwd, call.params.input);
		if (call.method === "reports.update")
			return reportDialog.update(call.params.cwd, call.params.draftId, call.params.edits);
		if (call.method === "reports.send")
			return reportDialog.send(call.params.cwd, call.params.draftId, call.params.choices);
		if (call.method === "reports.status") return reportDialog.status(call.params.cwd);
		if (call.method === "reports.bundle")
			return reportDialog.bundle(call.params.cwd, call.params.draftId, call.params.request);
		if (call.method === "reports.offer") return reportDialog.offer(call.params.cwd, call.params.sessionId);
	}
	throw new AppProblem("unsupported", "Method is not available in the ops worker.");
}, closeHosts);
