// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useId, useState } from "react";
import { originFromLaunchInput, ticketFromLaunchInput } from "../api/auth-state.js";
import { adoptLaunchSecret, refusalReason } from "../api/token.js";

/**
 * Shown when this browser has no launch link or the server refused the one it had. A refused link
 * never starts working again, so this names where to get a fresh one and accepts it. Every link this
 * browser holds is issued by the PanCode serving this address, also while a window shows another host
 * through it, so the fresh link comes from that machine: not necessarily the device reading this.
 */
export function Reconnect({ refused }: { refused: boolean }) {
	const field = useId();
	const [text, setText] = useState("");
	const ticket = ticketFromLaunchInput(text);
	const origin = originFromLaunchInput(text);
	const matches = ticket !== null && origin === location.origin;
	const reason = refused ? (refusalReason() ?? "credential") : null;
	const entry = location.host;
	return (
		<div className="reconnect" role="alert">
			<h1>{refused ? "This browser is no longer connected" : "Open your launch link"}</h1>
			<p>
				{reason === "ticket" ? (
					<>
						This launch link was already used or has expired. A link works once, within a minute of being printed, or ten
						minutes for one printed for another machine.
					</>
				) : reason === "credential" ? (
					`PanCode at ${entry} no longer accepts this browser. That happens after it restarts or is reinstalled. Your data is unaffected, and the old sign-in has been removed from this browser.`
				) : (
					`This browser has not been connected to PanCode at ${entry} yet.`
				)}
			</p>
			<p>
				To get a fresh link, run <code className="reconnect__command">pancode gui</code> on the machine that serves{" "}
				<strong>{entry}</strong>. That may not be the device you are reading this on, and it is that machine even when this
				window was showing another host. Then open the link it prints, or paste the link or its #ticket= part here.
			</p>
			<form
				onSubmit={(event) => {
					event.preventDefault();
					if (matches) adoptLaunchSecret({ ticket }, origin);
				}}
			>
				<label htmlFor={field}>Launch link</label>
				<input
					id={field}
					value={text}
					autoComplete="off"
					spellCheck={false}
					placeholder={`${location.origin}/#ticket=…`}
					onChange={(event) => setText(event.target.value)}
				/>
				{text.trim() !== "" && !matches && (
					<p className="reconnect__problem">
						{ticket
							? `This link is not for ${location.origin}. Open it directly in a new tab instead.`
							: "That text is not a launch link."}
					</p>
				)}
				<div className="actions">
					<button type="submit" className="primary" disabled={!matches}>
						Connect this browser
					</button>
				</div>
			</form>
		</div>
	);
}
