import { Link } from "@tanstack/react-router";
import type { BackyardApi } from "../../shared/api.ts";
import { AppMark } from "./app-mark.tsx";
import { CoreSummary } from "./core-summary.tsx";
import "./styles/sidebar.css";

const links = [
	{ to: "/", label: "jobs" },
	{ to: "/history", label: "history" },
	{ to: "/repos", label: "repos" },
	{ to: "/settings", label: "settings" },
] as const;

interface SidebarProps {
	api: BackyardApi;
	/** The commit the app was built from. */
	commit: string;
}

/** The sidebar: room for the window's buttons, which macOS draws, the app icon's mark, Backyard's name and commit, the four screens, and core at a glance. */
export function Sidebar({ api, commit }: SidebarProps) {
	return (
		<nav className="sidebar" aria-label="Main">
			<div className="window-buttons" />
			<p className="sidebar-name">
				<AppMark /> backyard <span className="sidebar-commit">{commit}</span>
			</p>
			{links.map(({ to, label }) => (
				<Link key={to} to={to} className="sidebar-link">
					{label}
				</Link>
			))}
			<CoreSummary api={api} />
		</nav>
	);
}
