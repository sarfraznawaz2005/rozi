import { EventEmitter } from "node:events";
import type { NotificationPrefs } from "@shared/ipc/settings";

/**
 * Desktop notifications (TASK-097). Four types, each on or off in Settings. A click only opens the exact item
 * in the app; nothing is approved from a notification. Windows can drop a notification (Focus assist, a
 * missing app id), so the in-app lists and the tray badge stay the source of truth.
 */
export type NotifyType = keyof NotificationPrefs;
export const NOTIFY_TYPES: NotifyType[] = ["permission", "humanAction", "workDone", "workFailed"];

export interface Target {
	/** Hash route, like /approvals. */
	route: string;
	/** The item to open on that page. */
	focus: string | null;
}

/** The part of Electron's Notification this module uses. */
export interface Toast {
	show(): void;
	on(event: "click" | "close" | "show" | "failed", fn: (...args: unknown[]) => void): unknown;
	emit?(event: "click"): unknown;
}

export interface Sent {
	type: NotifyType;
	title: string;
	body: string;
	target: Target;
	at: string;
	shown: boolean;
}

/**
 * A notification that never reaches Windows: it only reports "show". Dev checks use it (ROZI_TEST_TOASTS=fake),
 * so a check does not put real notifications on the owner's desktop, where a real click could answer an item.
 */
export function silentToast(): Toast {
	const e = new EventEmitter();
	return {
		show: () => void setTimeout(() => e.emit("show"), 0),
		on: (ev, fn) => e.on(ev, fn),
		emit: (ev) => e.emit(ev),
	};
}

export function createNotifier(deps: {
	prefs: () => NotificationPrefs;
	supported: () => boolean;
	make: (o: { title: string; body: string }) => Toast;
	open: (t: Target) => void;
	log?: (level: "info" | "warn", text: string) => void;
}) {
	/** Kept until closed: a notification that is garbage collected loses its click handler. */
	const live = new Set<Toast>();
	/** The last notifications sent, newest last (dev checks; no customer text is kept beyond 300 characters). */
	const sent: (Sent & { toast: Toast })[] = [];
	return {
		notify(type: NotifyType, title: string, body: string, target: Target): "off" | "unsupported" | "sent" {
			if (!deps.prefs()[type]) {
				deps.log?.("info", `notification ${type} is off in Settings: ${title}`);
				return "off";
			}
			if (!deps.supported()) {
				deps.log?.("warn", `notifications are not supported here: ${title}`);
				return "unsupported";
			}
			const n = deps.make({ title: title.slice(0, 120), body: body.slice(0, 300) });
			live.add(n);
			const done = () => live.delete(n);
			const rec = { type, title: title.slice(0, 120), body: body.slice(0, 300), target, at: new Date().toISOString(), shown: false, toast: n };
			sent.push(rec);
			sent.splice(0, Math.max(0, sent.length - 30));
			n.on("show", () => {
				rec.shown = true;
				deps.log?.("info", `notification shown (${type}): ${title}`);
			});
			n.on("failed", (_e, err) => {
				deps.log?.("warn", `notification failed (${type}): ${String(err)}`);
				done();
			});
			n.on("click", () => {
				deps.log?.("info", `notification clicked (${type}): opens ${target.route}${target.focus ? ` ${target.focus}` : ""}`);
				deps.open(target);
				done();
			});
			n.on("close", done);
			n.show();
			return "sent";
		},
		/** Notifications not yet clicked or closed (tests). */
		live: () => live.size,
		sent: (): Sent[] => sent.map(({ toast: _t, ...r }) => r),
		/** Dev checks: the same click event Windows sends, on the n-th sent notification. */
		click(index: number): boolean {
			const r = sent[index];
			if (!r?.toast.emit) return false;
			r.toast.emit("click");
			return true;
		},
	};
}

export type Notifier = ReturnType<typeof createNotifier>;
