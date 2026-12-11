// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
(() => {
	const reduced = matchMedia("(prefers-reduced-motion: reduce)");

	// The hero route fan draws once when it enters view and settles without looping.
	const stages = [...document.querySelectorAll(".pan-stage")];
	let stageObserver;
	const settleStages = () => {
		stageObserver?.disconnect();
		for (const stage of stages) stage.dataset.pan = "idle";
	};
	if (stages.length && !reduced.matches && "IntersectionObserver" in window) {
		const reachable = (entry, share) =>
			entry.boundingClientRect.height * share <= (entry.rootBounds?.height ?? innerHeight) + 1;
		for (const stage of stages) stage.dataset.pan = "pending";
		stageObserver = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					if (!entry.isIntersecting) continue;
					if (entry.intersectionRatio < 0.25 && reachable(entry, 0.25)) continue;
					stageObserver.unobserve(entry.target);
					requestAnimationFrame(() => {
						entry.target.dataset.pan = "idle";
					});
				}
			},
			{ threshold: [0, 0.25] },
		);
		for (const stage of stages) stageObserver.observe(stage);
	} else settleStages();

	// Hero terminal. The page ships the session's final screen. Replay plays the recording's own scenes from
	// its first screen: the welcome, the first turn, /model typed into the composer as the status line's model
	// changes, then the second turn. Every row is in the page already; the replay only reveals it in order.
	const term = document.querySelector("[data-term]");
	const replay = term?.querySelector("[data-term-replay]");
	const rows = term ? [...term.querySelectorAll(".tui-screen > .t-row")] : [];
	const input = term?.querySelector("[data-term-input]");
	const model = term?.querySelector("[data-model-from]");
	const prompt = input?.textContent ?? "";
	const finalModel = model?.textContent ?? "";
	let timers = [];
	const later = (ms, fn) => timers.push(window.setTimeout(fn, ms));
	const finishTerm = () => {
		for (const id of timers) clearTimeout(id);
		timers = [];
		for (const row of rows) row.classList.add("is-in");
		if (input) input.textContent = prompt;
		if (model) {
			model.textContent = finalModel;
			model.classList.remove("is-switched");
		}
		if (term) {
			term.dataset.term = "done";
			delete term.dataset.scene;
		}
		if (replay) {
			replay.textContent = "Replay";
			replay.setAttribute("aria-pressed", "false");
		}
	};
	const startReplay = () => {
		if (!term || !rows.length || reduced.matches) return;
		finishTerm();
		for (const row of rows) row.classList.remove("is-in");
		if (model) model.textContent = model.dataset.modelFrom;
		term.dataset.term = "replay";
		term.dataset.scene = "welcome";
		if (replay) {
			replay.textContent = "Show the end";
			replay.setAttribute("aria-pressed", "true");
		}
		const beat = (n) => rows.filter((row) => row.dataset.beat === String(n));
		let at = 1600;
		const reveal = (group, gap) => {
			for (const row of group) {
				later(at, () => row.classList.add("is-in"));
				at += gap;
			}
		};
		later(at, () => {
			term.dataset.scene = "session";
		});
		at += 200;
		reveal(beat(1), 420);
		at += 500;
		const command = input?.dataset.termInput ?? "";
		for (let i = 1; i <= command.length; i++) {
			later(at, () => {
				if (input) input.textContent = command.slice(0, i);
			});
			at += 55;
		}
		at += 450;
		later(at, () => {
			if (input) input.textContent = prompt;
			if (model) {
				model.textContent = finalModel;
				model.classList.add("is-switched");
			}
		});
		at += 900;
		reveal(beat(2), 420);
		later(at + 200, finishTerm);
	};
	if (term) finishTerm();
	const syncReplayControl = () => {
		if (replay) replay.hidden = reduced.matches;
	};
	if (replay) {
		replay.addEventListener("click", () => {
			if (term?.dataset.term === "replay") finishTerm();
			else startReplay();
		});
		syncReplayControl();
	}
	document.addEventListener("visibilitychange", () => {
		if (document.hidden && term?.dataset.term === "replay") finishTerm();
	});

	reduced.addEventListener("change", () => {
		syncReplayControl();
		if (!reduced.matches) return;
		settleStages();
		finishTerm();
	});

	// Home hero: reactive ∀ quantifier field, animated four-facet stone, and synchronized Panos highlights.
	const heroRoot = document.querySelector("[data-hero-root]");
	if (!heroRoot) return;

	const canvas = heroRoot.querySelector("[data-hero-canvas]");
	const stoneStage = heroRoot.querySelector("[data-hero-stone]");
	const installBox = heroRoot.querySelector("[data-hero-install]");
	const tabsBar = heroRoot.querySelector("[data-hero-tabs]");
	const viewportEl = heroRoot.querySelector("[data-hero-viewport]");
	const whisperText = heroRoot.querySelector("[data-hero-whisper-text]");
	const summaryText = heroRoot.querySelector("[data-hero-summary]");

	const FACET_ORDER = ["panos", "models", "agents", "workspace"];
	const FACET_COPY = {
		panos: {
			whisper: "Panos opens at home with projects, threads and checks ready.",
			summary: "Panos ready at home beside your projects, threads, and folders rail.",
		},
		models: {
			whisper: "Route Claude, OpenAI, Gemini, Copilot, or local models per role.",
			summary: "Configured model connections and active role routes under Settings → Models.",
		},
		agents: {
			whisper: "Detect and delegate to Claude Code, Codex, OpenCode, and Copilot.",
			summary: "Detect and wire local coding agents beside PanCode's built-in workers.",
		},
		workspace: {
			whisper: "Inspect diffs, edit safely, and verify every fix against your tests.",
			summary: "Panos reads the file, fixes the boundary check, and passes the declared test check.",
		},
	};

	const facetButtons = [...heroRoot.querySelectorAll("[data-hero-select]")];
	const deckTabs = [...heroRoot.querySelectorAll("[data-hero-tab]")];
	const deckPanels = [...heroRoot.querySelectorAll("[data-hero-panel]")];
	const svgFacets = [...heroRoot.querySelectorAll(".hero-facet[data-facet]")];

	heroRoot.dataset.heroReady = "true";

	let activeFacet = heroRoot.dataset.heroFacet || "panos";
	let hoveredFacet = null;
	let installFocused = false;
	let pulseTimer = 0;
	let copyTimer = 0;
	let introTimer = 0;

	// Palette sampling directly from the sanctioned CSS custom properties on :root.
	const parseHex = (value) => {
		const clean = value.trim().replace(/^#/, "");
		if (clean.length === 3) {
			return [
				parseInt(clean[0] + clean[0], 16),
				parseInt(clean[1] + clean[1], 16),
				parseInt(clean[2] + clean[2], 16),
			];
		}
		if (clean.length >= 6) {
			return [
				parseInt(clean.slice(0, 2), 16),
				parseInt(clean.slice(2, 4), 16),
				parseInt(clean.slice(4, 6), 16),
			];
		}
		return [128, 128, 128];
	};
	const rgba = (rgb, alpha) => `rgba(${rgb[0] | 0},${rgb[1] | 0},${rgb[2] | 0},${Math.max(0, Math.min(1, alpha)).toFixed(3)})`;
	const lerp = (a, b, t) => a + (b - a) * t;
	const lerpRgb = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
	const readPalette = () => {
		const styles = getComputedStyle(document.documentElement);
		const isLight = document.documentElement.dataset.theme === "light";
		const pick = (name) => parseHex(styles.getPropertyValue(name));
		return {
			isLight,
			paper: pick("--paper"),
			line: pick("--line"),
			lineStrong: pick("--line-strong"),
			green: pick(isLight ? "--pancode-green700" : "--pancode-green400"),
			teal: pick(isLight ? "--pancode-teal700" : "--pancode-teal400"),
			azure: pick(isLight ? "--pancode-azure700" : "--pancode-azure400"),
			amber: pick(isLight ? "--pancode-orange700" : "--pancode-orange400"),
			gold: pick(isLight ? "--pancode-amber700" : "--pancode-amber300"),
			leaf: pick(isLight ? "--pancode-leaf700" : "--pancode-leaf300"),
			ink: pick("--ink"),
		};
	};

	let currentPal = readPalette();
	let targetPal = currentPal;
	let palBlend = 1;
	const facetRgb = (name, pal = currentPal) => {
		if (name === "models") return pal.green;
		if (name === "agents") return pal.azure;
		if (name === "workspace") return pal.teal;
		return pal.amber;
	};

	// Canvas field state: exact ∀ geometry (slope dx/dy = 0.4624 -> 24.8° off vertical, 65.2° pitch).
	const FORALL_SLOPE = 0.4624;
	const LEFT_ANGLE = Math.atan2(1, FORALL_SLOPE);
	const RIGHT_ANGLE = Math.atan2(1, -FORALL_SLOPE);
	const ctx = canvas?.getContext("2d", { alpha: true });

	let width = 0;
	let height = 0;
	let dpr = 1;
	let stoneX = 0;
	let stoneY = 0;
	let stoneR = 120;
	let installX = 0;
	let installY = 0;
	let cells = [];
	const pulses = [];
	const signals = Array.from({ length: 6 }, (_, index) => ({
		arm: index % 3, // 0 = left Pan arm, 1 = right Code arm, 2 = horizontal crossbar
		t: (index * 0.173) % 1,
		speed: 0.14 + (index % 3) * 0.025,
	}));

	const pointer = {
		x: 0,
		y: 0,
		vx: 0,
		vy: 0,
		active: false,
		lastX: 0,
		lastY: 0,
	};
	let smoothOpen = 0;
	let smoothTiltX = 0;
	let smoothTiltY = 0;
	let scrollProgress = 0;
	let coreFlash = 0;
	let inView = true;
	let rafId = 0;
	let lastTime = 0;
	let elapsed = 0;

	const emitPulse = (x, y, colorKey, strength = 1) => {
		if (reduced.matches) return;
		pulses.push({ x, y, r: 0, maxR: Math.hypot(width, height) * 0.95, colorKey, strength, age: 0 });
		if (pulses.length > 6) pulses.shift();
		coreFlash = Math.min(1, coreFlash + 0.55 * strength);
	};

	const triggerForallFlash = () => {
		if (reduced.matches) return;
		clearTimeout(pulseTimer);
		heroRoot.dataset.heroPulse = "true";
		pulseTimer = window.setTimeout(() => {
			delete heroRoot.dataset.heroPulse;
		}, 420);
	};

	const updateWhisper = (facet) => {
		const item = FACET_COPY[facet] ?? FACET_COPY.panos;
		if (whisperText) whisperText.textContent = item.whisper;
	};

	const selectFacet = (facet, { focusTab = false, pulse = true } = {}) => {
		if (!FACET_COPY[facet]) return;
		activeFacet = facet;
		heroRoot.dataset.heroFacet = facet;
		for (const button of facetButtons) {
			button.setAttribute("aria-pressed", String(button.dataset.heroSelect === facet));
		}
		for (const tab of deckTabs) {
			const selected = tab.dataset.heroTab === facet;
			tab.setAttribute("aria-selected", String(selected));
			tab.tabIndex = selected ? 0 : -1;
			if (selected && focusTab) tab.focus();
		}
		for (const panel of deckPanels) {
			const active = panel.dataset.heroPanel === facet;
			panel.dataset.active = String(active);
			panel.inert = !active;
			if (active) {
				const img = panel.querySelector("img");
				if (img && img.loading === "lazy") img.loading = "eager";
			}
		}
		updateWhisper(facet);
		if (summaryText) summaryText.textContent = FACET_COPY[facet].summary;
		if (pulse && width > 0) {
			emitPulse(stoneX, stoneY, facet, 1);
			triggerForallFlash();
		}
	};

	// Initialize panels without flashing a pulse on load.
	selectFacet(activeFacet, { pulse: false });

	for (const button of facetButtons) {
		button.addEventListener("click", () => selectFacet(button.dataset.heroSelect));
		button.addEventListener("pointerenter", () => {
			if (reduced.matches) return;
			hoveredFacet = button.dataset.heroSelect;
			heroRoot.dataset.heroHover = hoveredFacet;
			updateWhisper(hoveredFacet);
		});
		button.addEventListener("pointerleave", () => {
			hoveredFacet = null;
			delete heroRoot.dataset.heroHover;
			updateWhisper(activeFacet);
		});
	}

	for (const facetEl of svgFacets) {
		facetEl.addEventListener("pointerenter", () => {
			if (reduced.matches) return;
			hoveredFacet = facetEl.dataset.facet;
			heroRoot.dataset.heroHover = hoveredFacet;
			updateWhisper(hoveredFacet);
		});
		facetEl.addEventListener("pointerleave", () => {
			hoveredFacet = null;
			delete heroRoot.dataset.heroHover;
			updateWhisper(activeFacet);
		});
		facetEl.addEventListener("click", (event) => {
			event.stopPropagation();
			selectFacet(facetEl.dataset.facet);
		});
	}

	stoneStage?.addEventListener("click", (event) => {
		if (event.target.closest(".hero-facet[data-facet]")) return;
		const next = FACET_ORDER[(FACET_ORDER.indexOf(activeFacet) + 1) % FACET_ORDER.length];
		selectFacet(next);
	});

	if (tabsBar) {
		tabsBar.addEventListener("click", (event) => {
			const tab = event.target.closest("[data-hero-tab]");
			if (tab) selectFacet(tab.dataset.heroTab);
		});
		tabsBar.addEventListener("keydown", (event) => {
			const current = deckTabs.indexOf(document.activeElement);
			const next = { ArrowRight: current + 1, ArrowLeft: current - 1, Home: 0, End: deckTabs.length - 1 }[event.key];
			if (current < 0 || next === undefined) return;
			event.preventDefault();
			const targetTab = deckTabs[(next + deckTabs.length) % deckTabs.length];
			selectFacet(targetTab.dataset.heroTab, { focusTab: true });
		});
	}

	// Clicking anywhere on open hero field emits a mysterious ∀ resonance ping.
	heroRoot.addEventListener("click", (event) => {
		if (event.target.closest("a, button, code, figure, [data-hero-stone]")) return;
		const rect = heroRoot.getBoundingClientRect();
		emitPulse(event.clientX - rect.left, event.clientY - rect.top, activeFacet, 0.85);
	});

	// Install command focus & copy reactivity.
	if (installBox) {
		installBox.addEventListener("focusin", () => {
			installFocused = true;
		});
		installBox.addEventListener("focusout", () => {
			installFocused = false;
		});
		const copyBtn = installBox.querySelector("[data-copy]");
		copyBtn?.addEventListener("click", () => {
			clearTimeout(copyTimer);
			heroRoot.dataset.heroCopied = "true";
			emitPulse(stoneX, stoneY, "panos", 1.1);
			window.setTimeout(() => emitPulse(stoneX, stoneY, "models", 1.0), 140);
			triggerForallFlash();
			copyTimer = window.setTimeout(() => {
				delete heroRoot.dataset.heroCopied;
			}, 1800);
		});
	}

	// Build mathematical ∀ field lattice anchored to current viewport geometry.
	const measure = () => {
		if (!canvas || !ctx) return;
		const heroRect = heroRoot.getBoundingClientRect();
		width = Math.max(1, heroRect.width);
		height = Math.max(1, heroRect.height);
		dpr = Math.min(window.devicePixelRatio || 1, 2);
		canvas.width = Math.round(width * dpr);
		canvas.height = Math.round(height * dpr);

		if (stoneStage) {
			const sRect = stoneStage.getBoundingClientRect();
			stoneX = sRect.left - heroRect.left + sRect.width * 0.5;
			stoneY = sRect.top - heroRect.top + sRect.height * 0.5;
			stoneR = sRect.width * 0.42;
		} else {
			stoneX = width * 0.72;
			stoneY = height * 0.28;
			stoneR = 110;
		}
		if (installBox) {
			const iRect = installBox.getBoundingClientRect();
			installX = iRect.left - heroRect.left + iRect.width * 0.85;
			installY = iRect.top - heroRect.top + iRect.height * 0.35;
		}

		const step = width < 600 ? 34 : 40;
		const cols = Math.ceil(width / step) + 1;
		const rows = Math.ceil(Math.min(height, Math.max(height * 0.76, stoneY + stoneR * 2.4)) / step) + 1;
		cells = [];
		for (let r = 0; r < rows; r++) {
			for (let c = 0; c < cols; c++) {
				const x = c * step + (r % 2 ? step * 0.5 : 0);
				const y = r * step + step * 0.35;
				const dx = x - stoneX;
				const dy = y - stoneY;
				const dist = Math.hypot(dx, dy);
				if (dist < stoneR * 0.86) continue;
				const baseAngle = Math.abs(dx) < stoneR * 0.45 && y < stoneY ? 0 : dx < 0 ? LEFT_ANGLE : RIGHT_ANGLE;
				const seed = Math.abs(Math.sin(c * 12.9898 + r * 78.233) * 43758.5453) % 1;
				// Attenuate slightly behind the reading column on desktop so typography stays effortless.
				const readingMask = width >= 840 && x < width * 0.52 && y < stoneY + stoneR * 1.45 ? 0.36 : 1;
				const verticalFade = Math.max(0, 1 - Math.max(0, y - (stoneY + stoneR * 1.35)) / Math.max(180, height * 0.35));
				cells.push({
					x,
					y,
					dx,
					dy,
					dist,
					baseAngle,
					angle: baseAngle,
					energy: 0,
					seed,
					isForall: seed > 0.915,
					weight: readingMask * verticalFade,
				});
			}
		}
	};

	const updateScroll = () => {
		if (reduced.matches) {
			scrollProgress = 1;
			heroRoot.style.setProperty("--hero-scroll", "1");
			return;
		}
		const rect = heroRoot.getBoundingClientRect();
		const scrolled = Math.max(0, -rect.top);
		const span = Math.max(220, Math.min(460, window.innerHeight * 0.52));
		scrollProgress = Math.max(0, Math.min(1, scrolled / span));
		heroRoot.style.setProperty("--hero-scroll", scrollProgress.toFixed(3));
	};

	const drawFrame = (dt, isStatic = false) => {
		if (!ctx || width <= 0 || height <= 0) return;

		if (palBlend < 1) {
			palBlend = Math.min(1, palBlend + dt * 2.8);
			const blend = 1 - (1 - palBlend) ** 3;
			currentPal = {
				isLight: targetPal.isLight,
				paper: lerpRgb(currentPal.paper, targetPal.paper, blend),
				line: lerpRgb(currentPal.line, targetPal.line, blend),
				lineStrong: lerpRgb(currentPal.lineStrong, targetPal.lineStrong, blend),
				green: lerpRgb(currentPal.green, targetPal.green, blend),
				teal: lerpRgb(currentPal.teal, targetPal.teal, blend),
				azure: lerpRgb(currentPal.azure, targetPal.azure, blend),
				amber: lerpRgb(currentPal.amber, targetPal.amber, blend),
				gold: lerpRgb(currentPal.gold, targetPal.gold, blend),
				leaf: lerpRgb(currentPal.leaf, targetPal.leaf, blend),
				ink: lerpRgb(currentPal.ink, targetPal.ink, blend),
			};
		}

		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, width, height);

		const isLight = currentPal.isLight;
		const accentRgb = facetRgb(hoveredFacet || activeFacet, currentPal);
		const apexX = stoneX;
		const apexY = stoneY + stoneR * 0.66;
		const barY = stoneY - stoneR * 0.16;

		// 1. Subtle architectural ∀ projection arms radiating directly out of the stone's 63.65° channel cut.
		const armSpan = Math.max(width, height) * 0.72;
		const leftEndX = apexX - armSpan * FORALL_SLOPE;
		const leftEndY = apexY - armSpan;
		const rightEndX = apexX + armSpan * FORALL_SLOPE;
		const rightEndY = apexY - armSpan;

		const drawRay = (x1, y1, x2, y2, rgb, alpha, lineWidth = 1) => {
			const grad = ctx.createLinearGradient(x1, y1, x2, y2);
			grad.addColorStop(0, rgba(rgb, alpha));
			grad.addColorStop(0.55, rgba(rgb, alpha * 0.45));
			grad.addColorStop(1, rgba(rgb, 0));
			ctx.strokeStyle = grad;
			ctx.lineWidth = lineWidth;
			ctx.beginPath();
			ctx.moveTo(x1, y1);
			ctx.lineTo(x2, y2);
			ctx.stroke();
		};

		const rayAlpha = isLight ? 0.24 : 0.36;
		drawRay(apexX, apexY, leftEndX, leftEndY, currentPal.green, rayAlpha, 1);
		drawRay(apexX, apexY, rightEndX, rightEndY, currentPal.azure, rayAlpha, 1);
		drawRay(stoneX - stoneR * 0.72, barY, Math.max(0, stoneX - armSpan * 0.75), barY, currentPal.teal, rayAlpha * 0.7, 0.85);
		drawRay(stoneX + stoneR * 0.72, barY, Math.min(width, stoneX + armSpan * 0.75), barY, currentPal.teal, rayAlpha * 0.7, 0.85);

		// Subtle refractive prism halo right inside the stone chamber on dark theme.
		if (!isLight) {
			const breath = isStatic ? 0.5 : 0.5 + 0.5 * Math.sin(elapsed * 0.9);
			const haloR = stoneR * (1.55 + smoothOpen * 0.25);
			const halo = ctx.createRadialGradient(stoneX, stoneY, stoneR * 0.15, stoneX, stoneY, haloR);
			halo.addColorStop(0, rgba(accentRgb, 0.12 + breath * 0.05 + coreFlash * 0.1));
			halo.addColorStop(0.45, rgba(currentPal.teal, 0.055 + breath * 0.025));
			halo.addColorStop(1, rgba(currentPal.teal, 0));
			ctx.fillStyle = halo;
			ctx.beginPath();
			ctx.arc(stoneX, stoneY, haloR, 0, Math.PI * 2);
			ctx.fill();
		}

		// 2. Advance pulses & core flash.
		if (!isStatic) {
			for (let i = pulses.length - 1; i >= 0; i--) {
				const p = pulses[i];
				p.age += dt;
				p.r += dt * (460 + p.r * 0.45);
				if (p.r > p.maxR) pulses.splice(i, 1);
			}
			coreFlash = Math.max(0, coreFlash - dt * 1.4);
		}

		// 3. Draw the ∀ quantifier lattice (spring-aligned ticks + ghostly sparse ∀ vertices).
		const t = isStatic ? 2.4 : elapsed;
		const pointerSpeed = Math.hypot(pointer.vx, pointer.vy);
		ctx.lineCap = "round";
		ctx.font = '500 10.5px "IBM Plex Mono", ui-monospace, monospace';
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";

		for (let i = 0; i < cells.length; i++) {
			const cell = cells[i];
			if (cell.weight <= 0.02) continue;

			// Slow, non-repeating inward harmonic convergence tide.
			const waveA = Math.sin(cell.dist * 0.014 - t * 1.15 + cell.seed * 1.6);
			const waveB = Math.cos((cell.dx * 0.008 - cell.dy * 0.006) + t * 0.42);
			let energy = Math.max(0, (waveA * 0.55 + waveB * 0.45 - 0.08) * 0.62);
			let desiredAngle = cell.baseAngle + Math.sin(t * 0.6 + cell.seed * 6.28) * 0.08;
			let tint = cell.dx < -stoneR * 0.25 ? currentPal.green : cell.dx > stoneR * 0.25 ? currentPal.azure : currentPal.teal;

			// Pointer magnetic alignment + subtle wake.
			if (!isStatic && pointer.active) {
				const pdx = cell.x - pointer.x;
				const pdy = cell.y - pointer.y;
				const pDist = Math.hypot(pdx, pdy);
				if (pDist < 245) {
					const influence = (1 - pDist / 245) ** 2;
					const towardPointer = Math.atan2(pdy, pdx) + Math.PI * 0.5;
					desiredAngle = lerp(desiredAngle, towardPointer, influence * 0.78);
					energy = Math.min(1, energy + influence * (0.78 + Math.min(0.4, pointerSpeed * 0.015)));
					if (pDist < 125) tint = lerpRgb(tint, accentRgb, influence * 0.65);
				}
			}

			// Resonance shockwaves in triangular-blended ∀ metric.
			for (let j = 0; j < pulses.length; j++) {
				const p = pulses[j];
				const qx = cell.x - p.x;
				const qy = cell.y - p.y;
				const triMetric = Math.max(Math.abs(qx) * 0.92 + qy * 0.42, -qy * 0.95);
				const distMetric = Math.hypot(qx, qy) * 0.74 + Math.max(0, triMetric) * 0.26;
				const delta = Math.abs(distMetric - p.r);
				if (delta < 62) {
					const ring = (1 - delta / 62) * (1 - p.r / p.maxR) * p.strength;
					energy = Math.min(1.15, energy + ring * 1.15);
					desiredAngle += ring * 0.65 * (qx >= 0 ? 1 : -1);
					tint = lerpRgb(tint, facetRgb(p.colorKey, currentPal), Math.min(1, ring * 1.1));
				}
			}

			if (isStatic) {
				cell.angle = desiredAngle;
				cell.energy = energy;
			} else {
				const k = Math.min(1, dt * 8.5);
				cell.angle += (desiredAngle - cell.angle) * k;
				cell.energy += (energy - cell.energy) * Math.min(1, dt * 6.5);
			}

			const e = cell.energy;
			const baseAlpha = (isLight ? 0.2 : 0.27) * cell.weight;
			const litAlpha = Math.min(0.92, baseAlpha + e * (isLight ? 0.5 : 0.68) * cell.weight);
			const strokeColor = e > 0.12 ? lerpRgb(currentPal.lineStrong, tint, Math.min(1, e * 1.2)) : currentPal.line;

			if (cell.isForall && e > 0.22) {
				ctx.fillStyle = rgba(strokeColor, litAlpha * 0.95);
				ctx.fillText("∀", cell.x, cell.y);
			} else {
				const len = 3.4 + e * 5.6;
				const cos = Math.cos(cell.angle) * len;
				const sin = Math.sin(cell.angle) * len;
				ctx.strokeStyle = rgba(strokeColor, litAlpha);
				ctx.lineWidth = e > 0.42 ? 1.4 : 0.95;
				ctx.beginPath();
				ctx.moveTo(cell.x - cos, cell.y - sin);
				ctx.lineTo(cell.x + cos, cell.y + sin);
				ctx.stroke();
			}
		}

		// 4. Travelling convergence signals gliding along the ∀ arms into Panos's amber core.
		for (let i = 0; i < signals.length; i++) {
			const sig = signals[i];
			if (!isStatic) {
				sig.t += dt * sig.speed;
				if (sig.t >= 1) {
					sig.t -= 1;
					coreFlash = Math.min(0.75, coreFlash + 0.22);
				}
			}
			const u = sig.t;
			let sx;
			let sy;
			let col;
			if (sig.arm === 0) {
				const dist = lerp(Math.min(armSpan * 0.55, 360), stoneR * 0.95, u);
				sx = apexX - dist * FORALL_SLOPE;
				sy = apexY - dist;
				col = currentPal.green;
			} else if (sig.arm === 1) {
				const dist = lerp(Math.min(armSpan * 0.55, 360), stoneR * 0.95, u);
				sx = apexX + dist * FORALL_SLOPE;
				sy = apexY - dist;
				col = currentPal.azure;
			} else {
				const side = i % 2 === 0 ? -1 : 1;
				const dist = lerp(Math.min(armSpan * 0.42, 280), stoneR * 0.92, u);
				sx = stoneX + side * dist;
				sy = barY;
				col = currentPal.teal;
			}
			const env = Math.sin(u * Math.PI);
			if (env > 0.05) {
				ctx.fillStyle = rgba(col, env * (isLight ? 0.72 : 0.92));
				ctx.beginPath();
				ctx.arc(sx, sy, isLight ? 2.1 : 2.35, 0, Math.PI * 2);
				ctx.fill();
				if (!isLight) {
					const glow = ctx.createRadialGradient(sx, sy, 0, sx, sy, 16);
					glow.addColorStop(0, rgba(col, env * 0.45));
					glow.addColorStop(1, rgba(col, 0));
					ctx.fillStyle = glow;
					ctx.beginPath();
					ctx.arc(sx, sy, 16, 0, Math.PI * 2);
					ctx.fill();
				}
			}
		}

		// 5. Expanding curved resonance wavefronts (smooth orbital rings that never draw hard vertical seams across copy).
		for (let i = 0; i < pulses.length; i++) {
			const p = pulses[i];
			const fade = Math.max(0, 1 - p.r / p.maxR) ** 1.8 * p.strength;
			if (fade <= 0.025) continue;
			const col = facetRgb(p.colorKey, currentPal);
			ctx.strokeStyle = rgba(col, fade * (isLight ? 0.28 : 0.44));
			ctx.lineWidth = 1.15;
			ctx.setLineDash([16, 12, 4, 12]);
			ctx.lineDashOffset = -p.age * 36;
			ctx.beginPath();
			ctx.arc(p.x, p.y, p.r * 0.88, 0, Math.PI * 2);
			ctx.stroke();
			ctx.setLineDash([]);
		}

		// 6. Live reactive routing filament bridging the ∀ stone to the active pointer or focused install bar.
		const targetActive = !isStatic && (pointer.active || installFocused);
		if (targetActive) {
			const tx = pointer.active ? pointer.x : installX;
			const ty = pointer.active ? pointer.y : installY;
			const d = Math.hypot(tx - stoneX, ty - stoneY);
			if (d > stoneR * 0.85 && d < Math.max(width, height) * 0.85) {
				const fromLeft = tx < stoneX;
				const ax = stoneX + (fromLeft ? -stoneR * 0.68 : stoneR * 0.68);
				const ay = stoneY - stoneR * 0.54;
				const mx = (ax + tx) * 0.5;
				const my = Math.min(ay, ty) - Math.min(68, d * 0.16);
				const lineColor = installFocused && !pointer.active ? currentPal.green : accentRgb;

				const grad = ctx.createLinearGradient(ax, ay, tx, ty);
				grad.addColorStop(0, rgba(lineColor, isLight ? 0.42 : 0.55));
				grad.addColorStop(0.65, rgba(lineColor, isLight ? 0.2 : 0.28));
				grad.addColorStop(1, rgba(lineColor, isLight ? 0.45 : 0.6));
				ctx.strokeStyle = grad;
				ctx.lineWidth = 1.1;
				ctx.setLineDash([4, 5]);
				ctx.lineDashOffset = -t * 28;
				ctx.beginPath();
				ctx.moveTo(ax, ay);
				ctx.quadraticCurveTo(mx, my, tx, ty);
				ctx.stroke();
				ctx.setLineDash([]);

				// Single live signal travelling from the stone to the cursor.
				const bt = (t * 0.72) % 1;
				const inv = 1 - bt;
				const bx = inv * inv * ax + 2 * inv * bt * mx + bt * bt * tx;
				const by = inv * inv * ay + 2 * inv * bt * my + bt * bt * ty;
				ctx.fillStyle = rgba(lineColor, isLight ? 0.85 : 0.95);
				ctx.beginPath();
				ctx.arc(bx, by, 2.4, 0, Math.PI * 2);
				ctx.fill();

				// Quiet precision coordinate ring at cursor.
				ctx.strokeStyle = rgba(lineColor, isLight ? 0.35 : 0.45);
				ctx.lineWidth = 1;
				ctx.beginPath();
				ctx.arc(tx, ty, 7, 0, Math.PI * 2);
				ctx.stroke();
			}
		}

		// 7. Subtle amber core luminescence pulse behind the stone apex when signals converge.
		if (!isLight && coreFlash > 0.02) {
			const g = ctx.createRadialGradient(stoneX, stoneY + stoneR * 0.14, 2, stoneX, stoneY + stoneR * 0.14, stoneR * 1.15);
			g.addColorStop(0, rgba(currentPal.amber, coreFlash * 0.24));
			g.addColorStop(0.5, rgba(accentRgb, coreFlash * 0.08));
			g.addColorStop(1, rgba(currentPal.amber, 0));
			ctx.fillStyle = g;
			ctx.beginPath();
			ctx.arc(stoneX, stoneY + stoneR * 0.14, stoneR * 1.15, 0, Math.PI * 2);
			ctx.fill();
		}

		// 8. Smoothly update stone tilt & facet parting CSS variables from pointer proximity + scroll + pulses.
		if (!isStatic) {
			let targetTiltX = 0;
			let targetTiltY = 0;
			let proximityOpen = 0;
			if (pointer.active) {
				const nx = Math.max(-1, Math.min(1, (pointer.x - stoneX) / Math.max(240, stoneR * 2.6)));
				const ny = Math.max(-1, Math.min(1, (pointer.y - stoneY) / Math.max(240, stoneR * 2.6)));
				targetTiltX = -ny * 9.5;
				targetTiltY = nx * 11.5;
				const dist = Math.hypot(pointer.x - stoneX, pointer.y - stoneY);
				proximityOpen = Math.max(0, 1 - dist / Math.max(260, stoneR * 2.4)) * 0.72;
			}
			const targetOpen = Math.min(1.15, Math.max(proximityOpen, scrollProgress * 0.82, installFocused ? 0.28 : 0) + coreFlash * 0.28);
			const ease = Math.min(1, dt * 8);
			smoothTiltX += (targetTiltX - smoothTiltX) * ease;
			smoothTiltY += (targetTiltY - smoothTiltY) * ease;
			smoothOpen += (targetOpen - smoothOpen) * ease;

			heroRoot.style.setProperty("--hero-tilt-x", `${smoothTiltX.toFixed(2)}deg`);
			heroRoot.style.setProperty("--hero-tilt-y", `${smoothTiltY.toFixed(2)}deg`);
			heroRoot.style.setProperty("--hero-open", smoothOpen.toFixed(3));
			pointer.vx *= 0.86;
			pointer.vy *= 0.86;
		}
	};

	const tick = (now) => {
		rafId = 0;
		if (!inView || document.hidden || reduced.matches) return;
		const dt = lastTime ? Math.min(0.05, (now - lastTime) / 1000) : 0.016;
		lastTime = now;
		elapsed += dt;
		drawFrame(dt, false);
		rafId = requestAnimationFrame(tick);
	};

	const startLoop = () => {
		if (reduced.matches) {
			heroRoot.dataset.heroPaused = "true";
			drawFrame(0, true);
			return;
		}
		if (!inView || document.hidden) {
			heroRoot.dataset.heroPaused = "true";
			return;
		}
		delete heroRoot.dataset.heroPaused;
		if (!rafId) {
			lastTime = 0;
			rafId = requestAnimationFrame(tick);
		}
	};

	const stopLoop = () => {
		heroRoot.dataset.heroPaused = "true";
		if (rafId) {
			cancelAnimationFrame(rafId);
			rafId = 0;
		}
	};

	// Pointer tracking across hero & Act II specular top sheen.
	heroRoot.addEventListener(
		"pointermove",
		(event) => {
			if (reduced.matches) return;
			const rect = heroRoot.getBoundingClientRect();
			const x = event.clientX - rect.left;
			const y = event.clientY - rect.top;
			pointer.vx = x - pointer.lastX;
			pointer.vy = y - pointer.lastY;
			pointer.lastX = x;
			pointer.lastY = y;
			pointer.x = x;
			pointer.y = y;
			pointer.active = true;

			if (viewportEl) {
				const vRect = viewportEl.getBoundingClientRect();
				if (vRect.width > 0) {
					const pct = Math.max(0, Math.min(100, ((event.clientX - vRect.left) / vRect.width) * 100));
					heroRoot.style.setProperty("--hero-sheen-x", `${pct.toFixed(1)}%`);
				}
			}
		},
		{ passive: true },
	);
	heroRoot.addEventListener("pointerleave", () => {
		pointer.active = false;
	});

	// Scroll, Resize, Theme Toggle, Intersection, Visibility & Reduced-Motion observers.
	let scrollQueued = false;
	const onScroll = () => {
		if (scrollQueued) return;
		scrollQueued = true;
		requestAnimationFrame(() => {
			scrollQueued = false;
			updateScroll();
			if (reduced.matches) drawFrame(0, true);
		});
	};
	window.addEventListener("scroll", onScroll, { passive: true });

	if ("ResizeObserver" in window) {
		const ro = new ResizeObserver(() => {
			measure();
			updateScroll();
			drawFrame(0, reduced.matches);
		});
		ro.observe(heroRoot);
		if (stoneStage) ro.observe(stoneStage);
	} else {
		window.addEventListener("resize", () => {
			measure();
			updateScroll();
			drawFrame(0, reduced.matches);
		});
	}

	if ("IntersectionObserver" in window) {
		const io = new IntersectionObserver(
			(entries) => {
				inView = entries.some((entry) => entry.isIntersecting);
				if (inView) startLoop();
				else stopLoop();
			},
			{ threshold: 0.01 },
		);
		io.observe(heroRoot);
	}

	document.addEventListener("visibilitychange", () => {
		if (document.hidden) stopLoop();
		else startLoop();
	});

	// React live to Light / Dark theme switching with an expanding chromatic wave.
	const themeObserver = new MutationObserver(() => {
		targetPal = readPalette();
		if (reduced.matches) {
			currentPal = targetPal;
			palBlend = 1;
			drawFrame(0, true);
		} else {
			palBlend = 0;
			emitPulse(stoneX, stoneY, activeFacet, 1.15);
		}
	});
	themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

	// Opening act sequence vs static reduced-motion boot.
	const applyMotionMode = () => {
		clearTimeout(introTimer);
		measure();
		updateScroll();
		if (reduced.matches) {
			stopLoop();
			heroRoot.dataset.heroIntro = "static";
			heroRoot.style.setProperty("--hero-tilt-x", "0deg");
			heroRoot.style.setProperty("--hero-tilt-y", "0deg");
			heroRoot.style.setProperty("--hero-open", "0.18");
			heroRoot.style.setProperty("--hero-scroll", "1");
			pulses.length = 0;
			drawFrame(0, true);
			return;
		}
		heroRoot.dataset.heroIntro = "play";
		emitPulse(stoneX, stoneY, "models", 0.75);
		introTimer = window.setTimeout(() => {
			emitPulse(stoneX, stoneY, "panos", 1.0);
			heroRoot.dataset.heroIntro = "live";
		}, 920);
		startLoop();
	};

	reduced.addEventListener("change", applyMotionMode);
	applyMotionMode();
})();
