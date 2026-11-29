// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { Static } from "typebox";
import { Type } from "typebox";
import { REF_PATTERN } from "./dto-refs.js";
import { FactSumSchema, factSchema } from "./fact.js";

/**
 * Shared quantity DTO schemas imported by both ACP wire types and full telemetry DTO reports (#434 §11.2).
 * Kept separate from `dto.ts` so boot-path ACP types never evaluate the full read-model DTO schema graph.
 */

const closed = { additionalProperties: false };
const count = Type.Integer({ minimum: 0 });
const nonNegative = Type.Number({ minimum: 0 });

export const FactRefSchema = Type.String({ pattern: REF_PATTERN.source, maxLength: 1024 });

export const QuantitySchema = Type.Object(
	{ fact: Type.Union([factSchema(nonNegative), FactSumSchema]), display: Type.String(), ref: FactRefSchema },
	closed,
);
export type Quantity = Static<typeof QuantitySchema>;

/** Quantities for the operator turns one prompt ran (#434). */
export const TurnQuantitiesSchema = Type.Object(
	{
		input: QuantitySchema,
		output: QuantitySchema,
		cacheRead: QuantitySchema,
		cacheWrite: QuantitySchema,
		reasoning: QuantitySchema,
		prompt: QuantitySchema,
		total: QuantitySchema,
		usd: QuantitySchema,
		calls: QuantitySchema,
		firstToken: QuantitySchema,
	},
	closed,
);
export type TurnQuantities = Static<typeof TurnQuantitiesSchema>;

/** How many priced contributions each pricer stands behind, so a renderer can say free or estimated (#434). */
export const PricedByCountsSchema = Type.Object(
	{ provider: count, "connection-rates": count, catalog: count, free: count, none: count },
	closed,
);
