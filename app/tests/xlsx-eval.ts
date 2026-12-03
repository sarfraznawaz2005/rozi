import { inflateRawSync } from "node:zlib";

/**
 * Test helper (TASK-079): reads an .xlsx file from its bytes and works out its formulas the way Excel does,
 * for the small set of functions Rozi's sheets use. It reads the real file, so it checks what Excel gets.
 * Not a full Excel: SUM, SUMIF, IF, OR, AND, + - * /, comparisons, cell and range references.
 */

/** The files inside a zip, by name (stored or deflated entries). */
export function unzip(buf: Buffer): Map<string, string> {
	const out = new Map<string, string>();
	let eocd = buf.length - 22;
	while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
	const count = buf.readUInt16LE(eocd + 10);
	let p = buf.readUInt32LE(eocd + 16);
	for (let i = 0; i < count; i++) {
		const method = buf.readUInt16LE(p + 10);
		const size = buf.readUInt32LE(p + 20);
		const nameLen = buf.readUInt16LE(p + 28);
		const extraLen = buf.readUInt16LE(p + 30);
		const commentLen = buf.readUInt16LE(p + 32);
		const local = buf.readUInt32LE(p + 42);
		const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
		const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
		const data = buf.subarray(start, start + size);
		out.set(name, (method === 8 ? inflateRawSync(data) : data).toString("utf8"));
		p += 46 + nameLen + extraLen + commentLen;
	}
	return out;
}

const unxml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

export type Raw = { value?: string | number; formula?: string };
export type Book = { sheets: Map<string, Map<string, Raw>>; order: string[]; xml: Map<string, string> };

