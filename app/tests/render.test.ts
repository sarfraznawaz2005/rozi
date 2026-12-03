import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildPage, escapeHtml, fontFaceCss, isRgbOnly, lineHeightFor, pagePixels, RENDER_CSP, URDU_MIN_LINE_HEIGHT } from "../src/main/render/page";

const font = { family: "Noto Nastaliq Urdu", weight: "400", unicodeRange: "U+0600-06FF", woff2Base64: "AAAA" };

describe("render page (TASK-068)", () => {
	it("escapes text from the owner, a customer, or an AI", () => {
		expect(escapeHtml(`<script>alert("x")</script> & 'y'`)).toBe("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;");
	});

	it("Urdu line height never goes below 1.8", () => {
		expect(URDU_MIN_LINE_HEIGHT).toBe(1.8);
		expect(lineHeightFor("ur")).toBe(1.8);
		expect(lineHeightFor("ur", 1.2)).toBe(1.8);
		expect(lineHeightFor("ur", 2.2)).toBe(2.2);
		expect(lineHeightFor("en")).toBe(1.5);
		expect(lineHeightFor("en", 1.2)).toBe(1.2);
	});

	it("Urdu pages are right to left with Nastaliq first; English pages use Inter", () => {
		const ur = buildPage({ lang: "ur", title: "t", body: "<p>سلام</p>", size: { kind: "a4" } }, [font]);
		expect(ur).toContain('<html lang="ur" dir="rtl">');
		expect(ur).toMatch(/font-family:'Noto Nastaliq Urdu'/);
		expect(ur).toContain("line-height:1.8;");
		const en = buildPage({ lang: "en", title: "t", body: "", size: { kind: "a4" } }, [font]);
		expect(en).toContain('<html lang="en" dir="ltr">');
		expect(en).toMatch(/font-family:'Inter Variable'/);
	});

	it("the page has a CSP that allows no scripts and no outside requests", () => {
		const html = buildPage({ lang: "en", title: "a <b>", body: "", size: { kind: "a4" } }, [font]);
		expect(html).toContain(`content="${RENDER_CSP}"`);
		expect(RENDER_CSP).toContain("default-src 'none'");
		expect(RENDER_CSP).not.toMatch(/script-src|https?:/);
		expect(html).toContain("<title>a &lt;b&gt;</title>");
	});

	it("fonts go in as data: URLs", () => {
		expect(fontFaceCss([font])).toBe(
			"@font-face{font-family:'Noto Nastaliq Urdu';font-style:normal;font-weight:400;font-display:block;src:url(data:font/woff2;base64,AAAA) format('woff2');unicode-range:U+0600-06FF;}",
		);
	});

	it("page sizes: A4 for print, fixed pixels for posts", () => {
		expect(pagePixels({ kind: "a4" })).toEqual({ width: 794, height: 1123 });
		expect(pagePixels({ kind: "px", width: 1080, height: 1080 })).toEqual({ width: 1080, height: 1080 });
		expect(buildPage({ lang: "en", title: "", body: "", size: { kind: "a4" } }, [])).toContain("@page{size:A4;margin:0}");
		expect(buildPage({ lang: "en", title: "", body: "", size: { kind: "px", width: 1080, height: 1350 } }, [])).toContain("@page{size:1080px 1350px;margin:0}");
	});

	it("finds CMYK and spot colours in a PDF", () => {
		const pdf = (s: string) => new TextEncoder().encode(`%PDF-1.4\n${s}`);
		expect(isRgbOnly(pdf("/ColorSpace /DeviceRGB"))).toBe(true);
		expect(isRgbOnly(pdf("/ColorSpace /DeviceCMYK"))).toBe(false);
		expect(isRgbOnly(pdf("[/Separation /Gold /DeviceRGB 1 0 R]"))).toBe(false);
	});

	it("bundled fonts and their OFL licenses are in app/fonts", () => {
		const dir = join(__dirname, "..", "fonts");
		for (const f of ["inter-latin.woff2", "inter-latin-ext.woff2", "noto-nastaliq-urdu-400.woff2", "noto-nastaliq-urdu-700.woff2", "OFL-inter.txt", "OFL-noto-nastaliq-urdu.txt"]) expect(existsSync(join(dir, f)), f).toBe(true);
		expect(readFileSync(join(dir, "OFL-noto-nastaliq-urdu.txt"), "utf8")).toContain("SIL Open Font License");
		expect(readFileSync(join(dir, "noto-nastaliq-urdu-400.woff2")).subarray(0, 4).toString("latin1")).toBe("wOF2");
	});

	it("reference images exist for English and Urdu", () => {
		for (const id of ["en", "ur"]) expect(existsSync(join(__dirname, "render-ref", `${id}.png`)), id).toBe(true);
	});
});
