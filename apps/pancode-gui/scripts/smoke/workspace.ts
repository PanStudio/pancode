// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import assert from "node:assert/strict";
import { join } from "node:path";
import type { Locator, Route } from "playwright-core";
import type { SmokeRun } from "./run.js";

/** Opening a workspace, then the pages set against it: settings, the approval banner over its notice task, models and connections, usage, the hub, and system and interop. */
export async function workspaceSteps(run: SmokeRun) {
	const {
		check,
		context,
		dark,
		errors,
		findSetting,
		h,
		launch,
		leaveSettings,
		navigate,
		openDialog,
		origin,
		output,
		page,
		revealSidebar,
		runIndex,
		setting,
		step,
		width,
		zoom,
	} = run;
	await step("open a workspace", async () => {
		// A project opens from the rail's Open workspace dialog onto its own page, which lists its
		// tasks and offers New task. New task returns to the home composer for that project, and the
		// conversation begins with its first message.
		await leaveSettings();
		await revealSidebar();
		await page
			.locator(".wb-sidebar")
			.getByRole("button", { name: /^Open project/ })
			.click();
		await openDialog.getByLabel("Project folder", { exact: true }).fill(h.home.path);
		await openDialog.getByRole("button", { name: "Open", exact: true }).click();
		await page.waitForURL(/\/workspaces\/[^/]+\/sessions$/);
		await page.locator("main button.primary", { hasText: "New session" }).click();
		await page.waitForURL(`${origin}/`);
		await page.getByLabel("Message PanCode", { exact: true }).fill("Summarize this project.");
		await page.getByRole("button", { name: "Start session", exact: true }).click();
		await page.waitForURL(/\/sessions\/[^/]+$/);
		await page.getByLabel("Message PanCode", { exact: true }).waitFor();
		run.noticeSessionUrl = page.url();
		// The bar also holds the transcript detail picker, so the task's menu is found by its name.
		await page.locator('.conversation .wb-bar .wb-menu:has(> summary[aria-label="Session actions"]) summary').click();
		await page.getByRole("menuitem", { name: /^All sessions in / }).click();
		await page.waitForURL(/\/workspaces\/[^/]+\/sessions$/);
		await page.locator("main button.primary", { hasText: "New session" }).waitFor();
		await page
			.locator("main")
			.getByRole("heading", { name: /^Your work in / })
			.waitFor();
		await check("sessions");
		run.workspaceUrl = page.url();
	});
	await step("settings save beside a notice", async () => {
		// Unavailable saved history is explained inline beside the tasks, not as a toast. A folder that
		// does not exist raises the problem toast that stays up while the settings are written below.
		await revealSidebar();
		await page
			.locator(".wb-sidebar")
			.getByRole("button", { name: /^Open project/ })
			.click();
		await openDialog.getByLabel("Project folder", { exact: true }).fill(join(h.home.path, "does-not-exist"));
		await openDialog.getByRole("button", { name: "Open", exact: true }).click();
		const problemNotice = page.locator(".notice", { hasText: "Check the input" }).last();
		await problemNotice.waitFor();
		await page.keyboard.press("Escape");
		await openDialog.waitFor({ state: "detached" });
		await navigate("Advanced");
		// The write surface: a select saves through the engine, a project-set value refuses, a destructive
		// change needs its named confirmation. Advanced's search reaches every control by its path.
		await findSetting.fill("chat.thinkingLevel");
		const thinking = setting("chat.thinkingLevel");
		const level = (await thinking.getByRole("combobox").inputValue()) === "low" ? "high" : "low";
		await thinking.getByRole("combobox").selectOption(level);
		const saveThinking = thinking.getByRole("button", { name: "Save", exact: true });
		await saveThinking.scrollIntoViewIfNeeded();
		assert.equal(await problemNotice.isVisible(), true, "the notice is present while Save is used");
		const noticeBounds = await page.locator(".notice-region").boundingBox();
		const saveBounds = await saveThinking.boundingBox();
		assert.ok(noticeBounds && saveBounds);
		assert.ok(
			saveBounds.y + saveBounds.height <= noticeBounds.y ||
				noticeBounds.y + noticeBounds.height <= saveBounds.y ||
				saveBounds.x + saveBounds.width <= noticeBounds.x ||
				noticeBounds.x + noticeBounds.width <= saveBounds.x,
			`notifications must not cover Save at ${width}px: save ${JSON.stringify(saveBounds)}, notices ${JSON.stringify(noticeBounds)}`,
		);
		assert.equal(
			await saveThinking.evaluate((button) => {
				const rect = button.getBoundingClientRect();
				return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
			}),
			true,
			"Save receives pointer input while the notification is visible",
		);
		if (width === 390 || width === 400)
			await page.screenshot({ path: join(output, `notice-save-${width}.png`), fullPage: true });
		await saveThinking.click({ timeout: 1_000 });
		assert.equal(await problemNotice.isVisible(), true, "Save does not wait for notification dismissal");
		await thinking.getByRole("status").getByText("Used by the next relevant request").waitFor();
		await problemNotice.locator(".notice__heading button").first().click();
		await problemNotice.waitFor({ state: "detached" });
		await check("settings-saved");
	});
	await step("approval banner with notices", async () => {
		// A loaded approval can precede its tool-call history. Exercise the full banner beside a
		// growing draft and a full notice row, including the short viewport where the task must scroll.
		const noticeSessionId = new URL(run.noticeSessionUrl).pathname.split("/").at(-1);
		assert.ok(noticeSessionId);
		const noticePage = await context.newPage();
		noticePage.on("pageerror", (error) => errors.push(error.message));
		// The conversation defers its inspectors until their pane opens, so the stack is filled by the
		// reads the shell still makes beside it: the rail's health and saved-history reads.
		const refuse = (route: Route) =>
			route.fulfill({
				status: 503,
				json: {
					type: "urn:pancode:problem:unavailable",
					title: "Notice layout check",
					status: 503,
					code: "unavailable",
					// Notices fold by visible text, so each refused read names its path to stay its own notice.
					detail: `${new URL(route.request().url()).pathname}: ${"The request could not complete. ".repeat(8)}`,
					instance: new URL(route.request().url()).pathname,
				},
			});
		await noticePage.route("**/api/system", refuse);
		await noticePage.route("**/api/workspaces/*/sessions", (route) =>
			route.request().method() === "GET" ? refuse(route) : route.continue(),
		);
		await noticePage.route(`**/api/sessions/${noticeSessionId}{,/**}`, async (route) => {
			const path = new URL(route.request().url()).pathname;
			// Opening a task first asks whether this server holds it. That read is the task's own load,
			// not a read beside it, so it is answered for real: refusing it leaves the page with no task.
			if (path === `/api/sessions/${noticeSessionId}/presence`) await route.continue();
			else if (path === `/api/sessions/${noticeSessionId}`) {
				await route.fulfill({
					json: {
						...h.supervisor.get(noticeSessionId),
						permissions: [
							{
								id: "notice-approval",
								turnId: "notice-turn",
								toolCallId: "notice-call",
								title: "Run a command",
								kind: "execute",
								requestedAt: new Date().toISOString(),
								escalateAt: "2099-01-01T00:00:00Z",
								expiresAt: "2099-01-02T00:00:00Z",
								status: "pending",
								canStopTurn: false,
							},
						],
					},
				});
			} else await refuse(route);
		});
		try {
			await noticePage.goto(`${run.noticeSessionUrl}#${await launch()}`);
			const draft = noticePage.getByLabel("Message PanCode", { exact: true });
			await draft.fill("A draft line\n".repeat(12));
			await noticePage.locator(".approval-banner:not(.approval-banner--strip)").waitFor();
			await noticePage.getByRole("button", { name: "Dismiss all", exact: true }).waitFor();
			for (const height of zoom === 2 ? [await noticePage.evaluate(() => innerHeight)] : [900, 450]) {
				if (zoom !== 2) await noticePage.setViewportSize({ width, height });
				const receivesPointer = (control: Locator) =>
					control.evaluate((element) => {
						const rect = element.getBoundingClientRect();
						return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
					});
				for (const name of ["Deny", "Approve once"]) {
					const answer = noticePage.locator(".conversation__approval").getByRole("button", { name, exact: true });
					await answer.scrollIntoViewIfNeeded();
					assert.equal(await receivesPointer(answer), true, `${name} stays reachable with notices at ${width}×${height}`);
					await answer.click({ trial: true, timeout: 1_000 });
				}
				const transcript = noticePage.locator(".chat-transcript");
				await transcript.scrollIntoViewIfNeeded();
				const transcriptBounds = await transcript.boundingBox();
				assert.ok(transcriptBounds && transcriptBounds.height >= 64, "the transcript keeps a readable scrolling viewport");
				assert.equal(await receivesPointer(transcript), true, "the transcript stays reachable beside approval and draft");
				const submit = noticePage.locator(".composer__submit");
				await submit.scrollIntoViewIfNeeded();
				assert.equal(await receivesPointer(submit), true, "the composer controls stay reachable with notices");
				const noticeList = noticePage.locator(".notice-region__list");
				assert.equal(await noticeList.evaluate((list) => list.scrollHeight > list.clientHeight), true);
				await noticeList.evaluate((list) => {
					list.scrollTop = 100;
				});
				const dismiss = noticePage.locator(".notice__heading button").first();
				await dismiss.focus();
				assert.equal(await dismiss.evaluate((button) => button === document.activeElement), true);
				assert.equal(await receivesPointer(dismiss), true, "the focused individual Dismiss stays above the notice list");
				await dismiss.click({ trial: true, timeout: 1_000 });
				await check(`notice-approval-${height}`, noticePage);
				await noticePage.screenshot({ path: join(output, `notice-approval-${width}-${height}.png`) });
			}
		} finally {
			await noticePage.close();
		}
	});
	await step("settings controls", async () => {
		if (width === 1600 || width === 390)
			await page.screenshot({ path: join(output, `settings-controls-${width}.png`), fullPage: true });
		await findSetting.fill("fleet.concurrency");
		await setting("fleet.concurrency").getByText("Set by the project layer").waitFor();
		if (await setting("fleet.concurrency").getByRole("combobox").count())
			throw new Error("A project-set value still offers an editor.");
		await findSetting.fill("fleet.history.maxRuns");
		const history = setting("fleet.history.maxRuns");
		await history.getByRole("spinbutton").fill(String(900 - runIndex * 100));
		if (!(await history.getByRole("button", { name: "Save", exact: true }).isDisabled()))
			throw new Error("A destructive setting saved without its confirmation.");
		await history.getByRole("checkbox").check();
		await check("settings-confirm");
		if (width === 1600) await page.screenshot({ path: join(output, "settings-confirm.png"), fullPage: true });
		await history.getByRole("button", { name: "Save", exact: true }).click();
		await history.getByRole("status").waitFor();
		await findSetting.fill("no-such-setting-anywhere");
		await page.getByText("No settings match your search.", { exact: true }).waitFor();
		await dark(true);
		await findSetting.fill("retry");
		await check("settings-controls-dark");
		await dark(false);
		await page
			.locator("main")
			.getByRole("link", { name: /^Effective settings/ })
			.click();
		await page.getByLabel(/^Filter settings/).fill("routes.main");
		await page.getByText("fixture/fixture-local-model", { exact: true }).waitFor();
		await check("settings-inspection");
		if (width === 1600 || width === 390) await page.screenshot({ path: join(output, `settings-${width}.png`) });
		await dark(true);
		await check("settings-inspection-dark");
		await dark(false);
		await page.getByRole("link", { name: "Sources and timing", exact: true }).click();
		// Each source category is a disclosure; the hook is listed inside the closed Hooks one.
		await page
			.locator("main")
			.getByRole("heading", { name: "fixture-hook", exact: true, includeHidden: true })
			.waitFor({ state: "attached" });
		await page.locator("main").getByRole("heading", { name: "From source to behavior", exact: true }).waitFor();
		await check("config-graph");
		if (width === 1600 || width === 390)
			await page.screenshot({ path: join(output, `config-graph-${width}.png`), fullPage: true });
		await dark(true);
		await check("config-graph-dark");
		await dark(false);
	});
	await step("models and connections", async () => {
		// Adding a connection is the guided setup's job; it opens from Models and closes back there.
		await navigate("Models");
		await page
			.locator("main")
			.getByRole("link", { name: /^Add a connection/ })
			.click();
		await page.getByRole("heading", { name: "What do you have?", exact: true }).waitFor();
		await check("connections-onboarding");
		if (width === 1600 || width === 390)
			await page.screenshot({ path: join(output, `connections-onboarding-${width}.png`), fullPage: true });
		await page.getByRole("button", { name: "Close", exact: true }).click();
		await page.waitForURL((url) => url.pathname === "/settings/models");
		await page
			.locator("main")
			.getByRole("link", { name: /^Connections/ })
			.click();
		await page.getByRole("article", { name: "fixture", exact: true }).waitFor();
		await check("connections");
		await page
			.getByRole("article", { name: "fixture", exact: true })
			.getByRole("button", { name: "Use for chat & fleet", exact: true })
			.click();
		await page.locator("main").getByRole("heading", { name: "Use for chat & fleet · done", exact: true }).waitFor();
		await dark(true);
		await check("connections-dark");
		await dark(false);
		await page.getByRole("link", { name: "Fleet routes", exact: true }).click();
		// The routing inventory shows one of profiles, agent bindings and cached models at a time.
		await page
			.getByRole("navigation", { name: "Routing inventory", exact: true })
			.getByRole("button", { name: /^Agent routes ·/ })
			.click();
		await page
			.locator("main")
			.getByRole("heading", { name: /^Agent routes ·/ })
			.waitFor();
		await check("routing");
		if (width === 1600 || width === 390)
			await page.screenshot({ path: join(output, `routing-${width}.png`), fullPage: true });
		await dark(true);
		await check("routing-dark");
	});
	await step("usage", async () => {
		await page.goto(`${origin}/usage`);
		await page.locator("main").getByRole("heading", { name: "Inside the token record", exact: true }).waitFor();
		// The five bars compare fields with one another, which is the one thing a reader can get
		// wrong by looking; the caveat is part of the panel, not a footnote that can drift away.
		await page.getByText("they are not additive percentages", { exact: false }).waitFor();
		await check("usage-dark");
		await dark(false);
		await check("usage");
		// A repository figure explains to the window `usage report` folded, rebuilt ending now (#434 §11.4).
		const windowTokens = page
			.locator("main .usage-totals article", { hasText: "Recorded tokens" })
			.locator("details.explain");
		await windowTokens.locator("summary").click();
		const windowExplanation = windowTokens.locator(".explain__panel");
		await windowExplanation.locator("dt", { hasText: /^Coverage$/ }).waitFor();
		assert.equal(
			(await windowExplanation.locator("dd").first().innerText()).trim(),
			(await windowTokens.locator("summary").innerText()).trim(),
			"the window's explanation states the figure it explains",
		);
		await check("usage-explain");
		await page.keyboard.press("Escape");
		// Each recorded route has a dense row whose figures explain themselves; the grouping switches to connections.
		const usageModelRow = page
			.getByRole("region", { name: "Recorded usage by model", exact: true })
			.locator("tbody tr", { has: page.locator("th", { hasText: /fixture-model$/ }) });
		const modelTokens = usageModelRow.locator("td").nth(5).locator("details.explain");
		await modelTokens.locator("summary").click();
		await modelTokens.locator(".explain__panel dt", { hasText: /^Coverage$/ }).waitFor();
		await check("usage-model-row");
		await modelTokens.locator("summary").click();
		await page.locator("main").getByRole("button", { name: "Per connection", exact: true }).click();
		await page
			.getByRole("region", { name: "Recorded usage by connection", exact: true })
			.locator("tbody tr", { has: page.locator("th", { hasText: /fixture/ }) })
			.first()
			.waitFor();
		await check("usage-connection-rows");
		await page.locator("main").getByRole("button", { name: "Per model", exact: true }).click();
		if (width === 1600 || width === 390)
			await page.screenshot({ path: join(output, `usage-${width}.png`), fullPage: true });
	});
	await step("system and interop", async () => {
		await dark(true);
		await navigate("System");
		await page.locator("main summary", { hasText: "PanCode folders" }).waitFor();
		await check("system-dark");
		await page.locator("main").getByRole("link", { name: "External coding agents", exact: true }).click();
		await page.locator("main").getByRole("heading", { name: "Codex", exact: true }).waitFor();
		await check("interop-dark");
		await dark(false);
		await page.getByText("Would be offered", { exact: true }).waitFor();
		// Opening the page ran nothing. The probe is an explicit act, and the page survives it.
		await page.getByRole("button", { name: "Detect again and probe versions", exact: true }).click();
		await page.getByRole("button", { name: "Detect again and probe versions", exact: true }).waitFor();
		await check("interop");
		if (width === 1600 || width === 390)
			await page.screenshot({ path: join(output, `interop-${width}.png`), fullPage: true });
	});
}
