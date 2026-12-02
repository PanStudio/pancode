// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { createDockController } from "../../src/domains/panes/dock-controller.js";
import type { MuxClient, MuxPaneMoveRequest } from "../../src/domains/panes/socket-client.js";

describe("the workers dock gives PanCode its width back (bt-11)", () => {
	it("resizes the anchor's tab by nothing after the dock moves out and back in", async () => {
		const calls: string[] = [];
		const pane = (paneId: string, tabId: string) => ({ paneId, tabId, workspaceId: "w1" });
		const client = {
			async paneMove(request: MuxPaneMoveRequest) {
				calls.push(`move ${request.destination.type}`);
				const tabId = request.destination.type === "tab" ? request.destination.tabId : "t-parked";
				return { changed: true, reason: null, previousPaneId: request.paneId, pane: pane("p2", tabId) };
			},
			async paneLayout() {
				const rect = (x: number, width: number) => ({ x, y: 0, width, height: 40 });
				return {
					tabId: "t1",
					workspaceId: "w1",
					panes: [
						{ paneId: "p1", rect: rect(0, 160) },
						{ paneId: "p2", rect: rect(160, 80) },
					],
				};
			},
			async paneResize(request: { paneId: string; amount: number }) {
				calls.push(`resize ${request.paneId} by ${request.amount}`);
				return { changed: false };
			},
		} as unknown as MuxClient;
		const docks = createDockController({ client, anchorPaneId: "p1" });
		docks.adopt("workers", pane("p2", "t1"));
		strictEqual(await docks.hide("workers"), true);
		deepStrictEqual(calls, ["move new_tab", "resize p1 by 0"]);
		calls.length = 0;
		ok(await docks.show("workers"));
		deepStrictEqual(calls, ["move tab", "resize p1 by 0"]);
	});
});
