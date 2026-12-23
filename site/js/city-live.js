// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Runs before first paint: the page is laid out for the scene only where the scene will run. Everyone else gets the
// same walls as pictures, and so does a window too low to hold a wall and its text.
if (
	matchMedia("(prefers-reduced-motion: no-preference) and (min-height: 480px)").matches &&
	window.WebGL2RenderingContext
)
	document.documentElement.classList.add("live");