export function readBook(buf: Buffer): Book {
	const files = unzip(buf);
	const shared = [...(files.get("xl/sharedStrings.xml") ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => unxml([...m[1]!.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join("")));
	const wb = files.get("xl/workbook.xml")!;
	const rels = files.get("xl/_rels/workbook.xml.rels")!;
	const sheets = new Map<string, Map<string, Raw>>();
	const order: string[] = [];
	for (const m of wb.matchAll(/<sheet [^>]*?name="([^"]+)"[^>]*?r:id="([^"]+)"|<sheet [^>]*?r:id="([^"]+)"[^>]*?name="([^"]+)"/g)) {
		const name = unxml(m[1] ?? m[4]!);
		const id = m[2] ?? m[3]!;
		const target = new RegExp(`Id="${id}"[^>]*Target="([^"]+)"|Target="([^"]+)"[^>]*Id="${id}"`).exec(rels)!;
		const xml = files.get(`xl/${(target[1] ?? target[2]!).replace(/^\/?xl\//, "")}`)!;
		const cells = new Map<string, Raw>();
		for (const c of xml.matchAll(/<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
			const inner = c[3] ?? "";
			const f = /<f>([\s\S]*?)<\/f>/.exec(inner);
			const v = /<v>([\s\S]*?)<\/v>/.exec(inner);
			const t = /t="(\w+)"/.exec(c[2]!)?.[1];
			if (f) cells.set(c[1]!, { formula: unxml(f[1]!) });
			else if (v) cells.set(c[1]!, { value: t === "s" ? shared[Number(v[1])]! : t === "str" || t === "inlineStr" ? unxml(v[1]!) : Number(v[1]) });
		}
		sheets.set(name, cells);
		order.push(name);
	}
	return { sheets, order, xml: files };
}

/* ---------- a small Excel formula engine ---------- */

type V = number | string | boolean | null; // null: an empty cell
class XlError extends Error {}

const colNum = (c: string) => [...c].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const colName = (n: number): string => (n <= 26 ? String.fromCharCode(64 + n) : colName(Math.floor((n - 1) / 26)) + String.fromCharCode(65 + ((n - 1) % 26)));

type Tok = { t: "num" | "str" | "ref" | "id" | "op" | "(" | ")" | ","; v: string };
function tokens(f: string): Tok[] {
	const out: Tok[] = [];
	const re = /\s*(?:(\d+(?:\.\d+)?)|"((?:[^"]|"")*)"|((?:'(?:[^']|'')+'|[A-Za-z_][\w.]*)!\$?[A-Z]+\$?\d*(?::\$?[A-Z]+\$?\d*)?|\$?[A-Z]+\$?\d+(?::\$?[A-Z]+\$?\d+)?|\$?[A-Z]+:\$?[A-Z]+)|([A-Za-z_][\w.]*)(?=\()|(<>|<=|>=|[-+*/&=<>])|([(),]))/y;
	let m: RegExpExecArray | null;
	while (re.lastIndex < f.length && (m = re.exec(f))) {
		if (m[1]) out.push({ t: "num", v: m[1] });
		else if (m[2] !== undefined) out.push({ t: "str", v: m[2].replace(/""/g, '"') });
		else if (m[3]) out.push({ t: "ref", v: m[3] });
		else if (m[4]) out.push({ t: "id", v: m[4].toUpperCase() });
		else if (m[5]) out.push({ t: "op", v: m[5] });
		else out.push({ t: m[6] as "(" | ")" | ",", v: m[6]! });
	}
	if (re.lastIndex < f.trimEnd().length) throw new Error(`cannot read formula at ${f.slice(re.lastIndex)}`);
	return out;
}

export function evaluator(book: Book) {
	const cache = new Map<string, V>();
	const busy = new Set<string>();

	function cell(sheet: string, addr: string): V {
		const key = `${sheet}!${addr}`;
		if (cache.has(key)) return cache.get(key)!;
		if (busy.has(key)) throw new Error(`circular reference at ${key}`);
		const raw = book.sheets.get(sheet)?.get(addr);
		let v: V = null;
		if (raw?.formula !== undefined) {
			busy.add(key);
			v = run(sheet, raw.formula);
			busy.delete(key);
		} else if (raw?.value !== undefined) v = raw.value;
		cache.set(key, v);
		return v;
	}

	/** The cells of a range, or one cell. Column ranges (B:B) stop at the last used row. */
	function range(here: string, ref: string): { values: V[]; single: boolean } {
		const bang = ref.lastIndexOf("!");
		const sheet = bang >= 0 ? ref.slice(0, bang).replace(/^'|'$/g, "").replace(/''/g, "'") : here;
		if (!book.sheets.has(sheet)) throw new Error(`no sheet ${sheet}`);
		const body = (bang >= 0 ? ref.slice(bang + 1) : ref).replace(/\$/g, "");
		const [a, b] = body.split(":");
		if (!b) return { values: [cell(sheet, a!)], single: true };
		const p = (s: string) => /^([A-Z]+)(\d*)$/.exec(s)!;
		const pa = p(a!);
		const pb = p(b);
		const maxRow = Math.max(0, ...[...book.sheets.get(sheet)!.keys()].map((k) => Number(/\d+/.exec(k)![0])));
		const r1 = pa[2] ? Number(pa[2]) : 1;
		const r2 = pb[2] ? Number(pb[2]) : maxRow;
		const values: V[] = [];
		for (let r = r1; r <= r2; r++) for (let c = colNum(pa[1]!); c <= colNum(pb[1]!); c++) values.push(cell(sheet, `${colName(c)}${r}`));
		return { values, single: false };
	}

	const num = (v: V): number => {
		if (v === null) return 0;
		if (typeof v === "number") return v;
		if (typeof v === "boolean") return v ? 1 : 0;
		if (v.trim() !== "" && !Number.isNaN(Number(v))) return Number(v);
		throw new XlError("#VALUE!");
	};
	const text = (v: V) => (v === null ? "" : typeof v === "boolean" ? (v ? "TRUE" : "FALSE") : String(v));
	const truthy = (v: V) => (typeof v === "string" ? (() => { throw new XlError("#VALUE!"); })() : !!num(v));
	/** Excel order: numbers < text < booleans; an empty cell is 0 or "" to match the other side. */
	const compare = (a: V, b: V): number => {
		if (a === null) a = typeof b === "string" ? "" : 0;
		if (b === null) b = typeof a === "string" ? "" : 0;
		const rank = (x: V) => (typeof x === "number" ? 0 : typeof x === "string" ? 1 : 2);
		if (rank(a) !== rank(b)) return rank(a) - rank(b);
		if (typeof a === "string") return a.toLowerCase() < (b as string).toLowerCase() ? -1 : a.toLowerCase() > (b as string).toLowerCase() ? 1 : 0;
		return (a as number) - (b as number);
	};
	const matches = (v: V, crit: V): boolean => (typeof crit === "number" ? typeof v === "number" && v === crit : text(v).toLowerCase() === text(crit).toLowerCase());

	function run(sheet: string, formula: string): V {
		const toks = tokens(formula);
		let i = 0;
		const peek = () => toks[i];
		const take = () => toks[i++]!;
		type Arg = { values: V[]; single: boolean };
		const one = (a: Arg): V => (a.single ? a.values[0]! : (() => { throw new XlError("#VALUE!"); })());
		function primary(): Arg {
			const t = take();
			if (!t) throw new Error(`formula ends early: ${formula}`);
			if (t.t === "num") return { values: [Number(t.v)], single: true };
			if (t.t === "str") return { values: [t.v], single: true };
			if (t.t === "ref") return range(sheet, t.v);
			if (t.t === "op" && t.v === "-") return { values: [-num(one(primary()))], single: true };
			if (t.t === "(") {
				const v = expr(0);
				take();
				return v;
			}
			if (t.t === "id") {
				take(); // (
				const args: (() => Arg)[] = [];
				const starts: number[] = [];
				// Arguments are parsed lazily, so IF does not work out the branch it does not take.
				while (peek() && peek()!.t !== ")") {
					starts.push(i);
					skipArg();
					if (peek()?.t === ",") take();
				}
				const end = i;
				take(); // )
				for (const s of starts)
					args.push(() => {
						const save = i;
						i = s;
						const v = expr(0);
						i = save;
						return v;
					});
				void end;
				return call(t.v, args);
			}
			throw new Error(`unexpected ${t.v} in ${formula}`);
		}
		function skipArg() {
			let depth = 0;
			while (peek() && !(depth === 0 && (peek()!.t === "," || peek()!.t === ")"))) {
				const t = take();
				if (t.t === "(") depth++;
				if (t.t === ")") depth--;
			}
		}
		const PREC: Record<string, number> = { "=": 1, "<>": 1, "<": 1, ">": 1, "<=": 1, ">=": 1, "&": 2, "+": 3, "-": 3, "*": 4, "/": 4 };
		function expr(min: number): Arg {
			let left = primary();
			while (peek()?.t === "op" && PREC[peek()!.v]! > min) {
				const op = take().v;
				const right = expr(PREC[op]!);
				const a = one(left);
				const b = one(right);
				let v: V;
				if (op === "&") v = text(a) + text(b);
				else if (PREC[op] === 1) {
					const c = compare(a, b);
					v = op === "=" ? c === 0 : op === "<>" ? c !== 0 : op === "<" ? c < 0 : op === ">" ? c > 0 : op === "<=" ? c <= 0 : c >= 0;
				} else {
					const x = num(a);
					const y = num(b);
					if (op === "/" && y === 0) throw new XlError("#DIV/0!");
					v = op === "+" ? x + y : op === "-" ? x - y : op === "*" ? x * y : x / y;
				}
				left = { values: [v], single: true };
			}
			return left;
		}
		function call(name: string, args: (() => Arg)[]): Arg {
			const r = (v: V): Arg => ({ values: [v], single: true });
			switch (name) {
				case "SUM":
					return r(args.flatMap((a) => a().values).reduce<number>((n, v) => n + (typeof v === "number" ? v : 0), 0));
				case "SUMIF": {
					const crit = one(args[1]!());
					const where = args[0]!().values;
					const sum = (args[2] ?? args[0]!)().values;
					return r(where.reduce<number>((n, v, k) => n + (matches(v, crit) && typeof sum[k] === "number" ? (sum[k] as number) : 0), 0));
				}
				case "IF":
					return truthy(one(args[0]!())) ? args[1]!() : args[2] ? args[2]() : r(false);
				case "AND":
					return r(args.every((a) => truthy(one(a()))));
				case "OR":
					return r(args.some((a) => truthy(one(a()))));
				default:
					throw new Error(`function ${name} is not in the test engine`);
			}
		}
		try {
			const v = expr(0);
			if (i < toks.length) throw new Error(`extra text in ${formula}`);
			return one(v);
		} catch (e) {
			if (e instanceof XlError) return e.message;
			throw e;
		}
	}

	return {
		/** The value Excel shows: a number, text, TRUE/FALSE, an error like "#VALUE!", or null for empty. */
		value: (sheet: string, addr: string) => cell(sheet, addr),
		/** Works out every formula of every sheet. Returns the cells that give an Excel error. */
		errors(): string[] {
			const bad: string[] = [];
			for (const [s, cells] of book.sheets) for (const [a, raw] of cells) if (raw.formula !== undefined && typeof cell(s, a) === "string" && /^#/.test(cell(s, a) as string)) bad.push(`${s}!${a} = ${cell(s, a)} (${raw.formula})`);
			return bad;
		},
	};
}
