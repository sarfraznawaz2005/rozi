/**
 * Mail as plain text (TASK-157, PLAN section 7a). Code makes the text; the page shows it as text, never as HTML.
 * Used when a message has only an HTML part. Tags go, block tags become line breaks, entities are decoded.
 */
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export function htmlToText(html: string): string {
	return html
		.replace(/<(script|style|head|title|template)\b[\s\S]*?<\/\1\s*>/gi, " ")
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<\s*(br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, "\n")
		.replace(/<\s*\/(td|th)\s*>/gi, " ")
		.replace(/<[^>]*>/g, "")
		.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
			if (e[0] === "#") {
				const n = e[1]!.toLowerCase() === "x" ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1));
				return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : " ";
			}
			return ENTITIES[e.toLowerCase()] ?? m;
		})
		.replace(/[ \t\f\v]+/g, " ")
		.replace(/ *\n */g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
