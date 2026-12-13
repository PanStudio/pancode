// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Outlet, useLocation, useNavigate, useSearchParams } from "react-router";
import type { AgentCapabilities } from "../contracts/capabilities.js";
import { API_VERSION } from "../contracts/runtime.js";
import { routes } from "../contracts/runtime-routes.js";
import type { SessionSummary } from "../contracts/sessions.js";
import { useTokenRejected } from "./api/auth-state.js";
import { BUNDLE_BUILD, BUNDLE_VERSION } from "./api/bundle-version.js";
import type { Client } from "./api/client.js";
import { type ConnectionState, subscribe } from "./api/events.js";
import { sessionQuery } from "./api/session-query.js";
import { lastTokenWasRefused } from "./api/token.js";
import { stores as draftStores } from "./chat/draft-registry.js";
import { Icon } from "./design/icons.js";
import { RouteFocus, SIDEBAR_ID, useSidebarCollapsed } from "./design/navigation.js";
import { dismissAll, LiveRegions, NoticeToasts, notify, useNotices } from "./design/notifications.js";
import { PwaBoot } from "./design/pwa.js";
import { Reconnect } from "./design/reconnect.js";
import { LEFT_SIDEBAR, RIGHT_SIDEBAR, Splitter } from "./design/Splitter.js";
import { useMediaQuery } from "./design/use-media-query.js";
import { appCommands, liveStopTarget, type PaletteTask } from "./interaction/commands.js";
import { focusComposerSoon } from "./interaction/focus-return.js";
import { useKeyboardSettingsBoot } from "./interaction/keyboard-context.js";
import { HelpFrame, PaletteFrame, preloadDialogs } from "./interaction/LazyDialogs.js";
import { readPref, writePref } from "./interaction/prefs.js";
import { useFocusTrap } from "./interaction/use-focus-trap.js";
import { isTopLayer, useLayersActive, useShortcut, useShortcutLayer } from "./interaction/use-shortcut.js";
import { useSetupStatus } from "./pages/connection-onboarding.js";
import { homeDraft } from "./pages/home-draft.js";
import { onReportRequest, type ReportRequest } from "./report/report-events.js";
import { offerNotice } from "./report/report-model.js";
import { ASIDE_DOCK_QUERY, toggleAside, useAsideExpanded } from "./shell/aside-state.js";
import { OpenWorkspaceDialog } from "./shell/OpenWorkspaceDialog.js";
import { SessionControlNotice, SessionControlsProvider, useSessionCommands } from "./shell/SessionControls.js";
import { SessionSidebar } from "./shell/SessionSidebar.js";
import { rememberedWorkspace, rememberWorkspace, useSessionActions, useSessionOverview } from "./shell/sessions.js";
import { type ShellApi, ShellContext } from "./shell/shell-context.js";
import {
	isChatPath,
	isHeld,
	isSettingsPath,
	sessionIdFromPath,
	taskRows,
	taskTitle,
	wizardModeFor,
	workspacesByRecency,
} from "./shell/shell-model.js";
import { canAutoReloadStale, staleBundle } from "./shell/stale-bundle-model.js";
import { useApplyTheme } from "./shell/theme.js";
import { WindowTitlebar } from "./shell/WindowTitlebar.js";
import { whatsNewSince } from "./shell/whats-new-model.js";
import { onWhatsNewRequest, whatsNewQuery } from "./shell/whats-new-query.js";
import { appWindow, launchedPath, openAppWindow, whenFocused } from "./shell/windows.js";
import type { WizardExit } from "./wizard/Wizard.js";
import type { WizardMode } from "./wizard/wizard-model.js";
import "./shell/shell.css";
import { metaQuery, sessionCommandsQuery, sessionHistoryQuery, workspacesQuery } from "./api/queries.js";

// The setup wizard, its films and its styles load only when it opens.
const Wizard = lazy(() => import("./wizard/Wizard.js"));
const ReportDialog = lazy(() =>
	import("./report/ReportDialog.js").then((module) => ({ default: module.ReportDialog })),
);
const WhatsNewDialog = lazy(() =>
	import("./shell/WhatsNewDialog.js").then((module) => ({ default: module.WhatsNewDialog })),
);

