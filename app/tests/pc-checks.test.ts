import { describe, expect, it } from "vitest";
import { classifyLink } from "../src/main/security/links";
import { CHROME_URL, DISK_FAIL_BYTES, DISK_WARN_BYTES, pcChecks, type PcCheckDeps } from "../src/main/app/pc-checks";

const PF = "C:\\Program Files";
const env = { ProgramFiles: PF, "ProgramFiles(x86)": "C:\\Program Files (x86)", LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" };
const CHROME = `${PF}\\Google\\Chrome\\Application\\chrome.exe`;
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const deps = (o: Partial<PcCheckDeps> & { files?: string[] } = {}): PcCheckDeps => ({
	env,
	exists: (p) => (o.files ?? [CHROME]).includes(p),
	dataDir: "D:\\rozi\\data",
	freeBytes: () => 50 * 1024 ** 3,
	writable: () => true,
	...o,
});
const by = (d: PcCheckDeps, id: string) => pcChecks(d).find((c) => c.id === id)!;

describe("first-run checks (TASK-165)", () => {
	it("all fine: Chrome, space, writable", () => {
		expect(pcChecks(deps()).map((c) => [c.id, c.level])).toEqual([
			["browser", "ok"],
			["disk", "ok"],
			["data-folder", "ok"],
		]);
	});

	it("browser: Edge is enough; none fails with the Chrome download page", () => {
		expect(by(deps({ files: [EDGE] }), "browser")).toMatchObject({ level: "ok", title: "Microsoft Edge is installed" });
		const none = by(deps({ files: [] }), "browser");
		expect(none).toMatchObject({ level: "fail", link: CHROME_URL });
		expect(none.detail).toMatch(/Check again/);
		// The link opens through openExternalSafe: it must not be blocked.
		expect(classifyLink(CHROME_URL).verdict).not.toBe("block");
	});

	it("disk: warn under 1 GB, fail under 200 MB, warn when unknown", () => {
		expect(by(deps({ freeBytes: () => DISK_WARN_BYTES - 1 }), "disk").level).toBe("warn");
		expect(by(deps({ freeBytes: () => DISK_FAIL_BYTES - 1 }), "disk").level).toBe("fail");
		expect(by(deps({ freeBytes: () => DISK_WARN_BYTES }), "disk").level).toBe("ok");
		expect(
			by(
				deps({
					freeBytes: () => {
						throw new Error("EPERM");
					},
				}),
				"disk",
			).level,
		).toBe("warn");
	});

	it("data folder: an error means not writable", () => {
		expect(
			by(
				deps({
					writable: () => {
						throw new Error("EACCES");
					},
				}),
				"data-folder",
			).level,
		).toBe("fail");
	});
});
