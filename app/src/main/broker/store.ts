import { randomUUID } from "node:crypto";
import { checkValues, CredentialField, HANDLE_RE, type CredentialInfo, type CredentialRequest } from "@shared/credentials";
import type { Db } from "../db/connection";
import type { Keystore } from "../security/keystore";
import { redact, registerSecret } from "../security/redact";

/**
 * Credentials store and secret broker (TASK-114, PLAN section 7).
 *
 * - save(): the owner's form values are checked, sealed as one JSON object (safeStorage) and stored. The answer is
 *   a handle ("cred_..."). The values never go to a log, the renderer, the agent or an AI prompt.
 * - use(): the broker. A service adapter in main gets the values for a handle, only for the service the handle was
 *   given for. The agent gets the adapter's result, redacted, never the values.
 * - Website passwords are not stored (the form refuses them: shared/credentials.ts).
 */
export class CredentialError extends Error {}

/** A main-side adapter for one service: it uses the values (for example as a header) and returns plain text. */
export type ServiceAdapter = (values: Readonly<Record<string, string>>, input: unknown) => Promise<string>;

type Row = Record<string, unknown>;

export function createCredentialStore(deps: { getDb: () => Db; keystore: Keystore; now?: () => Date }) {
	const d = () => deps.getDb();
	const now = () => (deps.now?.() ?? new Date()).toISOString();
	const adapters = new Map<string, ServiceAdapter>();

	const info = (r: Row): CredentialInfo => ({
		id: String(r.id),
		service: String(r.service),
		why: String(r.why),
		fields: CredentialField.array().parse(JSON.parse(String(r.fields))),
		askedBy: String(r.asked_by),
		runId: (r.run_id as string | null) ?? null,
		createdAt: String(r.created_at),
		lastUsedAt: (r.last_used_at as string | null) ?? null,
	});

	async function open(r: Row): Promise<Record<string, string>> {
		const plain = await deps.keystore.open(r.sealed as Uint8Array);
		const values = JSON.parse(plain) as Record<string, string>;
		for (const v of Object.values(values)) registerSecret(v);
		return values;
	}

	return {
		/** Seals the owner's values for one request. Returns the handle. Problems name the field, never the value. */
		async save(req: CredentialRequest, values: Record<string, string>, by: { askedBy: string; runId: string | null; requestId: string | null }): Promise<string> {
			const r = checkValues(req.fields, values);
			if (!r.ok) throw new CredentialError(r.problems.join(" "));
			// Every value is registered for log masking before anything else can see it: the agent picks the kind,
			// and a "text" field can hold a key. (Values under 8 characters cannot be masked; secret kinds need 8.)
			for (const v of Object.values(r.values)) registerSecret(v);
			if (by.requestId && d().prepare("SELECT 1 FROM credentials WHERE request_id = ?").get(by.requestId))
				throw new CredentialError("This request already has its values.");
			const sealed = await deps.keystore.seal(JSON.stringify(r.values));
			const id = `cred_${randomUUID()}`;
			d()
				.prepare("INSERT INTO credentials (id, service, why, fields, sealed, asked_by, run_id, request_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
				.run(id, req.service, req.why, JSON.stringify(req.fields), sealed, by.askedBy, by.runId, by.requestId, now());
			return id;
		},

		/** The handle saved for a waiting tool call, if the owner filled in its form. */
		handleFor(requestId: string): string | null {
			const r = d().prepare("SELECT id FROM credentials WHERE request_id = ?").get(requestId) as Row | undefined;
			return r ? String(r.id) : null;
		},

		list(): CredentialInfo[] {
			return (d().prepare("SELECT * FROM credentials ORDER BY created_at DESC, rowid DESC").all() as Row[]).map(info);
		},

		/** The owner removes a credential. The handle stops working at once. */
		remove(id: string): boolean {
			return d().prepare("DELETE FROM credentials WHERE id = ?").run(id).changes > 0;
		},

		/** Registers the adapter that may use credentials of one service. */
		register(service: string, adapter: ServiceAdapter): void {
			adapters.set(service, adapter);
		},

		/**
		 * The broker. Uses the handle's values for its own service only, and returns the adapter's text with every
		 * secret masked (also in errors: a server may repeat the key in its error text).
		 */
		async use(handle: string, service: string, input: unknown): Promise<string> {
			if (!HANDLE_RE.test(handle)) throw new CredentialError("That is not a credential handle.");
			const r = d().prepare("SELECT * FROM credentials WHERE id = ?").get(handle) as Row | undefined;
			if (!r) throw new CredentialError("No credential has this handle. The owner may have removed it: ask again with request_credential.");
			if (String(r.service) !== service) throw new CredentialError(`This handle is for "${String(r.service)}", not "${service}".`);
			const adapter = adapters.get(service);
			if (!adapter) throw new CredentialError(`Rozi has no tool that uses "${service}" credentials yet.`);
			const values = await open(r);
			d().prepare("UPDATE credentials SET last_used_at = ? WHERE id = ?").run(now(), handle);
			try {
				return redact(await adapter(values, input));
			} catch (err) {
				throw new CredentialError(redact((err as Error)?.message ?? String(err)));
			}
		},

		/** At start: registers every saved secret for log masking. Values stay in main memory only. */
		async registerAll(): Promise<number> {
			let n = 0;
			for (const r of d().prepare("SELECT sealed FROM credentials").all() as Row[]) {
				try {
					await open(r);
					n++;
				} catch {
					// A value that cannot be opened is reported when it is used.
				}
			}
			return n;
		},
	};
}

export type CredentialStore = ReturnType<typeof createCredentialStore>;
