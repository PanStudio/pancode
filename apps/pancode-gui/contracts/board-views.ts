// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A session's board in the desktop app: the views the terminal's board dock and `/view` list, each loaded as one
 * `pancode.board.view/v1` document, plus the pictures and dataset previews the terminal cannot draw. The document
 * schema restates `src/core/views/board-view.ts`; the server and the client both run its validator as well.
 */
import { type Static, type TSchema, Type } from "typebox";
import { BOARD_VIEW_LIMITS, BOARD_VIEW_SCHEMA } from "../../../src/core/views/board-view.js";
import { Id } from "./common.js";

const closed = { additionalProperties: false };
const text = (maxLength: number) => Type.String({ maxLength });
const cell = Type.Union([Type.String({ maxLength: BOARD_VIEW_LIMITS.cellChars }), Type.Number(), Type.Null()]);
const sectionTitle = Type.Optional(text(BOARD_VIEW_LIMITS.sectionTitleChars));
/** An `open` word: one plain token a pack command gets as its last argument. */
export const BoardOpenWord = Type.String({
	minLength: 1,
	maxLength: BOARD_VIEW_LIMITS.openChars,
	pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]*$",
});

export const BoardSection = Type.Union([
	Type.Object(
		{
			kind: Type.Literal("status"),
			title: sectionTitle,
			rows: Type.Array(
				Type.Object(
					{
						label: text(BOARD_VIEW_LIMITS.labelChars),
						state: Type.Union([Type.Literal("ok"), Type.Literal("fail"), Type.Literal("pending"), Type.Literal("skipped")]),
						detail: Type.Optional(text(BOARD_VIEW_LIMITS.detailChars)),
						open: Type.Optional(BoardOpenWord),
					},
					closed,
				),
				{ maxItems: BOARD_VIEW_LIMITS.statusRows },
			),
		},
		closed,
	),
	Type.Object(
		{
			kind: Type.Literal("keyValue"),
			title: sectionTitle,
			rows: Type.Array(
				Type.Object({ key: text(BOARD_VIEW_LIMITS.keyChars), value: text(BOARD_VIEW_LIMITS.valueChars) }, closed),
				{ maxItems: BOARD_VIEW_LIMITS.keyValueRows },
			),
		},
		closed,
	),
	Type.Object(
		{
			kind: Type.Literal("table"),
			title: sectionTitle,
			columns: Type.Array(text(BOARD_VIEW_LIMITS.columnChars), { minItems: 1, maxItems: BOARD_VIEW_LIMITS.columns }),
			rows: Type.Array(Type.Array(cell, { maxItems: BOARD_VIEW_LIMITS.columns }), {
				maxItems: BOARD_VIEW_LIMITS.tableRows,
			}),
			highlight: Type.Optional(Type.Integer({ minimum: 0 })),
			/** One entry per row: the word that opens it one level down, or null for a row that does not open. */
			open: Type.Optional(Type.Array(Type.Union([BoardOpenWord, Type.Null()]), { maxItems: BOARD_VIEW_LIMITS.tableRows })),
		},
		closed,
	),
	Type.Object(
		{
			kind: Type.Literal("image"),
			title: sectionTitle,
			path: text(BOARD_VIEW_LIMITS.pathChars),
			alt: text(BOARD_VIEW_LIMITS.altChars),
			output: Type.Optional(
				Type.Object({ cell: Type.Integer({ minimum: 1 }), index: Type.Integer({ minimum: 1 }) }, closed),
			),
		},
		closed,
	),
	Type.Object({ kind: Type.Literal("text"), title: sectionTitle, text: text(BOARD_VIEW_LIMITS.textChars) }, closed),
]);

export const BoardViewDocument = Type.Object(
	{
		schema: Type.Literal(BOARD_VIEW_SCHEMA),
		title: text(BOARD_VIEW_LIMITS.titleChars),
		subtitle: Type.Optional(text(BOARD_VIEW_LIMITS.subtitleChars)),
		updatedAt: Type.Optional(text(40)),
		sections: Type.Array(BoardSection, { maxItems: BOARD_VIEW_LIMITS.sections }),
	},
	closed,
);
export type BoardViewDocument = Static<typeof BoardViewDocument>;

/** A core view's word (`data`) or a pack view's `plugin:<name>/<id>`. */
export const BoardViewId = Type.String({ minLength: 1, maxLength: 200, pattern: "^[A-Za-z0-9][A-Za-z0-9._:/@-]*$" });

export const BoardViewEntry = Type.Object(
	{
		id: BoardViewId,
		title: text(BOARD_VIEW_LIMITS.titleChars),
		/** `core`, or the plugin ref that declared the view. */
		origin: text(200),
		/** `turn` reruns after a turn that may have changed files; `manual` only when asked. */
		refresh: Type.Union([Type.Literal("turn"), Type.Literal("manual")]),
	},
	closed,
);
export type BoardViewEntry = Static<typeof BoardViewEntry>;

export const BoardViewList = Type.Object({ views: Type.Array(BoardViewEntry, { maxItems: 100 }) }, closed);
export type BoardViewList = Static<typeof BoardViewList>;

export const BoardViewLoad = Type.Object({ view: BoardViewId, open: Type.Optional(BoardOpenWord) }, closed);
export type BoardViewLoad = Static<typeof BoardViewLoad>;

