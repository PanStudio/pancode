// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useQuery } from "@tanstack/react-query";
import { useCallback } from "react";
import type { BoardFigureList } from "../../contracts/board-views.js";
import { routes } from "../../contracts/runtime-routes.js";
import type { Turn } from "../../contracts/sessions.js";
import type { Client } from "../api/client.js";
import { BoardPicture } from "./BoardPicture.js";
import { figureAlt, figureKey, turnFigures } from "./board-views-model.js";

/**
 * The figures a settled turn produced, drawn under its answer: a chart a script wrote is a picture here, not a
 * path. The session's figure list is one read shared by every turn, refreshed when its board facts are rewritten.
 */
export function TurnFigures({ client, sessionId, row }: { client: Client; sessionId: string; row: Turn }) {
	const select = useCallback((list: BoardFigureList) => turnFigures(list.figures, row), [row]);
	const figures = useQuery({
		// A turn without figures shows nothing; a read that failed says so nowhere, and the board still lists them.
		meta: { errorSurface: "inline" },
		queryKey: ["session-board-figures", sessionId],
		queryFn: () => client.call(routes.sessionBoardFigures, { params: { id: sessionId }, query: {}, body: {} }),
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
		select,
	}).data;
	if (!figures || figures.length === 0) return null;
	return (
		<section className="turn-figures" aria-label={figures.length === 1 ? "Figure" : `${figures.length} figures`}>
			{figures.map((figure) => (
				<BoardPicture
					key={figureKey(figure)}
					client={client}
					sessionId={sessionId}
					path={figure.path}
					output={figure.output}
					alt={figureAlt(figure)}
					version={Date.parse(figure.at)}
				/>
			))}
		</section>
	);
}
