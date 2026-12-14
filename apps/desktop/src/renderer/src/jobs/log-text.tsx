import type { ReactNode } from "react";
import type { LogLine } from "./log-line.ts";

interface LogTextProps {
	line: LogLine;
	/** What the search looks for: each place it is found is marked. */
	query: string;
	/** Whether this is the line the search shows now. */
	current: boolean;
}

/** A line's text in its colours, with what the search found marked. */
export function LogText({ line, query, current }: LogTextProps) {
	const wanted = query.toLowerCase();
	return (
		<span className={current ? "log-text log-text-current" : "log-text"}>
			{line.pieces.map((piece, index) => (
				<span key={index} className={piece.style || undefined}>
					{wanted ? marked(piece.text, wanted) : piece.text}
				</span>
			))}
		</span>
	);
}

/** `text` with each place that holds `wanted`, whatever the case, in a `<mark>`. */
function marked(text: string, wanted: string): ReactNode[] {
	const nodes: ReactNode[] = [];
	const lower = text.toLowerCase();
	let start = 0;
	for (
		let at = lower.indexOf(wanted);
		at !== -1;
		at = lower.indexOf(wanted, start)
	) {
		nodes.push(text.slice(start, at));
		nodes.push(<mark key={at}>{text.slice(at, at + wanted.length)}</mark>);
		start = at + wanted.length;
	}
	nodes.push(text.slice(start));
	return nodes;
}
