import type { Status } from "@backyard/core";
import { useQuery } from "@tanstack/react-query";
import type { BackyardApi } from "../../shared/api.ts";
import { statusQuery } from "./status.ts";

/** The text glyph and colour of each state of core. */
const coreStates: Record<Status["state"], { glyph: string; tone: string }> = {
	starting: { glyph: "◷", tone: "waiting" },
	running: { glyph: "▶", tone: "running" },
	stopping: { glyph: "◷", tone: "waiting" },
	failed: { glyph: "✕", tone: "failed" },
};

/** Core at a glance, at the foot of the sidebar: its state, Docker and the gates. */
export function CoreSummary({ api }: { api: BackyardApi }) {
	const { data: status, isError } = useQuery(statusQuery(api));
	if (isError) {
		return (
			<footer className="core-summary">
				<p>
					core <span className="tone-failed">✕ not answering</span>
				</p>
			</footer>
		);
	}
	if (!status) return <footer className="core-summary" />;
	const core = coreStates[status.state];
	const online = status.repos.filter((repo) => repo.gate === "online").length;
	return (
		<footer className="core-summary">
			<p>
				core{" "}
				<span className={`tone-${core.tone}`}>
					{core.glyph} {status.state}
				</span>
				{status.paused && <span className="tone-waiting">, paused</span>}
			</p>
			{status.error && <p className="tone-failed">{status.error}</p>}
			<p>
				docker{" "}
				{status.dockerReady ? (
					<span className="tone-running">✓ ready</span>
				) : (
					<span className="tone-failed">✕ not ready</span>
				)}
			</p>
			<p>
				gates{" "}
				<span className="strong">
					{online}/{status.repos.length} online
				</span>
			</p>
		</footer>
	);
}
