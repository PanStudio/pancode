// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The next request’s route, with explicit conversation and saved scopes.

import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { AgentCapabilities } from "../../contracts/capabilities.js";
import type { Client } from "../api/client.js";
import { Icon } from "../design/icons.js";
import { TONE_GLYPHS } from "../design/status.js";
import { useDetailsDismiss } from "../interaction/use-details-dismiss.js";
import { useMenuShortcut } from "../interaction/use-shortcut.js";
import type { RouteFacts } from "./route.js";

const RouteForm = lazy(() => import("./RouteForm.js").then((view) => ({ default: view.RouteForm })));

/** Openers keyed by session, so the Session column's Model section can open this composer's picker. */
const openers = new Map<string, () => boolean>();

/** Opens the route picker in a session's composer. False when that composer shows no picker. */
export function openRoutePicker(sessionId: string): boolean {
	return openers.get(sessionId)?.() ?? false;
}

/** Each choice the picker opens on carries its own caret, so the model name reads as choosable too. */
function RouteCaret() {
	return (
		<span className="route-chip__caret">
			<Icon name="chevronDown" />
		</span>
	);
}

/** The chip's face: the reported route with the connection's health as its glyph. */
function RouteFace({ route, choosable }: { route: RouteFacts; choosable: boolean }) {
	return (
		<>
			<span className="route-chip__glyph" aria-hidden="true">
				{TONE_GLYPHS[route.tone]}
			</span>
			<span className="route-chip__text">{route.model ?? route.text}</span>
			{choosable ? <RouteCaret /> : null}
			{/* A bare level beside a model name reads as nothing in particular, so the level carries its noun. */}
			{route.thinking ? (
				<span className="route-chip__thinking" aria-hidden="true">
					<span>
						<span className="route-chip__thinking-label">Thinking </span>
						{route.thinking}
					</span>
					{choosable ? <RouteCaret /> : null}
				</span>
			) : null}
			<span className="sr-only">{route.spoken}</span>
		</>
	);
}

export function RoutePicker({
	client,
	sessionId,
	route,
	running,
	capabilities,
	chord,
}: {
	client: Client;
	sessionId: string;
	route: RouteFacts;
	running: boolean;
	capabilities: AgentCapabilities | undefined;
	/** Alt+M opens the picker; false while the task is not open. */
	chord: boolean;
}) {
	const panel = useRef<HTMLDetailsElement>(null);
	const [open, setOpen] = useState(false);
	useDetailsDismiss(panel);
	useMenuShortcut("modelPicker", panel, open, setOpen, { enabled: chord && !!route.config?.options.length });
	useEffect(() => {
		const reveal = () => {
			const details = panel.current;
			if (!details) return false;
			details.open = true;
			details.querySelector("summary")?.focus();
			return true;
		};
		openers.set(sessionId, reveal);
		return () => {
			if (openers.get(sessionId) === reveal) openers.delete(sessionId);
		};
	}, [sessionId]);
	if (!route.config?.options.length)
		return (
			<span className="route-chip" data-tone={route.tone} title={route.title}>
				<RouteFace route={route} choosable={false} />
			</span>
		);
	const close = () => {
		if (!panel.current) return;
		panel.current.open = false;
		panel.current.querySelector("summary")?.focus();
	};
	return (
		<details className="route-picker" ref={panel} onToggle={(event) => setOpen(event.currentTarget.open)}>
			<summary className="route-chip" data-tone={route.tone} title={route.title}>
				<span className="sr-only">Model for the next request: </span>
				<RouteFace route={route} choosable />
			</summary>
			{open ? (
				<Suspense
					fallback={
						<div className="route-picker__panel">
							<p>Reading this conversation’s model controls…</p>
						</div>
					}
				>
					<RouteForm
						client={client}
						sessionId={sessionId}
						running={running}
						config={route.config}
						probe={capabilities?.connections?.probe === true}
						list={capabilities?.connections?.list === true}
						canReadSettings={capabilities?.settings?.get_safe === true}
						canSaveDefault={capabilities?.settings?.patch_safe === true}
						onDone={close}
					/>
				</Suspense>
			) : null}
		</details>
	);
}
