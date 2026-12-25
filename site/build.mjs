#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, posix, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { cardFile, headlines } from "./cards/catalog.mjs";
import { docsHome } from "./docs-home.mjs";
import { FACETS } from "./js/docs-scene.js";
import { cells, drawing, inset, OUTLINES, outlinePath, room } from "./js/hub-mark.js";
import { checkPolicy } from "./policy.mjs";
import { checkState, researchArticle, researchFront } from "./research-page.mjs";
import { fontFiles, siteType } from "./tokens.mjs";
import * as markedModule from "./vendor/marked.min.js";

const marked = markedModule.default ?? globalThis.marked;
const root = dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({
	options: {
		out: { type: "string" },
		revision: { type: "string" },
		review: { type: "boolean", default: false },
		specimen: { type: "boolean", default: false },
	},
});
// A review build adds the unregistered manuscripts in content/drafts. It must
// name its own output so drafts can never enter the public directory.
if (values.review && !values.out) throw new Error("A review build needs --out; drafts never enter site/public.");
// The design specimen shows every component in the real CSS. It is built only on request, into its own
// output, unlisted and unindexed, so it never reaches the published site.
if (values.specimen && !values.out)
	throw new Error("A specimen build needs --out; the specimen never enters site/public.");
if (values.revision && !/^[a-f0-9]{40}$/.test(values.revision))
	throw new Error("Site revision must be a full Git commit.");
const out = resolve(values.out ?? join(root, "public"));
if (out === "/" || out === root || root.startsWith(`${out}/`)) throw new Error("Output must not replace source files.");
await checkPolicy();
const read = (name) => readFile(join(root, name), "utf8");
const product = JSON.parse(await read("product.json"));
// product.version is always the release line (e.g. 0.9.9). product.publishedVersion carries the exact
// released version (e.g. 0.9.9-rc.2 during an RC, 0.9.9 at final), stamped by scripts/release/build.mjs.
const isReleaseCandidate = /^\d+\.\d+\.\d+-rc\.\d+$/u.test(product.publishedVersion ?? "");
const versionBadge = isReleaseCandidate
	? ' <span aria-hidden="true">·</span> <span class="tag release-rc">release candidate</span>'
	: "";
const brand = JSON.parse(await read("design-system.json"));
const siteFaces = await siteType();
const manifest = JSON.parse(await read("content/docs-manifest.json"));
const index = JSON.parse(await read("content/index.json"));
const catalog = JSON.parse(await read("public-docs.json"));
const captures = JSON.parse(await read("content/captures.json")).captures;
const guideDiagrams = JSON.parse(await read("content/guide-diagrams.json")).diagrams;
const tutorials = JSON.parse(await read("content/tutorials.json"));
if (values.review)
	for (const item of JSON.parse(await read("content/drafts/review-catalog.json")).articles)
		tutorials.push({ ...item, draft: true });
const research = JSON.parse(await read("content/research.json"));
// The order of the entry page: eight steps, each with its guides and its tutorials.
const steps = JSON.parse(await read("content/steps.json")).steps;
const hubCatalog = JSON.parse(await read("content/hub-catalog.json"));
const collections = [
	{
		id: "tutorials",
		label: "Tutorials",
		listing: "/docs.html#tutorials",
		items: tutorials,
	},
	{
		id: "research",
		label: "Research",
		listing: "/research.html",
		items: research,
	},
];
const articles = collections.flatMap((collection) =>
	collection.items.map((item) => ({
		...item,
		collection,
		url: `/${collection.id}/${item.slug}.html`,
		folder: item.draft ? "content/drafts" : `content/${collection.id}`,
	})),
);
// Follow the entry page's eight steps, then the remaining rows of its grouped catalogs.
function readingOrder(items, group, key, featured) {
	const groups = [...new Set(items.map((item) => item[group]))];
	const catalog = groups.flatMap((name) => items.filter((item) => item[group] === name));
	const byId = new Map(catalog.map((item) => [item[key], item]));
	return [...new Set([...featured, ...byId.keys()])].map((id) => {
		if (!byId.has(id)) throw new Error(`content/steps.json names an unpublished article: ${id}`);
		return byId.get(id);
	});
}
const tutorialSteps = new Map(steps.flatMap((step) => step.tutorials.map((slug) => [slug, step])));
const guideOrder = readingOrder(
	index,
	"group",
	"path",
	steps.flatMap((step) => step.guides),
);
const tutorialOrder = readingOrder(
	articles.filter((item) => item.collection.id === "tutorials" && !item.draft),
	"category",
	"slug",
	tutorialSteps.keys(),
);
const related = new Map();
for (const item of [...tutorialOrder, ...articles.filter((item) => !tutorialOrder.includes(item))]) {
	const step = item.collection.id === "tutorials" && tutorialSteps.get(item.slug);
	const guides = new Set([...(step?.guides ?? []), ...(item.guides ?? [])]);
	for (const path of guides) {
		if (!index.some((doc) => doc.path === path)) throw new Error(`Article ${item.slug} names an unknown guide: ${path}`);
		if (!item.draft) related.set(path, [...(related.get(path) ?? []), item]);
	}
}
for (const [id, item] of Object.entries(captures)) {
	for (const key of ["image", "original", "alt", "caption", "label", "interface", "version", "capturedAt", "source"])
		if (!item[key]) throw new Error(`Capture ${id} is missing ${key}.`);
	if (!/^assets\/[a-z0-9/.-]+\.webp$/.test(item.image) || !/^assets\/[a-z0-9/.-]+\.png$/.test(item.original))
		throw new Error(`Capture ${id} must name a WebP image and its PNG original under assets/.`);
	await readFile(join(root, item.image));
	await readFile(join(root, item.original));
	// A recorded capture: the still above is its poster, rendered from the cast at `posterAt`.
	if (item.cast) {
		if (
			!/^assets\/casts\/[a-z0-9-]+\.cast$/.test(item.cast) ||
			!/^assets\/casts\/[a-z0-9-]+\.txt$/.test(item.transcript ?? "") ||
			![item.cols, item.rows, item.duration, item.posterAt].every((n) => Number.isFinite(n) && n >= 0)
		)
			throw new Error(`Capture ${id} names a cast without its transcript, size, duration, or poster time.`);
		await readFile(join(root, item.cast));
		item.transcriptText = (await readFile(join(root, item.transcript), "utf8")).trimEnd();
	}
}
for (const item of articles) {
	if (item.cover && !captures[item.cover]) throw new Error(`Tutorial ${item.slug} names an unknown cover capture.`);
	if (item.cover)
		Object.assign(item, {
			image: `/${captures[item.cover].image}`,
			width: captures[item.cover].width,
			height: captures[item.cover].height,
			alt: captures[item.cover].alt,
		});
}
const redirects = JSON.parse(await read("redirects.json"));
const imageVariants = JSON.parse(await read("image-variants.json"));
const social = JSON.parse(await read("social-images.json"));
for (const [id, item] of Object.entries(social.images)) {
	if (!captures[id] || item.source !== captures[id].original || !/^assets\/social\/[a-z0-9-]+\.png$/.test(item.path))
		throw new Error(`Social preview ${id} must be generated from its capture; run python3 site/image-variants.py.`);
	if (
		createHash("sha256")
			.update(await readFile(join(root, item.path)))
			.digest("hex") !== item.sha256
	)
		throw new Error(`Social preview changed; regenerate image variants: ${item.path}`);
}
for (const item of articles)
	if (item.cover && !social.images[item.cover])
		throw new Error(`Article ${item.slug} has no social preview; run python3 site/image-variants.py --social.`);
if (!social.images[social.default]) throw new Error("The default social preview is missing.");
// Link unfurlers read static HTML without a visitor's theme setting. Publish both exports and name
// the site's default in the metadata. Keep article captures separate from the illustrated cards.
const pageCards = Object.fromEntries(
	Object.entries(headlines).map(([name, title]) => [
		name,
		{
			path: `assets/${cardFile(name, brand.defaultTheme)}`,
			width: 1200,
			height: 630,
			alt: `PanCode: ${title.replaceAll("\n", " ")}`,
		},
	]),
);
// Every research article has a share picture of its own, rendered by render-covers.mjs.
for (const { slug, title } of research)
	pageCards[`research/${slug}`] = {
		path: `assets/research/${slug}-share.png`,
		width: 1200,
		height: 630,
		alt: `PanCode research: ${title}`,
	};
