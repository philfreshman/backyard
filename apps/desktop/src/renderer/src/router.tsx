import { CSPProvider } from "@base-ui/react/csp-provider";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createRootRouteWithContext,
	createRoute,
	createRouter,
	Outlet,
	type RouterHistory,
	useRouter,
} from "@tanstack/react-router";
import { useEffect } from "react";
import type { BackyardApi } from "../../shared/api.ts";
import { EventLog } from "./event-log.ts";
import { HistoryScreen } from "./history/history-screen.tsx";
import { JobDetail } from "./jobs/job-detail.tsx";
import { JobsScreen } from "./jobs/jobs-screen.tsx";
import { ReposScreen } from "./repos/repos-screen.tsx";
import { Screen } from "./screen.tsx";
import { SettingsScreen } from "./settings/settings-screen.tsx";
import { Sidebar } from "./sidebar.tsx";
import { refreshOnEvents, statusQuery } from "./status.ts";

/** What every screen can reach. */
interface AppContext {
	api: BackyardApi;
	queryClient: QueryClient;
	/** The commit the app was built from. */
	commit: string;
	/** Core's events since the window opened. */
	events: EventLog;
}

const rootRoute = createRootRouteWithContext<AppContext>()({
	// Core's status is in before the window first shows.
	loader: ({ context }) =>
		context.queryClient.prefetchQuery(statusQuery(context.api)),
	component: Shell,
});

function Shell() {
	const { api, queryClient, commit } = rootRoute.useRouteContext();
	useEffect(() => refreshOnEvents(api, queryClient), [api, queryClient]);
	// The menu bar icon's job items open their screen in the window.
	const router = useRouter();
	useEffect(
		() => api.onOpen((path) => router.history.push(path)),
		[api, router],
	);
	return (
		<div className="shell">
			<Sidebar api={api} commit={commit} />
			<main className="screen">
				<Outlet />
			</main>
		</div>
	);
}

const jobsRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/",
	component: function Jobs() {
		const { api, events } = jobsRoute.useRouteContext();
		return (
			<Screen title="Jobs" command="backyard status">
				<JobsScreen api={api} events={events} />
			</Screen>
		);
	},
});

const jobDetailRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/jobs/$container",
	component: function Job() {
		const { api } = jobDetailRoute.useRouteContext();
		const { container } = jobDetailRoute.useParams();
		return <JobDetail api={api} container={container} />;
	},
});

const historyRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/history",
	component: function History() {
		const { api } = historyRoute.useRouteContext();
		return (
			<Screen title="History" command="backyard history">
				<HistoryScreen api={api} />
			</Screen>
		);
	},
});

const reposRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/repos",
	component: function Repos() {
		const { api } = reposRoute.useRouteContext();
		return (
			<Screen title="Repos" command="backyard repos">
				<ReposScreen api={api} />
			</Screen>
		);
	},
});

const settingsRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/settings",
	component: function Settings() {
		const { api } = settingsRoute.useRouteContext();
		return (
			<Screen title="Settings" command="backyard config">
				<SettingsScreen api={api} />
			</Screen>
		);
	},
});

const routeTree = rootRoute.addChildren([
	jobsRoute,
	jobDetailRoute,
	historyRoute,
	reposRoute,
	settingsRoute,
]);

export interface AppRouterOptions extends Omit<AppContext, "events"> {
	/** Hash history in the app, which loads its page from a file; memory history in tests. */
	history: RouterHistory;
}

/** The window's screens, with the sidebar around them. */
export function createAppRouter({ history, ...context }: AppRouterOptions) {
	return createRouter({
		routeTree,
		history,
		// From before the first screen shows, and as long as the window's page.
		context: { ...context, events: new EventLog(context.api) },
		Wrap: ({ children }) => (
			// The window's Content Security Policy refuses inline styles, so Base UI
			// renders no <style> element of its own; the window's CSS covers it.
			<CSPProvider disableStyleElements>
				<QueryClientProvider client={context.queryClient}>
					{children}
				</QueryClientProvider>
			</CSPProvider>
		),
	});
}

declare module "@tanstack/react-router" {
	interface Register {
		router: ReturnType<typeof createAppRouter>;
	}
}
