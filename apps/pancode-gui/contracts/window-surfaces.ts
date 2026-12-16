// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Static } from "typebox";
import { Type } from "typebox";

const closed = { additionalProperties: false };

export const WindowSurfaceKind = Type.Union([Type.Literal("tab"), Type.Literal("pane")]);
export type WindowSurfaceKind = Static<typeof WindowSurfaceKind>;

export const WindowSurfaceState = Type.Union([
	Type.Literal("idle"),
	Type.Literal("working"),
	Type.Literal("waiting"),
	Type.Literal("done"),
	Type.Literal("failed"),
]);
export type WindowSurfaceState = Static<typeof WindowSurfaceState>;

export const WindowSurfaceItem = Type.Object(
	{
		kind: WindowSurfaceKind,
		title: Type.String({ maxLength: 512 }),
		folder: Type.Union([Type.String({ maxLength: 1024 }), Type.Null()]),
		openedBy: Type.Union([Type.String({ maxLength: 256 }), Type.Null()]),
		content: Type.Union([Type.String({ maxLength: 256 }), Type.Null()]),
		state: Type.Union([WindowSurfaceState, Type.Null()]),
		focused: Type.Boolean(),
		hidden: Type.Boolean(),
		floating: Type.Boolean(),
	},
	closed,
);
export type WindowSurfaceItem = Static<typeof WindowSurfaceItem>;

export const WindowSurfaces = Type.Object(
	{
		surfaces: Type.Array(WindowSurfaceItem, { maxItems: 512 }),
	},
	closed,
);
export type WindowSurfaces = Static<typeof WindowSurfaces>;
