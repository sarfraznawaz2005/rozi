import { Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect } from "react";
import { z } from "zod";
import { approvalsChannels, approvalsEvents } from "@shared/ipc/approvals";
import { call, on } from "@renderer/lib/ipc";
import { setFocus } from "@renderer/lib/focus";
import { AnimatePresence, motion } from "motion/react";
import { cn } from "@renderer/lib/utils";
import { SetupPage } from "@renderer/pages/setup";
import { useSetup } from "@renderer/stores/setup";
import { TooltipProvider } from "../ui/primitives";
import { ConfirmHost } from "../ui/confirm";
import { Toaster } from "../ui/misc";
import { CommandPalette } from "./command-palette";
import { Sidebar } from "./sidebar";
import { TitleBar } from "./titlebar";

/** Screens that manage their own layout edge to edge (no page padding or max width). */
const FULL_BLEED = new Set<string>();

export function Shell() {
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const full = FULL_BLEED.has(pathname);
	const { state, error, load } = useSetup();
	const navigate = useNavigate();
	useEffect(() => {
		if (!state) void load();
	}, [state, load]);

	// A notification click (TASK-097): main keeps the target until this page takes it, so a hidden page misses nothing.
	const ready = !!state?.completedAt;
	useEffect(() => {
		if (!ready) return;
		const take = () =>
			void call(approvalsChannels.takeOpen).then(
				(r) => {
					if (!r.route) return;
					setFocus(r.focus);
					void navigate({ to: r.route });
				},
				() => undefined,
			);
		take();
		return on(approvalsEvents.open, z.unknown(), take);
	}, [ready, navigate]);

	// Until setup is saved, only the wizard shows: no sidebar, no pages, so the country step cannot be skipped.
	if (!state || !state.completedAt) {
		return (
			<TooltipProvider delayDuration={400}>
				<div className="flex h-full flex-col">
					<TitleBar title="Setup" />
					<main className="min-h-0 flex-1 overflow-y-auto px-6">
						{state ? <SetupPage onDone={() => void navigate({ to: "/" })} /> : error ? <p className="py-10 text-center text-sm text-danger">{error}</p> : null}
					</main>
				</div>
				<ConfirmHost />
				<Toaster />
			</TooltipProvider>
		);
	}

	return (
		<TooltipProvider delayDuration={400}>
			<div className="flex h-full flex-col">
				<TitleBar />
				<div className="flex min-h-0 flex-1">
					<Sidebar />
					<main className={cn("relative min-w-0 flex-1", full ? "overflow-hidden" : "overflow-y-auto")}>
						<AnimatePresence mode="wait" initial={false}>
							<motion.div
								key={pathname}
								initial={{ opacity: 0, y: 6 }}
								animate={{ opacity: 1, y: 0 }}
								exit={{ opacity: 0, y: -4 }}
								transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
								className={full ? "h-full w-full" : "w-full px-6 py-6"}
							>
								<Outlet />
							</motion.div>
						</AnimatePresence>
					</main>
				</div>
			</div>
			<CommandPalette />
			<ConfirmHost />
			<Toaster />
		</TooltipProvider>
	);
}