// product.json "pages" maps a top-level URL to its title, description and optional share card (a scene
// or a capture in social-images.json); an entry overrides what the build would otherwise write. A listed
// page that no other part of this build writes is built from the template of the same name, so a new page is
// a template plus an entry here.
const pageMeta = product.pages ?? {};
for (const [path, meta] of Object.entries(pageMeta)) {
	if (!/^\/(?:[a-z0-9-]+\.html)?$/.test(path)) throw new Error(`product.json pages: ${path} is not a top-level page.`);
	for (const key of Object.keys(meta))
		if (!["title", "description", "preview"].includes(key))
			throw new Error(`product.json pages ${path}: unknown key ${key}.`);
	if (!meta.title || !meta.description) throw new Error(`product.json pages ${path}: needs a title and a description.`);
	if (meta.preview && !pageCards[meta.preview] && !social.images[meta.preview])
		throw new Error(`product.json pages ${path}: preview ${meta.preview} has no social image.`);
}
// Sitemap lastmod and article dateModified come from the last commit that
// touched a page's sources. Without Git history (a deploy snapshot) they are omitted.
// product.json counts only when its version changes, the one field page text shows.
const productVersion = ["-G", '"version":', "--", "product.json"];
function lastModified(files) {
	const plain = files.filter((file) => file !== "product.json");
	const queries = [
		...(plain.length ? [["--", ...plain]] : []),
		...(files.includes("product.json") ? [productVersion] : []),
	];
	try {
		const dates = queries
			.map((query) =>
				execFileSync("git", ["log", "-1", "--format=%cI", ...query], {
					cwd: root,
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
				}).trim(),
			)
			.filter(Boolean);
		return dates.length ? dates.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a)) : null;
	} catch {
		return null;
	}
}
// The first commit that added any of a page's sources at its public path. Older
// drafts elsewhere were not published, so renames are not followed.
function firstPublished(files) {
	try {
		const dates = execFileSync("git", ["log", "--diff-filter=A", "--format=%cI", "--", ...files], {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		})
			.split("\n")
			.filter(Boolean);
		return dates.length ? dates.reduce((a, b) => (Date.parse(b) < Date.parse(a) ? b : a)) : null;
	} catch {
		return null;
	}
}
// The visible date is the commit's own calendar day, so no time zone shifts it.
function updatedOn(lastmod) {
	const [year, month, day] = lastmod.slice(0, 10).split("-").map(Number);
	const label = new Date(Date.UTC(year, month - 1, day)).toLocaleDateString("en-US", {
		year: "numeric",
		month: "long",
		day: "numeric",
		timeZone: "UTC",
	});
	return `<time datetime="${lastmod}">${label}</time>`;
}
for (const [source, item] of Object.entries(imageVariants)) {
	for (const asset of [{ path: source, sha256: item.sha256 }, ...item.variants]) {
		if (!/^assets\/[a-z0-9/.-]+$/.test(asset.path)) throw new Error("Invalid responsive asset path.");
		const bytes = await readFile(join(root, asset.path));
		if (createHash("sha256").update(bytes).digest("hex") !== asset.sha256)
			throw new Error(`Responsive asset changed; regenerate image variants: ${asset.path}`);
	}
}
for (const [path, target] of Object.entries(redirects)) {
	if (!/^\/[a-z0-9/.-]+\.html$/.test(path) || !/^\/[a-z0-9/.-]*(?:#[a-z0-9_-]+)?$/.test(target))
		throw new Error("Redirects must be static local URLs.");
}
const escapeHtml = (text) =>
	String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const docUrl = (path) => (path === "README.md" ? "/docs/install.html" : `/docs/${path.replace(/\.md$/, ".html")}`);
const source = manifest.source;
if (source.version !== product.version) throw new Error("Documentation and site source versions differ.");
if (source.mode === "tree" ? source.commit !== undefined : !/^[a-f0-9]{40}$/.test(source.commit))
	throw new Error("Documentation source commit is invalid.");
if (JSON.stringify(index.map((item) => item.path)) !== JSON.stringify(catalog.map((item) => item.path)))
	throw new Error("Documentation index differs from the public allowlist.");
if (manifest.files.length !== catalog.length)
	throw new Error("Documentation manifest differs from the public allowlist.");
// linkRef points reader-facing source links at a public ref while the pinned
// documentation commit is not published yet; the manifest keeps the real pin.
const ref = (product.linkRef ?? source.ref).split("/").map(encodeURIComponent).join("/");
const repository = product.repository.replace(/\/$/, "");
// The badge's release-notes link: the CHANGELOG section of this version, by GitHub's heading anchor. A changelog
// without that section leaves the badge without the link.
const changelog = await readFile(join(root, "..", "CHANGELOG.md"), "utf8");
const changelogLines = changelog.split("\n");
const releaseHeading = (
	(product.publishedVersion
		? changelogLines.find((line) => line.startsWith(`## ${product.publishedVersion} `))
		: undefined) ?? changelogLines.find((line) => line.startsWith(`## ${product.version} `))
)?.slice(3);
const releaseNotes =
	releaseHeading &&
	`${repository}/blob/${ref}/CHANGELOG.md#${releaseHeading
		.toLowerCase()
		.replace(/[^\w\- ]/g, "")
		.replaceAll(" ", "-")}`;
// content/thanks.json: the papers PanCode thanks, listed plainly as <!-- thanks-list -->. Each entry is an
// arXiv paper with its own title, authors and year, checked against its abstract page before it is added.
const thanks = await read("content/thanks.json").then(JSON.parse, (error) => {
	if (error.code === "ENOENT") return null;
	throw error;
});
if (thanks) {
	if (!Array.isArray(thanks)) throw new Error("content/thanks.json must be a list of papers.");
	const seen = new Set();
	for (const paper of thanks) {
		const id = paper.arxiv_id;
		if (!/^\d{4}\.\d{4,5}$/.test(id ?? "") || seen.has(id))
			throw new Error(`content/thanks.json: invalid or repeated arxiv_id ${id}.`);
		seen.add(id);
		if (paper.url !== `https://arxiv.org/abs/${id}`)
			throw new Error(`content/thanks.json ${id}: url must be https://arxiv.org/abs/${id}.`);
		if (typeof paper.title !== "string" || !paper.title.trim()) throw new Error(`content/thanks.json ${id}: no title.`);
		if (!Array.isArray(paper.authors) || !paper.authors.length || paper.authors.some((name) => !String(name).trim()))
			throw new Error(`content/thanks.json ${id}: authors must be a list of names.`);
		// An arXiv id starts with the year and month of first submission; a paper is not from before it.
		if (!Number.isInteger(paper.year) || paper.year < 2000 + Number(id.slice(0, 2)))
			throw new Error(`content/thanks.json ${id}: year must be a number no earlier than its arXiv id.`);
	}
}
const authorList = (names) =>
	names.length < 3 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
const thanksList = (path) => {
	if (!thanks) throw new Error(`${path} shows the thanks list, but content/thanks.json does not exist.`);
	return `<ol class="links">${thanks
		.map(
			(paper) =>
				`<li><a href="${paper.url}"><cite>${escapeHtml(paper.title)}</cite></a><p>${escapeHtml(authorList(paper.authors))} · ${paper.year} · arXiv:${paper.arxiv_id}</p></li>`,
		)
		.join("")}</ol>`;
};
// <!-- command: TEXT --> is one command on one line with its Copy button, as the overview's install line.
// Slots any page template may use; the FAQ's structured data reads the same expanded text.
const expandSlots = (html, path) =>
	html
		.replace(/<!--\s*command:\s*([\s\S]*?)\s*-->/g, (_, text) => commandLine(text))
		.replace(/<!--\s*thanks-list\s*-->/g, () => thanksList(path));
const commandLine = (text) => {
	const command = text.trim();
	return `<div class="command-line"><code tabindex="0">${escapeHtml(command)}</code><button type="button" data-copy="${escapeHtml(command)}" aria-label="Copy ${escapeHtml(command)}" hidden>Copy</button></div>`;
};
const sourceMap = new Map([
	...index.map((item) => [item.source, docUrl(item.path)]),
	...articles.map((item) => [`site/${item.folder}/${item.source}`, item.url]),
]);
const slug = (text) =>
	text
		.replace(/<[^>]+>/g, "")
		.replace(/&[^;]+;/g, "")
		.toLowerCase()
		.trim()
		.replace(/[^\p{L}\p{N}\s_-]/gu, "")
		.replace(/\s/g, "-");
const anchors = new Map();
for (const item of [
	...index.map((item) => ({ source: item.source, file: `content/docs/${item.path}` })),
	...articles.map((item) => ({ source: `site/${item.folder}/${item.source}`, file: `${item.folder}/${item.source}` })),
]) {
	const tokens = marked.lexer(await read(item.file));
	anchors.set(
		item.source,
		new Set(tokens.filter((token) => token.type === "heading").map((token) => slug(marked.parseInline(token.text)))),
	);
}
const partials = await read("partials.html");
// Drawings under art/ are inlined where a template or partial names them with
// <!-- art:<name> -->, so the page's classes and CSS variables colour them.
const artDir = join(root, "art");
const art = new Map(
	await Promise.all(
		(await readdir(artDir).catch(() => []))
			.filter((name) => name.endsWith(".svg"))
			.map(async (name) => [name.slice(0, -4), (await readFile(join(artDir, name), "utf8")).trim()]),
	),
);
function inlineArt(html, path) {
	return html.replace(/<!--\s*art:([a-z0-9-]+)\s*-->/g, (_, name) => {
		if (!art.has(name)) throw new Error(`${path} names art:${name}, but site/art/${name}.svg does not exist.`);
		return art.get(name);
	});
}
const mast = partials.match(/<header class="mast">[\s\S]*?<\/header>/)[0];
const footer = partials.match(/<footer class="foot">[\s\S]*?<\/footer>/)[0];
const urls = [];
// Pages that embed a recording; only they get the player, its stylesheet, and its policy.
const castPages = [];

function responsiveImages(html, path) {
	return html.replace(/<img\b[^>]+>/g, (tag) => {
		const source = tag.match(/src="\/([^"]+)"/)?.[1];
		const item = imageVariants[source];
		if (!item) return tag;
		const pancode = source === "assets/brand/pancode-mark.webp";
		const guide = articles.some((item) => item.url === path);
		const article = guide || path.startsWith("/docs");
		// An image that states its own sizes keeps them. Brand marks render at .brand img sizes; listing
		// cards subtract the 1rem padding and 1px border around each card image from the column width.
		const sizes = tag.match(/\ssizes="([^"]+)"/)?.[1]
			? ""
			: pancode
				? "(max-width: 600px) 27px, 32px"
				: guide
					? "(max-width: 600px) calc(100vw - 40px), (max-width: 1100px) calc(100vw - 64px), 1000px"
					: article
						? "(max-width: 600px) calc(100vw - 40px), (max-width: 850px) calc(100vw - 64px), 760px"
						: "(max-width: 600px) calc(100vw - 74px), (max-width: 1100px) calc(50vw - 90px), (max-width: 1344px) calc(50vw - 106px), 566px";
		const srcset = [...item.variants, { path: source, width: item.width }]
			.map((v) => `/${v.path} ${v.width}w`)
			.join(", ");
		if (pancode) tag = tag.replace(`src="/${source}"`, `src="/${item.variants.find((v) => v.width === 64).path}"`);
		if (!/\bwidth=/.test(tag)) tag = tag.replace("<img", `<img width="${item.width}" height="${item.height}"`);
		return tag
			.replace(/\s*\/?>(?=$)/, ` srcset="${srcset}"${sizes && ` sizes="${sizes}"`} decoding="async">`)
			.replace(/ decoding="async"(?=[\s\S]* decoding="async")/, "");
	});
}
// The theme must apply before first paint, and an external script would block
// rendering for a round trip. It is inlined and allowed by its exact hash.
const themeScript = (await read("js/theme.js")).trim();
const themeHash = `'sha256-${createHash("sha256").update(themeScript).digest("base64")}'`;
// Google Analytics 4 runs only when product.json names a measurement id. Its
// loader is the one remote script the policy allows; collection goes to
// google-analytics.com. Without an id no page carries the tag or these origins.
const analyticsId = product.analytics?.ga4 ?? "";
if (!/^(?:G-[A-Z0-9]+)?$/.test(analyticsId))
	throw new Error("product.json analytics.ga4 must be empty or a GA4 measurement id (G-...).");
const analyticsOrigins = analyticsId
	? {
			script: " https://www.googletagmanager.com",
			img: " https://*.google-analytics.com https://*.googletagmanager.com",
			connect: " https://*.google-analytics.com https://*.analytics.google.com https://www.googletagmanager.com",
		}
	: { script: "", img: "", connect: "" };
// The consent banner ships hidden on every page when analytics is on; analytics.js
// shows it until the visitor chooses. It sits fixed at the foot of the viewport but
// first in the tab order after the skip link, so a keyboard reaches it at once.
const consent = analyticsId ? partials.match(/<section class="consent"[\s\S]*?<\/section>/)[0] : "";
// GitHub Pages sends no custom headers, so each page carries its policy in a
// meta tag, allowing the inlined theme script by its exact hash. frame-ancestors
// is not honored in a meta tag.
const contentSecurityPolicy = `default-src 'self'; script-src 'self' ${themeHash}${analyticsOrigins.script}; style-src 'self'; img-src 'self' data:${analyticsOrigins.img}; font-src 'self'; connect-src 'self'${analyticsOrigins.connect}; frame-src https://www.youtube-nocookie.com; object-src 'none'; base-uri 'self'; form-action 'none'`;
// The terminal player compiles WebAssembly, which only pages embedding a recording allow.
const castContentSecurityPolicy = contentSecurityPolicy.replace(
	"script-src 'self'",
	"script-src 'self' 'wasm-unsafe-eval'",
);
// Whitespace and comment removal only; strings are copied untouched, and spaces
// around operators such as + and - stay, so calc() and selectors keep meaning.
// A first visit follows the system. The inline script does that through data-theme; without JavaScript no theme is set, so
// every light rule is repeated for a page with no theme on a light system.
function followSystem(css) {
	return css.replace(/([^{};]*html\[data-theme="light"\][^{};]*)\{([^{}]*)\}/g, (rule, selectors, body) => {
		const unset = selectors
			.split(/,(?![^(]*\))/)
			.filter((selector) => selector.includes('html[data-theme="light"]'))
			.map((selector) => selector.trim().replace('html[data-theme="light"]', "html:not([data-theme])"));
		return `${rule}@media (prefers-color-scheme:light){${unset.join()}{${body}}}`;
	});
}
function minifyCss(css) {
	let result = "";
	let text = "";
	const flush = () => {
		result += text
			.replace(/\s+/g, " ")
			.replace(/ ?([{};,>]) ?/g, "$1")
			.replace(/: /g, ":")
			.replace(/;}/g, "}");
		text = "";
	};
	for (let i = 0; i < css.length; ) {
		if (css.startsWith("/*", i)) {
			const end = css.indexOf("*/", i + 2);
			i = end < 0 ? css.length : end + 2;
			text += " ";
		} else if (css[i] === '"' || css[i] === "'") {
			let end = i + 1;
			while (end < css.length && css[end] !== css[i]) end += css[end] === "\\" ? 2 : 1;
			flush();
			result += css.slice(i, end + 1);
			i = end + 1;
		} else text += css[i++];
	}
	flush();
	return `${followSystem(result.trim())}\n`;
}
const titleSuffix = / · PanCode(?: docs)?$/;
// The paper colour the page shows without JavaScript under each colour-scheme
// preference; the theme script then sets both to the theme it applied.
const paperFor = (scheme) =>
	brand.palette[
		brand.themes[brand.defaultTheme === "system" ? scheme : brand.defaultTheme === "light" ? "light" : "dark"].paper
	];
const themeColors = ["light", "dark"]
	.map(
		(scheme) =>
			`<meta name="theme-color" media="(prefers-color-scheme: ${scheme})" content="${escapeHtml(paperFor(scheme))}">`,
	)
	.join("");
