// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { SessionSnapshot } from "../../contracts/sessions.js";

export type SessionPanelSlice = Pick<SessionSnapshot, "id" | "state" | "fleet"> & { running: boolean };

/** Text streaming leaves this observer's projection unchanged through query structural sharing. */
export function selectSessionPanel(session: SessionSnapshot): SessionPanelSlice {
	return {
		id: session.id,
		state: session.state,
		fleet: session.fleet,
		running: session.turns.at(-1)?.status === "running",
	};
}
