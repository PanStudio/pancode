// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Rgb } from "./theme-token-hex.js";

export type { Rgb };

type LinearRgb = readonly [number, number, number];

function toLinear(byte: number): number {
	const unit = byte / 255;
	return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
}

function toByte(linear: number): number {
	return Math.round(255 * (linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055));
}

// Björn Ottosson's OKLab matrices for linear sRGB (D65).
function fromOklab(lightness: number, a: number, b: number): LinearRgb {
	const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
	return [
		4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
		-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
		-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
	];
}

function inGamut([r, g, b]: LinearRgb): boolean {
	return r >= 0 && r <= 1 && g >= 0 && g <= 1 && b >= 0 && b <= 1;
}

function fitChroma(lightness: number, a: number, b: number): LinearRgb {
	const full = fromOklab(lightness, a, b);
	if (inGamut(full)) return full;
	// Scaling both axes scales OKLCH chroma without rotating hue. Zero chroma is always in gamut.
	const neutral = lightness ** 3;
	let best: LinearRgb = [neutral, neutral, neutral];
	let low = 0;
	let high = 1;
	for (let step = 0; step < 12; step += 1) {
		const scale = (low + high) / 2;
		const trial = fromOklab(lightness, a * scale, b * scale);
		if (inGamut(trial)) {
			low = scale;
			best = trial;
		} else high = scale;
	}
	return best;
}

/** Convert once per failing ink, then sample rounded sRGB along its fixed-hue OKLCH lightness ramp. */
export function oklchLightnessRamp(rgb: Rgb, target: 0 | 1): (amount: number) => Rgb {
	const r = toLinear(rgb[0]);
	const g = toLinear(rgb[1]);
	const b = toLinear(rgb[2]);
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	const start = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
	const axisA = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
	const axisB = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
	return (amount) => {
		const lightness = start + (target - start) * amount;
		if (r === g && g === b) {
			const gray = toByte(lightness ** 3);
			return [gray, gray, gray];
		}
		const [red, green, blue] = fitChroma(lightness, axisA, axisB);
		return [toByte(red), toByte(green), toByte(blue)];
	};
}
