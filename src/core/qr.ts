// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { encode } from "uqr";

/** Encode `text` into a QR code module matrix (error correction level M; `true` is a dark module). */
export function qrMatrix(text: string): boolean[][] {
	return encode(text, { ecc: "M", border: 0 }).data;
}
