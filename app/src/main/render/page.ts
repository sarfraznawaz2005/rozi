/**
 * HTML page builder for the render engine (TASK-068). Pure code, no Electron, so vitest can check it.
 * PLAN section 7: PDF and PNG come from HTML templates through Chromium (no satori).
 * Urdu: Noto Nastaliq Urdu, dir="rtl", line height 1.8 or more. English: Inter.
 */

export type RenderLang = "en" | "ur";

/** A4 is for print (PDF). "px" is a fixed canvas, for example a 1080 x 1080 post. */
export type PageSize = { kind: "a4" } | { kind: "px"; width: number; height: number };

export type PageInput = {
	lang: RenderLang;
	title: string;
	/** Template HTML. Put text from the owner, a customer, or an AI through escapeHtml() first. */
	body: string;
	/** Template CSS. */
	css?: string;
	size: PageSize;
	/** Urdu never goes below 1.8 (Nastaliq marks clip at a smaller line height). */
	lineHeight?: number;
};

export type FontFile = { family: string; weight: string; unicodeRange: string; woff2Base64: string };

export const URDU_MIN_LINE_HEIGHT = 1.8;
export const A4_PX = { width: 794, height: 1123 }; // 210 x 297 mm at 96 px per inch

export const FONT_FAMILY: Record<RenderLang, string> = {
	en: "'Inter Variable', 'Noto Nastaliq Urdu', sans-serif",
	ur: "'Noto Nastaliq Urdu', 'Inter Variable', serif",
};

export function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function lineHeightFor(lang: RenderLang, wanted?: number): number {
	if (lang === "ur") return Math.max(URDU_MIN_LINE_HEIGHT, wanted ?? URDU_MIN_LINE_HEIGHT);
	return wanted ?? 1.5;
}

export function pagePixels(size: PageSize): { width: number; height: number } {
	return size.kind === "a4" ? A4_PX : { width: size.width, height: size.height };
}

export function fontFaceCss(fonts: FontFile[]): string {
	return fonts
		.map((f) => `@font-face{font-family:'${f.family}';font-style:normal;font-weight:${f.weight};font-display:block;src:url(data:font/woff2;base64,${f.woff2Base64}) format('woff2');unicode-range:${f.unicodeRange};}`)
		.join("\n");
}

/**
 * The page has no scripts and may load nothing from outside: the CSP allows only inline styles,
 * data: fonts and data: images. The render window also has JavaScript off and blocks every request.
 */
export const RENDER_CSP = "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:";

export function buildPage(input: PageInput, fonts: FontFile[]): string {
	const { width, height } = pagePixels(input.size);
	const dir = input.lang === "ur" ? "rtl" : "ltr";
	const pageRule = input.size.kind === "a4" ? "@page{size:A4;margin:0}" : `@page{size:${width}px ${height}px;margin:0}`;
	return `<!doctype html>
<html lang="${input.lang}" dir="${dir}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${RENDER_CSP}">
<title>${escapeHtml(input.title)}</title>
<style>
${fontFaceCss(fonts)}
${pageRule}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:#fff;color:#111}
html{-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{width:${width}px;min-height:${height}px;font-family:${FONT_FAMILY[input.lang]};line-height:${lineHeightFor(input.lang, input.lineHeight)};font-size:16px;text-rendering:geometricPrecision}
</style>
${input.css ? `<style>\n${input.css}\n</style>` : ""}
</head>
<body>
${input.body}
</body>
</html>`;
}

/**
 * True when the PDF uses no print-shop colour spaces (CMYK, spot colours, DeviceN).
 * PLAN section 7: deliver RGB PDFs only. The print shop converts them.
 */
export function isRgbOnly(pdf: Uint8Array): boolean {
	const text = Buffer.from(pdf).toString("latin1");
	return !/\/DeviceCMYK|\/Separation|\/DeviceN|\/CalCMYK/.test(text);
}