export const BoardViewLoaded = Type.Object(
	{ view: BoardViewId, open: Type.Optional(BoardOpenWord), document: BoardViewDocument },
	closed,
);
export type BoardViewLoaded = Static<typeof BoardViewLoaded>;

/** Image types the board draws; each is set from the file's own bytes, never from its name alone. */
const BoardImageType = Type.Union([
	Type.Literal("image/png"),
	Type.Literal("image/jpeg"),
	Type.Literal("image/gif"),
	Type.Literal("image/webp"),
	Type.Literal("image/svg+xml"),
]);
export type BoardImageType = Static<typeof BoardImageType>;
/** The largest image file or notebook output the board sends. */
export const BOARD_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

const refusal = <S extends TSchema>(status: S) => Type.Object({ status, path: text(4096), reason: text(400) }, closed);
/** Why a workspace file is not shown (the file preview's words), and why this read could not use it. */
const notShown = <W extends string>(word: W) =>
	Type.Union([
		Type.Literal("outside"),
		Type.Literal("withheld"),
		Type.Literal("missing"),
		Type.Literal("not-a-file"),
		Type.Literal("unsupported"),
		Type.Literal(word),
	]);

export const BoardImageQuery = Type.Object(
	{
		path: Type.String({ minLength: 1, maxLength: BOARD_VIEW_LIMITS.pathChars }),
		cell: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000 })),
		index: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000 })),
	},
	closed,
);
export type BoardImageQuery = Static<typeof BoardImageQuery>;

export const BoardImage = Type.Union([
	Type.Object(
		{
			status: Type.Literal("image"),
			path: text(BOARD_VIEW_LIMITS.pathChars),
			mimeType: BoardImageType,
			/** The bytes, base64; the client draws them only as an `<img>` data URL. */
			data: Type.String({ maxLength: Math.ceil(BOARD_IMAGE_MAX_BYTES / 3) * 4 }),
			bytes: Type.Integer({ minimum: 0, maximum: BOARD_IMAGE_MAX_BYTES }),
		},
		closed,
	),
	refusal(notShown("too-large")),
]);
export type BoardImage = Static<typeof BoardImage>;

export const BoardFigure = Type.Object(
	{
		/** Workspace-relative, forward slashes: the image file, or the notebook holding the output. */
		path: text(BOARD_VIEW_LIMITS.pathChars),
		/** A notebook output's cell and index among the cell's outputs, both from 1. */
		output: Type.Optional(
			Type.Object({ cell: Type.Integer({ minimum: 1 }), index: Type.Integer({ minimum: 1 }) }, closed),
		),
		/** ISO time the file was last written. */
		at: text(40),
		madeBy: Type.Optional(text(BOARD_VIEW_LIMITS.pathChars)),
	},
	closed,
);
export type BoardFigure = Static<typeof BoardFigure>;

export const BoardFigureList = Type.Object({ figures: Type.Array(BoardFigure, { maxItems: 200 }) }, closed);
export type BoardFigureList = Static<typeof BoardFigureList>;

/** Rows and columns a dataset preview sends at most, and the characters of one cell. */
export const DATASET_PREVIEW_LIMITS = Object.freeze({ rows: 50, columns: 40, cellChars: 200 });

/** A Data view row's word: `d` and ten hex digits naming the dataset by its path, as the board view does. */
export const DatasetPreviewParams = Type.Object({ id: Id, word: Type.String({ pattern: "^d[0-9a-f]{10}$" }) }, closed);

export const DatasetPreview = Type.Union([
	Type.Object(
		{
			status: Type.Literal("table"),
			path: text(4096),
			format: Type.Union([Type.Literal("csv"), Type.Literal("tsv"), Type.Literal("xlsx")]),
			/** The workbook sheet shown: always its first. */
			sheet: Type.Optional(text(200)),
			columns: Type.Array(
				Type.Object(
					{
						name: text(DATASET_PREVIEW_LIMITS.cellChars),
						/** From the session's profile of the file; absent when it was never profiled. */
						type: Type.Optional(text(40)),
						nulls: Type.Optional(Type.Integer({ minimum: 0 })),
					},
					closed,
				),
				{ maxItems: DATASET_PREVIEW_LIMITS.columns },
			),
			/** Columns past DATASET_PREVIEW_LIMITS.columns that the preview leaves out. */
			hiddenColumns: Type.Integer({ minimum: 0 }),
			rows: Type.Array(
				Type.Array(Type.Union([text(DATASET_PREVIEW_LIMITS.cellChars + 1), Type.Null()]), {
					maxItems: DATASET_PREVIEW_LIMITS.columns,
				}),
				{ maxItems: DATASET_PREVIEW_LIMITS.rows },
			),
			/** The profile's row count; a lower bound when `rowsExact` is false. */
			rowsTotal: Type.Optional(Type.Integer({ minimum: 0 })),
			rowsExact: Type.Boolean(),
			/** More data rows follow the ones shown. */
			more: Type.Boolean(),
			/** The file changed after the session profiled it, so types and null counts may be out of date. */
			stale: Type.Boolean(),
		},
		closed,
	),
	refusal(notShown("unreadable")),
]);
export type DatasetPreview = Static<typeof DatasetPreview>;
