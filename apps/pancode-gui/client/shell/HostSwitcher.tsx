// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { routes } from "../../contracts/runtime-routes.js";
import type { Client } from "../api/client.js";
import { emptyInput } from "../api/client.js";
import { Icon } from "../design/icons.js";
import { TONE_GLYPHS } from "../design/status.js";
import { useDetailsDismiss } from "../interaction/use-details-dismiss.js";
import { attachmentStatus, hostChoices, hostDestination, switcherLabel } from "./host-switcher-model.js";
import { useHostAttach } from "./use-host-attach.js";

/**
 * Which PanCode this window shows, named by its machine. The list always comes from the PanCode that
 * serves this browser's address, so it is the same whichever host the window is looking at; choosing
 * a host starts its own GUI over SSH when needed and then leaves for it.
 */
export function HostSwitcher({
	local,
	current,
	remoteHost,
}: {
	local: Client;
	/** The registered host this window shows, or null for the PanCode serving this address. */
	current: string | null;
	/** The machine name the PanCode this window shows reports about itself. */
	remoteHost: string | undefined;
}) {
	// The list costs a registry read on the server, and only the open menu shows it: read it when the menu first
	// opens, not on every page load.
	const [wanted, setWanted] = useState(false);
	const { attachments, error, loading, pending, open } = useHostAttach(local, wanted);
	// A view of a registered host reports that host's name; the entry's own name is read from the entry.
	const entry = useQuery({
		queryKey: ["meta", "entry"],
		enabled: wanted && current !== null,
		queryFn: ({ signal }) => local.call(routes.meta, emptyInput, undefined, signal),
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
	const ref = useRef<HTMLDetailsElement>(null);
	useDetailsDismiss(ref);
	const choices = hostChoices(attachments, current, current === null ? remoteHost : entry.data?.host);
	const label = switcherLabel(current, remoteHost);
	return (
		<details
			className="wb-menu wb-machine"
			ref={ref}
			onToggle={(event) => {
				if (event.currentTarget.open) setWanted(true);
			}}
		>
			<summary
				className="wb-action"
				aria-label={`PanCode on ${label}. Switch host`}
				title={`PanCode on ${label}. Switch host`}
			>
				<Icon name="system" />
				<span className="wb-machine__label">{label}</span>
				<Icon name="chevronDown" />
			</summary>
			{/* biome-ignore lint/a11y/useKeyWithClickEvents: the click only closes the menu after an item, whose own button handles the keyboard. */}
			<div
				className="wb-menu__panel wb-machine__panel"
				role="menu"
				aria-label="Hosts"
				onClick={(event) => {
					if (event.target instanceof Element && event.target.closest('[role="menuitem"]') && ref.current)
						ref.current.open = false;
				}}
			>
				{choices.map((choice) => {
					const status = attachmentStatus(pending === choice.id ? "connecting" : choice.state);
					return (
						<button
							type="button"
							role="menuitem"
							className="wb-menu__item wb-machine__item"
							key={choice.id}
							aria-current={choice.current ? "true" : undefined}
							disabled={choice.current || pending !== null}
							title={choice.detail ?? undefined}
							onClick={() => {
								if (choice.state === "local" || choice.state === "ready")
									window.location.assign(hostDestination(choice.state === "local" ? null : choice.id));
								else open(choice.id);
							}}
						>
							<Icon name={choice.current ? "check" : "system"} />
							<span className="wb-machine__choice">
								<strong>{choice.label}</strong>
								<small>
									{choice.host ? `${choice.host} · ` : ""}
									<span data-tone={status.tone}>
										<span aria-hidden="true">{TONE_GLYPHS[status.tone]}</span> {status.label}
									</span>
								</small>
							</span>
						</button>
					);
				})}
				{loading ? <p className="wb-note">Reading hosts…</p> : null}
				{error ? (
					<p className="wb-note" role="alert">
						Hosts unavailable.
					</p>
				) : null}
				{!loading && !error && attachments.length === 0 ? (
					<p className="wb-note">No other hosts registered here yet. Add one under Hosts.</p>
				) : null}
			</div>
		</details>
	);
}
