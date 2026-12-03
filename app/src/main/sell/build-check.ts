import type { AppKind } from "@shared/sell/apptype";
import type { BuildResult, TestResult } from "@shared/sell/checklist";
import { createFolderReader, type ReaderFs, nodeReaderFs, removeSecrets } from "./reader";

/**
 * The owner build check (TASK-177). Rozi never builds, installs or runs the app (no Windows Sandbox, PLAN section 8).
 * The owner runs the steps, then picks the output folder or pastes the log. Code reads only the file names in the
 * folder (it opens no file), or the pasted text with secrets removed, and keeps only short evidence lines.
 */
const INSTALLER = /\.(msi|msix|appx|apk|aab|ipa|dmg|appimage|deb|rpm)$|(^|\/)[^/]*setup[^/]*\.exe$/i;
const ARTIFACT: Record<AppKind, RegExp> = {
	desktop: /\.(exe|msi|msix|appx|dmg|appimage|deb|rpm)$/i,
	mobile: /\.(apk|aab|ipa)$/i,
	web: /(^|\/)index\.html?$|(^|\/)manifest\.json$|\.php$/i,
};

export async function readBuildFolder(folder: string, kind: AppKind, fs: ReaderFs = nodeReaderFs): Promise<BuildResult> {
	const l = await createFolderReader(folder, fs, { skipTools: false }).list();
	const artifacts = l.files.filter((f) => ARTIFACT[kind].test(f));
	const installer = l.files.filter((f) => INSTALLER.test(f));
	return {
		kind: "folder",
		ok: artifacts.length > 0,
		artifacts: artifacts.slice(0, 20),
		installer: installer.slice(0, 20),
		evidence: artifacts.length ? [`${l.files.length} file(s) in the output folder`, ...artifacts.slice(0, 5).map((a) => `Found ${a}`)] : [`${l.files.length} file(s) in the output folder, none is a ${kind} app build (${ARTIFACT[kind].source})`],
		at: new Date().toISOString(),
	};
}

const clean = (line: string) => removeSecrets("log", line).text.replace(/\s+/g, " ").trim().slice(0, 160);
const ERROR = /\b(error|errors|failed|failure|fatal|exception|cannot find|not found|ELIFECYCLE)\b|npm ERR!|⨯|exit code [1-9]|exited with code [1-9]|Command failed/i;
const NOT_ERROR = /\b(0|no) (errors?|failures?|failed)\b|error(s)?: 0\b|warnings? and 0 errors|-Werror|errorprone/i;
/** Lines a build tool prints only at the end of a good build. Progress lines ("building target=") do not count. */
const SUCCESS = /build succeeded|BUILD SUCCESSFUL|successfully (built|compiled|created|published)|compiled successfully|✓ built in|\bbuilt in \d|\bdone in \d|publish succeeded|building block map|Built build[\\/]|-> .*\.(exe|msi|apk|aab)\b/i;

/** A pasted build log. ok only with a success line and no error line. */
export function readBuildLog(text: string): BuildResult {
	const lines = text.split(/\r?\n/).slice(-3000);
	const errors = lines.filter((l) => ERROR.test(l) && !NOT_ERROR.test(l));
	const success = lines.filter((l) => SUCCESS.test(l));
	// A file name is the text after the last \ / = : or quote, up to the extension (names may hold spaces).
	const names = lines.flatMap((l) => [...l.matchAll(/([^\\/=:"'\s][^\\/=:"']*?\.(msi|msix|appx|apk|aab|ipa|dmg|AppImage|exe))(?![\w.])/gi)].map((m) => m[1]!.trim()));
	const installer = [...new Set(names.filter((n) => !/\.exe$/i.test(n) || /setup|install/i.test(n)))].slice(0, 10);
	const ok = success.length > 0 && errors.length === 0;
	return {
		kind: "log",
		ok,
		artifacts: installer,
		installer,
		evidence: ok ? [`Success line: ${clean(success.at(-1)!)}`, ...installer.slice(0, 3).map((i) => `Made ${i}`)] : errors.length ? errors.slice(0, 5).map((e) => `Error line: ${clean(e)}`) : ["No success line found in the log"],
		at: new Date().toISOString(),
	};
}

const T_FAIL = /\b([1-9]\d*) (failed|failing|failures?)\b|^\s*FAIL\b|Tests:.*\b[1-9]\d* failed|FAILED \(|\bERRORS?!|✗|×/;
const T_PASS = /\b[1-9]\d* (passed|passing)\b|Tests:\s+[1-9]\d* passed|^OK( \(|$)|All tests passed|Test Run Successful|Passed!/;

/** Pasted test output. ok only with a pass line and no fail line. */
export function readTestLog(text: string): TestResult {
	const lines = text.split(/\r?\n/).slice(-3000);
	const fails = lines.filter((l) => T_FAIL.test(l));
	const passes = lines.filter((l) => T_PASS.test(l));
	const ok = passes.length > 0 && fails.length === 0;
	return { ok, evidence: ok ? [`Pass line: ${clean(passes.at(-1)!)}`] : fails.length ? fails.slice(0, 5).map((f) => `Fail line: ${clean(f)}`) : ["No pass line found in the output"], at: new Date().toISOString() };
}