// A page title keeps the product name once.
const pageTitle = (title) => (title.includes("PanCode") ? title : `${title} · PanCode`);
const founder = {
	"@type": "Person",
	"@id": `${product.origin}/#founder`,
	name: "Anthony Kougkas",
	url: "https://akougkas.io/",
	jobTitle: "Founder, Panmorphic",
	sameAs: ["https://github.com/akougkas", "https://www.linkedin.com/in/anthonykougkas/"],
};
const publisher = {
	"@type": "Organization",
	"@id": `${product.origin}/#publisher`,
	name: "Panmorphic",
	url: `${product.origin}/`,
	sameAs: ["https://panmorphic.io/", "https://github.com/panmorphic"],
	founder: { "@id": founder["@id"] },
};
const plainText = (html) =>
	html
		.replace(/<[^>]+>/g, "")
		.replace(/&(amp|lt|gt|quot|#39);/g, (_, name) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[name])
		.replace(/\s+/g, " ")
		.trim();
function head(
	path,
	title,
	description,
	type = "WebPage",
	{ lastmod = null, published = null, preview, cast = false } = {},
) {
	const url = `${product.origin}${path}`;
	const article = articles.find((item) => item.url === path);
	preview ??= article ? (article.collection.id === "research" ? "research" : "docs") : "landing";
	const image = pageCards[preview] ?? social.images[preview];
	const imageUrl = `${product.origin}/${image.path}`;
	const imageAlt = image.alt ?? captures[preview].caption;
	const graph = {
		"@context": "https://schema.org",
		"@graph": [
			{
				"@type": "WebSite",
				"@id": `${product.origin}/#site`,
				name: "PanCode",
				url: `${product.origin}/`,
				description: product.description,
				inLanguage: "en",
				publisher: { "@id": publisher["@id"] },
				copyrightHolder: { "@id": founder["@id"] },
				copyrightYear: 2026,
			},
			{
				"@type": type,
				"@id": `${url}#page`,
				name: title,
				description,
				url,
				isPartOf: { "@id": `${product.origin}/#site` },
				inLanguage: "en",
				primaryImageOfPage: { "@type": "ImageObject", url: imageUrl, width: image.width, height: image.height },
				...(published ? { datePublished: published } : {}),
				...(lastmod ? { dateModified: lastmod } : {}),
			},
			publisher,
			founder,
		],
	};
	const page = graph["@graph"][1];
	if (type === "Article" || type === "TechArticle") {
		page.headline = title.replace(titleSuffix, "");
		page.mainEntityOfPage = url;
		page.author =
			!article?.author || article.author === founder.name
				? { "@id": founder["@id"] }
				: { "@type": "Person", name: article.author };
		page.publisher = { "@id": publisher["@id"] };
		page.image = [imageUrl, ...(article?.image ? [`${product.origin}${article.image}`] : [])];
		page.about = { "@id": `${product.origin}/#application` };
	}
	if (path !== "/" && path !== "/404.html") {
		const parent = path.startsWith("/docs/")
			? { name: "Docs", path: "/docs.html" }
			: article
				? { name: article.collection.label, path: article.collection.listing }
				: null;
		const crumbs = [
			{ name: "PanCode", path: "/" },
			...(parent ? [parent] : []),
			{ name: title.replace(titleSuffix, ""), path },
		];
		graph["@graph"].push({
			"@type": "BreadcrumbList",
			"@id": `${url}#breadcrumbs`,
			itemListElement: crumbs.map((crumb, i) => ({
				"@type": "ListItem",
				position: i + 1,
				name: crumb.name,
				item: `${product.origin}${crumb.path}`,
			})),
		});
		page.breadcrumb = { "@id": `${url}#breadcrumbs` };
	}
	if (path === "/") {
		graph["@graph"].push({
			"@type": "SoftwareSourceCode",
			name: "PanCode",
			codeRepository: repository,
			programmingLanguage: "TypeScript",
			version: product.version,
			license: `${repository}/blob/main/LICENSE`,
			author: { "@id": publisher["@id"] },
			publisher: { "@id": publisher["@id"] },
			targetProduct: { "@id": `${url}#application` },
		});
		graph["@graph"].push({
			"@type": "SoftwareApplication",
			"@id": `${url}#application`,
			name: product.name,
			url,
			description: product.description,
			applicationCategory: "DeveloperApplication",
			applicationSubCategory: "Coding agent",
			operatingSystem: "Linux, macOS, Windows",
			...(product.publishedVersion ? { softwareVersion: product.publishedVersion } : {}),
			downloadUrl: "https://www.npmjs.com/package/@panmorphic/pancode",
			installUrl: `${url}#start`,
			softwareHelp: { "@type": "CreativeWork", url: `${product.origin}/docs.html` },
			license: `${repository}/blob/main/LICENSE`,
			isAccessibleForFree: true,
			offers: { "@type": "Offer", price: "0", priceCurrency: "USD", url: `${url}#start` },
			author: { "@id": publisher["@id"] },
			publisher: { "@id": publisher["@id"] },
			image: imageUrl,
			screenshot: ["tui-verify", social.default].map((id) => ({
				"@type": "ImageObject",
				url: `${product.origin}/${captures[id].original}`,
				caption: captures[id].alt,
			})),
		});
	}
	return `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${cast ? castContentSecurityPolicy : contentSecurityPolicy}"><meta name="referrer" content="strict-origin-when-cross-origin">
<title>${escapeHtml(title)}</title><meta name="description" content="${escapeHtml(description)}"><meta name="color-scheme" content="dark light"><meta name="pancode-default-theme" content="${escapeHtml(brand.defaultTheme)}">${themeColors}
<link rel="canonical" href="${url}"><link rel="manifest" href="/site.webmanifest"><link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48"><link rel="icon" href="/assets/brand/pancode-mark-small.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="/assets/responsive/pancode-icon-180.png" sizes="180x180"><link rel="author" href="/humans.txt">
${path === "/404.html" ? "" : siteFaces.preload.map((name) => `<link rel="preload" href="/assets/fonts/${name}" as="font" type="font/woff2" crossorigin>`).join("")}
<link rel="stylesheet" href="/css/site.css"><script>${themeScript}</script>${analyticsId ? `<script src="/js/analytics.js" data-ga4="${analyticsId}" defer></script>` : ""}${cast ? `<script src="/js/cast.js" data-player-src="/assets/player/asciinema-player.min.js" data-player-css="/assets/player/asciinema-player.css" data-cast-css="/css/cast.css" defer></script>` : ""}
<meta property="og:locale" content="en_US"><meta property="og:site_name" content="${escapeHtml(product.name)}"><meta property="og:type" content="${type === "Article" || type === "TechArticle" ? "article" : "website"}"><meta property="og:url" content="${url}"><meta property="og:title" content="${escapeHtml(title)}"><meta property="og:description" content="${escapeHtml(description)}"><meta property="og:image" content="${imageUrl}"><meta property="og:image:type" content="image/png"><meta property="og:image:width" content="${image.width}"><meta property="og:image:height" content="${image.height}"><meta property="og:image:alt" content="${escapeHtml(imageAlt)}">${published && type !== "WebPage" ? `<meta property="article:published_time" content="${published}">` : ""}${lastmod && type !== "WebPage" ? `<meta property="article:modified_time" content="${lastmod}">` : ""}
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${escapeHtml(title)}"><meta name="twitter:description" content="${escapeHtml(description)}"><meta name="twitter:image" content="${imageUrl}"><meta name="twitter:image:alt" content="${escapeHtml(imageAlt)}">
<meta name="robots" content="${["/404.html", "/specimen.html"].includes(path) ? "noindex" : "index,follow,max-image-preview:large,max-snippet:-1"}"><script type="application/ld+json">${JSON.stringify(graph).replace(/</g, "\\u003c")}</script>`;
}
function shell(html, path, title, description, type, options) {
	const active = /^\/(?:docs|tutorials)\//.test(path)
		? "/docs.html"
		: (articles.find((item) => item.url === path)?.collection.listing ?? path);
	const header = mast.replace(/href="(\/|\/docs.html|\/research.html|\/hub.html)"/g, (all, href) =>
		href === active ? `${all} aria-current="page"` : all,
	);
	let number = 0;
	const result = inlineArt(
		expandSlots(html, path)
			.replace("<!-- site-header -->", consent + header)
			.replace("<!-- site-footer -->", footer),
		path,
	)
		.replace("<!-- site-head -->", head(path, title, description, type, options))
		.replaceAll("<!-- version -->", escapeHtml(product.version))
		.replaceAll("<!-- version-badge -->", versionBadge)
		.replaceAll("<!-- published-version -->", escapeHtml(product.publishedVersion))
		.replace("<!-- version-source -->", `${repository}/tree/${ref}`)
		.replace(/ ?<a class="release" href="<!-- release-notes -->">[\s\S]*?<\/a>/, (link) =>
			releaseNotes ? link.replace("<!-- release-notes -->", releaseNotes) : "",
		)
		.replaceAll("<!-- source-blob -->", `${repository}/blob/${ref}`)
		// Open and close together: a transcript <pre> carries a class and must not gain a stray </div>.
		.replace(
			/<pre(?: data-label="([^"]*)")?>([\s\S]*?)<\/pre>/g,
			(_, label, body) =>
				`<div class="code-block">${label ? `<p class="code-label eyebrow">${label}</p>` : ""}<pre tabindex="0" aria-label="Code example ${++number}">${body}</pre></div>`,
		)
		// A link's words say where it goes; an arrow after them says nothing more.
		.replace(/ ?(?:<span aria-hidden="true">[↗→←↓]<\/span>|[↗→←↓](?=<\/a>))/g, "");
	return responsiveImages(result, path);
}
// The code fence open after `line`, given the fence open before it, so
// directive syntax shown inside a code example stays literal.
function fence(line, open) {
	const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
	if (!marker) return open;
	if (!open) return marker;
	return marker[0] === open[0] && marker.length >= open.length && line.trim() === marker ? null : open;
}
// The lines of the directive opened at `start`, up to its own closing `:::`.
// A block such as steps may contain a nested directive, usually a capture.
function directiveBody(lines, start) {
	const inner = [];
	for (let i = start + 1, depth = 0, code = null; i < lines.length; i++) {
		if (!code && /^:::\s*[a-z]+/.test(lines[i])) depth++;
		else if (!code && lines[i].trim() === ":::" && depth-- === 0) break;
		code = fence(lines[i], code);
		inner.push(lines[i]);
	}
	return inner;
}
// Guide directives: a line `::: name arguments` opens a block and `:::`
// closes it. The body is Markdown and may include other directives.
function directives(markdown, render) {
	const lines = markdown.split("\n");
	let html = "";
	let buffer = [];
	const flush = () => {
		if (buffer.join("").trim()) html += render(buffer.join("\n"));
		buffer = [];
	};
	for (let i = 0, code = null; i < lines.length; i++) {
		const open = !code && lines[i].match(/^:::\s*([a-z]+)(?:\s+(.*))?$/);
		if (!open) {
			code = fence(lines[i], code);
			buffer.push(lines[i]);
			continue;
		}
		flush();
		const inner = directiveBody(lines, i);
		i += inner.length + 1;
		if (i >= lines.length) throw new Error(`Unclosed guide directive: ${open[1]}`);
		html += directive(open[1], (open[2] ?? "").trim(), inner.join("\n"), (text) => directives(text, render));
	}
	flush();
	return html;
}
function captureIds(args) {
	const ids = args.split(/\s+/);
	for (const id of ids) if (!captures[id]) throw new Error(`Unknown capture: ${id}`);
	return ids;
}
function captureFigure(id, { frame = false } = {}) {
	const item = captures[id];
	const image = `<a class="capture-frame" href="/${item.original}"><img src="/${item.image}" width="${item.width}" height="${item.height}" alt="${escapeHtml(item.alt)}" loading="lazy" decoding="async"></a>`;
	const source = `<span class="tag">${escapeHtml(item.interface)} · v${escapeHtml(item.version)}</span>`;
	if (frame)
		return `<li class="guide-frame" id="frame-${escapeHtml(id)}" data-label="${escapeHtml(item.label)}">${image}<p class="caption">${escapeHtml(item.caption)} ${source}</p></li>`;
	if (item.cast) {
		// The still, the download, and the transcript work without scripts; js/cast.js
		// adds a Play button that loads the player only when pressed.
		const length = castLength(item.duration);
		return `<figure class="guide-capture" data-cast="/${item.cast}" data-cast-cols="${item.cols}" data-cast-rows="${item.rows}" data-cast-poster="${item.posterAt}" data-cast-length="${length}">${image}<figcaption class="caption">${escapeHtml(item.caption)} ${source} <a class="cast-download" href="/${item.cast}" download>Recording · ${length}</a></figcaption><details class="cast-transcript"><summary>Transcript</summary><pre class="cast-transcript-text" tabindex="0" aria-label="Transcript of the recording">${escapeHtml(item.transcriptText)}</pre></details></figure>`;
	}
	return `<figure class="guide-capture">${image}<figcaption class="caption">${escapeHtml(item.caption)} ${source}</figcaption></figure>`;
}
function castLength(seconds) {
	const whole = Math.round(seconds);
	return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}
function guideDiagram(id) {
	const item = guideDiagrams[id];
	if (!item) throw new Error(`Unknown guide diagram: ${id}`);
	const nodes = item.stages
		.map(
			(stage) => `<li class="guide-node"><strong>${escapeHtml(stage.label)}</strong><p>${escapeHtml(stage.body)}</p></li>`,
		)
		.join("");
	return `<figure class="guide-diagram guide-diagram-${escapeHtml(item.type)}"><p class="eyebrow"><span class="chapter">${escapeHtml(item.title)}</span></p><ol class="guide-flow">${nodes}</ol><figcaption class="caption">${escapeHtml(item.caption)}</figcaption></figure>`;
}
function directive(name, args, inner, render) {
	switch (name) {
		case "needs":
			return `<section class="guide-needs">${render(`## ${args || "Before you start"}\n\n${inner}`)}</section>`;
		case "steps": {
			const steps = render(inner)
				.split(/(?=<h3 )/)
				.filter((part) => part.trim());
			// A titled steps group opens its own section, so the contents list and its tracker reach the steps.
			return `${args ? render(`## ${args}`) : ""}<ol class="guide-steps">${steps.map((step, index) => `<li class="guide-step"><span class="step-number" aria-hidden="true">${index + 1}</span><div>${step}</div></li>`).join("")}</ol>`;
		}
		case "prompt": {
			const request = render(inner);
			return `<figure class="guide-prompt"><figcaption class="eyebrow">${escapeHtml(args || "Ask Panos")}</figcaption><blockquote>${request}</blockquote><button type="button" class="copy" data-copy="${escapeHtml(plainText(request))}" aria-label="Copy the request" hidden>Copy</button></figure>`;
		}
		case "result":
			return `<section class="guide-result"><p class="eyebrow"><span class="chapter">${escapeHtml(args || "What you should see")}</span></p>${render(inner)}</section>`;
		case "limits":
			return `<section class="guide-limits"><p class="eyebrow"><span class="chapter">${escapeHtml(args || "Boundaries")}</span></p>${render(inner)}</section>`;
		case "note":
			return `<aside class="guide-note"><p class="eyebrow">${escapeHtml(args || "Note")}</p>${render(inner)}</aside>`;
		case "capture": {
			const ids = captureIds(args);
			if (ids.length === 1) return captureFigure(ids[0]);
			const caption = inner.trim()
				? `<figcaption class="caption">${render(inner).replace(/<\/?p>/g, "")}</figcaption>`
				: "";
			return `<figure class="guide-sequence" data-sequence><ol class="guide-frames">${ids.map((id) => captureFigure(id, { frame: true })).join("")}</ol>${caption}</figure>`;
		}
		case "diagram":
			return guideDiagram(args);
		case "tabs": {
			// Each `### Label` section becomes a tab panel. The heading stays in the
			// panel, so the Markdown and the no-script page read as plain sections.
			const panels = render(inner)
				.split(/(?=<h3 )/)
				.filter((part) => part.trim());
			return `<div class="tab-set" data-tabs="${escapeHtml(args || "Options")}">${panels
				.map((panel) => {
					const [, id, label] = panel.match(/^<h3 id="([^"]+)">([\s\S]*?)<\/h3>/) ?? [];
					if (!id) throw new Error("Each tab in a tabs directive starts with a ### heading");
					const text = label.replace(/<[^>]+>/g, "");
					const windows = /^Windows\b|PowerShell|CMD/.test(text) ? ' data-tab-platform="windows"' : "";
					return `<div class="tab-panel" id="tab-${id}" data-tab="${escapeHtml(text)}"${windows}>${panel.replace("<h3 ", '<p class="tab-label" ').replace("</h3>", "</p>")}</div>`;
				})
				.join("")}</div>`;
		}
		case "compare":
			return `<div class="guide-compare">${render(inner)}</div>`;
		case "next":
			return `<nav class="guide-next" aria-label="${escapeHtml(args || "Next steps")}">${render(inner).replace(/<\/a><\/li>/g, ' <span aria-hidden="true">→</span></a></li>')}</nav>`;
		default:
			throw new Error(`Unknown guide directive: ${name}`);
	}
}
// Resolves a Markdown link in a public source to its page on this site or, for
// anything not published here, to the pinned repository file.
function linkTarget(href, sourcePath, image = false) {
	if (/^(?:https?:|mailto:|\/)/i.test(href)) return href;
	if (href.startsWith("#"))
		return !anchors.has(sourcePath) || anchors.get(sourcePath).has(href.slice(1))
			? href
			: `${repository}/blob/${ref}/${sourcePath}${href}`;
	const [file, hash] = href.split("#");
	const normalized = posix.normalize(posix.join(posix.dirname(sourcePath), file));
	const url = sourceMap.get(normalized);
	if (url && (!hash || anchors.get(normalized)?.has(hash))) return `${url}${hash ? `#${hash}` : ""}`;
	if (image && normalized.startsWith("assets/")) {
		const known = {
			"assets/screenshots/tui-boot.webp": "/assets/tui-boot.webp",
		};
		if (known[normalized]) return known[normalized];
	}
	return `${repository}/blob/${ref}/${normalized}${hash ? `#${hash}` : ""}`;
}
function renderMarkdown(markdown, sourcePath, guide = false) {
	const ids = new Map();
	const target = (href, image = false) => linkTarget(href, sourcePath, image);
	const renderer = new marked.Renderer();
	renderer.heading = function ({ tokens, depth }) {
		const text = this.parser.parseInline(tokens);
		const base = slug(text);
		const count = ids.get(base) ?? 0;
		ids.set(base, count + 1);
		const id = escapeHtml(base + (count ? `-${count}` : ""));
		// A numbered section ("1. Install PanCode") sets its number apart; the heading text stays as written.
		const numbered = depth === 2 && text.match(/^(\d+\.)\s+([\s\S]+)$/);
		if (numbered)
			return `<h2 id="${id}" class="numbered-section"><span class="step-number">${numbered[1]}</span> <span>${numbered[2]}</span></h2>\n`;
		return `<h${depth} id="${id}">${text}</h${depth}>\n`;
	};
	renderer.link = function ({ href, tokens, title }) {
		if (/^(?:javascript|data|vbscript):/i.test(href)) return this.parser.parseInline(tokens);
		return `<a href="${escapeHtml(target(href))}"${title ? ` title="${escapeHtml(title)}"` : ""}>${this.parser.parseInline(tokens)}</a>`;
	};
	renderer.image = ({ href, text }) =>
		`<img src="${escapeHtml(target(href, true))}" alt="${escapeHtml(text)}" loading="lazy" decoding="async">`;
	renderer.code = ({ text, lang }) => {
		const [language, ...rest] = (lang ?? "").split(/\s+/);
		const title = rest.join(" ").match(/^title=(.+)$/)?.[1];
		const label =
			title ??
			{ sh: "Shell", bash: "Shell", powershell: "PowerShell", bat: "CMD", yaml: "YAML", json: "JSON", text: "" }[
				language
			] ??
			"";
		const command = ["sh", "bash", "bat", "powershell"].includes(language);
		const caption = label ? `<p class="code-label">${escapeHtml(label)}</p>` : "";
		return `<div class="code-block${command ? " shell-example" : ""}">${caption}<pre tabindex="0"><code${language ? ` class="language-${escapeHtml(language)}"` : ""}>${escapeHtml(text)}</code></pre></div>\n`;
	};
	let table = 0;
	const render = (text) => marked.parse(text, { gfm: true, renderer });
	const body = guide ? directives(markdown, render) : render(markdown);
	return body
		.replace(
			/<table>/g,
			() => `<div class="doc-table" role="region" aria-label="Reference table ${++table}" tabindex="0"><table>`,
		)
		.replace(/<\/table>/g, "</table></div>");
}
// A guide's excerpt is short; its first sentence of body text makes the search
// snippet say what the page covers, without running far past what a result shows.
// An explicit catalog description replaces that when the pair reads poorly.
function docDescription(item, markdown) {
	if (item.description) return item.description;
	const paragraph = marked
		.lexer(markdown)
		.find((token) => token.type === "paragraph" && token.text.trim() !== item.excerpt);
	const sentence = paragraph ? plainText(marked.parseInline(paragraph.text)).match(/^.+?[.!?](?=\s|$)/)?.[0] : null;
	const echo = item.excerpt.toLowerCase().replace(/\.$/, "").split(" ").slice(-4).join(" ");
	return sentence && !sentence.toLowerCase().includes(echo) && item.excerpt.length + sentence.length < 200
		? `${item.excerpt} ${sentence}`
		: item.excerpt;
}
async function writePage(path, html, title, description, type, { sources = [], preview } = {}) {
	if (pageMeta[path]) {
		({ title, description } = pageMeta[path]);
		preview = pageMeta[path].preview ?? preview;
	}
	const file = join(out, path === "/" ? "index.html" : path.slice(1));
	await mkdir(dirname(file), { recursive: true });
	const lastmod = sources.length ? lastModified(sources) : null;
	const first = lastmod && type !== "WebPage" ? firstPublished(sources.filter((file) => file !== "product.json")) : null;
	const published =
		first && Date.parse(first) <= Date.parse(lastmod) ? first : lastmod && type !== "WebPage" ? lastmod : null;
	const dated = html
		.replace(
			"<!-- updated-fact -->",
			lastmod ? `<div><dt class="eyebrow">Updated</dt><dd>${updatedOn(lastmod)}</dd></div>` : "",
		)
		.replace("<!-- updated-line -->", lastmod ? `<span>Updated ${updatedOn(lastmod)}</span>` : "");
	const cast = /<figure class="guide-capture[^"]*" data-cast="/.test(dated);
	if (cast) castPages.push(path);
	const result = shell(dated, path, title, description, type, {
		lastmod,
		published,
		cast,
		...(preview ? { preview } : {}),
	});
	if (/<!--\s*(?:site-|docs?-|tutorial-|source-|hub-|research-|footer-|version|art:|thanks-|command:)/.test(result))
		throw new Error(`Unresolved template slot in ${path}`);
	await writeFile(file, result);
	if (path !== "/404.html" && path !== "/specimen.html") urls.push({ path, lastmod });
}