const PHONE = "(max-width: 760px)";
const WHATS_NEW_SEEN_PREF = "pancode.whatsNewSeen";

function useWhatsNew(
	client: Client,
	runningVersion: string | null,
	wizardOpen: boolean,
	opener: () => HTMLElement | null,
) {
	const [seen, setSeen] = useState<string | null>(() => readPref(WHATS_NEW_SEEN_PREF));
	const [manualOpen, setManualOpen] = useState(false);
	const [returnFocus, setReturnFocus] = useState<HTMLElement | null>(null);
	useEffect(() => {
		const onStorage = (event: StorageEvent) => {
			if (event.key !== WHATS_NEW_SEEN_PREF && event.key !== null) return;
			setSeen(event.key === null ? readPref(WHATS_NEW_SEEN_PREF) : event.newValue);
		};
		window.addEventListener("storage", onStorage);
		return () => window.removeEventListener("storage", onStorage);
	}, []);
	// Re-read storage before opening the automatic dialog so another tab's dismissal wins immediately (#54).
	const effectiveSeen = readPref(WHATS_NEW_SEEN_PREF) ?? seen;
	useEffect(() => {
		if (runningVersion === null || effectiveSeen !== null) return;
		// A browser with no stored version is not an upgrade; record the running version and stay quiet (#54).
		writePref(WHATS_NEW_SEEN_PREF, runningVersion);
		setSeen(runningVersion);
	}, [runningVersion, effectiveSeen]);
	useEffect(
		() =>
			onWhatsNewRequest((from) => {
				setReturnFocus(from ?? opener());
				setManualOpen(true);
			}),
		[opener],
	);
	const since = runningVersion !== null ? whatsNewSince(effectiveSeen, runningVersion) : null;
	const auto = useQuery({
		...whatsNewQuery(client, since ?? ""),
		enabled: runningVersion !== null && !wizardOpen && since !== null,
	});
	useEffect(() => {
		if (runningVersion === null || since === null || auto.data?.enabled !== false) return;
		// Advance the seen marker while `interface.whatsNew` is off so re-enabling on this version stays quiet (#54).
		writePref(WHATS_NEW_SEEN_PREF, runningVersion);
		setSeen(runningVersion);
	}, [runningVersion, since, auto.data?.enabled]);
	const manual = useQuery({
		...whatsNewQuery(client),
		enabled: manualOpen && runningVersion !== null,
	});
	const autoSections =
		!manualOpen &&
		runningVersion !== null &&
		!wizardOpen &&
		since !== null &&
		auto.data?.enabled === true &&
		auto.data.sections.length > 0
			? auto.data.sections
			: null;
	const closeManual = useCallback(() => setManualOpen(false), []);
	const closeAuto = useCallback(() => {
		if (runningVersion === null) return;
		writePref(WHATS_NEW_SEEN_PREF, runningVersion);
		setSeen(runningVersion);
	}, [runningVersion]);
	return { manualOpen, manual, autoSections, returnFocus, closeManual, closeAuto };
}

export function App({ client, local }: { client: Client; local: Client }) {
	return (
		<div className="app-layout">
			<SessionControlsProvider client={client}>
				<Workbench client={client} local={local} />
			</SessionControlsProvider>
			<NoticeToasts />
		</div>
	);
}

