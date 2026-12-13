// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { routes } from "../../contracts/runtime-routes.js";
import { type Client, emptyInput } from "../api/client.js";
import { THEME_COLORS } from "../design/navigation.js";
import { AppPreferencesPanel } from "../design/pwa.js";
import { RetryAlert } from "../design/run-inspection.js";
import { StatusMark } from "../design/status.js";
import { Keycaps } from "../interaction/Keycaps.js";
import { formatKeybinding, KEYBINDINGS } from "../interaction/keybindings.js";
import { useKeyboardSettings } from "../interaction/keyboard-context.js";
import { requestReport } from "../report/report-events.js";
import { problemReportRowView } from "../report/report-row-model.js";
import { useShell } from "../shell/shell-context.js";
import { settingsDestination } from "../shell/shell-model.js";
import { setThemeChoice, type ThemeChoice, useTheme } from "../shell/theme.js";
import { phoneSignInQr } from "./general-model.js";
import { useWorkspaceSelection } from "./workspace-selection.js";
import "./general.css";
import { metaQuery } from "../api/queries.js";

const THEME_CHOICES: readonly { id: ThemeChoice; label: string; hint: string }[] = [
	{ id: "dark", label: "Dark", hint: "Black ground" },
	{ id: "light", label: "Light", hint: "Warm paper" },
	{ id: "system", label: "System", hint: "Follow this device" },
];

const SHORTCUTS = [
	"newTask",
	"openWorkspace",
	"palette",
	"sidebar",
	"focusComposer",
	"sessionPanel",
	"cancelTurn",
	"modelPicker",
] as const;