const marker = ".pancode-site-build";
const existing = await readdir(out).catch((error) => {
	if (error.code === "ENOENT") return [];
	throw error;
});
if (existing.length && (!existing.includes(marker) || (await readFile(join(out, marker), "utf8")) !== `${root}\n`))
	throw new Error("Refusing to replace an output directory this builder does not own.");
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await writeFile(join(out, marker), `${root}\n`);
await mkdir(join(out, "assets/brand"), { recursive: true });
await mkdir(join(out, "assets/fonts"), { recursive: true });
for (const name of fontFiles({ type: siteFaces }))
	await cp(join(root, "assets/fonts", name), join(out, "assets/fonts", name));
await mkdir(join(out, "assets/responsive"), { recursive: true });
for (const path of [
	...Object.values(imageVariants).flatMap((item) => item.variants.map((v) => v.path)),
	"assets/responsive/pancode-icon-180.png",
	"assets/responsive/pancode-icon-192.png",
	"assets/responsive/pancode-icon-512.png",
	"assets/responsive/pancode-icon-maskable-512.png",
])
	await cp(join(root, path), join(out, path));
for (const name of [
	"temperature-calibration.zip",
	...[...Object.keys(headlines), "square"].flatMap((id) => [cardFile(id, "dark"), cardFile(id, "light")]),
])
	await cp(join(root, "assets", name), join(out, "assets", name));
await mkdir(join(out, "assets/social"), { recursive: true });
for (const item of Object.values(social.images)) await cp(join(root, item.path), join(out, item.path));
for (const item of Object.values(captures))
	for (const path of [item.image, item.original, ...(item.cast ? [item.cast] : [])]) {
		await mkdir(dirname(join(out, path)), { recursive: true });
		await cp(join(root, path), join(out, path));
	}
for (const name of ["pancode-mark.webp", "pancode-mark.png"])
	await cp(join(root, "assets/brand", name), join(out, "assets/brand", name));
