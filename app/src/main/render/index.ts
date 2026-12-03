import { app } from "electron";
import { join } from "node:path";
import { writeLog } from "../app/logger";
import { createRenderer, type Renderer } from "./render";

export { escapeHtml } from "./page";
export type { PageInput, PageSize, RenderLang } from "./page";

let instance: Renderer | undefined;

/** The app's one render engine. Fonts ship in app/fonts (inside app.asar). */
export function renderer(): Renderer {
	return (instance ??= createRenderer({
		fontsDir: join(app.getAppPath(), "fonts"),
		onBlocked: (url) => writeLog("app", "warn", `render: blocked a request from a template page (${url.slice(0, 80)})`),
	}));
}
