// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ColorDepth } from "../../core/terminal-preferences.js";
import { rgbXterm } from "../../core/theme-sgr.js";
import type { Rgb } from "../../core/theme-token-hex.js";
import { loadPhoton } from "./photon.js";

/** The upper half block: its foreground paints a cell's top pixel and its background the bottom one. */
const UPPER_HALF = "\u2580";

export interface CellImageBounds {
	maxColumns: number;
	maxRows: number;
	depth: ColorDepth;
	/** What transparent pixels blend onto; true black when the terminal did not report its background. */
	background?: Rgb;
}

/** The pixel size an image takes in cells of one pixel wide and two tall, keeping its aspect inside the bounds. */
export function cellPixelSize(width: number, height: number, maxColumns: number, maxRows: number): [number, number] {
	const scale = Math.min(1, maxColumns / width, (maxRows * 2) / height);
	return [Math.max(1, Math.round(width * scale)), Math.max(2, Math.round(height * scale))];
}

/**
 * RGBA pixels as terminal rows of upper half blocks, two pixel rows per text row. Truecolor writes each pixel's color;
 * 256 colors take the nearest xterm cube entry. At 16 colors or none a picture cannot be told apart from noise, so the
 * answer is null and the caller shows the image's reference instead.
 */
export function pixelCellRows(
	rgba: Uint8Array,
	width: number,
	height: number,
	depth: ColorDepth,
	background: Rgb = [0, 0, 0],
): string[] | null {
	if (depth !== "truecolor" && depth !== "256") return null;
	const pixel = (x: number, y: number): Rgb => {
		if (y >= height) return background;
		const at = (y * width + x) * 4;
		const alpha = (rgba[at + 3] ?? 255) / 255;
		const blend = (channel: number, under: number) => Math.round((rgba[at + channel] ?? 0) * alpha + under * (1 - alpha));
		return [blend(0, background[0]), blend(1, background[1]), blend(2, background[2])];
	};
	const color = (rgb: Rgb, layer: 38 | 48): string =>
		depth === "truecolor" ? `${layer};2;${rgb[0]};${rgb[1]};${rgb[2]}` : `${layer};5;${rgbXterm(rgb)}`;
	const rows: string[] = [];
	for (let y = 0; y < height; y += 2) {
		let row = "";
		for (let x = 0; x < width; x += 1)
			row += `\u001B[${color(pixel(x, y), 38)};${color(pixel(x, y + 1), 48)}m${UPPER_HALF}`;
		rows.push(`${row}\u001B[39;49m`);
	}
	return rows;
}

/**
 * A PNG, JPEG, GIF or WebP image as half-block rows within `bounds`, decoded and resampled with the photon library
 * PanCode already ships. Null when the depth cannot show it or the bytes do not decode (SVG among them).
 */
export async function imageCellRows(bytes: Uint8Array, bounds: CellImageBounds): Promise<string[] | null> {
	if (bounds.depth !== "truecolor" && bounds.depth !== "256") return null;
	const photon = await loadPhoton();
	if (photon === null) return null;
	let image: InstanceType<typeof photon.PhotonImage> | undefined;
	let resized: InstanceType<typeof photon.PhotonImage> | undefined;
	try {
		image = photon.PhotonImage.new_from_byteslice(bytes);
		const [width, height] = cellPixelSize(image.get_width(), image.get_height(), bounds.maxColumns, bounds.maxRows);
		resized = photon.resize(image, width, height, photon.SamplingFilter.Triangle);
		return pixelCellRows(resized.get_raw_pixels(), width, height, bounds.depth, bounds.background);
	} catch {
		return null;
	} finally {
		resized?.free();
		image?.free();
	}
}
