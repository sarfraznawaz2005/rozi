import { escapeHtml, type PageInput } from "../render";

/**
 * The free item picture (TASK-148): 1080 x 1920, the WhatsApp Status size. Drawn by Chromium from this template;
 * every model word goes through escapeHtml. No AI images, no outside requests (the render CSP blocks them).
 */
export const FREE_SIZE = { width: 1080, height: 1920 } as const;

export function freeItemPage(i: { title: string; tips: string[]; productLine: string }): PageInput {
	const e = escapeHtml;
	return {
		lang: "en",
		title: i.title,
		size: { kind: "px", width: FREE_SIZE.width, height: FREE_SIZE.height },
		css: `
			body { margin: 0; background: #f4f1ea; color: #1f2933; }
			.wrap { box-sizing: border-box; width: 1080px; height: 1920px; padding: 140px 100px; display: flex; flex-direction: column; }
			.tag { font-size: 34px; letter-spacing: 4px; text-transform: uppercase; color: #0f766e; font-weight: 700; }
			h1 { font-size: 84px; line-height: 1.15; margin: 40px 0 70px; }
			ol { margin: 0; padding: 0; list-style: none; counter-reset: n; flex: 1; }
			li { counter-increment: n; font-size: 46px; line-height: 1.35; margin-bottom: 52px; padding-left: 96px; position: relative; }
			li::before { content: counter(n); position: absolute; left: 0; top: -4px; width: 64px; height: 64px; border-radius: 32px; background: #0f766e; color: #fff; font-size: 38px; font-weight: 700; display: flex; align-items: center; justify-content: center; }
			.foot { border-top: 4px solid #0f766e; padding-top: 40px; font-size: 36px; line-height: 1.4; color: #3e4c59; }
		`,
		body: `<div class="wrap"><div class="tag">Free to use</div><h1>${e(i.title)}</h1><ol>${i.tips.map((t) => `<li>${e(t)}</li>`).join("")}</ol><div class="foot">${e(i.productLine)}</div></div>`,
	};
}
