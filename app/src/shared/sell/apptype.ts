import { z } from "zod";

/**
 * App type detection (TASK-172, PLAN section 7b). Plain code over the file list and a few manifest texts. No AI.
 * The order matters where signs overlap: Expo before React Native before Android Gradle; Flutter desktop vs mobile by
 * its platform folders; Tauri and Electron before a web framework in package.json. If no rule matches, or two
 * different types match with equal weight, Rozi asks the owner. It does not guess.
 */
export const AppKind = z.enum(["desktop", "mobile", "web"]);
export type AppKind = z.infer<typeof AppKind>;
export const Framework = z.enum([
	"electron",
	"tauri",
	"neutralino",
	"dotnet-wpf",
	"dotnet-winforms",
	"qt",
	"flutter-desktop",
	"pyinstaller",
	"expo",
	"react-native",
	"flutter-mobile",
	"android-gradle",
	"xcode",
	"web-framework",
	"laravel",
	"php-composer",
	"static-html",
]);
export type Framework = z.infer<typeof Framework>;

export const FRAMEWORK_LABEL: Record<Framework, string> = {
	electron: "Electron (desktop)",
	tauri: "Tauri (desktop)",
	neutralino: "Neutralino (desktop)",
	"dotnet-wpf": ".NET WPF (desktop)",
	"dotnet-winforms": ".NET WinForms (desktop)",
	qt: "Qt (desktop)",
	"flutter-desktop": "Flutter (desktop)",
	pyinstaller: "Python with PyInstaller (desktop)",
	expo: "Expo (mobile)",
	"react-native": "React Native (mobile)",
	"flutter-mobile": "Flutter (mobile)",
	"android-gradle": "Android Gradle (mobile)",
	xcode: "Xcode (mobile)",
	"web-framework": "Web framework (web)",
	laravel: "Laravel (web)",
	"php-composer": "PHP with Composer (web)",
	"static-html": "Static HTML (web)",
};
export const KIND_OF: Record<Framework, AppKind> = {
	electron: "desktop",
	tauri: "desktop",
	neutralino: "desktop",
	"dotnet-wpf": "desktop",
	"dotnet-winforms": "desktop",
	qt: "desktop",
	"flutter-desktop": "desktop",
	pyinstaller: "desktop",
	expo: "mobile",
	"react-native": "mobile",
	"flutter-mobile": "mobile",
	"android-gradle": "mobile",
	xcode: "mobile",
	"web-framework": "web",
	laravel: "web",
	"php-composer": "web",
	"static-html": "web",
};

export const Detection = z.object({
	framework: Framework.nullable(),
	kind: AppKind.nullable(),
	/** Why: the files that matched. */
	evidence: z.array(z.string()),
	/** Set when Rozi cannot tell: the owner picks. */
	question: z.string().nullable(),
});
export type Detection = z.infer<typeof Detection>;

const WEB_DEPS = ["next", "nuxt", "react", "vue", "svelte", "@sveltejs/kit", "@angular/core", "astro", "vite", "gatsby", "remix", "@remix-run/react", "solid-js", "preact", "express", "fastify", "koa", "@nestjs/core", "hono"];

function deps(pkgText: string | undefined): Set<string> {
	if (!pkgText) return new Set();
	try {
		const p = JSON.parse(pkgText) as Record<string, unknown>;
		const names = ["dependencies", "devDependencies", "peerDependencies"].flatMap((k) => Object.keys((p[k] as Record<string, unknown>) ?? {}));
		return new Set(names);
	} catch {
		return new Set();
	}
}

/**
 * files: every file path, relative, with "/" separators. texts: the manifest texts Rozi read (by the same path).
 * Only top-level and one-level-down manifests count, so a vendored sample deep inside does not decide the type.
 */