export function GeneralPage({ client }: { client: Client }) {
	useKeyboardSettings();
	const shell = useShell();
	const selection = useWorkspaceSelection(client);
	const theme = useTheme();
	const queries = useQueryClient();
	const meta = useQuery(metaQuery(client));
	const devices = useQuery({
		meta: { errorSurface: "inline" },
		queryKey: ["auth-devices"],
		queryFn: ({ signal }) => client.call(routes.authDevices, emptyInput, undefined, signal),
		enabled: client.signedIn,
		retry: false,
	});
	const remembered = devices.data?.devices ?? [];
	const revokeDevice = useMutation({
		mutationFn: (id: string) =>
			client.call(routes.authRevokeDevice, { params: { id }, query: {}, body: {} }, crypto.randomUUID()),
		onSuccess: () => {
			void queries.invalidateQueries({ queryKey: ["auth-devices"] });
		},
	});
	const [phoneTicket, setPhoneTicket] = useState<string | null>(null);
	const mintPhoneTicket = useMutation({
		meta: { errorSurface: "inline" },
		mutationFn: () => client.call(routes.authLaunchTicket, { params: {}, query: {}, body: { network: true } }),
		onSuccess: (response) => {
			setPhoneTicket(response.ticket);
		},
		retry: false,
	});
	const tailnetOrigin = client.machine === null ? (meta.data?.tailnetOrigin ?? null) : null;
	const resetMintPhoneTicket = mintPhoneTicket.reset;
	useEffect(() => {
		if (tailnetOrigin !== null) return;
		setPhoneTicket(null);
		resetMintPhoneTicket();
	}, [tailnetOrigin, resetMintPhoneTicket]);
	const phoneQr = useMemo(
		() => (tailnetOrigin && phoneTicket ? phoneSignInQr(tailnetOrigin, phoneTicket) : null),
		[tailnetOrigin, phoneTicket],
	);
	// The selection reads "" until the project list loads; an empty id would request /workspaces//reports.
	const workspaceId = selection.id || shell?.activeWorkspaceId || null;
	const reports = useQuery({
		meta: { errorSurface: "inline" },
		queryKey: ["problem-reports", workspaceId],
		queryFn: ({ signal }) =>
			client.call(
				routes.problemReports,
				{ params: { id: workspaceId as string }, query: {}, body: {} },
				undefined,
				signal,
			),
		enabled: workspaceId !== null,
		retry: false,
	});
	return (
		<section className="general">
			<div className="panel-heading">
				<div>
					<h1>General</h1>
					<p className="settings-page__lede">Appearance, models and shortcuts for this browser.</p>
				</div>
			</div>

			<section className="general__block" aria-labelledby="general-appearance">
				<div className="general__label">
					<h2 id="general-appearance">Appearance</h2>
					<p>Dark is the default. System follows your device and changes with it.</p>
				</div>
				<div className="general__control">
					<div className="theme-choice" role="radiogroup" aria-labelledby="general-appearance">
						{THEME_CHOICES.map((choice) => (
							<label key={choice.id}>
								<input
									type="radio"
									name="theme"
									className="sr-only"
									checked={theme.choice === choice.id}
									onChange={() => setThemeChoice(choice.id)}
								/>
								<span
									className="theme-choice__swatch"
									aria-hidden="true"
									style={{
										background:
											choice.id === "system"
												? `linear-gradient(135deg, ${THEME_COLORS.light} 50%, ${THEME_COLORS.dark} 50%)`
												: THEME_COLORS[choice.id],
									}}
								>
									<span
										className="theme-choice__preview"
										style={{
											background: THEME_COLORS[choice.id === "system" ? theme.resolved : choice.id],
											color: THEME_COLORS[(choice.id === "system" ? theme.resolved : choice.id) === "dark" ? "light" : "dark"],
										}}
									>
										<i />
										<i />
										<i />
									</span>
								</span>
								<strong>{choice.label}</strong>
								<small>{choice.hint}</small>
							</label>
						))}
					</div>
					<p role="status" className="general__applied">
						{theme.resolved === "light" ? "Light appearance · warm paper" : "Dark appearance · black ground"}
						{theme.choice === "system" ? " · following this device" : " · selected for this browser"}
					</p>
				</div>
			</section>

			<section className="general__block" aria-labelledby="general-models">
				<div className="general__label">
					<h2 id="general-models">Models</h2>
					<p>Connections, credentials and which model answers by default.</p>
				</div>
				<div className="general__control">
					<Link className="general__link" to={settingsDestination("/settings/models", selection.id)}>
						Manage models and connections <span aria-hidden="true">→</span>
					</Link>
				</div>
			</section>

			<section className="general__block" aria-labelledby="general-keys">
				<div className="general__label">
					<h2 id="general-keys">Keyboard</h2>
					<p>The common shortcuts. The full reference lists every one, and the command palette runs most actions by name.</p>
				</div>
				<div className="general__control">
					<dl className="shortcut-list">
						{SHORTCUTS.map((id) => (
							<div key={id}>
								<dt>{KEYBINDINGS[id].action}</dt>
								<dd>
									<Keycaps chord={formatKeybinding(KEYBINDINGS[id])} />
								</dd>
							</div>
						))}
					</dl>
					<button type="button" onClick={() => shell?.openHelp()}>
						Open the full reference
					</button>
				</div>
			</section>

			<section className="general__block" aria-labelledby="general-support">
				<div className="general__label">
					<h2 id="general-support">Support & problem reports</h2>
					<p>Saved drafts and sent problem reports for the selected project.</p>
				</div>
				<div className="general__control">
					{workspaceId === null && selection.workspaces.isPending ? (
						<p role="status">Reading projects…</p>
					) : workspaceId === null ? (
						<p>Open a project first to view saved drafts or send a problem report.</p>
					) : (
						<>
							<div className="general__actions">
								<button type="button" onClick={() => requestReport({ workspaceId })}>
									Report a problem
								</button>
								<button type="button" disabled={reports.isFetching} onClick={() => void reports.refetch()}>
									{reports.isFetching ? "Refreshing…" : "Refresh reports"}
								</button>
							</div>
							{reports.isPending ? <p role="status">Reading problem reports…</p> : null}
							{reports.error ? (
								<RetryAlert retry={() => void reports.refetch()}>
									Problem reports unavailable: {reports.error.message}
								</RetryAlert>
							) : null}
							{reports.data && reports.data.rows.length === 0 ? (
								<p>No drafts or sent problem reports recorded for this project yet.</p>
							) : null}
							{reports.data && reports.data.rows.length > 0 ? (
								<ul className="general__reports" aria-label="Problem reports">
									{reports.data.rows.map((row) => {
										const view = problemReportRowView(row);
										return (
											<li key={row.id}>
												<StatusMark tone={view.tone} label={view.stateLabel} />
												<span className="general__report-title">
													{view.title}
													<small> · {row.kind}</small>
												</span>
												{row.state === "draft" ? (
													<button type="button" onClick={() => requestReport({ workspaceId, draftId: row.id })}>
														Review
													</button>
												) : null}
												{view.href ? (
													<a className="general__link" href={view.href} target="_blank" rel="noreferrer">
														Open report
													</a>
												) : null}
											</li>
										);
									})}
								</ul>
							) : null}
						</>
					)}
				</div>
			</section>

			{tailnetOrigin || devices.error || remembered.length > 0 ? (
				<section className="general__block" aria-labelledby="general-devices">
					<div className="general__label">
						<h2 id="general-devices">Signed-in devices</h2>
						<p>
							Browsers signed in through this computer's Tailscale address stay connected across restarts for up to 7 days of
							silence.
						</p>
					</div>
					<div className="general__control">
						{tailnetOrigin ? (
							<>
								<p>
									Tailscale address: <code>{tailnetOrigin}</code>
								</p>
								{phoneQr ? (
									<div className="general__phone-qr">
										<div className="general__qr-frame">
											<svg
												className="general__qr-svg"
												viewBox={`0 0 ${phoneQr.size} ${phoneQr.size}`}
												role="img"
												aria-label="Phone sign-in QR code"
											>
												<path d={phoneQr.d} />
											</svg>
										</div>
										<p className="general__qr-url">
											<code>{phoneQr.url}</code>
										</p>
										<p>Works once, within 10 minutes.</p>
										<div className="general__actions">
											<button
												type="button"
												disabled={!client.signedIn || mintPhoneTicket.isPending}
												onClick={() => mintPhoneTicket.mutate()}
											>
												{mintPhoneTicket.isPending ? "Creating code…" : "New code"}
											</button>
											<button
												type="button"
												disabled={mintPhoneTicket.isPending}
												onClick={() => {
													setPhoneTicket(null);
													mintPhoneTicket.reset();
												}}
											>
												Hide code
											</button>
										</div>
									</div>
								) : (
									<div className="general__actions">
										<button
											type="button"
											disabled={!client.signedIn || mintPhoneTicket.isPending}
											onClick={() => mintPhoneTicket.mutate()}
										>
											{mintPhoneTicket.isPending ? "Creating code…" : "Add a phone"}
										</button>
									</div>
								)}
								{mintPhoneTicket.error ? (
									<p role="alert">Could not create a phone sign-in code: {mintPhoneTicket.error.message}</p>
								) : null}
							</>
						) : null}
						{devices.isPending ? <p role="status">Reading signed-in devices…</p> : null}
						{devices.error ? (
							<RetryAlert retry={() => void devices.refetch()}>
								Signed-in devices unavailable: {devices.error.message}
							</RetryAlert>
						) : null}
						{devices.isSuccess && remembered.length === 0 ? (
							<p>No browsers are currently signed in at the Tailscale address.</p>
						) : null}
						{remembered.length > 0 ? (
							<ul className="general__reports" aria-label="Signed-in devices">
								{remembered.map((device) => (
									<li key={device.id}>
										<StatusMark tone={device.active ? "success" : "neutral"} label={device.active ? "Connected" : "Idle"} />
										<span className="general__report-title">
											{device.label}
											{device.current ? <small> · this browser</small> : null}
											<small> · last seen {new Date(device.lastSeen).toLocaleString()}</small>
										</span>
										<button
											type="button"
											aria-label={`Sign out ${device.label}`}
											disabled={revokeDevice.isPending}
											onClick={() => revokeDevice.mutate(device.id)}
										>
											Sign out
										</button>
									</li>
								))}
							</ul>
						) : null}
					</div>
				</section>
			) : null}

			<section className="general__block" aria-labelledby="general-app">
				<div className="general__label">
					<h2 id="general-app">About PanCode</h2>
					<p>Version, installation and this browser's connection.</p>
				</div>
				<div className="general__control">
					{meta.isPending && <p role="status">Reading PanCode details…</p>}
					{meta.error && <RetryAlert retry={() => void meta.refetch()}>PanCode details unavailable.</RetryAlert>}
					<AppPreferencesPanel
						desktopManaged={meta.data?.desktopManaged ?? false}
						enabled={meta.data?.pwa ?? false}
						version={meta.data?.pancode}
						platform={meta.data?.platform}
						revoke={client.credentials.revoke}
					/>
				</div>
			</section>
		</section>
	);
}
