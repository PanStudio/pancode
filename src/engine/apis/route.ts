// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRoute, RoutedModel } from "../../domains/providers/types/model-route.js";

/** The route facts synthesis hung on this model, read the one way every engine reader shares (#39). */
export function modelRoute(model: Model<Api>): ModelRoute | undefined {
	return (model as RoutedModel).pancode;
}
