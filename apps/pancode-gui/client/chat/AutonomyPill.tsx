// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { AgentCapabilities } from "../../contracts/capabilities.js";
import { routes } from "../../contracts/runtime-routes.js";
import type { SessionSnapshot } from "../../contracts/sessions.js";
import type { Client } from "../api/client.js";
import { Icon } from "../design/icons.js";
import { announce } from "../interaction/announcer.js";
import { useDetailsDismiss } from "../interaction/use-details-dismiss.js";
import { useMenuShortcut } from "../interaction/use-shortcut.js";
import { type AutonomyLevel, autonomyMenu, currentAutonomy, UNRECOGNIZED_MODE_NOTE } from "./autonomy-model.js";
import { fitAbove } from "./fit-above.js";
import { useSessionTelemetry } from "./session-telemetry.js";

const LEVELS: Readonly<Record<AutonomyLevel, { label: string; short: string; icon: "shield" | "bolt" }>> = {
	default: { label: "Default", short: "Default", icon: "shield" },
	yolo: { label: "YOLO", short: "YOLO", icon: "bolt" },
};

/**
 * How much PanCode may do without stopping for you in this session, which settings can save as the default
 * for new sessions. Each mode reads as the engine describes it. Running without approvals, here or as the
 * default, takes a second, explicit press; questions still reach you either way.
 */