// The published marks are the sources with their palette references resolved, as render-brand.mjs does for
// rasters. The small cut is the SVG favicon; the light cut is for light grounds.
for (const name of ["pancode-mark.svg", "pancode-mark-small.svg", "pancode-mark-light.svg"])
	await writeFile(
		join(out, "assets/brand", name),
		(await readFile(join(root, "..", "assets/brand", name), "utf8")).replace(
			/var\(--palette-([a-z0-9]+), #[0-9a-f]{6}\)/gi,
			(_, colour) => {
				if (!brand.palette[colour]) throw new Error(`${name} names an unknown palette colour: ${colour}`);
				return brand.palette[colour];
			},
		),
	);
await cp(join(root, "assets/responsive/favicon.ico"), join(out, "favicon.ico"));
await mkdir(join(out, "assets/animations"), { recursive: true });
for (const asset of JSON.parse(await read("animation-assets.json"))) {
	for (const path of [asset.video, asset.lightVideo, asset.poster]) {
		if (!/^assets\/animations\/[a-z-]+\.(?:mp4|webp)$/.test(path))
			throw new Error("Animation assets must name a selected derivative.");
		await cp(join(root, path), join(out, path));
	}
}
await cp(join(root, "assets/city"), join(out, "assets/city"), { recursive: true });
await cp(join(root, "assets/research"), join(out, "assets/research"), { recursive: true });
await mkdir(join(out, "css"));
// One render-blocking stylesheet: the generated tokens, the shared language, the blocks pages share. The layer
// order declared at the top of site.css decides precedence, not this file order.
await writeFile(
	join(out, "css/site.css"),
	minifyCss(`${await read("css/brand.css")}\n${await read("css/site.css")}\n${await read("css/components.css")}`),
);
await writeFile(join(out, "css/city.css"), minifyCss(await read("css/city.css")));
await writeFile(join(out, "css/article.css"), minifyCss(await read("css/article.css")));
await writeFile(join(out, "css/docs-home.css"), minifyCss(await read("css/docs-home.css")));
await writeFile(join(out, "css/hub.css"), minifyCss(await read("css/hub.css")));
await mkdir(join(out, "js"));
for (const name of [
	"site.js",
	"docs.js",
	"redirect.js",
	"hub.js",
	"hub-mark.js",
	"hub-scene.js",
	"hub-stage.js",
	"docs-home.js",
	"docs-scene.js",
	"city-live.js",
	"gl.js",
	"city.js",
	"city-path.js",
	"city-turn.js",
	"city-page.js",
	"research-art.js",
	"research-covers.js",
	"research-home.js",
	"research-live.js",
	...(analyticsId ? ["analytics.js"] : []),
])
	await cp(join(root, "js", name), join(out, "js", name));
await mkdir(join(out, "content"));
await writeFile(join(out, "content/docs-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
await writePage(
	"/",
	await read("index.html"),
	`PanCode: ${product.tagline.charAt(0).toLowerCase()}${product.tagline.slice(1)}`,
	product.summary,
	"WebPage",
	{ sources: ["index.html", "product.json"] },
);
await writePage(
	"/404.html",
	await read("404.html"),
	"Page not found · PanCode",
	"Find your way back to the PanCode overview, documentation, and tutorials.",
);
await writePage(
	"/privacy.html",
	(await read("privacy.html")).replace(
		"<!-- analytics-choice -->",
		analyticsId
			? '<p role="status">Your current choice: <strong data-consent-state>not made yet</strong>.</p><div class="actions"><button class="btn" type="button" data-consent-choice="granted">Accept analytics cookies</button><button class="btn-ghost" type="button" data-consent-choice="denied">Decline</button></div><p>Decline withdraws an earlier Accept: the site sets analytics storage back to denied and deletes the Google Analytics cookies on pancode.dev. Clearing this site\'s data in your browser also resets the choice, and the banner asks again.</p>'
			: "<p>Analytics is switched off in this build of the site: no page loads the Google tag, so nothing is measured and there is no choice to make.</p>",
	),
	"Privacy · PanCode",
	"What pancode.dev measures with Google Analytics, the consent choice and how to withdraw it. PanCode the program sends nothing home.",
	"WebPage",
	{ sources: ["privacy.html", "product.json"] },
);

function articleContents(html) {
	const links = [];
	// Include the steps under their section, but not incidental subheadings or picture labels.
	for (const [, number, id, title] of html.matchAll(
		/(?:<h2|<span class="step-number" aria-hidden="true">(\d+)<\/span><div><h3) id="([^"]+)"[^>]*>(.*?)<\/h[23]>/gs,
	)) {
		const step = number ? `<span>${number}.</span> ` : "";
		links.push(`<a href="#${id}"${number ? ' class="toc-step"' : ""}>${step}${escapeHtml(plainText(title))}</a>`);
	}
	const toc = links.join("\n");
	return {
		desktop: toc ? `<h2>On this page</h2>${toc}` : "",
		mobile: toc ? `<details class="doc-toc-mobile"><summary>On this page</summary>${toc}</details>` : "",
	};
}
function nextArticle(label, url, title) {
	return `<nav class="article-next" aria-label="${label}"><span>${label}</span><a rel="next" href="${url}">${escapeHtml(title)}</a></nav>`;
}
const groups = [...new Set(index.map((item) => item.group))];
let entry = await read("docs-home.html");
const entrySlots = docsHome({
	steps,
	guides: index.map((item) => ({ ...item, url: docUrl(item.path), line: item.excerpt })),
	tutorials: tutorials
		.filter((item) => !item.draft)
		.map((item) => ({ ...item, url: `/tutorials/${item.slug}.html`, line: item.description })),
	commands: [
		["Linux x64, and Macs with Apple silicon", "curl -fsSL https://pancode.dev/install.sh | sh"],
		["Windows x64, in PowerShell", "irm https://pancode.dev/install.ps1 | iex"],
	]
		.map(([system, command]) => `<div class="get"><h3>${system}</h3>${commandLine(command)}</div>`)
		.join(""),
	escapeHtml,
});
for (const [name, value] of Object.entries(entrySlots)) entry = entry.replaceAll(`<!-- ${name} -->`, () => value);
await writePage("/docs.html", entry, "", "", "WebPage", {
	sources: ["docs-home.html", "content/steps.json", "content/index.json", "content/tutorials.json"],
});
const template = await read("docs.html");
for (const [position, item] of guideOrder.entries()) {
	const entry = manifest.files.find((file) => file.path === item.path);
	const markdown = await read(`content/docs/${item.path}`);
	if (createHash("sha256").update(markdown).digest("hex") !== entry?.sha256)
		throw new Error(`Documentation hash mismatch: ${item.path}`);
	const examples = related.get(item.path) ?? [];
	const kinds = [...new Set(examples.map((article) => article.collection.label.toLowerCase()))].join(" and ");
	const relatedBlock = examples.length
		? `\n\n## Related ${kinds}\n\n::: next Related ${kinds}\n${examples.map((article) => `- [${article.title}](${article.url})`).join("\n")}\n:::\n`
		: "";
	const rendered = renderMarkdown(markdown + relatedBlock, item.source, true);
	const toc = articleContents(rendered);
	const next = guideOrder[position + 1];
	const nav = groups
		.map(
			(group) =>
				`<details class="doc-nav-group"${group === item.group ? " open" : ""}><summary>${escapeHtml(group)}</summary>${index
					.filter((doc) => doc.group === group)
					.map(
						(doc) =>
							`<a href="${docUrl(doc.path)}"${doc.path === item.path ? ' aria-current="page"' : ""}>${escapeHtml(doc.title)}</a>`,
					)
					.join("\n")}</details>`,
		)
		.join("\n");
	// The guide's own h1 and its first paragraph open the article; the mobile contents follow them.
	const intro = rendered.match(/^\s*<h1\b[\s\S]*?<\/h1>\s*(?:<p>[\s\S]*?<\/p>)?/)?.[0] ?? "";
	const slots = {
		"doc-nav": nav,
		"doc-next": next
			? nextArticle("Next guide", docUrl(next.path), next.title)
			: nextArticle("Tutorials", "/docs.html#tutorials", "Choose a tutorial"),
		"doc-intro": intro,
		"doc-toc-mobile": toc.mobile,
		"doc-body": rendered.slice(intro.length),
		"doc-source": `${repository}/blob/${ref}/${item.source}`,
		"doc-path": escapeHtml(item.path),
		"doc-toc": toc.desktop,
		"source-tree": `${repository}/tree/${ref}`,
		"source-version": escapeHtml(source.version),
		"source-ref": escapeHtml(source.ref),
		"source-commit": source.commit ?? "",
		"source-label": item.summary
			? `Guide to v${escapeHtml(source.version)}`
			: source.mode === "release"
				? `Documentation · v${escapeHtml(source.version)}`
				: "From the project documentation",
	};
	let html = template;
	for (const [name, value] of Object.entries(slots)) html = html.replaceAll(`<!-- ${name} -->`, () => value);
	await writePage(docUrl(item.path), html, pageTitle(item.title), docDescription(item, markdown), "TechArticle", {
		preview: "docs",
		sources: [`content/docs/${item.path}`, item.summary ? `content/doc-summaries/${item.summary}` : `../${item.source}`],
	});
}
const search = index.map(
	({
		path,
		source: _source,
		sections: _sections,
		stripDetails: _strip,
		includeIntro: _intro,
		summary: _summary,
		description: _description,
		...item
	}) => ({
		path,
		...item,
		url: docUrl(path),
	}),
);
await writeFile(join(out, "content/index.json"), `${JSON.stringify(search, null, 2)}\n`);
// What the header's search reads: every guide and tutorial with the words of its own text, so a search for
// "slurm" or "tmux" finds the page that explains it.
const commonWords = new Set(
	"the and for you your with that this from are not can its when one use has have but will into only then than them they each which what more any all was does before after where how who out per also other same own such see".split(
		" ",
	),
);
const pageWords = (...texts) => {
	const text = texts
		.join(" ")
		.toLowerCase()
		.replace(/https?:\/\/\S+|\]\([^)]*\)|<[^>]*>/g, " ");
	const words = (text.match(/[a-z0-9][a-z0-9.+-]{2,23}/g) ?? []).map((word) => word.replace(/[.+-]+$/, ""));
	return [...new Set(words)]
		.filter((word) => word.length > 2 && !commonWords.has(word) && !/^\d+$/.test(word))
		.join(" ");
};
await writeFile(
	join(out, "content/search.json"),
	JSON.stringify([
		...(await Promise.all(
			index.map(async (item) => ({
				url: docUrl(item.path),
				title: item.title,
				excerpt: item.excerpt,
				words: pageWords(...item.headings, await read(`content/docs/${item.path}`)),
			})),
		)),
		...(await Promise.all(
			articles
				.filter((item) => item.collection.id === "tutorials" && !item.draft)
				.map(async (item) => ({
					url: item.url,
					title: item.title,
					excerpt: item.description,
					words: pageWords(await read(`${item.folder}/${item.source}`)),
				})),
		)),
	]),
);

// The files behind what a reader sees in the article body, so lastmod moves
// when its text, a caption or diagram it shows, or the version it was written
// for changes. Templates and registries are left out: adding a page to a
// registry or restyling the chrome is not a change to every other article.
function articleSources(item, markdown) {
	return [
		`${item.folder}/${item.source}`,
		...(item.cover || /^:::\s*capture/m.test(markdown) ? ["content/captures.json"] : []),
		...(/^:::\s*diagram/m.test(markdown) ? ["content/guide-diagrams.json"] : []),
		...(item.versionScope ? [] : ["product.json"]),
	];
}
const tutorialTemplate = await read("tutorial.html");
const researchTemplate = await read("research-article.html");
const researchArticles = articles.filter((item) => item.collection.id === "research");
for (const item of researchArticles) {
	checkState(item, await read(`${item.folder}/${item.source}`));
}
for (const item of articles) {
	const folder = item.folder;
	const markdown = await read(`${folder}/${item.source}`);
	const content = renderMarkdown(markdown, `site/${folder}/${item.source}`, true);
	const guides = guideOrder.filter((guide) => related.get(guide.path)?.includes(item));
	const guideLinks = guides.map((guide) => `<li><a href="${docUrl(guide.path)}">${escapeHtml(guide.title)}</a></li>`);
	const references = guideLinks.length
		? `<h2 id="related-guides">Related guides</h2><nav class="guide-next" aria-label="Related guides"><ul>${guideLinks.join("")}</ul></nav>`
		: "";
	const toc = articleContents(content + references);
	const facts = [
		["Written for", `v${item.versionScope ?? product.version}`],
		[
			"Works in",
			(item.interfaces ?? (item.collection.id === "research" ? ["Terminal"] : ["Terminal", "Web"])).join(", "),
		],
		[
			"Basis",
			item.basis === "Recorded session" && !content.includes("guide-capture")
				? "Documented workflow"
				: (item.basis ?? "Documented workflow"),
		],
	]
		.map(([label, value]) => `<div><dt class="eyebrow">${label}</dt><dd>${escapeHtml(value)}</dd></div>`)
		.join("")
		.concat("<!-- updated-fact -->");
	// Registered covers illustrate the relevant step inline; older drafts may only have an image.
	const cover =
		!item.cover && item.image
			? `<img class="cover" src="${escapeHtml(item.image)}" width="${item.width}" height="${item.height}" alt="${escapeHtml(item.alt)}" loading="lazy">`
			: "";
	const position = tutorialOrder.indexOf(item);
	const step = position >= 0 && tutorialSteps.get(item.slug);
	const prev = tutorialOrder[position - 1];
	const next = tutorialOrder[position + 1];
	const pathStrip =
		position < 0
			? ""
			: `<nav class="path-strip" aria-label="Tutorials in order">${prev ? `<span>Previous: <a rel="prev" href="${prev.url}">${escapeHtml(prev.title)}</a></span>` : ""}${next ? `<span>Next: <a rel="next" href="${next.url}">${escapeHtml(next.title)}</a></span>` : '<a href="/docs.html#tutorials">All tutorials</a>'}</nav>`;
	const isResearch = item.collection.id === "research";
	let html = (isResearch ? researchTemplate : tutorialTemplate)
		.replace("<!-- collection-url -->", item.collection.listing)
		.replace("<!-- collection-label -->", item.collection.label);
	const slots = {
		"tutorial-description": escapeHtml(item.description),
		"tutorial-guides": references,
		"tutorial-path": pathStrip,
		"tutorial-facts": facts,
		"tutorial-cover": cover,
		"tutorial-toc": toc.desktop,
		"tutorial-toc-mobile": toc.mobile,
		"tutorial-status": item.draft
			? `<p class="guide-review"><span class="status-dot"></span>Draft for review · not in the published catalog</p>`
			: item.status
				? `<p class="guide-review">${escapeHtml(item.status)}</p>`
				: "",
		"tutorial-title": escapeHtml(item.title),
		"tutorial-category": step
			? `<a href="/docs.html#${step.id}">${escapeHtml(step.name)}</a>`
			: escapeHtml(item.category),
		"tutorial-author": escapeHtml(item.author),
		"tutorial-content": content,
		"tutorial-video": item.video
			? `<iframe class="video" loading="lazy" src="https://www.youtube-nocookie.com/embed/${item.video}" title="${escapeHtml(item.title)} recording" allowfullscreen></iframe>`
			: "",
	};
	if (isResearch) {
		const first = firstPublished(articleSources(item, markdown));
		Object.assign(slots, researchArticle(item, researchArticles, escapeHtml, { published: first && updatedOn(first) }));
	}
	for (const [name, value] of Object.entries(slots)) html = html.replaceAll(`<!-- ${name} -->`, () => value);
	await writePage(item.url, html, pageTitle(item.title), item.description, "Article", {
		sources: articleSources(item, markdown),
		preview: isResearch ? `research/${item.slug}` : item.cover,
	});
}

