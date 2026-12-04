/**
 * Schema migrations. Append only: never edit a migration that has shipped.
 * `version` must count up from 1; it is stored in PRAGMA user_version.
 * Timestamps are ISO-8601 text. JSON columns hold text checked with json_valid.
 * Later tasks append their own tables (TASK-046 and onward).
 */
export type Migration = { version: number; name: string; sql: string };

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'init',
    sql: `
CREATE TABLE settings (
	key        TEXT PRIMARY KEY,
	value      TEXT NOT NULL CHECK (json_valid(value)),
	updated_at TEXT NOT NULL
);
`,
  },
  {
    version: 2,
    name: 'ai_providers',
    sql: `
CREATE TABLE providers (
	id            TEXT PRIMARY KEY,
	kind          TEXT NOT NULL,
	name          TEXT NOT NULL,
	base_url      TEXT,
	models        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(models)),
	secret        BLOB,
	enabled       INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
	default_model TEXT,
	is_default    INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
	test_ok       INTEGER CHECK (test_ok IS NULL OR test_ok IN (0, 1)),
	test_error    TEXT,
	tested_at     TEXT,
	created_at    TEXT NOT NULL,
	updated_at    TEXT NOT NULL
);

CREATE TABLE ai_usage (
	id                 TEXT PRIMARY KEY,
	provider_id        TEXT REFERENCES providers(id) ON DELETE SET NULL,
	provider_kind      TEXT NOT NULL,
	provider_name      TEXT NOT NULL,
	model              TEXT NOT NULL,
	slot               TEXT,
	purpose            TEXT NOT NULL,
	attempt            INTEGER NOT NULL DEFAULT 1,
	ok                 INTEGER NOT NULL CHECK (ok IN (0, 1)),
	error              TEXT,
	input_tokens       INTEGER NOT NULL DEFAULT 0,
	output_tokens      INTEGER NOT NULL DEFAULT 0,
	cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
	cache_write_tokens INTEGER NOT NULL DEFAULT 0,
	cost_usd           REAL,
	billing            TEXT NOT NULL CHECK (billing IN ('api', 'free', 'subscription', 'unknown')),
	duration_ms        INTEGER NOT NULL DEFAULT 0,
	created_at         TEXT NOT NULL,
	updated_at         TEXT NOT NULL
);
CREATE INDEX ai_usage_created ON ai_usage(created_at DESC);
`,
  },
  {
    version: 3,
    name: 'agent_runs',
    sql: `
CREATE TABLE agent_runs (
	id            TEXT PRIMARY KEY,
	agent         TEXT NOT NULL,
	slot          TEXT NOT NULL,
	runner        TEXT NOT NULL CHECK (runner IN ('api', 'subscription')),
	status        TEXT NOT NULL CHECK (status IN ('running', 'needs_approval', 'interrupted', 'finished')),
	stop_reason   TEXT,
	task          TEXT NOT NULL CHECK (json_valid(task)),
	messages      TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(messages)),
	state         TEXT NOT NULL CHECK (json_valid(state)),
	pending       TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(pending)),
	steps         INTEGER NOT NULL DEFAULT 0,
	used_tokens   INTEGER NOT NULL DEFAULT 0,
	text          TEXT,
	error         TEXT,
	retry_after   TEXT,
	worker_pid    INTEGER,
	workdir       TEXT,
	starts        INTEGER NOT NULL DEFAULT 0,
	checkpoint_at TEXT,
	created_at    TEXT NOT NULL,
	updated_at    TEXT NOT NULL
);
CREATE INDEX agent_runs_status ON agent_runs(status, updated_at DESC);
`,
  },
  {
    version: 4,
    name: 'ai_usage_run',
    sql: `
ALTER TABLE ai_usage ADD COLUMN run_id TEXT;
CREATE INDEX ai_usage_run ON ai_usage(run_id) WHERE run_id IS NOT NULL;
`,
  },
  {
    version: 5,
    name: 'work_items',
    sql: `
CREATE TABLE work_items (
	id           TEXT PRIMARY KEY,
	kind         TEXT NOT NULL,
	title        TEXT NOT NULL,
	payload      TEXT NOT NULL CHECK (json_valid(payload)),
	maker_run_id TEXT,
	status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'checking', 'done')),
	checks       TEXT NOT NULL CHECK (json_valid(checks) AND json_type(checks) = 'array' AND json_array_length(checks) > 0),
	claimed_at   TEXT,
	done_at      TEXT,
	created_at   TEXT NOT NULL,
	updated_at   TEXT NOT NULL
);
CREATE INDEX work_items_status ON work_items(status, updated_at DESC);

-- Code decides "done" (PLAN rule 8). These triggers hold even if app code has a bug.
CREATE TRIGGER work_items_not_done_at_start BEFORE INSERT ON work_items
WHEN NEW.status = 'done' OR EXISTS (SELECT 1 FROM json_each(NEW.checks) WHERE json_extract(json_each.value, '$.passed') IS NOT 0)
BEGIN
	SELECT RAISE(ABORT, 'Work starts with every check failing, and never as done.');
END;
CREATE TRIGGER work_items_done_needs_checks BEFORE UPDATE ON work_items
WHEN NEW.status = 'done' AND EXISTS (SELECT 1 FROM json_each(NEW.checks) WHERE json_extract(json_each.value, '$.passed') IS NOT 1)
BEGIN
	SELECT RAISE(ABORT, 'Work is done only when every check passes.');
END;
`,
  },
  {
    version: 6,
    name: 'orders',
    sql: `
-- Local Services orders (TASK-066). Customer data stays on this PC. Money is whole Pakistani rupees.
CREATE TABLE orders (
	id               TEXT PRIMARY KEY,
	customer_name    TEXT NOT NULL CHECK (length(trim(customer_name)) BETWEEN 1 AND 100),
	customer_contact TEXT CHECK (customer_contact IS NULL OR length(customer_contact) <= 60),
	service          TEXT NOT NULL,
	request          TEXT NOT NULL DEFAULT '' CHECK (length(request) <= 20000),
	price_pkr        INTEGER NOT NULL CHECK (price_pkr BETWEEN 1 AND 10000000),
	status           TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'delivered', 'cancelled')),
	delivered_at     TEXT,
	cancelled_at     TEXT,
	created_at       TEXT NOT NULL,
	updated_at       TEXT NOT NULL,
	CHECK ((status = 'delivered') = (delivered_at IS NOT NULL)),
	CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL))
);
CREATE INDEX orders_status ON orders(status, created_at DESC);

-- One row per payment the owner records by hand (Raast or wallet). The sum is what the customer paid.
CREATE TABLE order_payments (
	id         TEXT PRIMARY KEY,
	order_id   TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
	amount_pkr INTEGER NOT NULL CHECK (amount_pkr > 0),
	method     TEXT NOT NULL CHECK (method IN ('raast', 'wallet')),
	paid_at    TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX order_payments_order ON order_payments(order_id);
CREATE INDEX order_payments_paid ON order_payments(paid_at);

-- Money rules that hold even if app code has a bug.
CREATE TRIGGER order_payments_not_over_price BEFORE INSERT ON order_payments
WHEN (SELECT COALESCE(SUM(amount_pkr), 0) FROM order_payments WHERE order_id = NEW.order_id) + NEW.amount_pkr
	> (SELECT price_pkr FROM orders WHERE id = NEW.order_id)
BEGIN
	SELECT RAISE(ABORT, 'Payments cannot be more than the order price.');
END;
CREATE TRIGGER order_payments_not_cancelled BEFORE INSERT ON order_payments
WHEN (SELECT status FROM orders WHERE id = NEW.order_id) = 'cancelled'
BEGIN
	SELECT RAISE(ABORT, 'A cancelled order cannot get a payment.');
END;
CREATE TRIGGER orders_price_not_below_paid BEFORE UPDATE OF price_pkr ON orders
WHEN NEW.price_pkr < (SELECT COALESCE(SUM(amount_pkr), 0) FROM order_payments WHERE order_id = NEW.id)
BEGIN
	SELECT RAISE(ABORT, 'The price cannot be less than what the customer already paid.');
END;
CREATE TRIGGER orders_cancelled_stays BEFORE UPDATE OF status ON orders
WHEN OLD.status = 'cancelled' AND NEW.status = 'delivered'
BEGIN
	SELECT RAISE(ABORT, 'A cancelled order cannot be delivered.');
END;
`,
  },
  {
    version: 7,
    name: 'order_files',
    sql: `
-- Customer files (TASK-071): each order's files are in the customers/<order id> folder.
-- They are due for deletion 30 days after the order is delivered or cancelled. The owner sees the
-- list and deletes them with one click. keep_files = 1: never due.
ALTER TABLE orders ADD COLUMN keep_files INTEGER NOT NULL DEFAULT 0 CHECK (keep_files IN (0, 1));
ALTER TABLE orders ADD COLUMN files_deleted_at TEXT;
`,
  },
  {
    version: 8,
    name: 'order_checks',
    sql: `
-- Check before delivery (TASK-072): the owner ticks a short list per service (src/shared/orders/checklists.ts).
-- checks: JSON {item id: ticked at}. checked_at: set by app code when every item is ticked, cleared when
-- one is unticked or the order is edited. The trigger refuses delivery without it, even if app code has a bug.
ALTER TABLE orders ADD COLUMN checks TEXT NOT NULL DEFAULT '{}';
ALTER TABLE orders ADD COLUMN checked_at TEXT;
-- Orders delivered before this list existed count as checked.
UPDATE orders SET checked_at = delivered_at WHERE status = 'delivered';
CREATE TRIGGER orders_checked_before_delivery BEFORE UPDATE OF status ON orders
WHEN NEW.status = 'delivered' AND OLD.status = 'open' AND NEW.checked_at IS NULL
BEGIN
	SELECT RAISE(ABORT, 'Tick every check before delivery.');
END;
`,
  },
  {
    version: 9,
    name: 'sales_kits',
    sql: `
-- Sales Kit (TASK-074): one row per service. id is the service id (src/shared/ipc/orders.ts).
-- prices: JSON [{item, pricePkr}] from the owner. kit: JSON of the AI text, or NULL before it is made.
-- prices_at / made_at: a kit made before the last price change is stale.
CREATE TABLE sales_kits (
	id TEXT PRIMARY KEY,
	prices TEXT NOT NULL DEFAULT '[]',
	prices_at TEXT,
	kit TEXT,
	made_at TEXT,
	model TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
`,
  },
  {
    version: 10,
    name: 'service_work',
    sql: `
-- Service work (TASK-077 and later services): the work Rozi makes for one order, one row per order.
-- id is the order id. data: JSON, its shape depends on the service (CV: src/shared/ipc/cv.ts).
-- made_at / model: when and with which model the AI made the last draft.
CREATE TABLE service_work (
	id TEXT PRIMARY KEY REFERENCES orders(id),
	service TEXT NOT NULL,
	data TEXT NOT NULL CHECK (json_valid(data)),
	made_at TEXT,
	model TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
`,
  },
  {
    version: 11,
    name: 'service_trials',
    sql: `
-- Kill rule (TASK-076): one row per Local Service the owner offers. id is the service id
-- (src/shared/ipc/orders.ts). No row: not started. started_at: the trial clock starts here; Try again
-- sets it to now. chats: conversations with no sale that the owner counts by hand since the start.
CREATE TABLE service_trials (
	id         TEXT PRIMARY KEY,
	state      TEXT NOT NULL DEFAULT 'trying' CHECK (state IN ('trying', 'paused', 'retired')),
	started_at TEXT NOT NULL,
	chats      INTEGER NOT NULL DEFAULT 0 CHECK (chats BETWEEN 0 AND 10000),
	stopped_at TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	CHECK ((state = 'trying') = (stopped_at IS NULL))
);
`,
  },
  {
    version: 12,
    name: 'schedules',
    sql: `
-- Scheduler (TASK-092). One row per schedule: a job at a time of day on some days, in a time zone.
-- days: JSON array of weekdays, 0 = Sunday. next_run_at: the next slot (ISO, UTC); NULL while paused.
-- way: the earning way the slot is for (Phase 5); NULL for app jobs.
CREATE TABLE schedules (
	id            TEXT PRIMARY KEY,
	name          TEXT NOT NULL,
	job           TEXT NOT NULL,
	way           TEXT,
	time          TEXT NOT NULL CHECK (time GLOB '[0-2][0-9]:[0-5][0-9]'),
	days          TEXT NOT NULL CHECK (json_valid(days)),
	time_zone     TEXT NOT NULL,
	missed_policy TEXT NOT NULL CHECK (missed_policy IN ('ask', 'skip')),
	paused        INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
	next_run_at   TEXT,
	created_at    TEXT NOT NULL,
	updated_at    TEXT NOT NULL
);
-- One row per slot that came due. A slot only asks; it runs after the owner says yes.
-- The unique key blocks a second row for the same slot (duplicate slots).
CREATE TABLE schedule_slots (
	id          TEXT PRIMARY KEY,
	schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
	slot_at     TEXT NOT NULL,
	state       TEXT NOT NULL CHECK (state IN ('asking', 'running', 'done', 'failed', 'skipped', 'expired')),
	missed      INTEGER NOT NULL DEFAULT 0 CHECK (missed IN (0, 1)),
	reason      TEXT,
	result      TEXT,
	decided_at  TEXT,
	finished_at TEXT,
	created_at  TEXT NOT NULL,
	updated_at  TEXT NOT NULL,
	UNIQUE (schedule_id, slot_at)
);
CREATE INDEX schedule_slots_state ON schedule_slots (state);
`,
  },
  {
    version: 13,
    name: 'activity',
    sql: `
-- Activity Log (TASK-099). What each agent, the scheduler, the owner and Rozi did, one row per action.
-- Append only: the triggers refuse every change and every delete, even if app code has a bug.
-- actor: agent name, 'scheduler', 'owner' or 'rozi'. kind: run, tool, slot, answer, stop_all, recovery.
-- way and platform: the earning way and site the action was for; NULL when it was for none.
CREATE TABLE activity (
	id         TEXT PRIMARY KEY,
	at         TEXT NOT NULL,
	actor      TEXT NOT NULL,
	kind       TEXT NOT NULL,
	way        TEXT,
	platform   TEXT,
	run_id     TEXT,
	ref        TEXT,
	outcome    TEXT CHECK (outcome IS NULL OR outcome IN ('ok', 'failed', 'stopped', 'waiting')),
	summary    TEXT NOT NULL,
	detail     TEXT CHECK (detail IS NULL OR json_valid(detail)),
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX activity_at ON activity (at DESC);
CREATE INDEX activity_run ON activity (run_id) WHERE run_id IS NOT NULL;
CREATE TRIGGER activity_no_update BEFORE UPDATE ON activity
BEGIN
	SELECT RAISE(ABORT, 'The Activity Log is append only.');
END;
CREATE TRIGGER activity_no_delete BEFORE DELETE ON activity
BEGIN
	SELECT RAISE(ABORT, 'The Activity Log is append only.');
END;
`,
  },
  {
    version: 14,
    name: 'ways',
    sql: `
-- Earning ways catalog (TASK-105). One row per way; one row per way and country for the payout facts.
-- category: where PLAN section 3 lists it. ai_policy and bot_policy: what the site allows ('unknown' blocks it).
-- facts: payout days, minimum, price and cost for the quick earning gate (JSON). enabled: the owner's switch.
-- test_requested_at: the owner was asked to test the way with a real account (a Needs You card).
CREATE TABLE ways (
	id                TEXT PRIMARY KEY CHECK (id NOT GLOB '*[^a-z0-9-]*' AND length(id) BETWEEN 2 AND 60),
	name              TEXT NOT NULL,
	category          TEXT NOT NULL CHECK (category IN ('local', 'ranked', 'test_only', 'payoneer', 'hidden', 'blocked', 'human_only', 'ai_marketplace', 'crypto', 'long_term', 'off', 'slow', 'failed', 'unchecked', 'training')),
	summary           TEXT NOT NULL,
	agent_does        TEXT,
	owner_does        TEXT,
	ai_policy         TEXT NOT NULL CHECK (ai_policy IN ('allowed', 'disclose', 'banned', 'unknown')),
	bot_policy        TEXT NOT NULL CHECK (bot_policy IN ('api', 'paste', 'browser', 'banned', 'none', 'unknown')),
	api               TEXT,
	cost              TEXT,
	human_steps       TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(human_steps) AND json_type(human_steps) = 'array'),
	facts             TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(facts) AND json_type(facts) = 'object'),
	needs_ai_images   INTEGER NOT NULL DEFAULT 0 CHECK (needs_ai_images IN (0, 1)),
	hidden            INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
	enabled           INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
	source            TEXT NOT NULL CHECK (source IN ('seed', 'finder', 'owner')),
	test_requested_at TEXT,
	created_at        TEXT NOT NULL,
	updated_at        TEXT NOT NULL
);
CREATE TABLE way_countries (
	way_id        TEXT NOT NULL REFERENCES ways(id) ON DELETE CASCADE,
	country       TEXT NOT NULL CHECK (length(country) = 2),
	status        TEXT NOT NULL CHECK (status IN ('verified', 'reported', 'test-needed', 'blocked')),
	methods       TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(methods) AND json_type(methods) = 'array'),
	evidence_url  TEXT CHECK (evidence_url IS NULL OR evidence_url GLOB 'https://*'),
	evidence_note TEXT,
	checked_on    TEXT,
	reason        TEXT NOT NULL CHECK (length(trim(reason)) > 0),
	created_at    TEXT NOT NULL,
	updated_at    TEXT NOT NULL,
	PRIMARY KEY (way_id, country),
	-- "verified" needs a link to the official payout page. Without one, the best status is "reported".
	CHECK (status <> 'verified' OR evidence_url IS NOT NULL)
);
-- Only a verified or reported way can be on (PLAN "Country gate"), and a hidden way never. These hold even if app code has a bug.
CREATE TRIGGER ways_enable_needs_route BEFORE UPDATE OF enabled, hidden ON ways
WHEN NEW.enabled = 1 AND (NEW.hidden = 1 OR NOT EXISTS (SELECT 1 FROM way_countries c WHERE c.way_id = NEW.id AND c.status IN ('verified', 'reported')))
BEGIN
	SELECT RAISE(ABORT, 'Only a verified or reported way that is not hidden can be turned on.');
END;
CREATE TRIGGER ways_insert_off BEFORE INSERT ON ways
WHEN NEW.enabled = 1
BEGIN
	SELECT RAISE(ABORT, 'A new way starts off.');
END;
-- A way whose last verified or reported country row is changed or deleted turns off. App code also checks the owner's country.
CREATE TRIGGER way_countries_update_off AFTER UPDATE OF status ON way_countries
BEGIN
	UPDATE ways SET enabled = 0, updated_at = NEW.updated_at
	WHERE id = NEW.way_id AND enabled = 1 AND NOT EXISTS (SELECT 1 FROM way_countries c WHERE c.way_id = NEW.way_id AND c.status IN ('verified', 'reported'));
END;
CREATE TRIGGER way_countries_delete_off AFTER DELETE ON way_countries
BEGIN
	UPDATE ways SET enabled = 0
	WHERE id = OLD.way_id AND enabled = 1 AND NOT EXISTS (SELECT 1 FROM way_countries c WHERE c.way_id = OLD.way_id AND c.status IN ('verified', 'reported'));
END;
`,
  },
  {
    version: 15,
    name: 'ways_owner',
    sql: `
-- Epic 5B (TASK-111 to 113). state: the owner pauses a way (it stays on, nothing runs) or retires it (off for good,
-- kept so the seed does not add it again). readiness: the owner's ticks on the way's steps, {"step text": "date"}.
-- rechecked_at: the last monthly rule check. recheck_asked_at: the owner was asked for this month's check.
ALTER TABLE ways ADD COLUMN state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'paused', 'retired'));
ALTER TABLE ways ADD COLUMN state_reason TEXT;
ALTER TABLE ways ADD COLUMN enabled_at TEXT;
ALTER TABLE ways ADD COLUMN readiness TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(readiness) AND json_type(readiness) = 'object');
ALTER TABLE ways ADD COLUMN rechecked_at TEXT;
ALTER TABLE ways ADD COLUMN recheck_asked_at TEXT;
CREATE TRIGGER ways_retired_off BEFORE UPDATE OF enabled, state ON ways
WHEN NEW.enabled = 1 AND NEW.state = 'retired'
BEGIN
	SELECT RAISE(ABORT, 'A retired way cannot be on.');
END;
-- One row per monthly rule check (TASK-113). pasted: the site text the owner pasted. found and before: the rules
-- read from it and the stored rules then (JSON). changes: what differs (JSON array). Append only.
CREATE TABLE way_rechecks (
	id            TEXT PRIMARY KEY,
	way_id        TEXT NOT NULL REFERENCES ways(id) ON DELETE CASCADE,
	pasted        TEXT NOT NULL CHECK (length(pasted) BETWEEN 1 AND 40000),
	found         TEXT NOT NULL CHECK (json_valid(found)),
	before        TEXT NOT NULL CHECK (json_valid(before)),
	changes       TEXT NOT NULL CHECK (json_valid(changes) AND json_type(changes) = 'array'),
	outcome       TEXT NOT NULL CHECK (outcome IN ('same', 'changed')),
	checked_by    TEXT NOT NULL,
	created_at    TEXT NOT NULL
);
CREATE INDEX way_rechecks_way ON way_rechecks(way_id, created_at DESC);
CREATE TRIGGER way_rechecks_no_update BEFORE UPDATE ON way_rechecks
BEGIN
	SELECT RAISE(ABORT, 'way_rechecks is append only.');
END;
`,
  },
  {
    version: 16,
    name: 'credentials',
    sql: `
-- Credentials (TASK-114). One row per form the owner filled in. sealed: the values as one JSON object, sealed with
-- safeStorage (Windows DPAPI); no plain value is ever stored. fields: the form's fields without values.
-- service: the one service the handle (id) may be used for. request_id: the agent's waiting tool call.
CREATE TABLE credentials (
	id            TEXT PRIMARY KEY CHECK (id GLOB 'cred_*'),
	service       TEXT NOT NULL CHECK (length(service) BETWEEN 2 AND 40),
	why           TEXT NOT NULL CHECK (length(why) BETWEEN 1 AND 500),
	fields        TEXT NOT NULL CHECK (json_valid(fields) AND json_type(fields) = 'array'),
	sealed        BLOB NOT NULL CHECK (length(sealed) > 0),
	asked_by      TEXT NOT NULL,
	run_id        TEXT,
	request_id    TEXT UNIQUE,
	created_at    TEXT NOT NULL,
	last_used_at  TEXT
);
`,
  },
  {
    version: 17,
    name: 'browser_sites',
    sql: `
-- Websites in the owner's Chrome or Edge (TASK-117, TASK-118). One row per site profile. channel: the browser
-- that made the profile (it opens only with that one). state: signed in or out at the last check (the page is
-- read; cookie values are never stored or read). The profile folder itself is outside the database and backups.
CREATE TABLE browser_sites (
	id            TEXT PRIMARY KEY CHECK (id GLOB '[a-z0-9]*' AND length(id) BETWEEN 2 AND 40),
	channel       TEXT CHECK (channel IN ('chrome', 'msedge')),
	state         TEXT NOT NULL DEFAULT 'unknown' CHECK (state IN ('unknown', 'signed-in', 'signed-out')),
	checked_at    TEXT,
	signed_in_at  TEXT,
	updated_at    TEXT NOT NULL
);
`,
  },
  {
    version: 18,
    name: 'way_policy_checks',
    sql: `
-- Policy Checker and Market Finder (TASK-128, TASK-129). website: the site's home address as an agent found it
-- (never trusted to mark a way verified). way_policy_checks: one row per agent check or find, append only. evidence:
-- each quote the agent gave, with code's verdict (the quote is in a page the same run read, or it was dropped).
ALTER TABLE ways ADD COLUMN website TEXT CHECK (website IS NULL OR website GLOB 'http*://*');
CREATE TABLE way_policy_checks (
	id          TEXT PRIMARY KEY,
	way_id      TEXT NOT NULL REFERENCES ways(id) ON DELETE CASCADE,
	kind        TEXT NOT NULL CHECK (kind IN ('check', 'found')),
	country     TEXT CHECK (country IS NULL OR length(country) = 2),
	run_id      TEXT,
	found       TEXT NOT NULL CHECK (json_valid(found)),
	evidence    TEXT NOT NULL CHECK (json_valid(evidence) AND json_type(evidence) = 'array'),
	changes     TEXT NOT NULL CHECK (json_valid(changes) AND json_type(changes) = 'array'),
	outcome     TEXT NOT NULL CHECK (outcome IN ('same', 'changed', 'blocked', 'test-needed', 'found')),
	summary     TEXT NOT NULL CHECK (length(summary) BETWEEN 1 AND 2000),
	checked_by  TEXT NOT NULL,
	created_at  TEXT NOT NULL
);
CREATE INDEX way_policy_checks_way ON way_policy_checks(way_id, created_at DESC);
CREATE TRIGGER way_policy_checks_no_update BEFORE UPDATE ON way_policy_checks
BEGIN
	SELECT RAISE(ABORT, 'way_policy_checks is append only.');
END;
`,
  },
  {
    version: 19,
    name: 'evidence_store',
    sql: `
-- Evidence store (TASK-133, TASK-131, TASK-132). evidence_sources: one row per source text as an agent or the owner
-- saw it (a search hit, a page, a paste), with its address, time, salted author hash and the snapshot. Code checks
-- each quote against the snapshot before it is stored in evidence. demand_items: what people want, with cited quotes.
CREATE TABLE evidence_sources (
	id            TEXT PRIMARY KEY,
	kind          TEXT NOT NULL CHECK (kind IN ('hn', 'github', 'arxiv', 'jobs', 'web', 'owner_paste')),
	url           TEXT CHECK (url IS NULL OR url GLOB 'http*://*'),
	title         TEXT,
	author_hash   TEXT,
	published_at  TEXT,
	captured_at   TEXT NOT NULL,
	snapshot      TEXT NOT NULL CHECK (length(snapshot) BETWEEN 1 AND 60000),
	snapshot_sha  TEXT NOT NULL,
	paste_from    TEXT CHECK (paste_from IS NULL OR paste_from IN ('reddit', 'indiehackers', 'facebook', 'whatsapp', 'other')),
	warnings      TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(warnings) AND json_type(warnings) = 'array'),
	run_id        TEXT,
	CHECK ((kind = 'owner_paste') = (paste_from IS NOT NULL)),
	UNIQUE (kind, snapshot_sha)
);
CREATE INDEX evidence_sources_paste ON evidence_sources(kind, captured_at DESC);
CREATE TABLE demand_items (
	id          TEXT PRIMARY KEY,
	title       TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
	need        TEXT NOT NULL CHECK (length(need) BETWEEN 1 AND 1000),
	who         TEXT NOT NULL CHECK (length(who) BETWEEN 1 AND 300),
	pay_hint    TEXT NOT NULL CHECK (pay_hint IN ('none', 'maybe', 'yes')),
	run_id      TEXT,
	created_by  TEXT NOT NULL,
	created_at  TEXT NOT NULL
);
CREATE TABLE evidence (
	id          TEXT PRIMARY KEY,
	source_id   TEXT NOT NULL REFERENCES evidence_sources(id) ON DELETE CASCADE,
	item_id     TEXT REFERENCES demand_items(id) ON DELETE CASCADE,
	quote       TEXT NOT NULL CHECK (length(quote) BETWEEN 20 AND 600),
	created_at  TEXT NOT NULL,
	UNIQUE (item_id, source_id, quote)
);
CREATE INDEX evidence_item ON evidence(item_id);
CREATE TRIGGER evidence_sources_no_update BEFORE UPDATE OF kind, url, author_hash, published_at, captured_at, snapshot, snapshot_sha ON evidence_sources
BEGIN
	SELECT RAISE(ABORT, 'evidence sources do not change.');
END;
CREATE TRIGGER evidence_no_update BEFORE UPDATE ON evidence
BEGIN
	SELECT RAISE(ABORT, 'evidence is append only.');
END;
`,
  },
  {
    version: 20,
    name: 'ideas_plans_jobs',
    sql: `
-- Idea Judge, Ideas page, Planner and Job Leads (TASK-134 to 137). An idea's status changes only by the owner.
-- A plan needs an approved idea; a plan edit clears its approval; a build row needs the idea and that same plan
-- version approved (nothing builds without two approvals; the Builder itself is Phase 8).
CREATE TABLE ideas (
	id               TEXT PRIMARY KEY,
	title            TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
	summary          TEXT NOT NULL,
	origin           TEXT NOT NULL CHECK (origin IN ('demand', 'owner')),
	demand_item_id   TEXT REFERENCES demand_items(id) ON DELETE SET NULL,
	way_id           TEXT REFERENCES ways(id) ON DELETE SET NULL,
	-- The Judge's way pick counts (its payout facts feed the gate) only after the owner confirms it.
	way_confirmed    INTEGER NOT NULL DEFAULT 0 CHECK (way_confirmed IN (0, 1)),
	agent_can        TEXT NOT NULL,
	owner_does       TEXT NOT NULL,
	judge            TEXT NOT NULL CHECK (json_valid(judge)),
	result           TEXT NOT NULL CHECK (json_valid(result)),
	score            INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
	passed           INTEGER NOT NULL CHECK (passed IN (0, 1)),
	status           TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'approved', 'denied')),
	decided_at       TEXT,
	decided_note     TEXT,
	approved_failing INTEGER NOT NULL DEFAULT 0 CHECK (approved_failing IN (0, 1)),
	judged_by        TEXT NOT NULL,
	created_at       TEXT NOT NULL,
	updated_at       TEXT NOT NULL
);
CREATE TABLE idea_evidence (
	idea_id      TEXT NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
	evidence_id  TEXT NOT NULL REFERENCES evidence(id),
	PRIMARY KEY (idea_id, evidence_id)
);
CREATE TABLE plans (
	id             TEXT PRIMARY KEY,
	idea_id        TEXT NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
	version        INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
	body           TEXT NOT NULL CHECK (json_valid(body)),
	path           TEXT NOT NULL CHECK (path IN ('builder', 'brief')),
	proposed_path  TEXT NOT NULL CHECK (proposed_path IN ('builder', 'brief')),
	status         TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'denied')),
	decided_at     TEXT,
	planned_by     TEXT NOT NULL,
	created_at     TEXT NOT NULL,
	updated_at     TEXT NOT NULL
);
CREATE TRIGGER plans_need_approved_idea BEFORE INSERT ON plans
WHEN (SELECT status FROM ideas WHERE id = NEW.idea_id) IS NOT 'approved'
BEGIN
	SELECT RAISE(ABORT, 'A plan needs an idea the owner approved.');
END;
CREATE TRIGGER plans_insert_draft BEFORE INSERT ON plans WHEN NEW.status <> 'draft'
BEGIN
	SELECT RAISE(ABORT, 'A new plan starts as a draft.');
END;
CREATE TRIGGER plans_approve_needs_idea BEFORE UPDATE OF status ON plans
WHEN NEW.status = 'approved' AND (SELECT status FROM ideas WHERE id = NEW.idea_id) IS NOT 'approved'
BEGIN
	SELECT RAISE(ABORT, 'The idea is not approved, so its plan cannot be.');
END;
CREATE TRIGGER plans_edit_clears BEFORE UPDATE OF body, path ON plans
WHEN NEW.status = 'approved' OR NEW.version = OLD.version
BEGIN
	SELECT RAISE(ABORT, 'A plan edit makes a new version and needs a new approval.');
END;
CREATE TABLE builds (
	id            TEXT PRIMARY KEY,
	idea_id       TEXT NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
	plan_id       TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
	plan_version  INTEGER NOT NULL,
	path          TEXT NOT NULL CHECK (path IN ('builder', 'brief')),
	state         TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'cancelled')),
	requested_at  TEXT NOT NULL
);
CREATE TRIGGER builds_need_two_approvals BEFORE INSERT ON builds
WHEN (SELECT status FROM ideas WHERE id = NEW.idea_id) IS NOT 'approved'
	OR NOT EXISTS (SELECT 1 FROM plans p WHERE p.id = NEW.plan_id AND p.idea_id = NEW.idea_id AND p.status = 'approved' AND p.version = NEW.plan_version AND p.path = NEW.path)
BEGIN
	SELECT RAISE(ABORT, 'Nothing builds without two approvals: the idea and this plan version.');
END;
CREATE TABLE job_leads (
	id          TEXT PRIMARY KEY,
	site        TEXT NOT NULL CHECK (site IN ('upwork', 'freelancer')),
	url         TEXT CHECK (url IS NULL OR url GLOB 'https://*'),
	text        TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 30000),
	facts       TEXT NOT NULL CHECK (json_valid(facts)),
	gate        TEXT NOT NULL CHECK (json_valid(gate)),
	passed      INTEGER NOT NULL CHECK (passed IN (0, 1)),
	warnings    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(warnings)),
	refusal     TEXT,
	status      TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'dismissed')),
	read_by     TEXT NOT NULL,
	created_at  TEXT NOT NULL
);
CREATE INDEX job_leads_new ON job_leads(status, created_at DESC);
`,
  },
  {
    version: 21,
    name: 'proposals',
    sql: `
-- Proposal drafts (TASK-139). Rozi never sends one: the owner copies the text and marks it sent by hand.
CREATE TABLE proposals (
	id          TEXT PRIMARY KEY,
	lead_id     TEXT NOT NULL REFERENCES job_leads(id) ON DELETE CASCADE,
	text        TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 3000),
	claims      TEXT NOT NULL CHECK (json_valid(claims)),
	gaps        TEXT NOT NULL CHECK (json_valid(gaps)),
	status      TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent')),
	drafted_by  TEXT NOT NULL,
	created_at  TEXT NOT NULL,
	sent_at     TEXT
);
CREATE INDEX proposals_lead ON proposals(lead_id, created_at DESC);
`,
  },
  {
    version: 22,
    name: 'listings',
    sql: `
-- Store listings (TASK-141, 142, 143). The Creator writes the text for an approved plan; the Publisher makes a Gumroad
-- DRAFT through the API; going live needs the owner's yes on an approval (approved_at), set only while it is a draft there.
CREATE TABLE listings (
	id               TEXT PRIMARY KEY,
	idea_id          TEXT NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
	plan_id          TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
	plan_version     INTEGER NOT NULL,
	store            TEXT NOT NULL DEFAULT 'gumroad' CHECK (store IN ('gumroad')),
	body             TEXT NOT NULL CHECK (json_valid(body)),
	price_cents      INTEGER NOT NULL CHECK (price_cents >= 0),
	status           TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pushed', 'live')),
	file_name        TEXT,
	-- The owner picked this file in a Windows file dialog; its hash is checked again before upload.
	file_path        TEXT,
	file_size        INTEGER,
	file_sha256      TEXT,
	store_id         TEXT,
	store_url        TEXT,
	pushed_snapshot  TEXT CHECK (pushed_snapshot IS NULL OR json_valid(pushed_snapshot)),
	pushed_at        TEXT,
	approved_at      TEXT,
	live_at          TEXT,
	-- The owner said no to going live; the store draft stays. "Ask again" clears it.
	declined_at      TEXT,
	last_error       TEXT,
	created_by       TEXT NOT NULL,
	created_at       TEXT NOT NULL,
	updated_at       TEXT NOT NULL
);
CREATE INDEX listings_idea ON listings(idea_id, created_at DESC);
CREATE TRIGGER listings_need_approved_plan BEFORE INSERT ON listings
WHEN (SELECT status FROM plans WHERE id = NEW.plan_id) IS NOT 'approved'
BEGIN
	SELECT RAISE(ABORT, 'A listing needs a plan the owner approved.');
END;
CREATE TRIGGER listings_insert_draft BEFORE INSERT ON listings
WHEN NEW.status <> 'draft' OR NEW.approved_at IS NOT NULL OR NEW.store_id IS NOT NULL
BEGIN
	SELECT RAISE(ABORT, 'A new listing starts as a draft.');
END;
CREATE TRIGGER listings_body_locked BEFORE UPDATE OF body, price_cents ON listings
WHEN OLD.status <> 'draft'
BEGIN
	SELECT RAISE(ABORT, 'The listing is already on the store. Make a new listing to change it.');
END;
CREATE TRIGGER listings_approve_only_pushed BEFORE UPDATE OF approved_at ON listings
WHEN NEW.approved_at IS NOT NULL AND OLD.status <> 'pushed'
BEGIN
	SELECT RAISE(ABORT, 'Only a store draft can be approved to go live.');
END;
CREATE TRIGGER listings_live_needs_approval BEFORE UPDATE OF status ON listings
WHEN NEW.status = 'live' AND (NEW.approved_at IS NULL OR OLD.status <> 'pushed')
BEGIN
	SELECT RAISE(ABORT, 'Going live needs the owner''s approval.');
END;
`,
  },
  {
    version: 23,
    name: 'lemon_squeezy_closing',
    sql: `
-- TASK-011 (2026-12-03, owner choice: drop the Lemon Squeezy flow). Lemon Squeezy takes no new sign-ups and stops
-- processing sales on March 31, 2027; Stripe Managed Payments does not cover Pakistan. The way turns off (trigger
-- way_countries_update_off) and stays blocked for Pakistan.
UPDATE way_countries
SET status = 'blocked', reason = 'Closed: Lemon Squeezy takes no new sign-ups and stops processing sales on March 31, 2027; its move to Stripe Managed Payments does not cover Pakistan (checked 2026-12-03, TASK-011).', checked_on = '2026-12-03', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE way_id = 'lemon-squeezy' AND country = 'PK';
UPDATE ways SET summary = 'Closing: no new sign-ups, sales stop on March 31, 2027.', enabled = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 'lemon-squeezy';
`,
  },
  {
    version: 24,
    name: 'free_items',
    sql: `
-- Free items to share (TASK-148). One listing's free picture and share texts. Rozi has no send code: a Needs You
-- item asks the owner to read it and share it by hand (Status once, people who want it, groups that allow it).
CREATE TABLE free_items (
	id           TEXT PRIMARY KEY,
	listing_id   TEXT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
	body         TEXT NOT NULL CHECK (json_valid(body)),
	product_line TEXT NOT NULL,
	link         TEXT CHECK (link IS NULL OR link GLOB 'https://*'),
	image_name   TEXT NOT NULL CHECK (image_name GLOB 'free-*.png'),
	status       TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'shared', 'cannot', 'cancelled')),
	note         TEXT,
	created_by   TEXT NOT NULL,
	created_at   TEXT NOT NULL,
	answered_at  TEXT
);
CREATE INDEX free_items_listing ON free_items(listing_id, created_at DESC);
`,
  },
  {
    version: 25,
    name: 'build_outputs',
    sql: `
-- What the Builder made for a build request (Epic 8D): files (a small template) or a build brief. The files live in
-- projects/<slug>/ in Rozi's own workspace; this row holds their list and sha256. Rozi never runs any of them.
-- A brief exports only after the owner approves these exact files: approved_hash must equal files_hash.
CREATE TABLE build_outputs (
	id            TEXT PRIMARY KEY,
	build_id      TEXT NOT NULL REFERENCES builds(id) ON DELETE CASCADE,
	kind          TEXT NOT NULL CHECK (kind IN ('files', 'brief')),
	slug          TEXT NOT NULL CHECK (length(slug) BETWEEN 3 AND 60 AND slug NOT GLOB '*[^a-z0-9-]*'),
	body          TEXT NOT NULL CHECK (json_valid(body)),
	files         TEXT NOT NULL CHECK (json_valid(files)),
	files_hash    TEXT NOT NULL,
	status        TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'exported', 'replaced')),
	approved_hash TEXT,
	approved_at   TEXT,
	exported_at   TEXT,
	zip_name      TEXT CHECK (zip_name IS NULL OR zip_name GLOB '*.zip'),
	created_by    TEXT NOT NULL,
	created_at    TEXT NOT NULL
);
CREATE INDEX build_outputs_build ON build_outputs(build_id, created_at DESC);
CREATE TRIGGER build_outputs_start_draft BEFORE INSERT ON build_outputs
WHEN NEW.status <> 'draft' OR NEW.approved_hash IS NOT NULL
BEGIN
	SELECT RAISE(ABORT, 'A new build output starts as a draft.');
END;
CREATE TRIGGER build_outputs_approve_exact BEFORE UPDATE OF status ON build_outputs
WHEN NEW.status = 'approved' AND (NEW.approved_hash IS NULL OR NEW.approved_hash <> NEW.files_hash OR NEW.approved_at IS NULL)
BEGIN
	SELECT RAISE(ABORT, 'An approval names the exact files it approves.');
END;
CREATE TRIGGER build_outputs_export_needs_approval BEFORE UPDATE OF status ON build_outputs
WHEN NEW.status = 'exported' AND (OLD.status <> 'approved' OR NEW.kind <> 'brief' OR NEW.approved_hash IS NULL OR NEW.approved_hash <> NEW.files_hash)
BEGIN
	SELECT RAISE(ABORT, 'A brief exports only after the owner approves these exact files.');
END;
CREATE TRIGGER build_outputs_hash_locked BEFORE UPDATE OF files_hash, files, body, kind, build_id ON build_outputs
WHEN OLD.status IN ('approved', 'exported')
BEGIN
	SELECT RAISE(ABORT, 'Approved build output does not change. Make a new one.');
END;
`,
  },
  {
    version: 26,
    name: 'earnings',
    sql: `
-- Earnings records (TASK-149). Real money from platform data only, each row with its source. Gumroad sales come from
-- its API (plain code, status recorded). Rows from a pasted platform page wait as 'proposed' until the owner
-- confirms each one. Amounts are minor units in the platform's currency, never converted, and never change after
-- insert; a refund or chargeback changes only its flags. Order payments stay in order_payments (no copy here).
CREATE TABLE earnings (
	id           TEXT PRIMARY KEY,
	source_kind  TEXT NOT NULL CHECK (source_kind IN ('gumroad_api', 'paste')),
	source_ref   TEXT NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 200),
	source_url   TEXT NOT NULL CHECK (source_url GLOB 'https://*' AND lower(source_url) NOT GLOB '*token*' AND lower(source_url) NOT GLOB '*key=*'),
	platform     TEXT NOT NULL,
	way_id       TEXT,
	listing_id   TEXT REFERENCES listings(id) ON DELETE SET NULL,
	kind         TEXT NOT NULL CHECK (kind IN ('sale', 'payment', 'payout', 'fee', 'refund')),
	amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
	currency     TEXT NOT NULL CHECK (currency IN ('USD', 'PKR', 'EUR', 'GBP')),
	fee_minor    INTEGER CHECK (fee_minor IS NULL OR fee_minor >= 0),
	occurred_on  TEXT CHECK (occurred_on IS NULL OR occurred_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'),
	label        TEXT,
	evidence     TEXT NOT NULL CHECK (length(evidence) > 0),
	refunded     INTEGER NOT NULL DEFAULT 0 CHECK (refunded IN (0, 1)),
	chargedback  INTEGER NOT NULL DEFAULT 0 CHECK (chargedback IN (0, 1)),
	status       TEXT NOT NULL CHECK (status IN ('proposed', 'recorded', 'rejected')),
	read_by      TEXT NOT NULL,
	created_at   TEXT NOT NULL,
	decided_at   TEXT,
	UNIQUE (source_kind, source_ref)
);
CREATE INDEX earnings_status ON earnings(status, occurred_on DESC);
CREATE TRIGGER earnings_insert_rules BEFORE INSERT ON earnings
WHEN (NEW.source_kind = 'gumroad_api' AND NEW.status <> 'recorded') OR (NEW.source_kind = 'paste' AND NEW.status <> 'proposed')
BEGIN
	SELECT RAISE(ABORT, 'API rows are recorded at once; pasted rows wait for the owner.');
END;
CREATE TRIGGER earnings_amount_locked BEFORE UPDATE OF source_kind, source_ref, source_url, platform, kind, amount_minor, currency, fee_minor, occurred_on, evidence ON earnings
BEGIN
	SELECT RAISE(ABORT, 'An earnings record does not change. A refund changes only its flag.');
END;
CREATE TRIGGER earnings_decide_once BEFORE UPDATE OF status ON earnings
WHEN OLD.status <> 'proposed' OR NEW.status NOT IN ('recorded', 'rejected')
BEGIN
	SELECT RAISE(ABORT, 'Only a proposed row is confirmed or rejected, once.');
END;
`,
  },
  {
    version: 27,
    name: 'sell_apps',
    sql: `
-- Sell My App intake (TASK-171..174). The folder comes only from the owner's pick in the folder dialog and never
-- changes. Detection is code; the report is the App Inspector's, checked by code. Rozi never writes to the folder.
CREATE TABLE sell_apps (
	id            TEXT PRIMARY KEY,
	request       TEXT NOT NULL,
	guessed_path  TEXT,
	folder        TEXT NOT NULL CHECK (length(folder) BETWEEN 3 AND 400),
	listing       TEXT NOT NULL,
	framework     TEXT,
	kind          TEXT CHECK (kind IS NULL OR kind IN ('desktop', 'mobile', 'web')),
	detection     TEXT NOT NULL,
	type_by       TEXT CHECK (type_by IS NULL OR type_by IN ('code', 'owner')),
	report        TEXT,
	inspected_by  TEXT,
	inspected_at  TEXT,
	created_at    TEXT NOT NULL,
	updated_at    TEXT NOT NULL
);
CREATE TRIGGER sell_apps_folder_locked BEFORE UPDATE OF folder, request, guessed_path ON sell_apps
BEGIN
	SELECT RAISE(ABORT, 'The app folder does not change. Pick the folder again for a new check.');
END;
`,
  },
  {
    version: 28,
    name: 'sell_checklist',
    sql: `
-- Readiness checklist (TASK-175..179). Statuses are not stored as truth: Re-check computes them again from the folder,
-- these answers and these inputs. Only the owner answers (set_by is always 'owner'); build and test results are read by
-- code from what the owner picked or pasted. The AI writes none of these tables.
CREATE TABLE sell_answers (
	app_id        TEXT NOT NULL REFERENCES sell_apps(id) ON DELETE CASCADE,
	part_id       TEXT NOT NULL CHECK (length(part_id) BETWEEN 1 AND 60),
	value         TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 60),
	evidence_hash TEXT NOT NULL,
	set_by        TEXT NOT NULL CHECK (set_by = 'owner'),
	answered_at   TEXT NOT NULL,
	PRIMARY KEY (app_id, part_id)
);
CREATE TABLE sell_inputs (
	app_id   TEXT NOT NULL REFERENCES sell_apps(id) ON DELETE CASCADE,
	kind     TEXT NOT NULL CHECK (kind IN ('build', 'tests', 'demand')),
	payload  TEXT NOT NULL,
	set_by   TEXT NOT NULL CHECK (set_by IN ('owner', 'code')),
	at       TEXT NOT NULL,
	PRIMARY KEY (app_id, kind)
);
CREATE TABLE sell_checks (
	app_id     TEXT PRIMARY KEY REFERENCES sell_apps(id) ON DELETE CASCADE,
	verdict    TEXT NOT NULL CHECK (verdict IN ('ready', 'almost', 'not-ready')),
	result     TEXT NOT NULL,
	checked_by TEXT NOT NULL CHECK (checked_by = 'code'),
	checked_at TEXT NOT NULL
);
`,
  },
  {
    version: 29,
    name: 'sell_outputs',
    sql: `
-- Fix kit (TASK-178) and fix brief (TASK-187) for Sell My App. Code writes them to projects/<slug>/sale-kit or
-- fix-brief, never in the app folder. files: [{path, sha256}] as Rozi wrote them, so a file the owner changed is kept.
-- A fix brief is exported only after the owner approves the exact files (same rule as build_outputs).
CREATE TABLE sell_outputs (
	id            TEXT PRIMARY KEY,
	app_id        TEXT NOT NULL REFERENCES sell_apps(id) ON DELETE CASCADE,
	kind          TEXT NOT NULL CHECK (kind IN ('kit', 'brief')),
	dir           TEXT NOT NULL,
	body          TEXT NOT NULL CHECK (json_valid(body)),
	files         TEXT NOT NULL CHECK (json_valid(files) AND json_type(files) = 'array'),
	files_hash    TEXT NOT NULL,
	status        TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'exported', 'replaced')),
	approved_hash TEXT,
	approved_at   TEXT,
	exported_at   TEXT,
	zip_name      TEXT CHECK (zip_name IS NULL OR zip_name GLOB '*.zip'),
	created_by    TEXT NOT NULL CHECK (created_by = 'code'),
	created_at    TEXT NOT NULL
);
CREATE INDEX sell_outputs_app ON sell_outputs(app_id, kind, created_at DESC);
CREATE TRIGGER sell_outputs_start_draft BEFORE INSERT ON sell_outputs
WHEN NEW.status <> 'draft' OR NEW.approved_hash IS NOT NULL
BEGIN
	SELECT RAISE(ABORT, 'A new sell output starts as a draft.');
END;
CREATE TRIGGER sell_outputs_approve_exact BEFORE UPDATE OF status ON sell_outputs
WHEN NEW.status = 'approved' AND (NEW.kind <> 'brief' OR OLD.status <> 'draft' OR NEW.approved_hash IS NULL OR NEW.approved_hash <> OLD.files_hash)
BEGIN
	SELECT RAISE(ABORT, 'Only a draft fix brief is approved, and only for its exact files.');
END;
CREATE TRIGGER sell_outputs_export_approved BEFORE UPDATE OF status ON sell_outputs
WHEN NEW.status = 'exported' AND OLD.status <> 'approved'
BEGIN
	SELECT RAISE(ABORT, 'A fix brief is exported only after approval.');
END;
CREATE TRIGGER sell_outputs_files_fixed BEFORE UPDATE OF files, files_hash, dir, kind, app_id ON sell_outputs
BEGIN
	SELECT RAISE(ABORT, 'A sell output does not change. Make a new one.');
END;
`,
  },
  {
    version: 30,
    name: 'sell_marketing',
    sql: `
-- Marketing kit (TASK-180). body: the Creator's JSON after code checked every claim; the store draft (TASK-181) reads
-- this body, not the files. Made only for a Ready app; the owner approves the exact files.
CREATE TABLE sell_marketing (
	id            TEXT PRIMARY KEY,
	app_id        TEXT NOT NULL REFERENCES sell_apps(id) ON DELETE CASCADE,
	dir           TEXT NOT NULL,
	body          TEXT NOT NULL CHECK (json_valid(body)),
	files         TEXT NOT NULL CHECK (json_valid(files) AND json_type(files) = 'array'),
	files_hash    TEXT NOT NULL,
	status        TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'replaced')),
	approved_hash TEXT,
	approved_at   TEXT,
	written_by    TEXT NOT NULL,
	checked_by    TEXT NOT NULL CHECK (checked_by = 'code'),
	created_at    TEXT NOT NULL
);
CREATE INDEX sell_marketing_app ON sell_marketing(app_id, created_at DESC);
CREATE TRIGGER sell_marketing_start_draft BEFORE INSERT ON sell_marketing
WHEN NEW.status <> 'draft' OR NEW.approved_hash IS NOT NULL
BEGIN
	SELECT RAISE(ABORT, 'A new marketing kit starts as a draft.');
END;
CREATE TRIGGER sell_marketing_approve_exact BEFORE UPDATE OF status ON sell_marketing
WHEN NEW.status = 'approved' AND (OLD.status <> 'draft' OR NEW.approved_hash IS NULL OR NEW.approved_hash <> OLD.files_hash)
BEGIN
	SELECT RAISE(ABORT, 'Only a draft marketing kit is approved, and only for its exact files.');
END;
CREATE TRIGGER sell_marketing_fixed BEFORE UPDATE OF body, files, files_hash, dir, app_id ON sell_marketing
BEGIN
	SELECT RAISE(ABORT, 'A marketing kit does not change. Make a new one.');
END;
`,
  },
  {
    version: 31,
    name: 'sell_store',
    sql: `
-- Store choice and store draft (TASK-181). Desktop apps go to Gumroad. Web and mobile apps need the owner's choice:
-- the store fees of Google Play and Apple fail the $0 rule, so Rozi never picks them.
CREATE TABLE sell_store_choice (
	app_id     TEXT PRIMARY KEY REFERENCES sell_apps(id) ON DELETE CASCADE,
	choice     TEXT NOT NULL CHECK (choice IN ('gumroad-template', 'hosted-own', 'gumroad-source', 'store-own')),
	decided_by TEXT NOT NULL CHECK (decided_by = 'owner'),
	decided_at TEXT NOT NULL
);
-- One row per Gumroad draft try. A store_id is saved as soon as Gumroad may have made a product, so a second click
-- never makes a second product. live only from pushed, and only with the owner's yes.
CREATE TABLE sell_store (
	id           TEXT PRIMARY KEY,
	app_id       TEXT NOT NULL REFERENCES sell_apps(id) ON DELETE CASCADE,
	marketing_id TEXT NOT NULL REFERENCES sell_marketing(id),
	name         TEXT NOT NULL,
	price_cents  INTEGER NOT NULL CHECK (price_cents BETWEEN 100 AND 50000),
	file_name    TEXT NOT NULL,
	file_path    TEXT NOT NULL,
	file_size    INTEGER NOT NULL CHECK (file_size > 0),
	file_sha256  TEXT NOT NULL,
	status       TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'pushed', 'live', 'declined', 'failed', 'replaced')),
	store_id     TEXT,
	store_url    TEXT,
	snapshot     TEXT CHECK (snapshot IS NULL OR json_valid(snapshot)),
	error        TEXT,
	approved_at  TEXT,
	pushed_at    TEXT,
	live_at      TEXT,
	created_at   TEXT NOT NULL,
	updated_at   TEXT NOT NULL
);
CREATE INDEX sell_store_app ON sell_store(app_id, created_at DESC);
CREATE TRIGGER sell_store_start BEFORE INSERT ON sell_store
WHEN NEW.status <> 'ready' OR NEW.store_id IS NOT NULL OR NEW.approved_at IS NOT NULL
BEGIN
	SELECT RAISE(ABORT, 'A store draft starts before Gumroad, with no approval.');
END;
CREATE TRIGGER sell_store_live BEFORE UPDATE OF status ON sell_store
WHEN NEW.status = 'live' AND (OLD.status <> 'pushed' OR NEW.store_id IS NULL OR NEW.approved_at IS NULL)
BEGIN
	SELECT RAISE(ABORT, 'Only a pushed Gumroad draft goes live, and only with the owner''s yes.');
END;
CREATE TRIGGER sell_store_fixed BEFORE UPDATE OF app_id, marketing_id, name, price_cents, file_sha256 ON sell_store
BEGIN
	SELECT RAISE(ABORT, 'A store draft does not change. Make a new one.');
END;
`,
  },
  {
    version: 32,
    name: 'mail_sends',
    sql: `
-- Mail send limits (TASK-158). One row per send decision, made in one transaction with the count. The recipient is
-- stored only as a sha256 of the lower-case address. A failed send still counts (it may have left).
CREATE TABLE mail_sends (
	id         TEXT PRIMARY KEY,
	to_hash    TEXT NOT NULL CHECK (length(to_hash) = 64),
	outcome    TEXT NOT NULL CHECK (outcome IN ('allowed', 'refused')),
	reason     TEXT,
	decided_at TEXT NOT NULL
);
CREATE INDEX mail_sends_at ON mail_sends(outcome, decided_at);
CREATE INDEX mail_sends_to ON mail_sends(to_hash, outcome, decided_at);
CREATE TRIGGER mail_sends_fixed BEFORE UPDATE ON mail_sends
BEGIN
	SELECT RAISE(ABORT, 'A send decision is a log line. It does not change.');
END;
`,
  },
  {
    version: 33,
    name: 'mail_messages',
    sql: `
-- The mail reader (TASK-153). One row per Gmail message in the inbox that Rozi read. Gmail stays the source: Rozi
-- never changes or deletes mail there. A filtered row keeps no body (text '' and html NULL), only who, when, the
-- subject and why. Later tasks (the Support agent, the send gate) must use only rows with status 'ok'.
CREATE TABLE mail_messages (
	id            TEXT PRIMARY KEY,
	thread_id     TEXT NOT NULL,
	message_id    TEXT,
	from_addr     TEXT NOT NULL,
	from_name     TEXT,
	reply_to      TEXT,
	subject       TEXT NOT NULL,
	received_at   TEXT NOT NULL,
	text          TEXT NOT NULL,
	html          TEXT,
	status        TEXT NOT NULL CHECK (status IN ('ok', 'filtered')),
	filter_reason TEXT,
	auto_reply    INTEGER NOT NULL CHECK (auto_reply IN (0, 1)),
	spf           TEXT,
	dkim          TEXT,
	dmarc         TEXT,
	fetched_at    TEXT NOT NULL,
	CHECK ((status = 'ok') = (filter_reason IS NULL)),
	CHECK (status = 'ok' OR (text = '' AND html IS NULL))
);
CREATE INDEX mail_messages_at ON mail_messages(status, received_at);
`,
  },
  {
    version: 34,
    name: 'mail_replies',
    sql: `
-- The Support agent (TASK-154). One row per decision on one ok mail: a reply draft, or "elevated" (the owner
-- answers it). Code made the outcome; the AI only proposed. A draft has a body; an elevated row has none.
-- state: open (waits for the owner), handled (the owner answered it), dismissed (the owner threw the draft away).
-- The send gate (TASK-156) adds the approval and the send; a newer row for the same mail replaces an older one.
CREATE TABLE mail_replies (
	id         TEXT PRIMARY KEY,
	mail_id    TEXT NOT NULL REFERENCES mail_messages(id) ON DELETE CASCADE,
	outcome    TEXT NOT NULL CHECK (outcome IN ('draft', 'elevated')),
	category   TEXT NOT NULL,
	reasons    TEXT NOT NULL CHECK (json_valid(reasons)),
	attack     INTEGER NOT NULL DEFAULT 0 CHECK (attack IN (0, 1)),
	subject    TEXT,
	body       TEXT,
	made_by    TEXT NOT NULL,
	state      TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'handled', 'dismissed')),
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	CHECK ((outcome = 'draft') = (body IS NOT NULL AND subject IS NOT NULL))
);
CREATE INDEX mail_replies_mail ON mail_replies(mail_id, created_at);
CREATE INDEX mail_replies_open ON mail_replies(state, outcome);
`,
  },
  {
    version: 35,
    name: 'mail_approvals',
    sql: `
-- The send gate (TASK-156). A reply's subject and body never change after they are saved: an owner edit is a new
-- mail_replies row. One approval row per "Approve and send" click. hash is the sha256 of the exact recipient, subject,
-- body, thread and In-Reply-To the owner saw. One approval sends at most one email: status only moves forward
-- (approved -> sending -> sent, failed, or refused by the send limits; approved -> refused or stale), and only one approval per reply may be
-- approved, sending, sent or failed. A failed send is final: Rozi cannot know if it left, so it never tries again.
CREATE TRIGGER mail_replies_text_fixed BEFORE UPDATE ON mail_replies
WHEN NEW.subject IS NOT OLD.subject OR NEW.body IS NOT OLD.body OR NEW.mail_id <> OLD.mail_id OR NEW.outcome <> OLD.outcome
BEGIN
	SELECT RAISE(ABORT, 'A reply draft does not change. An edit is a new draft.');
END;
CREATE TABLE mail_approvals (
	id          TEXT PRIMARY KEY,
	reply_id    TEXT NOT NULL REFERENCES mail_replies(id) ON DELETE CASCADE,
	hash        TEXT NOT NULL CHECK (length(hash) = 64),
	status      TEXT NOT NULL CHECK (status IN ('approved', 'sending', 'sent', 'failed', 'refused', 'stale')),
	reason      TEXT,
	gmail_id    TEXT,
	approved_at TEXT NOT NULL,
	updated_at  TEXT NOT NULL,
	CHECK ((status = 'sent') = (gmail_id IS NOT NULL))
);
CREATE UNIQUE INDEX mail_approvals_one ON mail_approvals(reply_id) WHERE status IN ('approved', 'sending', 'sent', 'failed');
CREATE TRIGGER mail_approvals_new BEFORE INSERT ON mail_approvals
WHEN NEW.status <> 'approved'
BEGIN
	SELECT RAISE(ABORT, 'An approval starts as approved.');
END;
CREATE TRIGGER mail_approvals_fixed BEFORE UPDATE ON mail_approvals
WHEN NEW.id <> OLD.id OR NEW.reply_id <> OLD.reply_id OR NEW.hash <> OLD.hash OR NEW.approved_at <> OLD.approved_at
	OR NOT ((OLD.status = 'approved' AND NEW.status IN ('sending', 'refused', 'stale')) OR (OLD.status = 'sending' AND NEW.status IN ('sent', 'failed', 'refused')))
BEGIN
	SELECT RAISE(ABORT, 'An approval is used once. It does not go back.');
END;
`,
  },
];

export const TABLES = ['settings', 'providers', 'ai_usage', 'agent_runs', 'work_items', 'orders', 'order_payments', 'sales_kits', 'service_work', 'service_trials', 'schedules', 'schedule_slots', 'activity', 'ways', 'way_countries', 'way_rechecks', 'credentials', 'browser_sites', 'way_policy_checks', 'evidence_sources', 'demand_items', 'evidence', 'ideas', 'idea_evidence', 'plans', 'builds', 'job_leads', 'proposals', 'listings', 'free_items', 'build_outputs', 'earnings', 'sell_apps', 'sell_answers', 'sell_inputs', 'sell_checks', 'sell_outputs', 'sell_marketing', 'sell_store_choice', 'sell_store', 'mail_sends', 'mail_messages', 'mail_replies', 'mail_approvals'] as const;
