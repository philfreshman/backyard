import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createRootRouteWithContext,
	createRoute,
	createRouter,
	Outlet,
	type RouterHistory,
} from "@tanstack/react-router";
import { useEffect } from "react";
import type { BackyardApi } from "../../shared/api.ts";
import { Screen } from "./screen.tsx";
import { Sidebar } from "./sidebar.tsx";
import { refreshOnEvents, statusQuery } from "./status.ts";

/** What every screen can reach. */
interface AppContext {
	api: BackyardApi;
	queryClient: QueryClient;
	/** The commit the app was built from. */
	commit: string;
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
	return (
		<div className="shell">
			<Sidebar api={api} commit={commit} />
			<main className="screen">
				<Outlet />
			</main>
		</div>
	);
}

/** The four screens of the sidebar, in its order. */
const screens = [
	{ path: "/", title: "Jobs", command: "backyard status" },
	{ path: "/history", title: "History", command: "backyard history" },
	{ path: "/repos", title: "Repos", command: "backyard repos" },
	{ path: "/settings", title: "Settings", command: "backyard config" },
] as const;

const routeTree = rootRoute.addChildren(
	screens.map(({ path, title, command }) =>
		createRoute({
			getParentRoute: () => rootRoute,
			path,
			component: () => <Screen title={title} command={command} />,
		}),
	),
);

export interface AppRouterOptions extends AppContext {
	/** Hash history in the app, which loads its page from a file; memory history in tests. */
	history: RouterHistory;
}

/** The window's screens, with the sidebar around them. */
export function createAppRouter({ history, ...context }: AppRouterOptions) {
	return createRouter({
		routeTree,
		history,
		context,
		Wrap: ({ children }) => (
			<QueryClientProvider client={context.queryClient}>
				{children}
			</QueryClientProvider>
		),
	});
}

declare module "@tanstack/react-router" {
	interface Register {
		router: ReturnType<typeof createAppRouter>;
	}
}