// The PanHub catalog: the rows of the bundled hub/index.yaml as hub-catalog.mjs validated them, by browse domain.
const hubCommit = source.commit ?? values.revision ?? null;
const hubKinds = { skill: "Skill", plugin: "Plugin", extension: "Extension" };
const hubLineageLabels = new Map(hubCatalog.lineages.map((item) => [item.id, item.label]));
const hubProvideKinds = [
	["skill", "skill", "skills"],
	["agent", "agent", "agents"],
	["playbook", "playbook", "playbooks"],
	["prompt", "prompt", "prompts"],
	["mcp", "MCP server", "MCP servers"],
];
const hubJoin = (items) => new Intl.ListFormat("en-GB").format(items);
const hubNames = (row, kind) => (row.provides ?? []).filter((item) => item.kind === kind).map((item) => item.name);
// What a package holds and what of it can run, in words. A bundled package is read from its own tree; every
// external one says it by its kind or its MCP servers, because only its row ships here.
const hubFacts = async (row) => {
	const tree = row.source.repository ? null : join(root, "..", row.source.path);
	const packed = async (name) => JSON.parse(await readFile(join(tree, name), "utf8"));
	const facts = [];
	let holds = "";
	if (row.kind === "plugin") {
		const held = hubProvideKinds.map(([kind, one, many]) => [hubNames(row, kind).length, one, many]);
		holds = `${hubJoin(held.filter(([n]) => n).map(([n, one, many]) => `${n} ${n === 1 ? one : many}`))}. `;
	}
	const servers = hubNames(row, "mcp");
	if (servers.length) {
		// The one launch PanCode trusts without asking: a bundled file, run by node (src/domains/mcp/config.ts).
		const launch = row.tier === "core" ? (await packed("mcp.json")).mcpServers : {};
		const own = (id) => launch[id]?.command === "node" && launch[id].args[0].startsWith(`\${PLUGIN_ROOT}/`);
		for (const id of servers)
			facts.push(
				own(id)
					? `The \`${id}\` server starts without asking, from the pinned files.`
					: `The \`${id}\` server starts after you run \`pancode mcp trust ${id}\`.`,
			);
	}
	const scripts =
		tree && row.kind !== "extension"
			? (await readdir(tree, { recursive: true })).filter((file) => /(?:^|\/)scripts\/[^/]+\.\w+$/.test(file))
			: [];
	if (scripts.length)
		facts.push(`Includes ${scripts.length === 1 ? "a script" : `${scripts.length} scripts`} Panos can run.`);
	const presets =
		tree && row.kind !== "extension" ? (await packed("plugin.json")).extensions?.["dev.pancode"]?.egressPresets : null;
	if (presets?.length) facts.push(`Asks for network access to ${hubJoin(presets)}.`);
	if (row.requires?.length) facts.push(`Also installs ${hubJoin(row.requires.map((ref) => `\`${ref}\``))}.`);
	if (row.kind === "extension") {
		facts.push("Runs its own code. Add `--dry-run` to read what it may do before you install it.");
		if (row.paired) facts.push(`Works with \`${row.paired}\`, which you install separately.`);
		facts.push(`Its permissions are pinned as \`${row.envelopeDigest.slice(0, 12)}\`.`);
	}
	const plain = "Instructions only.";
	return {
		text: `${holds}${facts.join(" ") || plain}`,
		may: facts.length ? facts.join(" ") : `${plain} Installing it runs nothing.`,
		short:
			row.kind === "extension"
				? `Runs its own code. Permissions pinned as \`${row.envelopeDigest.slice(0, 12)}\`.`
				: facts.length
					? [holds.replace(/\. $/, "."), servers.length || presets?.length ? facts[0] : scripts.length ? facts.at(0) : ""]
							.filter(Boolean)
							.join(" ")
					: holds || plain,
	};
};
const hubFactsByRef = new Map(await Promise.all(hubCatalog.rows.map(async (row) => [row.ref, await hubFacts(row)])));
const hubCode = (text) => escapeHtml(text).replace(/`([^`]+)`/g, "<code>$1</code>");
const hubLink = (text) => escapeHtml(text).replace(/^https:\/\/github\.com\/(\S+)/, '<a href="$&">$1</a>');
const hubRefLink = (ref) => `<a href="#${escapeHtml(ref.replace(":", "-"))}"><code>${escapeHtml(ref)}</code></a>`;
const hubRefs = new Set(hubCatalog.rows.map((row) => row.ref));
const hubSource = (row) => {
	const path = (row.source.path ?? "").split("/").map(encodeURIComponent).join("/");
	if (!row.source.repository) return `<a href="${repository}/tree/${ref}/${path}">${escapeHtml(row.source.path)}</a>`;
	const repo = row.source.repository.replace(/\.git$|\/$/, "");
	return `<a href="${escapeHtml(`${repo}/tree/${row.source.commit}/${path}`)}">${escapeHtml(`${repo.replace("https://github.com/", "")}/${row.source.path ?? ""}`)}</a> at <code>${row.source.commit.slice(0, 12)}</code>`;
};
const hubOrigin = ({ lineage }) =>
	({
		curated: () =>
			`${escapeHtml(lineage.adaptation)} From ${hubLink(lineage.upstream)} at <code>${escapeHtml(lineage.revision.slice(0, 12))}</code> (${escapeHtml(lineage.license)}).`,
		synthesized: () =>
			`${escapeHtml(lineage.contribution)}${lineage.upstreams?.length ? ` Credits ${hubJoin(lineage.upstreams.map(hubLink))}.` : ""}`,
		community: () => `${escapeHtml(lineage.publisher)}, ${hubLink(lineage.source)}`,
	})[lineage.kind]?.() ?? "Written by Panmorphic.";
const hubId = (ref) => ref.replace(":", "-");
const hubByRef = new Map(hubCatalog.rows.map((row) => [row.ref, row]));
const hubPick = (ref) => {
	const row = hubByRef.get(ref);
	if (!row) throw new Error(`product.json hub names a package the catalog does not hold: ${ref}`);
	return row;
};
// The faces. A card holds the drawing, every other place points at it.
const hubFaces = new Map(hubCatalog.rows.map((row) => [row.ref, drawing(row.kind, row.name)]));
if (new Set(hubFaces.values()).size !== hubFaces.size) throw new Error("Two PanHub packages drew the same emblem.");
const hubFace = (row) =>
	`<svg class="hub-face area-${row.domain}" viewBox="0 0 64 64" aria-hidden="true"><use href="#face-${hubId(row.ref)}"/></svg>`;
const hubCommand = (command, spoken) =>
	`<div class="command-line"><code>${escapeHtml(command)}</code><button type="button" class="copy" hidden data-copy="${escapeHtml(command)}" aria-label="Copy the ${escapeHtml(spoken)}">Copy</button></div>`;
// A description ends with the jobs it leaves to other packages; those sentences are for the product view.
const hubSay = (row) => row.description.split(/(?<=\.) (?=Not )(.*)/s);
const hubMaker = (row) =>
	`By ${["pancode", "panmorphic"].includes(row.publisher) ? "Panmorphic" : escapeHtml(row.publisher)}, ${row.tier === "core" ? "ships with PanCode" : row.tier}`;
const hubMeta = (row) => {
	const limits = hubSay(row)[1];
	const list = (kind) => hubNames(row, kind).map((name) => `<li><code>${escapeHtml(name)}</code></li>`);
	const terms = (rows) =>
		rows
			.filter(([, value]) => value)
			.map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${value}</dd></div>`)
			.join("");
	const inside =
		row.kind === "plugin"
			? hubProvideKinds
					.map(([kind, one, many]) => [list(kind), one, many])
					.filter(([items]) => items.length)
					.map(
						([items, one, many]) =>
							`<div><h4>${items.length} ${items.length === 1 ? one : many}</h4><ul class="hub-names">${items.join("")}</ul></div>`,
					)
					.join("")
			: "";
	return {
		inside,
		facts: terms([
			["Runs", hubCode(hubFactsByRef.get(row.ref).may)],
			["Needs", (row.requires ?? []).map(hubRefLink).join(", ")],
			["Works with", row.paired ? hubRefLink(row.paired) : ""],
			[
				"Not for",
				limits
					? escapeHtml(limits.replace(/^Not for /, "").replace(/^./, (c) => c.toUpperCase())).replace(
							/\buse ([a-z][a-z0-9-]+)/g,
							(all, name) => (hubRefs.has(`skill:${name}`) ? `use <a href="#skill-${name}">${name}</a>` : all),
						)
					: "",
			],
		]),
		origin: terms([
			["Publisher", `${escapeHtml(row.publisher)}, <a href="#tiers">${escapeHtml(row.tier)}</a>`],
			[hubLineageLabels.get(row.lineage.kind), hubOrigin(row)],
			["Licence", escapeHtml(row.licence ?? "")],
			["Source", hubSource(row)],
			["SHA-256", `<code>${escapeHtml(row.sha256)}</code>`],
			["Permissions", row.envelopeDigest ? `<code>${escapeHtml(row.envelopeDigest)}</code>` : ""],
			["MCP servers pinned as", row.mcpDigest ? `<code>${escapeHtml(row.mcpDigest)}</code>` : ""],
		]),
	};
};
const hubUse = (row) =>
	({
		skill: `Describe the job and Panos loads it, or name it: <code>/skill ${escapeHtml(row.name)}</code> and the job.`,
		plugin: "Start a new session, or type <code>/reload hub</code> in an open one.",
		extension: "Start a new session, or type <code>/reload extensions</code> in an open one.",
	})[row.kind];
const hubCard = (row, companion) => {
	const id = hubId(row.ref);
	const { short } = hubFactsByRef.get(row.ref);
	const { inside, facts, origin } = hubMeta(row);
	const about = escapeHtml(hubSay(row)[0]);
	const holds = ["agent", "mcp"].filter((kind) => hubNames(row, kind).length).join(" ");
	const area = hubCatalog.domains.find((domain) => domain.id === row.domain).label;
	const kind = companion ? "Optional extension" : hubKinds[row.kind];
	return `<article class="hub-card area-${row.domain}" id="${id}" data-hub-ref="${row.ref}" data-hub-kind="${row.kind}" data-hub-lineage="${row.lineage.kind}" data-hub-holds="${holds}"><svg class="hub-face" viewBox="0 0 64 64" aria-hidden="true"><g id="face-${id}">${hubFaces.get(row.ref)}</g></svg><h3><a href="#${id}">${escapeHtml(row.name)}</a></h3><p class="hub-kind">${kind} ${escapeHtml(row.version)}</p><p class="hub-text">${about}</p><p class="hub-facts${short === "Instructions only." ? " hub-plain" : ""}">${hubCode(short)}</p><p class="hub-maker">${hubMaker(row)}</p>${hubCommand(row.install, `install command for ${row.ref}`)}</article>
<section class="hub-view area-${row.domain}" aria-label="${escapeHtml(row.name)}"><div class="hub-view-face hub-solid">${hubFace(row)}</div><div class="hub-view-text"><h2>${escapeHtml(row.name)}</h2><p class="hub-kind">${kind} ${escapeHtml(row.version)} in ${escapeHtml(area)}. ${hubMaker(row)}.</p><p class="hub-view-say">${about}</p><div class="hub-gets"><h3>Install it for you, in every project</h3>${hubCommand(row.install, "command")}<h3>For this project only</h3>${hubCommand(`${row.install} --project`, "command for this project")}<h3>See the plan without installing</h3>${hubCommand(`${row.install} --dry-run`, "command that only shows the plan")}</div><p>${hubUse(row)}</p>${inside ? `<h3>What is inside</h3><div class="hub-inside">${inside}</div>` : ""}<h3>What it may run</h3><dl class="hub-terms">${facts}</dl><h3>Where it comes from</h3><dl class="hub-terms">${origin}</dl></div><a class="hub-close" href="#catalog">Close</a></section>`;
};
const hubDomainRows = hubCatalog.domains.map((domain) => [
	domain,
	hubCatalog.rows.filter((row) => row.domain === domain.id),
]);
const hubFacet = (facet, label, all, items) =>
	`<div class="hub-facet" role="group" aria-labelledby="hub-${facet}"><span id="hub-${facet}">${label}</span>${[
		["", all],
		...items,
	]
		.map(
			([value, text]) =>
				`<button type="button" class="hub-chip" data-hub-facet="${facet}" data-hub-value="${value}" aria-pressed="${!value}">${escapeHtml(text)}</button>`,
		)
		.join("")}</div>`;
const hubGroups = hubDomainRows
	.map(([domain, rows]) => {
		const byRef = new Map(rows.map((row) => [row.ref, row]));
		const pairs = new Set(rows.filter((row) => row.kind === "plugin" && byRef.has(row.paired)).map((row) => row.paired));
		const items = rows
			.filter((row) => !pairs.has(row.ref))
			.map((row) =>
				pairs.has(row.paired)
					? `<li class="hub-pair">${hubCard(row, false)}${hubCard(byRef.get(row.paired), true)}</li>`
					: `<li>${hubCard(row)}</li>`,
			);
		return `<section class="hub-group" id="domain-${domain.id}" aria-labelledby="hub-domain-${domain.id}" data-hub-group data-hub-domain="${domain.id}"><h3 class="hub-group-name" id="hub-domain-${domain.id}">${escapeHtml(domain.label)} <span data-hub-group-count>${rows.length}</span></h3><ul class="hub-cards">${items.join("")}</ul></section>`;
	})
	.join("\n");
// The mark cut into one piece per package, as the scene has it, for a browser that does not draw the scene.
const hubCells = cells(Object.fromEntries(hubDomainRows.map(([domain, rows]) => [domain.id, rows.length])));
const hubGradients = (name) =>
	Object.entries(FACETS)
		.map(
			([facet, { g, c }]) =>
				`<linearGradient id="${name}-${facet}" x1="${g[0]}" y1="${g[1]}" x2="${g[2]}" y2="${g[3]}" gradientUnits="userSpaceOnUse"><stop stop-color="${c[0]}"/><stop offset="1" stop-color="${c[1]}"/></linearGradient>`,
		)
		.join("");
