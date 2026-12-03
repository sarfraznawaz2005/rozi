import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";

/**
 * Page reading (TASK-120): HTML to clean Markdown. linkedom builds the page (no scripts run), Readability keeps
 * the article and drops menus, ads and footers, and turndown writes Markdown. Images, forms, scripts and styles
 * are dropped (they cost tokens and carry nothing to read). The text is untrusted: the tool wraps it.
 */

export const READ_MAX_CHARS = 15_000;
/** Less readable text than this: the page probably needs JavaScript, so Rozi renders it in a browser. */
export const MIN_READABLE = 200;

export interface PageText {
	title: string;
	/** Clean Markdown of the article, or of the whole page if no article was found. */
	markdown: string;
	/** Readability found an article. */
	article: boolean;
	/** Plain text length (for the "needs JavaScript" check). */
	textLength: number;
	byline: string | null;
	published: string | null;
}

function turndown(): TurndownService {
	const t = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-", emDelimiter: "_" });
	// An added rule wins over turndown's own rules (remove() does not beat its image rule).
	t.addRule("drop", { filter: ["script", "style", "noscript", "iframe", "img", "picture", "svg", "video", "audio", "canvas", "form", "input", "button", "select", "textarea", "template", "object", "embed"], replacement: () => "" });
	// Links keep their text and a plain address; javascript: and data: links keep only the text.
	t.addRule("safeLinks", {
		filter: "a",
		replacement: (content: string, node: { getAttribute(n: string): string | null }) => {
			const href = node.getAttribute("href") ?? "";
			const text = content.trim();
			if (!text) return "";
			return /^https?:\/\//i.test(href) ? `[${text}](${href})` : text;
		},
	});
	return t;
}

/** Relative links made absolute, so the agent can read them next. */
function absolutize(doc: Document, base: string): void {
	for (const a of doc.querySelectorAll("a[href]")) {
		try {
			a.setAttribute("href", new URL(a.getAttribute("href") ?? "", base).href);
		} catch {
			a.removeAttribute("href");
		}
	}
}

const clean = (md: string) =>
	md
		.replace(/\n{3,}/g, "\n\n")
		.replace(/[ \t]+\n/g, "\n")
		.trim();

export function htmlToMarkdown(html: string, url: string): PageText {
	const { document } = parseHTML(html);
	const doc = document as unknown as Document;
	absolutize(doc, url);
	const title = (doc.querySelector("title")?.textContent ?? "").trim().slice(0, 300);
	// Readability changes the document, so it reads a copy.
	const art = new Readability(parseHTML(doc.documentElement?.outerHTML ?? html).document as unknown as Document, { charThreshold: 300 }).parse();
	const td = turndown();
	if (art?.content && (art.textContent ?? "").trim().length >= MIN_READABLE) {
		return { title: (art.title || title).trim(), markdown: clean(td.turndown(art.content)), article: true, textLength: (art.textContent ?? "").trim().length, byline: art.byline?.trim() || null, published: art.publishedTime?.trim() || null };
	}
	// No article: the whole body, without menus and footers.
	for (const el of doc.querySelectorAll("nav, footer, header, aside, [role=navigation], [aria-hidden=true]")) el.remove();
	const body = doc.querySelector("body");
	const markdown = clean(td.turndown(body?.innerHTML ?? ""));
	// The readable text only: script and noscript text are not page text.
	return { title, markdown, article: false, textLength: markdown.replace(/\s+/g, " ").length, byline: null, published: null };
}

/** Signs that a page shows its text only with JavaScript. */
export function needsJavaScript(html: string, page: PageText): boolean {
	if (page.textLength >= MIN_READABLE) return false;
	return /<script\b/i.test(html) || /enable javascript|requires javascript|javascript is (?:disabled|required)/i.test(html);
}

export function cut(md: string, max = READ_MAX_CHARS): { text: string; cut: boolean } {
	if (md.length <= max) return { text: md, cut: false };
	const at = md.lastIndexOf("\n", max);
	return { text: md.slice(0, at > max * 0.8 ? at : max), cut: true };
}
