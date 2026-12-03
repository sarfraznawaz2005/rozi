import type { DatabaseSync } from "node:sqlite";
import type { BuildPath } from "@shared/ideas/plan";

/**
 * Build requests (migration 20 `builds`) and what the Builder made for them (migration 25 `build_outputs`).
 * The triggers hold the rules even if this code is wrong: approval names the exact file hash; export needs that approval.
 */
export class BuildError extends Error {}

type Row = Record<string, unknown>;
export interface StoredFile {
	path: string;
	size: number;
	sha256: string;
}
export interface BuildRequest {
	id: string;
	ideaId: string;
	planId: string;
	planVersion: number;
	path: BuildPath;
	title: string;
	requestedAt: string;
}
export interface OutputRow {
	id: string;
	buildId: string;
	kind: "files" | "brief";
	slug: string;
	body: unknown;
	files: StoredFile[];
	filesHash: string;
	status: "draft" | "approved" | "exported" | "replaced";
	approvedHash: string | null;
	approvedAt: string | null;
	exportedAt: string | null;
	zipName: string | null;
	createdBy: string;
	createdAt: string;
}

export function createBuilds(deps: { getDb: () => DatabaseSync; now?: () => Date; onChange?: () => void }) {
	const d = deps.getDb;
	const now = () => (deps.now?.() ?? new Date()).toISOString();
	const changed = () => deps.onChange?.();
	const req = (r: Row): BuildRequest => ({
		id: String(r.id),
		ideaId: String(r.idea_id),
		planId: String(r.plan_id),
		planVersion: Number(r.plan_version),
		path: r.path as BuildPath,
		title: String(r.title),
		requestedAt: String(r.requested_at),
	});
	const out = (r: Row): OutputRow => ({
		id: String(r.id),
		buildId: String(r.build_id),
		kind: r.kind as OutputRow["kind"],
		slug: String(r.slug),
		body: JSON.parse(String(r.body)),
		files: JSON.parse(String(r.files)) as StoredFile[],
		filesHash: String(r.files_hash),
		status: r.status as OutputRow["status"],
		approvedHash: (r.approved_hash as string | null) ?? null,
		approvedAt: (r.approved_at as string | null) ?? null,
		exportedAt: (r.exported_at as string | null) ?? null,
		zipName: (r.zip_name as string | null) ?? null,
		createdBy: String(r.created_by),
		createdAt: String(r.created_at),
	});
	const SELECT = "SELECT b.*, i.title FROM builds b JOIN ideas i ON i.id = b.idea_id";

	return {
		requests: (): BuildRequest[] => (d().prepare(`${SELECT} WHERE b.state = 'waiting' ORDER BY b.requested_at DESC`).all() as Row[]).map(req),
		request(id: string): BuildRequest {
			const r = d().prepare(`${SELECT} WHERE b.id = ?`).get(id) as Row | undefined;
			if (!r) throw new BuildError("No such build request.");
			return req(r);
		},
		/** The newest output of a build that is not replaced. */
		outputOf(buildId: string): OutputRow | null {
			const r = d().prepare("SELECT * FROM build_outputs WHERE build_id = ? AND status <> 'replaced' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(buildId) as Row | undefined;
			return r ? out(r) : null;
		},
		output(id: string): OutputRow {
			const r = d().prepare("SELECT * FROM build_outputs WHERE id = ?").get(id) as Row | undefined;
			if (!r) throw new BuildError("No such build output.");
			return out(r);
		},
		/** A new output replaces the older ones of the same build (they stay on disk and in the table). */
		add(o: { id: string; buildId: string; kind: OutputRow["kind"]; slug: string; body: unknown; files: StoredFile[]; filesHash: string; by: string }): OutputRow {
			d().exec("BEGIN");
			try {
				d().prepare("UPDATE build_outputs SET status = 'replaced' WHERE build_id = ? AND status <> 'replaced'").run(o.buildId);
				d()
					.prepare("INSERT INTO build_outputs (id, build_id, kind, slug, body, files, files_hash, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
					.run(o.id, o.buildId, o.kind, o.slug, JSON.stringify(o.body), JSON.stringify(o.files), o.filesHash, o.by, now());
				d().exec("COMMIT");
			} catch (e) {
				d().exec("ROLLBACK");
				throw e;
			}
			changed();
			return this.output(o.id);
		},
		/** The owner's yes for these exact files (as they are on disk now). */
		approve(id: string, files: StoredFile[], hash: string): OutputRow {
			const r = d()
				.prepare("UPDATE build_outputs SET files = ?, files_hash = ?, status = 'approved', approved_hash = ?, approved_at = ? WHERE id = ? AND status = 'draft' AND kind = 'brief'")
				.run(JSON.stringify(files), hash, hash, now(), id);
			if (!r.changes) throw new BuildError("Only a brief that waits for approval can be approved.");
			changed();
			return this.output(id);
		},
		/** The files changed after the yes: back to draft, so the owner looks again. */
		unapprove(id: string): void {
			d().prepare("UPDATE build_outputs SET status = 'draft', approved_hash = NULL, approved_at = NULL WHERE id = ? AND status = 'approved'").run(id);
			changed();
		},
		markExported(id: string, zipName: string): OutputRow {
			d().prepare("UPDATE build_outputs SET status = 'exported', exported_at = ?, zip_name = ? WHERE id = ?").run(now(), zipName, id);
			changed();
			return this.output(id);
		},
	};
}
export type Builds = ReturnType<typeof createBuilds>;