const hubPiece = (row, poly, facet) => {
	const [x, y, r] = room(poly);
	const size = Math.min(9, r * 1.62) * (64 / 72);
	return `<path fill="url(#hub-${facet})" d="${outlinePath(inset(poly, 0.22))}"/><use class="hub-ink" href="#face-${hubId(row.ref)}" transform="translate(${+(x - size / 2).toFixed(2)} ${+(y - size / 2).toFixed(2)}) scale(${+(size / 64).toFixed(4)})"/>`;
};
const hubAreaPieces = hubDomainRows.map(([domain, rows]) => {
	const { facet, cells: own } = hubCells[domain.id];
	const xs = own.flat().map((point) => point[0]);
	const ys = own.flat().map((point) => point[1]);
	const box = [Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
	return {
		box: box.map((n) => +n.toFixed(2)).join(" "),
		pieces: rows.map((row, i) => [row, hubPiece(row, own[i], facet)]),
	};
});
const hubMark = `<svg viewBox="4 4 56 56"><defs>${hubGradients("hub")}</defs><g class="hub-whole">${Object.entries(
	OUTLINES,
)
	.map(([facet, poly]) => `<path fill="url(#hub-${facet})" d="${outlinePath(poly)}"/>`)
	.join("")}</g><g class="hub-pieces">${hubAreaPieces
	.flatMap(({ pieces }) => pieces.map(([row, piece]) => `<a href="#${hubId(row.ref)}" tabindex="-1">${piece}</a>`))
	.join("")}</g></svg>`;
// /hub gives an extension that belongs to a plugin no row of its own, so it counts fewer than the catalog holds.
const hubShared = hubGroups.match(/ class="hub-pair"/g)?.length ?? 0;
const hubSlots = {
	"hub-count": String(hubCatalog.rows.length),
	"hub-shared": hubShared
		? ` In <code>/hub</code> an extension made for a plugin shares the plugin’s row, so the list counts ${hubCatalog.rows.length - hubShared}.`
		: "",
	"hub-mark": hubMark,
	"hub-areas": hubDomainRows
		.map(
			([domain, rows], i) =>
				`<li class="hub-tile area-${domain.id}" data-hub-tile="${domain.id}"><div class="hub-tile-text"><h3><a href="#domain-${domain.id}">${escapeHtml(domain.label)}</a></h3><p>${escapeHtml(product.hub.areas[domain.id])}</p><p class="hub-tile-count">${rows.length} packages</p></div><div class="hub-tile-stage" aria-hidden="true"><svg viewBox="${hubAreaPieces[i].box}">${hubAreaPieces[i].pieces.map(([, piece]) => piece).join("")}</svg></div></li>`,
		)
		.join(""),
	"hub-first": product.hub.first
		.map(({ ref, title, text, picture }) => {
			const row = hubPick(ref);
			if (row.tier !== "core" || row.kind === "extension")
				throw new Error(`product.json hub.first: ${ref} does not ship with PanCode or runs its own code.`);
			const shown = picture
				? `<img class="hub-shot" src="/${captures[picture].image}" alt="${escapeHtml(captures[picture].alt)}" width="${captures[picture].width}" height="${captures[picture].height}" loading="lazy" sizes="(max-width: 1100px) 100vw, 1100px">`
				: "";
			return `<li class="hub-big area-${row.domain}"><div class="hub-big-face hub-solid">${hubFace(row)}</div><div class="hub-big-text"><h3><a href="#${hubId(ref)}">${escapeHtml(title)}</a></h3><p>${hubCode(text)}</p><p class="hub-kind">${escapeHtml(row.name)}, ${hubKinds[row.kind].toLowerCase()}</p>${hubCommand(row.install, `install command for ${ref}`)}</div>${shown}</li>`;
		})
		.join(""),
	"hub-jobs": product.hub.jobs
		.map(({ title, text, refs }) => {
			const rows = refs.map(hubPick);
			return `<li class="hub-job"><div><h3>${escapeHtml(title)}</h3><p>${hubCode(text)}</p></div><ol>${rows.map((row) => `<li><a href="#${hubId(row.ref)}">${hubFace(row)}<span>${escapeHtml(row.kind === "extension" ? `${row.name} extension` : row.name)}</span></a></li>`).join("")}</ol><button type="button" class="copy btn-ghost" hidden data-copy="${escapeHtml(rows.map((row) => row.install).join("\n"))}">Copy ${rows.length} install commands</button></li>`;
		})
		.join(""),
	"hub-facets": [
		hubFacet(
			"kind",
			"Kind",
			"All",
			hubCatalog.kinds.map((kind) => [kind, `${hubKinds[kind]}s`]),
		),
		hubFacet("holds", "Contains", "Anything", [
			["agent", "Agents"],
			["mcp", "MCP servers"],
		]),
		hubFacet(
			"lineage",
			"Origin",
			"All",
			hubCatalog.lineages.map((item) => [item.id, item.label]),
		),
	].join(""),
	"hub-groups": hubGroups,
	"hub-own": `<svg class="hub-face" viewBox="0 0 64 64" aria-hidden="true">${drawing("skill", "my-skill")}</svg>`,
	...Object.fromEntries(
		Object.entries(product.hub.faces).map(([slot, ref]) => [`hub-face-${slot}`, hubFace(hubPick(ref))]),
	),
	...Object.fromEntries(
		["core", "verified", "listed"].map((tier) => {
			const n = hubCatalog.rows.filter((row) => row.tier === tier).length;
			return [`hub-tier-${tier}`, `${n || "No"} package${n === 1 ? "" : "s"}`];
		}),
	),
	"hub-source": `From <a href="${repository}/blob/${hubCommit ?? ref}/${hubCatalog.source.path}">${escapeHtml(hubCatalog.source.path)}</a> in PanCode ${escapeHtml(product.version)}, SHA-256 <code class="hub-sha" data-hub-sha256>${hubCatalog.source.sha256}</code>`,
};
let hubHtml = await read("hub.html");
for (const [name, value] of Object.entries(hubSlots)) hubHtml = hubHtml.replaceAll(`<!-- ${name} -->`, () => value);
await writePage("/hub.html", hubHtml, product.hub.title, product.hub.description, "WebPage", {
	sources: ["content/hub-catalog.json", "hub.html", "product.json"],
});

await writeFile(join(out, "css/research.css"), minifyCss(await read("css/research.css")));
let researchHtml = await read("research.html");
for (const [name, value] of Object.entries(researchFront(researchArticles, escapeHtml)))
	researchHtml = researchHtml.replaceAll(`<!-- ${name} -->`, () => value);
const researchMeta = pageMeta["/research.html"];
await writePage("/research.html", researchHtml, researchMeta.title, researchMeta.description, "WebPage", {
	sources: ["research.html", "content/research.json"],
});

// Pages listed in product.json that nothing above wrote: a top-level template with the page's own name.
const listedPages = [];
for (const [path, meta] of Object.entries(pageMeta)) {
	if (path === "/404.html" || urls.some((url) => url.path === path)) continue;
	const name = path.slice(1);
	if (!name || ["docs-home.html", "docs.html", "tutorial.html", "research-article.html", "partials.html"].includes(name))
		throw new Error(`product.json pages ${path}: this template is not a page of its own.`);
	await writePage(path, await read(name), meta.title, meta.description, "WebPage", {
		sources: [name, "product.json"],
	});
	listedPages.push({ path, ...meta });
}
if (values.specimen) {
	const roles = Object.keys(brand.themes.light);
	const swatches = roles.map((role) => {
		const hex = (theme) => brand.palette[brand.themes[theme][role]];
		return `<code class="sw-${role}">--${role}<span class="spec-light">${hex("light")}</span><span class="spec-dark">${hex("dark")}</span></code>`;
	});
	const tokens = (set, name) =>
		Object.entries(set)
			.map(([key, value]) => `<dt>--${name}-${key}</dt><dd class="${name}-${key}">${escapeHtml(value)}</dd>`)
			.join("");
	const specimen = (await read("specimen.html"))
		.replace("<!-- swatches -->", swatches.join(""))
		.replace("<!-- spacing -->", tokens(brand.space, "space"))
		.replace("<!-- motion -->", tokens(brand.motion, "motion"));
	await writePage(
		"/specimen.html",
		specimen,
		"PanCode design reference: type, colour and controls",
		"Look up PanCode type and spacing tokens, compare the light and dark marks and try the controls used in the guides.",
		"WebPage",
	);
	const samples = [
		...roles.map((role) => `.sw-${role} { --swatch: var(--${role}); }`),
		...Object.keys(brand.space).map((key) => `.space-${key} { --step: var(--space-${key}); }`),
	];
	await writeFile(join(out, "css/specimen.css"), minifyCss(`${await read("css/specimen.css")}\n${samples.join("\n")}`));
}
// A top-level template that is neither a page nor one of the build's own templates was forgotten. The
// specimen is built only with --specimen.
for (const name of (await readdir(root)).filter((file) => file.endsWith(".html")))
	if (
		![
			"docs-home.html",
			"docs.html",
			"tutorial.html",
			"research-article.html",
			"partials.html",
			"404.html",
			"index.html",
			"specimen.html",
		].includes(name) &&
		!urls.some((url) => url.path === `/${name}`)
	)
		throw new Error(`site/${name} is not built; list /${name} in product.json pages.`);
for (const [path, target] of Object.entries(redirects)) {
	if (path === "/404.html" || urls.some((url) => url.path === path))
		throw new Error(`${path} is a page and a redirect; remove it from redirects.json.`);
	const file = join(out, path.slice(1));
	await mkdir(dirname(file), { recursive: true });
	await writeFile(
		file,
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Continue to PanCode</title><meta name="robots" content="noindex"><meta http-equiv="refresh" content="0; url=${escapeHtml(target)}"><link rel="canonical" href="${product.origin}${escapeHtml(target.replace(/#.*$/, ""))}"><link rel="stylesheet" href="/css/site.css"><script src="/js/redirect.js" defer></script></head><body><main class="page page-intro"><h1>This page has moved.</h1><p><a data-redirect href="${escapeHtml(target)}">Continue to PanCode →</a></p></main></body></html>`,
	);
}
await writeFile(
	join(out, "sitemap.xml"),
	`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map(({ path, lastmod }) => `  <url><loc>${product.origin}${escapeHtml(path)}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ""}</url>`).join("\n")}\n</urlset>\n`,
);
await cp(join(root, "robots.txt"), join(out, "robots.txt"));
// humans.txt (humanstxt.org) credits the people behind the site; it carries no build date.
await writeFile(
	join(out, "humans.txt"),
	`/* TEAM */
Author: ${founder.name}
Role: Founder, ${publisher.name}
Site: ${founder.url}
GitHub: https://github.com/akougkas

/* THANKS */
The authors of the Pi agent framework, Big Shoulders, Commissioner, IBM Plex Mono and marked.

/* SITE */
Publisher: ${publisher.name}
Product: ${product.name}, ${product.tagline.charAt(0).toLowerCase()}${product.tagline.slice(1)}
Source: ${repository}
License: PanCode License 1.0 (source-available)
Language: English
Standards: HTML, CSS, JSON-LD, llms.txt
Software: static pages built with Node.js and served by GitHub Pages
`,
);

// llms.txt (llmstxt.org) indexes the public pages for language models, and
// llms-full.txt carries their Markdown sources with links resolved to this site.
// Both are generated from the same records as the pages and contain no dates.
const absolute = (href) => (href.startsWith("/") ? `${product.origin}${href}` : href);
function plainDirectives(markdown) {
	const lines = markdown.split("\n");
	const result = [];
	for (let i = 0, code = null; i < lines.length; i++) {
		const open = !code && lines[i].match(/^:::\s*([a-z]+)(?:\s+(.*))?$/);
		if (!open) {
			code = fence(lines[i], code);
			result.push(lines[i]);
			continue;
		}
		const inner = directiveBody(lines, i);
		i += inner.length + 1;
		const [name, args] = [open[1], (open[2] ?? "").trim()];
		const body = plainDirectives(inner.join("\n")).trim();
		const labelled = (label) => `**${args || label}**${body ? `\n\n${body}` : ""}`;
		const block = {
			needs: () => `## ${args || "Before you start"}\n\n${body}`,
			steps: () => (args ? `## ${args}\n\n${body}` : body),
			prompt: () => `**${args || "Ask Panos"}**\n\n${body.replace(/^/gm, "> ")}`,
			result: () => labelled("What you should see"),
			limits: () => labelled("Boundaries"),
			note: () => labelled("Note"),
			next: () => labelled("Next steps"),
			capture: () =>
				[
					...captureIds(args).map((id) =>
						[
							`![${captures[id].alt}](/${captures[id].image})\n\n*${captures[id].caption}*`,
							...(captures[id].cast
								? [
										`[Recording (asciicast)](/${captures[id].cast}), ${castLength(captures[id].duration)}. Transcript:\n\n\`\`\`text\n${captures[id].transcriptText}\n\`\`\``,
									]
								: []),
						].join("\n\n"),
					),
					...(body ? [body] : []),
				].join("\n\n"),
			diagram: () => {
				const item = guideDiagrams[args];
				const stages = item.stages.map(
					(stage, n) =>
						`${n + 1}. ${stage.label}${stage.place ? ` (${stage.place})` : ""}${stage.body ? `: ${stage.body}` : ""}${stage.via ? ` Moves from the previous stage: ${stage.via}.` : ""}`,
				);
				return `**${item.title}**\n\n${stages.join("\n")}\n\n*${item.caption}*`;
			},
		}[name];
		result.push("", block ? block() : body, "");
	}
	return result.join("\n").replace(/\n{3,}/g, "\n\n");
}
// Applies `transform` to the Markdown outside code fences, leaving examples as written.
function outsideCode(markdown, transform) {
	const parts = [];
	let prose = [];
	let code = null;
	const flush = () => {
		if (prose.length) parts.push(transform(prose.join("\n")));
		prose = [];
	};
	for (const line of markdown.split("\n")) {
		const next = fence(line, code);
		if (code || next) {
			flush();
			parts.push(line);
		} else prose.push(line);
		code = next;
	}
	flush();
	return parts.join("\n");
}
function llmMarkdown(markdown, sourcePath, pageUrl) {
	return outsideCode(plainDirectives(markdown), (part) =>
		part
			.replaceAll("<!-- source-blob -->", `${repository}/blob/${ref}`)
			.replace(/<a href="([^"]+)">([^<]*)<\/a>/g, "[$2]($1)")
			.replace(/(!?)\[([^\]\n]*)\]\(([^)\s]+)((?:\s+"[^"]*")?)\)/g, (_, bang, label, href, title) => {
				const resolved = linkTarget(href, sourcePath, Boolean(bang));
				return `${bang}[${label}](${resolved.startsWith("#") ? `${pageUrl}${resolved}` : absolute(resolved)}${title})`;
			}),
	).trim();
}
const published = articles.filter((item) => !item.draft);
const llmsSummary = `# PanCode

> ${product.description}

PanCode is a harness for development work. Panos, its orchestrator agent, plans a task, runs it on the models you connect and hands parts of it to workers, including the coding agents you already have. It routes across providers, sandboxes commands, checks finished work against what ran and keeps memory, in the terminal, in scripts and CI, in ACP editors or on the desktop. PanHub packs cover HPC and scientific software.

PanCode is a product of ${publisher.name}. It needs no account and no root, and sends nothing home. It is free for individuals, small organizations (fewer than 100 people and under $1M revenue), and noncommercial research and teaching. Its source is available on GitHub under the PanCode License 1.0. Larger organizations get a 32-day evaluation, then a commercial license from ${publisher.name}.

- Install on macOS, Linux, or WSL 2: \`curl -fsSL ${product.origin}/install.sh | sh\`
- Install on native Windows in PowerShell: \`irm ${product.origin}/install.ps1 | iex\`
- Install with npm (Node.js 24.7 or newer): \`npm install -g @panmorphic/pancode\`
- Connect a model in a project: \`pancode configure\`; open PanCode from your app menu for the PanCode window, run \`pancode\` in any terminal, run \`/web\` inside a session to open that session in your browser (or print its address where no browser can open), or run \`pancode gui --open\` for the web workspace.
- ${product.publishedVersion ? `Current release: v${product.version}${isReleaseCandidate ? " (release candidate)" : ""}.` : "Not released yet."} Source: ${repository}. License: PanCode License 1.0.`;
const hubMarkdown = () =>
	[
		`The ${hubCatalog.rows.length} installable packages listed in the index bundled with PanCode v${product.version}, from \`${hubCatalog.source.path}\` (sha256 ${hubCatalog.source.sha256}). A skill, plugin or extension installs with the command on its row, for your user; add \`--project\` to install it into the current project. A listing at any tier is not an endorsement.`,
		...hubDomainRows.map(
			([domain, rows]) =>
				`## ${domain.label}\n\n${rows
					.map((row) => {
						const lineage = hubLineageLabels.get(row.lineage.kind) ?? row.lineage.kind;
						const facts = hubFactsByRef.get(row.ref).text;
						return `- \`${row.ref}\` v${row.version}, ${lineage}, ${row.tier}, ${row.publisher}, ${row.licence}: ${row.description} ${facts} Install: \`${row.install}\``;
					})
					.join("\n")}`,
		),
	].join("\n\n");
const llmsLink = (title, url, note) => `- [${title}](${absolute(url)})${note ? `: ${note}` : ""}`;
await writeFile(
	join(out, "llms.txt"),
	`${[
		llmsSummary,
		...groups.map(
			(group) =>
				`## ${group}\n\n${index
					.filter((doc) => doc.group === group)
					.map((doc) => llmsLink(doc.title, docUrl(doc.path), doc.excerpt))
					.join("\n")}`,
		),
		`## PanHub\n\n${llmsLink("PanHub", "/hub.html", product.hub.description)}`,
		...collections.map(
			(collection) =>
				`## ${collection.label}\n\n${published
					.filter((item) => item.collection === collection)
					.map((item) => llmsLink(item.title, item.url, item.description))
					.join("\n")}`,
		),
		`## Optional\n\n${[
			llmsLink(
				"Full text",
				"/llms-full.txt",
				"every guide, the PanHub catalog, and every tutorial and research page above as Markdown in one file",
			),
			llmsLink("Overview", "/", "capabilities, models, installation, and common questions"),
			...listedPages.map((page) => llmsLink(page.title.replace(titleSuffix, ""), page.path, page.description)),
			llmsLink("Source repository", repository, "code, issues, and the full upstream guides"),
			llmsLink("npm package", "https://www.npmjs.com/package/@panmorphic/pancode"),
			llmsLink("License", `${repository}/blob/main/LICENSE`, "PanCode License 1.0"),
		].join("\n")}`,
	].join("\n\n")}\n`,
);
const fullSections = [];
for (const item of index) {
	const url = absolute(docUrl(item.path));
	fullSections.push({ url, text: llmMarkdown(await read(`content/docs/${item.path}`), item.source, url) });
}
{
	const url = absolute("/hub.html");
	fullSections.push({ url, text: `# PanHub\n\n> ${product.hub.description}\n\n${hubMarkdown()}` });
}
for (const item of published) {
	const url = absolute(item.url);
	const markdown = llmMarkdown(await read(`${item.folder}/${item.source}`), `site/${item.folder}/${item.source}`, url);
	// An article written for an earlier release says so, as its page does.
	const scope = item.versionScope ? `\n\nWritten for PanCode v${item.versionScope}.` : "";
	fullSections.push({ url, text: `# ${item.title}\n\n> ${item.description}${scope}\n\n${markdown}` });
}
const llmsFull = `${llmsSummary}

This file holds the public PanCode guides (documentation for v${source.version}), the PanHub catalog, tutorials, and research pages as Markdown. Each section names the page it comes from.

${fullSections.map(({ url, text }) => `---\n\nSource: ${url}\n\n${text}`).join("\n\n")}
`;
await writeFile(join(out, "llms-full.txt"), llmsFull);
console.log(
	`Built ${urls.length} public pages (${index.length} guides, ${tutorials.length} tutorials, ${research.length} research pages); llms-full.txt is ${Buffer.byteLength(llmsFull)} bytes.`,
);

