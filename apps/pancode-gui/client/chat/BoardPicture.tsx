// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { routes } from "../../contracts/runtime-routes.js";
import type { Client } from "../api/client.js";
import { Dialog } from "../interaction/Dialog.js";
import { boardImageLabel, boardImageSource } from "./board-views-model.js";
import "./board-views.css";

/**
 * One board picture: an image file in the workspace or a notebook output, read through the board's image route and
 * drawn as an image. Pressing it opens the picture at full size; a refusal shows its reason instead.
 */
export function BoardPicture({
	client,
	sessionId,
	path,
	output,
	alt,
	version,
}: {
	client: Client;
	sessionId: string;
	path: string;
	output: { cell: number; index: number } | undefined;
	alt: string;
	/** Changes when the document that names the picture was read again, so a rewritten file is read again too. */
	version: number;
}) {
	const [full, setFull] = useState(false);
	const image = useQuery({
		meta: { errorSurface: "inline" },
		queryKey: ["session-board-image", sessionId, path, output?.cell ?? 0, output?.index ?? 0, version],
		queryFn: () =>
			client.call(routes.sessionBoardImage, {
				params: { id: sessionId },
				query: { path, ...(output !== undefined ? { cell: output.cell, index: output.index } : {}) },
				body: {},
			}),
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
	const source = boardImageSource(image.data);
	const label = boardImageLabel(path, output);
	return (
		<figure className="board-picture">
			{source !== null ? (
				<button
					type="button"
					className="board-picture__open"
					onClick={() => setFull(true)}
					aria-label={`${alt}. Open full size`}
					title="Open full size"
				>
					<img src={source} alt={alt} decoding="async" />
				</button>
			) : (
				<p className="board-picture__status" role={image.error ? "alert" : undefined}>
					{image.isPending
						? "Loading picture…"
						: image.error
							? image.error.message
							: image.data?.status !== "image"
								? image.data?.reason
								: "This picture cannot be drawn."}
				</p>
			)}
			<figcaption className="board-picture__path" title={label}>
				{label}
			</figcaption>
			{full && source !== null ? (
				<Dialog title={label} eyebrow="Picture" size="wide" onClose={() => setFull(false)}>
					<img className="board-picture__full" src={source} alt={alt} />
				</Dialog>
			) : null}
		</figure>
	);
}