export function detectAppType(files: string[], texts: Record<string, string>): Detection {
	const lower = files.map((f) => f.toLowerCase());
	const shallow = (f: string) => f.split("/").length <= 2;
	const has = (re: RegExp) => lower.filter((f) => shallow(f) && re.test(f));
	const top = (name: string) => files.find((f) => f.toLowerCase() === name);
	const pkgPath = top("package.json");
	const d = deps(pkgPath ? texts[pkgPath] : undefined);
	const found: { fw: Framework; evidence: string[] }[] = [];
	const add = (fw: Framework, evidence: string[]) => evidence.length && found.push({ fw, evidence });

	// Mobile first where JS signs overlap.
	const appJson = top("app.json");
	if (d.has("expo") || (appJson && /"expo"\s*:/.test(texts[appJson] ?? ""))) add("expo", [d.has("expo") ? "package.json: expo" : "app.json: expo"]);
	else if (d.has("react-native")) add("react-native", ["package.json: react-native"]);
	if (d.has("electron")) add("electron", ["package.json: electron"]);
	const tauri = has(/(^|\/)tauri\.conf\.json$/);
	if (tauri.length || d.has("@tauri-apps/api") || d.has("@tauri-apps/cli")) add("tauri", tauri.length ? tauri : ["package.json: @tauri-apps"]);
	add("neutralino", has(/^neutralino\.config\.json$/));
	const pubspec = top("pubspec.yaml");
	if (pubspec && /\bflutter\s*:/.test(texts[pubspec] ?? "")) {
		const desk = ["windows/", "macos/", "linux/"].filter((p) => lower.some((f) => f.startsWith(p)));
		const mob = ["android/", "ios/"].filter((p) => lower.some((f) => f.startsWith(p)));
		if (desk.length && !mob.length) add("flutter-desktop", ["pubspec.yaml: flutter", ...desk]);
		else if (mob.length && !desk.length) add("flutter-mobile", ["pubspec.yaml: flutter", ...mob]);
		else found.push({ fw: "flutter-desktop", evidence: ["pubspec.yaml: flutter", ...desk, ...mob] }, { fw: "flutter-mobile", evidence: ["pubspec.yaml: flutter", ...desk, ...mob] });
	}
	for (const p of has(/\.csproj$/)) {
		const t = texts[files[lower.indexOf(p)]!] ?? "";
		if (/<UseWPF>\s*true/i.test(t)) add("dotnet-wpf", [`${p}: UseWPF`]);
		else if (/<UseWindowsForms>\s*true/i.test(t)) add("dotnet-winforms", [`${p}: UseWindowsForms`]);
	}
	const qtPro = has(/\.pro$/);
	const cmake = top("CMakeLists.txt") ?? top("cmakelists.txt");
	if (qtPro.length) add("qt", qtPro);
	else if (cmake && /find_package\s*\(\s*Qt[56]?/i.test(texts[cmake] ?? "")) add("qt", ["CMakeLists.txt: find_package(Qt)"]);
	const spec = has(/\.spec$/).filter((p) => /\bAnalysis\s*\(/.test(texts[files[lower.indexOf(p)]!] ?? ""));
	const req = ["requirements.txt", "pyproject.toml"].map(top).filter((x): x is string => !!x && /pyinstaller/i.test(texts[x] ?? ""));
	add("pyinstaller", [...spec, ...req.map((r) => `${r}: pyinstaller`)]);
	// Native mobile, only when no cross-platform tool already explains these folders.
	const crossMobile = found.some((f) => f.fw === "expo" || f.fw === "react-native" || f.fw.startsWith("flutter"));
	if (!crossMobile) {
		add("android-gradle", has(/(^|\/)(settings|build)\.gradle(\.kts)?$/).filter(() => lower.some((f) => /androidmanifest\.xml$/.test(f)) || lower.some((f) => /(^|\/)app\/build\.gradle(\.kts)?$/.test(f))));
		add("xcode", [...new Set(lower.filter((f) => /\.xcodeproj\//.test(f) && f.split("/").length <= 3).map((f) => f.slice(0, f.indexOf(".xcodeproj") + 10)))]);
	}
	// Web, only when no desktop or mobile tool is in the same package.json.
	const composer = top("composer.json");
	if (composer) {
		if (/"laravel\/framework"/.test(texts[composer] ?? "") || top("artisan")) add("laravel", ["composer.json: laravel/framework"]);
		else add("php-composer", ["composer.json"]);
	}
	const appTool = found.some((f) => KIND_OF[f.fw] !== "web");
	const web = WEB_DEPS.filter((x) => d.has(x));
	if (web.length && !appTool) add("web-framework", web.slice(0, 4).map((x) => `package.json: ${x}`));
	if (!found.length) {
		const html = has(/^(index\.html?|public\/index\.html?|src\/index\.html?)$/);
		if (html.length && !pkgPath) add("static-html", html);
	}

	if (found.length === 1) return { framework: found[0]!.fw, kind: KIND_OF[found[0]!.fw], evidence: found[0]!.evidence, question: null };
	if (!found.length) return { framework: null, kind: null, evidence: [], question: "Rozi could not find what kind of app this is. Pick the type, or pick another folder." };
	const kinds = new Set(found.map((f) => KIND_OF[f.fw]));
	// Electron or Tauri with a web framework is a desktop app (the web part is its window); one tool wins when it is alone in its kind.
	if (kinds.size === 1 && found.length === 2 && found.some((f) => f.fw === "laravel" || f.fw === "php-composer") && found.some((f) => f.fw === "web-framework")) {
		const l = found.find((f) => f.fw !== "web-framework")!;
		return { framework: l.fw, kind: "web", evidence: found.flatMap((f) => f.evidence), question: null };
	}
	return {
		framework: null,
		kind: null,
		evidence: found.flatMap((f) => f.evidence),
		question: `This folder has signs of more than one app type (${found.map((f) => FRAMEWORK_LABEL[f.fw]).join(", ")}). Pick the one you sell.`,
	};
}

/** The manifest files the detector and the Inspector read (by name, case-insensitive). */
export const MANIFEST_NAMES = /(^|\/)(package\.json|app\.json|tauri\.conf\.json|neutralino\.config\.json|pubspec\.yaml|composer\.json|cmakelists\.txt|requirements\.txt|pyproject\.toml|cargo\.toml|settings\.gradle(\.kts)?|build\.gradle(\.kts)?|androidmanifest\.xml|info\.plist|electron-builder\.(json|ya?ml)|forge\.config\.(js|cjs|mjs|ts)|[^/]+\.csproj|[^/]+\.pro|[^/]+\.spec)$/i;
/** Docs the Inspector reads. */
export const DOC_NAMES = /(^|\/)(readme|changelog|changes|history|license|licence|eula|privacy|terms|faq|install|uninstall|support|contributing)(\.[a-z]+)?$|(^|\/)docs\/[^/]+\.(md|txt)$/i;