// Publish the release's own installers unmodified at the site root; check.py verifies byte equality.
const installerRoot = join(root, "..", "scripts");
for (const name of ["install.sh", "install.ps1", "install.cmd"]) await cp(join(installerRoot, name), join(out, name));
if (castPages.length) {
	await mkdir(join(out, "assets/player"), { recursive: true });
	for (const [from, to] of [
		["vendor/asciinema-player/asciinema-player.min.js", "asciinema-player.min.js"],
		["vendor/asciinema-player/asciinema-player.css", "asciinema-player.css"],
		["vendor/asciinema-player/LICENSE", "asciinema-player-LICENSE.txt"],
		["vendor/cast-symbols/cast-symbols.woff2", "cast-symbols.woff2"],
		["vendor/cast-symbols/LICENSE", "cast-symbols-LICENSE.txt"],
	])
		await cp(join(root, from), join(out, "assets/player", to));
	await writeFile(join(out, "css/cast.css"), minifyCss(await read("css/cast.css")));
	await cp(join(root, "js/cast.js"), join(out, "js/cast.js"));
}
// The Client ID Metadata Document MCP sign-in presents on PanCode's default loopback port; check.py holds it to
// PANCODE_CLIENT_METADATA_URL and MCP_OAUTH_DEFAULT_REDIRECT_PORT in src/domains/mcp/oauth.ts.
await mkdir(join(out, "oauth"), { recursive: true });
await writeFile(
	join(out, "oauth/client.json"),
	`${JSON.stringify(
		{
			client_id: `${product.origin}/oauth/client.json`,
			client_name: product.name,
			client_uri: product.origin,
			logo_uri: `${product.origin}/assets/brand/pancode-mark.svg`,
			application_type: "native",
			redirect_uris: ["http://127.0.0.1:33418/callback"],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		},
		null,
		2,
	)}\n`,
);
await writeFile(join(out, "CNAME"), `${new URL(product.origin).hostname}\n`);
await writeFile(join(out, ".nojekyll"), "");
await writeFile(
	join(out, "version.json"),
	`${JSON.stringify({ site: product.version, publishedVersion: product.publishedVersion, releaseCandidate: isReleaseCandidate, docsCommit: source.commit ?? null, revision: values.revision ?? null }, null, 2)}\n`,
);

await writeFile(
	join(out, "site.webmanifest"),
	`${JSON.stringify(
		{
			id: "/",
			name: product.name,
			short_name: product.name,
			description: product.tagline,
			lang: "en",
			start_url: "/",
			scope: "/",
			display: "browser",
			background_color: brand.palette[brand.themes[brand.defaultTheme === "light" ? "light" : "dark"].paper],
			theme_color: brand.palette[brand.themes[brand.defaultTheme === "light" ? "light" : "dark"].paper],
			icons: [
				...[192, 512].map((size) => ({
					src: `/assets/responsive/pancode-icon-${size}.png`,
					sizes: `${size}x${size}`,
					type: "image/png",
					purpose: "any",
				})),
				{
					src: "/assets/responsive/pancode-icon-maskable-512.png",
					sizes: "512x512",
					type: "image/png",
					purpose: "maskable",
				},
			],
		},
		null,
		2,
	)}\n`,
);

// Every built reference to a stylesheet, script, font, image, or video carries a
// short hash of the file's bytes, so a deploy changes the URL of anything that
// changed and no visitor pairs new pages with a stale cached asset.
const outputFiles = (await readdir(out, { recursive: true })).map((file) => file.split(sep).join("/"));
const assetHashes = new Map();
async function hashAssets(pattern) {
	for (const file of outputFiles.filter((name) => pattern.test(name)))
		assetHashes.set(
			`/${file}`,
			createHash("sha256")
				.update(await readFile(join(out, file)))
				.digest("hex")
				.slice(0, 10),
		);
}
const versioned = (url, base = "/") => {
	const hash = assetHashes.get(new URL(url, `${product.origin}${base}`).pathname);
	return hash ? `${url}?v=${hash}` : url;
};
await hashAssets(/\.(?:woff2|png|webp|jpe?g|svg|ico|mp4|webm|cast)$/);
for (const file of outputFiles.filter((name) => name.endsWith(".css")))
	await writeFile(
		join(out, file),
		(await readFile(join(out, file), "utf8")).replace(
			/url\((["']?)([^"')?#:]+)\1\)/g,
			(_, quote, url) => `url(${quote}${versioned(url, `/${file}`)}${quote})`,
		),
	);
await hashAssets(/\.(?:css|js)$/);
// A module names the modules it imports, so those are stamped first and their hashes are part of its own bytes. The result is every
// module that has to be there before it runs.
const needs = {};
async function stampModule(name) {
	if (needs[name]) return needs[name];
	needs[name] = new Set();
	const file = join(out, "js", name);
	const text = await readFile(file, "utf8");
	for (const [, how, next] of text.matchAll(/(\sfrom |\bimport\()"\.\/([a-z-]+\.js)"/g)) {
		const later = await stampModule(next);
		if (how === " from ") for (const module of [next, ...later]) needs[name].add(module);
	}
	const linked = text.replace(
		/((?:\sfrom |\bimport\()")(\.\/[a-z-]+\.js)"/g,
		(_, from, url) => `${from}${versioned(url, "/js/")}"`,
	);
	if (linked !== text) {
		await writeFile(file, linked);
		await hashAssets(new RegExp(`^js/${name}$`));
	}
	return needs[name];
}
for (const file of outputFiles.filter((name) => /^js\/[a-z-]+\.js$/.test(name))) await stampModule(file.slice(3));
for (const file of outputFiles.filter((name) => name.endsWith(".html")))
	await writeFile(
		join(out, file),
		(await readFile(join(out, file), "utf8"))
			// All modules of a page are asked for at once, not each after the one that imports it.
			.replace(
				/<script type="module" src="\/js\/([a-z-]+\.js)">/g,
				(script, name) =>
					[...needs[name]].map((module) => `<link rel="modulepreload" href="/js/${module}" fetchpriority="low">`).join("") +
					script,
			)
			.replace(
				/(\s(?:href|src|poster|data-src|data-light-src|data-cast|data-player-src|data-player-css|data-cast-css)=")(\/[^"?#]*)"/g,
				(_, attr, url) => `${attr}${versioned(url)}"`,
			)
			.replace(
				/(\ssrcset=")([^"]+)"/g,
				(_, attr, list) =>
					`${attr}${list
						.split(/,\s*/)
						.map((candidate) => candidate.replace(/^\/\S+/, (url) => versioned(url)))
						.join(", ")}"`,
			),
	);