function Workbench({ client, local }: { client: Client; local: Client }) {
	useApplyTheme();
	const queries = useQueryClient();
	const { controls, requestClose } = useSessionCommands();
	const navigate = useNavigate();
	const location = useLocation();
	const phone = useMediaQuery(PHONE);
	const docked = useMediaQuery(ASIDE_DOCK_QUERY);
	const asideExpanded = useAsideExpanded();
	const [asideSlot, setAsideSlot] = useState<HTMLElement | null>(null);
	const [connection, setConnection] = useState<ConnectionState>(client.signedIn ? "Connecting…" : "Not connected");
	const [paletteOpen, setPaletteOpen] = useState(false);
	const [helpOpen, setHelpOpen] = useState(false);
	// The control each dialog returns focus to on Esc. Recorded at open, since a click that does not
	// focus its button (Safari) or a command run from the palette leaves `document.activeElement` wrong.
	const [paletteFrom, setPaletteFrom] = useState<HTMLElement | null>(null);
	const [helpFrom, setHelpFrom] = useState<HTMLElement | null>(null);
	const paletteFromRef = useRef<HTMLElement | null>(null);
	useEffect(() => preloadDialogs(), []);
	const [reportRequest, setReportRequest] = useState<ReportRequest | null>(null);
	useEffect(() => {
		// Help offers "Report a problem": warm its chunk so the dialog's first frame is the dialog.
		if (helpOpen) void import("./report/ReportDialog.js");
	}, [helpOpen]);
	const [workspaceOpen, setWorkspaceOpen] = useState(false);
	const [drawerOpener, setDrawerOpener] = useState<HTMLElement | null>(null);
	const [sidebarCollapsed, toggleSidebar] = useSidebarCollapsed();
	const notices = useNotices();
	const [search] = useSearchParams();
	const [firstRun, setFirstRun] = useState(false);
	// The first-run wizard's "Explore without a model": every page but the chat ones opens without a connection.
	const [exploring, setExploring] = useState(false);
	const refused = useTokenRejected() || (!client.signedIn && lastTokenWasRefused());
	const authed = client.signedIn && !refused;
	const meta = useQuery({
		...metaQuery(client),
		staleTime: Number.POSITIVE_INFINITY,
		refetchOnWindowFocus: "always",
		enabled: client.signedIn,
	});
	// The launcher brought one window forward and named a page; only that window goes there.
	const launched = useRef<(path: string) => void>(() => {});
	// A launch names a page of this machine's app; a window showing a host stays where it is.
	launched.current = (path) =>
		whenFocused(() => {
			if (client.prefix === "" && path !== window.location.pathname) void navigate(path);
		});
	useEffect(() => {
		if (client.signedIn)
			return subscribe(
				client,
				queries,
				setConnection,
				(path) => launched.current(path),
				(notice) => notify({ tone: "warning", ...notice }),
			);
	}, [client, queries]);
	const setup = useSetupStatus(client, client.signedIn && !refused);
	const overview = useSessionOverview(client, client.signedIn && !refused);
	// A machine with no connection at all opens the wizard, full window. It stays until the wizard
	// itself finishes, because saving the connection makes the status "ready" before the last step;
	// exploring without a model only lifts it off the pages that need none.
	useEffect(() => {
		if (setup.data?.state === "unconfigured") setFirstRun(true);
	}, [setup.data?.state]);
	const wizardMode: WizardMode | null = wizardModeFor({
		pathname: location.pathname,
		repairing: !!search.get("connection"),
		firstRun,
		exploring,
	});
	const leaveWizard = useCallback(
		(to: WizardExit) => {
			if (to === "explore") {
				setExploring(true);
				if (isChatPath(location.pathname)) void navigate("/system", { replace: true });
				return;
			}
			setFirstRun(false);
			const from = (location.state as { from?: unknown } | null)?.from;
			void navigate(to === "home" ? "/" : typeof from === "string" ? from : "/settings/connections", { replace: true });
		},
		[navigate, location.state, location.pathname],
	);

	const sessionId = sessionIdFromPath(location.pathname);
	const mode = isSettingsPath(location.pathname) ? "settings" : "work";
	const pageAside = mode === "work" && location.pathname !== "/sessions";
	// `enabled: false` reads the cache the conversation already filled and re-renders when it
	// changes, without this component ever fetching a session of its own. The options are the
	// conversation's own: an observer's query function replaces the shared query's, so a different one
	// here would make the next refetch skip the session buffer and fold an out-of-order snapshot.
	const session = useQuery({
		...sessionQuery(client, sessionId ?? ""),
		select: (value) => ({
			workspaceId: value.workspaceId,
			title: taskTitle(value),
			state: value.state,
			runningTurnId: value.turns.at(-1)?.status === "running" ? (value.turns.at(-1)?.id ?? null) : null,
			failedTurnId: value.turns.at(-1)?.status === "failed" ? (value.turns.at(-1)?.id ?? null) : null,
		}),
		enabled: false,
	});
	const snapshot = sessionId === null ? undefined : session.data;
	const runningTurnId = snapshot?.runningTurnId ?? null;

	const workspaces = useQuery({
		...workspacesQuery(client),
		enabled: client.signedIn,
	});
	const routeWorkspace = /^\/workspaces\/([^/]+)/.exec(location.pathname)?.[1];
	const [remembered] = useState(rememberedWorkspace);
	const activeWorkspaceId = useMemo(() => {
		const known = new Set(workspaces.data?.map((workspace) => workspace.id));
		for (const candidate of [snapshot?.workspaceId, routeWorkspace, remembered])
			if (candidate && known.has(candidate)) return candidate;
		return workspacesByRecency(workspaces.data ?? [])[0]?.id ?? null;
	}, [snapshot?.workspaceId, routeWorkspace, remembered, workspaces.data]);
	useEffect(() => {
		if (snapshot?.workspaceId) rememberWorkspace(snapshot.workspaceId);
	}, [snapshot?.workspaceId]);
	const requestReport = useCallback(
		(request: ReportRequest) => {
			if (!(request.workspaceId ?? activeWorkspaceId)) {
				notify({ tone: "info", title: "Open a project first to report a problem." });
				return;
			}
			setReportRequest(request);
		},
		[activeWorkspaceId],
	);
	useEffect(() => onReportRequest(requestReport), [requestReport]);
	const openReport = useCallback(() => requestReport({}), [requestReport]);

	const sidebar = useRef<HTMLDivElement>(null);
	const drawer = phone && authed && wizardMode === null && drawerOpener !== null;
	const sidebarExpanded = phone ? drawer : !sidebarCollapsed;
	const drawerLayer = useShortcutLayer("dialog", drawer);
	const layered = useLayersActive(drawerLayer);
	const closeDrawer = useCallback(() => setDrawerOpener(null), []);
	useFocusTrap(sidebar, drawer, undefined, { returnTo: drawerOpener, owns: () => isTopLayer(drawerLayer) });
	useShortcut("escape", closeDrawer, { layer: drawerLayer, enabled: drawer });
	useEffect(() => {
		if (!drawer && drawerOpener) closeDrawer();
	}, [drawer, drawerOpener, closeDrawer]);
	const actions = useSessionActions(client, closeDrawer);
	const previousPath = useRef(location.pathname);
	useEffect(() => {
		if (previousPath.current !== location.pathname) {
			closeDrawer();
			setWorkspaceOpen(false);
		}
		previousPath.current = location.pathname;
	}, [location.pathname, closeDrawer]);

	const revealSidebar = useCallback(
		(from?: HTMLElement) => {
			if (!phone) return toggleSidebar();
			const active = from ?? document.activeElement;
			setDrawerOpener((current) => (current ? null : active instanceof HTMLElement ? active : document.body));
		},
		[phone, toggleSidebar],
	);
	const startTask = useCallback(() => {
		if (activeWorkspaceId) {
			actions.newTask(activeWorkspaceId);
			focusComposerSoon();
		} else setWorkspaceOpen(true);
	}, [activeWorkspaceId, actions.newTask]);
	const openWorkspace = useCallback(() => setWorkspaceOpen(true), []);
	const opener = useCallback((): HTMLElement | null => {
		const active = document.activeElement;
		if (!(active instanceof HTMLElement) || active === document.body) return null;
		// A command run from the palette opens its dialog as the palette closes: return where the palette would.
		return active.closest(".dialog--palette") ? paletteFromRef.current : active;
	}, []);
	const openPalette = useCallback(
		(from?: HTMLElement) => {
			const target = from ?? opener();
			paletteFromRef.current = target;
			setPaletteFrom(target);
			setPaletteOpen(true);
		},
		[opener],
	);
	const openHelp = useCallback(() => {
		setHelpFrom(opener());
		setHelpOpen(true);
	}, [opener]);
	const runningVersion = authed && meta.data?.apiVersion === API_VERSION ? meta.data.pancode : null;
	const whatsNew = useWhatsNew(client, runningVersion, wizardMode !== null, opener);
	const openWindow = useCallback(() => openAppWindow(sessionId ? `/sessions/${sessionId}` : "/"), [sessionId]);
	// Launching the installed app again focuses this window (`launch_handler` in the manifest) and
	// hands the launch here, so a launch that named a page still arrives at it.
	useEffect(() => {
		const queue = (window as { launchQueue?: { setConsumer(consumer: (launch: { targetURL?: string }) => void): void } })
			.launchQueue;
		queue?.setConsumer((launch) => {
			if (client.prefix !== "") return;
			const path = launchedPath(launch.targetURL, window.location.origin, window.location.pathname);
			if (path !== null) void navigate(path);
		});
	}, [navigate, client.prefix]);

	useKeyboardSettingsBoot(local);
	useShortcut("palette", () => openPalette());
	// A browser tab reserves the chord for a private window; only an app window may claim it.
	useShortcut("newWindow", openWindow, { enabled: appWindow() });
	useShortcut("help", openHelp);
	useShortcut("sidebar", () => revealSidebar(), drawer ? { layer: drawerLayer } : {});
	useShortcut("newTask", startTask);
	useShortcut("openWorkspace", openWorkspace);
	useShortcut("hub", () => void navigate("/hub"));

	// The rail only loads the projects that are expanded, so opening the palette lists what is cached,
	// then fills in the other projects' saved tasks once (fresh results are reused for 30 seconds).
	const [paletteTasks, setPaletteTasks] = useState<readonly PaletteTask[]>([]);
	useEffect(() => {
		if (!paletteOpen) return;
		const collect = () => {
			const sessions = overview.data?.sessions ?? [];
			return (workspaces.data ?? []).flatMap((workspace) =>
				taskRows(
					workspace.id,
					sessions,
					queries.getQueryData<SessionSummary[]>(["session-history", workspace.id]) ?? [],
				).map((row) => ({ id: row.id, title: row.title, project: workspace.name, open: row.open })),
			);
		};
		let current = true;
		setPaletteTasks(collect());
		void Promise.allSettled(
			(workspaces.data ?? []).map((workspace) => queries.prefetchQuery(sessionHistoryQuery(client, workspace.id))),
		).then(() => {
			if (current) setPaletteTasks(collect());
		});
		return () => {
			current = false;
		};
	}, [paletteOpen, workspaces.data, overview.data, queries, client]);
	// The open task's commands, read with the composer's own query and only while the palette is open.
	const taskCatalog = useQuery({
		...sessionCommandsQuery(client, sessionId ?? ""),
		enabled:
			paletteOpen &&
			sessionId !== null &&
			snapshot?.state === "open" &&
			!!queries.getQueryData<AgentCapabilities>(["session-capabilities", sessionId])?.commands,
	});
	const openTask = useCallback(
		(id: string) => {
			const sessions = overview.data?.sessions ?? [];
			if (sessions.some((session) => session.id === id && isHeld(session))) void navigate(`/sessions/${id}`);
			else {
				const workspace = (workspaces.data ?? []).find((candidate) =>
					queries.getQueryData<SessionSummary[]>(["session-history", candidate.id])?.some((row) => row.id === id),
				);
				if (workspace) actions.resume(id, workspace.id);
			}
		},
		[queries, navigate, workspaces.data, overview.data, actions.resume],
	);
	const commands = useMemo(
		() =>
			appCommands(
				{
					sessionId,
					runningTurnId,
					sessionOpen: snapshot?.state === "open",
					hasNotices: notices.length > 0,
					tasks: paletteTasks,
					catalog: snapshot?.state === "open" ? taskCatalog.data : undefined,
					capabilities:
						sessionId === null ? undefined : queries.getQueryData<AgentCapabilities>(["session-capabilities", sessionId]),
				},
				{
					navigate: (path) => void navigate(path),
					openHelp,
					openReport,
					toggleSidebar: revealSidebar,
					dismissNotices: dismissAll,
					newTask: startTask,
					openWorkspace,
					openTask,
					openWindow,
					// The row's turn id was read when the palette rendered; the stop names the turn running now.
					cancelTurn: () => {
						if (sessionId === null) return;
						const target = liveStopTarget(sessionId, queries.getQueryData(sessionQuery(client, sessionId).queryKey));
						if (target) controls.start(target, "stop");
					},
					runTaskCommand: (name) => {
						if (sessionId === null) return;
						void import("./chat/composer-registry.js").then((module) => {
							if (!module.runComposerCommand(sessionId, name))
								requestAnimationFrame(() => requestAnimationFrame(() => module.fillComposer(sessionId, `/${name}`)));
						});
					},
					fillTaskCommand: (name) => {
						if (sessionId === null) return;
						// The palette hands focus back a frame after it closes; the composer takes it after that.
						void import("./chat/composer-registry.js").then((module) =>
							requestAnimationFrame(() => requestAnimationFrame(() => module.fillComposer(sessionId, `/${name} `))),
						);
					},
					openSessionAction: (action) => {
						if (sessionId === null) return;
						// The palette hands focus back a frame after it closes; the dialog takes it after that.
						void import("./chat/composer-registry.js").then((module) =>
							requestAnimationFrame(() => requestAnimationFrame(() => module.openComposerAction(sessionId, action))),
						);
					},
					closeSession: () => {
						if (sessionId === null || !snapshot) return;
						requestClose({ id: sessionId, ...snapshot, currentTurnId: runningTurnId });
					},
				},
			),
		[
			navigate,
			notices.length,
			runningTurnId,
			sessionId,
			snapshot,
			controls,
			requestClose,
			revealSidebar,
			startTask,
			openWorkspace,
			openHelp,
			openReport,
			paletteTasks,
			openTask,
			openWindow,
			queries,
			client,
			taskCatalog.data,
		],
	);
	const shell = useMemo<ShellApi>(
		() => ({
			sidebarExpanded,
			revealSidebar,
			startTask,
			openWorkspace,
			openHelp,
			activeWorkspaceId,
			starting: actions.launch.busy,
			asideSlot: docked && pageAside ? asideSlot : null,
		}),
		[
			sidebarExpanded,
			revealSidebar,
			startTask,
			openWorkspace,
			openHelp,
			activeWorkspaceId,
			actions.launch.busy,
			docked,
			pageAside,
			asideSlot,
		],
	);

	const pendingNotice = meta.data?.pendingVersion ? (
		<div className="app-update-notice" role="status">
			<strong>
				{meta.data.pendingVersion === meta.data.pancode
					? `A different build of PanCode ${meta.data.pancode} is installed. PanCode on the desktop is still running the previous build.`
					: `PanCode ${meta.data.pendingVersion} is installed. PanCode on the desktop is still running ${meta.data.pancode}.`}
			</strong>
			<p>
				Finish active work, then run <code>pancode gui background restart --if-idle</code> and reload this window.
			</p>
		</div>
	) : null;
	const stale = staleBundle(BUNDLE_VERSION, meta.data?.pancode, BUNDLE_BUILD, meta.data?.build);
	const hasRunningTurn =
		runningTurnId !== null ||
		(overview.isSuccess && !overview.isFetching
			? overview.data.sessions.some((item) => item.currentTurnId !== null)
			: undefined);
	useEffect(() => {
		if (!stale || !meta.isSuccess || connection !== "Connected" || meta.data.epoch !== client.currentEpoch()) return;
		const home = homeDraft();
		const hasDraft =
			home.pending !== null ||
			home.text.length > 0 ||
			Array.from(draftStores.values()).some((store) => store.snapshot().text.length > 0) ||
			document.querySelector("[data-unsent-attachments]") !== null ||
			Array.from(document.querySelectorAll("textarea")).some((field) => !field.readOnly && field.value.length > 0);
		if (!canAutoReloadStale({ hasDraft, hasRunningTurn })) return;
		const serverKey = meta.data.build ?? meta.data.pancode;
		const reloadGuardKey = "pancode-auto-reloaded-build";
		try {
			if (sessionStorage.getItem(reloadGuardKey) === serverKey) return;
			sessionStorage.setItem(reloadGuardKey, serverKey);
		} catch {
			// Without a durable loop guard, leave the manual reload notice in place.
			return;
		}
		window.location.reload();
	}, [client, connection, stale, meta.isSuccess, meta.data, hasRunningTurn]);
	const staleNotice = stale ? (
		<div className="app-update-notice" role="status">
			<strong>{stale.title}</strong>
			<p>
				{stale.detail}{" "}
				<button type="button" onClick={() => window.location.reload()}>
					Reload this window
				</button>
			</p>
		</div>
	) : null;
	const collapsed = sidebarCollapsed && !phone;
	// The report domain decides whether a failure may be offered (its rules, its ledger and `report.offers`); the
	// app asks once per failed turn and shows the answer as an ordinary inline notice that never takes focus.
	const failedTurnId = snapshot?.failedTurnId ?? null;
	const offer = useQuery({
		queryKey: ["report-offer", activeWorkspaceId ?? "", sessionId ?? "", failedTurnId ?? ""],
		queryFn: () =>
			client.call(
				routes.problemReportOffer,
				{ params: { id: activeWorkspaceId ?? "" }, query: {}, body: { sessionId: sessionId ?? "" } },
				crypto.randomUUID(),
			),
		enabled: activeWorkspaceId !== null && sessionId !== null && failedTurnId !== null,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
	const [dismissedOffers, setDismissedOffers] = useState<ReadonlySet<string>>(() => new Set());
	const shownOffer = offerNotice(offer.data, dismissedOffers);
	const offerNoticeView = shownOffer ? (
		<div className="app-update-notice" role="status">
			<p>
				{shownOffer.text}{" "}
				<button type="button" onClick={() => requestReport(sessionId !== null ? { sessionId } : {})}>
					{shownOffer.link}
				</button>{" "}
				<button
					type="button"
					className="secondary"
					onClick={() => setDismissedOffers((previous) => new Set(previous).add(shownOffer.fingerprint))}
				>
					Dismiss
				</button>
			</p>
		</div>
	) : null;
	if (wizardMode !== null && authed && meta.data?.apiVersion === API_VERSION)
		return (
			<div className="app-setup">
				<WindowTitlebar />
				{staleNotice}
				{pendingNotice}
				<Suspense
					fallback={
						<p className="route-error" role="status">
							Opening setup…
						</p>
					}
				>
					<Wizard
						key={wizardMode}
						client={client}
						mode={wizardMode}
						connectionId={search.get("connection") ?? undefined}
						onExit={leaveWizard}
					/>
				</Suspense>
				<LiveRegions />
			</div>
		);
	const navigation = authed ? (
		<SessionSidebar
			client={client}
			local={local}
			remoteHost={meta.data?.host}
			version={meta.data?.pancode}
			platform={meta.data?.platform}
			actions={actions}
			connection={connection}
			activeWorkspaceId={activeWorkspaceId}
			onOpenWorkspace={openWorkspace}
			onSearch={openPalette}
			onToggle={phone ? closeDrawer : toggleSidebar}
			onNavigate={closeDrawer}
			onHelp={openHelp}
		/>
	) : null;
	const rail = { className: "wb-sidebar", id: SIDEBAR_ID, "aria-label": "PanCode navigation and settings" };
	return (
		<div
			className="wb"
			data-sidebar={collapsed ? "collapsed" : "expanded"}
			data-drawer={drawer ? "open" : "closed"}
			data-aside={docked && pageAside && authed && asideExpanded ? "expanded" : "collapsed"}
			data-mode={mode}
		>
			<WindowTitlebar />
			<RouteFocus connected={authed} />
			<PwaBoot enabled={meta.data?.pwa ?? false} />
			<a className="skip-link" href="#main">
				Skip to content
			</a>
			{sessionId !== null ? (
				// biome-ignore lint/a11y/useValidAnchor: a skip link is an anchor by convention; the composer field has no id this block can point at, so the click moves focus itself.
				<a
					className="skip-link"
					href="#composer"
					onClick={(event) => {
						const field = document.querySelector<HTMLTextAreaElement>(".composer__field");
						if (!field) return;
						event.preventDefault();
						field.focus();
					}}
				>
					Skip to message box
				</a>
			) : null}
			{phone ? (
				<div {...rail} ref={sidebar} role="dialog" aria-modal="true" tabIndex={-1} inert={layered || !drawer}>
					{navigation}
				</div>
			) : (
				<aside {...rail} inert={layered}>
					{navigation}
					{authed && !collapsed ? (
						<Splitter spec={LEFT_SIDEBAR} edge="end" label="Resize sidebar" host=".wb" onCollapse={toggleSidebar} />
					) : null}
				</aside>
			)}
			<button type="button" className="wb-scrim" aria-label="Close sidebar" tabIndex={-1} onClick={closeDrawer} />
			<div className="wb-stage" data-mode={mode} inert={layered || (phone && drawer)}>
				<div className="wb-float">
					<button
						type="button"
						className="wb-icon"
						aria-label="Show sidebar"
						aria-controls={SIDEBAR_ID}
						aria-expanded={sidebarExpanded}
						onClick={(event) => revealSidebar(event.currentTarget)}
					>
						<Icon name="sidebar" />
					</button>
				</div>
				<main id="main" className="wb-main" data-mode={mode} tabIndex={-1}>
					{staleNotice}
					{pendingNotice}
					{offerNoticeView}
					{authed ? <SessionControlNotice connected={connection === "Connected"} /> : null}
					{!client.signedIn || refused ? (
						<Reconnect refused={refused} />
					) : meta.error ? (
						<div role="alert">
							<h1>Connection unavailable</h1>
							<p>{meta.error.message}</p>
							<button type="button" disabled={meta.isFetching} onClick={() => void meta.refetch()}>
								Try again
							</button>
						</div>
					) : meta.isPending ? (
						<p>Connecting to your installation…</p>
					) : meta.data.apiVersion !== API_VERSION ? (
						<div role="alert">
							This page and the PanCode server are different versions. Reload this window to load the matching page.
						</div>
					) : (
						<ShellContext.Provider value={shell}>
							<Outlet context={connection} />
						</ShellContext.Provider>
					)}
				</main>
			</div>

			{workspaceOpen ? (
				<OpenWorkspaceDialog client={client} launch={actions.launch} onClose={() => setWorkspaceOpen(false)} />
			) : null}
			{paletteOpen ? (
				<PaletteFrame commands={commands} returnFocus={paletteFrom} onClose={() => setPaletteOpen(false)} />
			) : null}
			{/* Report opens on top of Help: Esc closes Report alone and returns to Help's button. */}
			{helpOpen ? (
				<HelpFrame
					returnFocus={helpFrom}
					onClose={() => setHelpOpen(false)}
					bundledDocsPath={meta.data?.bundledDocsPath}
					onReport={openReport}
				/>
			) : null}
			<Suspense fallback={null}>
				{reportRequest && (reportRequest.workspaceId ?? activeWorkspaceId) ? (
					<ReportDialog
						client={client}
						workspaceId={reportRequest.workspaceId ?? (activeWorkspaceId as string)}
						request={reportRequest}
						onClose={() => setReportRequest(null)}
					/>
				) : null}
			</Suspense>
			<Suspense fallback={null}>
				{whatsNew.manualOpen && runningVersion !== null ? (
					<WhatsNewDialog
						running={runningVersion}
						sections={whatsNew.manual.data?.sections ?? []}
						loading={whatsNew.manual.isPending}
						{...(whatsNew.manual.error ? { error: whatsNew.manual.error.message } : {})}
						returnFocus={whatsNew.returnFocus}
						onClose={whatsNew.closeManual}
					/>
				) : whatsNew.autoSections !== null && runningVersion !== null ? (
					<WhatsNewDialog running={runningVersion} sections={whatsNew.autoSections} onClose={whatsNew.closeAuto} />
				) : null}
			</Suspense>
			{/* The right sidebar, the left rail's mirror in the same chrome. Pages portal into its body. */}
			{docked && pageAside && authed ? (
				<aside className="wb-aside" aria-label="This session and project" inert={layered} hidden={!asideExpanded}>
					<Splitter spec={RIGHT_SIDEBAR} edge="start" label="Resize right sidebar" host=".wb" onCollapse={toggleAside} />
					<div className="wb-aside__slot" ref={setAsideSlot} />
				</aside>
			) : null}
			<LiveRegions />
		</div>
	);
}