export function AutonomyPill({
	client,
	sessionId,
	capabilities,
	locked,
	chord,
}: {
	client: Client;
	sessionId: string;
	capabilities: AgentCapabilities | undefined;
	/** A turn is running, so the level cannot change under it. */
	locked: boolean;
	/** Alt+Y opens the menu; false while the session is not open. */
	chord: boolean;
}) {
	const queries = useQueryClient();
	const pushed = useSessionTelemetry(client, sessionId)?.autonomy;
	const panel = useRef<HTMLDetailsElement>(null);
	const [open, setOpen] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const [confirmingDefault, setConfirmingDefault] = useState(false);
	useDetailsDismiss(panel);
	// A choice that removes the focused control hands focus to the summary, so Escape and Tab still work.
	const refocus = () => panel.current?.querySelector("summary")?.focus();
	const close = () => {
		if (panel.current) panel.current.open = false;
		refocus();
	};
	const supported = capabilities?.session?.autonomy === true;
	const canSaveDefault = capabilities?.settings?.get_safe === true && capabilities.settings.patch_safe === true;
	const current = useQuery({
		queryKey: ["session-autonomy", sessionId],
		queryFn: () => client.call(routes.sessionAutonomy, { params: { id: sessionId }, query: {}, body: {} }),
		enabled: supported,
		retry: false,
	});
	const set = useMutation({
		mutationFn: (level: AutonomyLevel) =>
			client.call(routes.setSessionAutonomy, { params: { id: sessionId }, query: {}, body: { level } }),
		onSuccess: () => {
			// Runtime notifications may already report a newer choice than this delayed acknowledgement.
			const reported = () => queries.getQueryData<SessionSnapshot>(["session", sessionId])?.telemetry?.autonomy;
			if (!reported()) {
				const queryKey = ["session-autonomy", sessionId];
				void queries.cancelQueries({ queryKey }).then(() => {
					if (!reported()) return queries.invalidateQueries({ queryKey });
				});
			}
			setConfirming(false);
			close();
		},
	});
	const settings = useQuery({
		queryKey: ["session-settings", sessionId],
		queryFn: () => client.call(routes.sessionSettings, { params: { id: sessionId }, query: {}, body: {} }),
		enabled: supported && canSaveDefault && open,
		retry: false,
	});
	const saveDefault = useMutation({
		meta: { errorSurface: "inline" },
		retry: false,
		mutationFn: (level: AutonomyLevel) =>
			client.call(routes.patchSessionSettings, {
				params: { id: sessionId },
				query: {},
				body: { "safety.autonomy": level },
			}),
		onSuccess: (saved) => {
			queries.setQueryData(["session-settings", sessionId], saved);
			void queries.invalidateQueries({ queryKey: ["settings-report"] });
			setConfirmingDefault(false);
			close();
			announce(`New sessions now start in ${LEVELS[saved.settings.safety.autonomy].label}.`);
		},
	});
	useMenuShortcut("autonomyMenu", panel, open, setOpen, { enabled: chord && supported && !!current.data });
	if (!supported || !current.data) return null;
	const autonomy = currentAutonomy(current.data, pushed);
	const level = autonomy.level;
	const menu = autonomyMenu(autonomy, canSaveDefault ? settings.data?.settings.safety.autonomy : undefined);
	const offered = menu.saveDefault;
	const selected = menu.rows.find((row) => row.current);
	const meta =
		menu.unrecognized !== undefined
			? {
					title: `Mode: ${menu.unrecognized}. ${UNRECOGNIZED_MODE_NOTE}`,
					short: `Mode: ${menu.unrecognized}`,
					icon: "shield" as const,
				}
			: {
					title: `${LEVELS[level].label}. ${selected?.description ?? ""}`,
					short: LEVELS[level].short,
					icon: LEVELS[level].icon,
				};
	const offerDefault = (next: AutonomyLevel) => {
		if (next === "yolo" && !confirmingDefault) setConfirmingDefault(true);
		else saveDefault.mutate(next);
	};
	const choose = (next: AutonomyLevel) => {
		if (menu.unrecognized !== undefined || next === level) return;
		if (next === "yolo" && !confirming) setConfirming(true);
		else set.mutate(next);
	};
	return (
		<details
			className="autonomy"
			data-level={menu.unrecognized !== undefined ? "unrecognized" : level}
			ref={panel}
			onToggle={(event) => {
				setOpen(event.currentTarget.open);
				if (event.currentTarget.open) fitAbove(event.currentTarget, ".autonomy__panel");
				else {
					setConfirming(false);
					setConfirmingDefault(false);
				}
			}}
		>
			<summary title={meta.title}>
				<Icon name={meta.icon} />
				<span>{meta.short}</span>
				<Icon name="chevronDown" />
			</summary>
			<fieldset className="autonomy__panel">
				<legend className="autonomy__title">Autonomy for this session</legend>
				{menu.rows.map((row) => (
					<button
						key={row.level}
						type="button"
						className="autonomy__option"
						aria-pressed={row.current}
						disabled={locked || set.isPending || row.disabled}
						onClick={() => choose(row.level)}
					>
						<Icon name={row.current ? "check" : LEVELS[row.level].icon} />
						<span>
							<strong>{LEVELS[row.level].label}</strong>
							{/* Engine text renders as plain text, never as markup. */}
							<small>{row.description}</small>
						</span>
					</button>
				))}
				{menu.unrecognized !== undefined ? <p className="autonomy__note">{UNRECOGNIZED_MODE_NOTE}</p> : null}
				{confirming && menu.unrecognized === undefined ? (
					<YoloConfirm
						question={menu.confirmation}
						action="Switch to YOLO"
						pending={set.isPending ? "Switching…" : undefined}
						disabled={set.isPending}
						onConfirm={() => set.mutate("yolo")}
						onKeep={() => {
							setConfirming(false);
							refocus();
						}}
					/>
				) : null}
				{offered !== undefined && !confirming && !confirmingDefault ? (
					<button
						type="button"
						className="autonomy__default"
						disabled={locked || saveDefault.isPending}
						onClick={() => offerDefault(offered)}
					>
						{saveDefault.isPending ? "Saving default…" : "Save as default"}
					</button>
				) : null}
				{confirmingDefault && offered === "yolo" ? (
					<YoloConfirm
						question={menu.defaultConfirmation}
						action="Save YOLO as default"
						pending={saveDefault.isPending ? "Saving default…" : undefined}
						disabled={locked || saveDefault.isPending}
						onConfirm={() => offerDefault("yolo")}
						onKeep={() => {
							setConfirmingDefault(false);
							refocus();
						}}
					/>
				) : null}
				{locked ? <p className="autonomy__note">You can change this when the current turn finishes.</p> : null}
				{set.error ? (
					<p className="autonomy__note" role="alert">
						{set.error.message}
					</p>
				) : null}
				{saveDefault.error ? (
					<p className="autonomy__note" role="alert">
						{saveDefault.error.message}
					</p>
				) : null}
			</fieldset>
		</details>
	);
}

/**
 * The second, explicit press that YOLO takes, whether it switches this session or saves the default. Focus
 * lands on the safe choice, since the press that opened it may have removed the focused control.
 */
function YoloConfirm({
	question,
	action,
	pending,
	disabled,
	onConfirm,
	onKeep,
}: {
	question: string;
	action: string;
	pending: string | undefined;
	disabled: boolean;
	onConfirm: () => void;
	onKeep: () => void;
}) {
	const keep = useRef<HTMLButtonElement>(null);
	useEffect(() => keep.current?.focus(), []);
	return (
		<div className="autonomy__confirm" role="alert">
			<p>{question}</p>
			<div>
				<button type="button" className="primary" disabled={disabled} onClick={onConfirm}>
					{pending ?? action}
				</button>
				<button type="button" ref={keep} onClick={onKeep}>
					Keep Default
				</button>
			</div>
		</div>
	);
}
