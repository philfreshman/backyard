import { useVirtualizer } from "@tanstack/react-virtual";
import {
	type KeyboardEvent,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { BackyardApi } from "../../../shared/api.ts";
import { useJobLog } from "./job-log.ts";
import type { LogLine } from "./log-line.ts";
import { LogText } from "./log-text.tsx";
import "../styles/log.css";

/** The height of a line of the log, in pixels, as log.css sets it. */
const LINE_HEIGHT = 20;

interface LiveLogProps {
	api: BackyardApi;
	container: string;
}

/**
 * A job's log as it grows. Only the lines in view are in the page, so a log
 * of many thousand lines stays smooth.
 */
export function LiveLog({ api, container }: LiveLogProps) {
	const log = useJobLog(api, container);
	const scroller = useRef<HTMLDivElement>(null);
	const [following, setFollowing] = useState(true);
	const [wrapping, setWrapping] = useState(false);
	const lines = useVirtualizer({
		count: log.count,
		getScrollElement: () => scroller.current,
		estimateSize: () => LINE_HEIGHT,
		overscan: 20,
	});
	/** Where the window last scrolled the log to itself, to follow it. */
	const followedTo = useRef<number | undefined>(undefined);
	const scrollToEnd = (element: HTMLDivElement) => {
		element.scrollTop = element.scrollHeight;
		followedTo.current = element.scrollTop;
	};
	useLayoutEffect(() => {
		const element = scroller.current;
		if (following && element) scrollToEnd(element);
	}, [following, log.count]);
	// The log's box shrinks as the rest of the screen fills in, which would
	// hide its last lines while it follows.
	useEffect(() => {
		const element = scroller.current;
		if (!following || !element) return;
		const observer = new ResizeObserver(() => scrollToEnd(element));
		observer.observe(element);
		return () => observer.disconnect();
	}, [following]);
	const search = useSearch(log.lines, log.count);
	const found = search.matches[search.current];
	useEffect(() => {
		if (found === undefined) return;
		setFollowing(false);
		lines.scrollToIndex(found, { align: "center" });
	}, [found, lines]);
	// Scrolling up stops following the log; scrolling back to its end follows it again.
	const followIfAtEnd = () => {
		const element = scroller.current;
		// The window's own scroll to the end, which may only reach the page
		// once the box has shrunk below it.
		if (!element || element.scrollTop === followedTo.current) return;
		const below =
			element.scrollHeight - element.scrollTop - element.clientHeight;
		setFollowing(below < LINE_HEIGHT);
	};
	return (
		<section className="log" aria-label="live log">
			<div className="log-toolbar">
				<span className="log-title">job log</span>
				<label className="log-option">
					<input
						type="checkbox"
						checked={following}
						onChange={(event) => setFollowing(event.target.checked)}
					/>
					follow
				</label>
				<label className="log-option">
					<input
						type="checkbox"
						checked={wrapping}
						onChange={(event) => setWrapping(event.target.checked)}
					/>
					wrap
				</label>
				<CopyButton lines={log.lines} count={log.count} />
				<input
					type="search"
					aria-label="search log"
					placeholder="search log"
					className="log-search"
					value={search.query}
					onChange={(event) => search.setQuery(event.target.value)}
					onKeyDown={search.onKeyDown}
				/>
				{search.query && (
					<span className="muted" aria-live="polite">
						{search.matches.length === 0
							? "no match"
							: `${search.current + 1}/${search.matches.length}`}
					</span>
				)}
			</div>
			<div
				ref={scroller}
				className={wrapping ? "log-scroller log-wrapping" : "log-scroller"}
				onScroll={followIfAtEnd}
			>
				<div
					role="list"
					aria-label="log"
					className="log-lines"
					style={{ height: lines.getTotalSize() }}
				>
					{lines.getVirtualItems().map((item) => {
						const line = log.lines[item.index];
						return (
							<div
								key={item.index}
								ref={lines.measureElement}
								data-index={item.index}
								role="listitem"
								aria-setsize={log.count}
								aria-posinset={item.index + 1}
								className="log-line"
								style={{ transform: `translateY(${item.start}px)` }}
							>
								<span className="log-number">{item.index + 1}</span>
								{line && (
									<LogText
										line={line}
										query={search.query}
										current={item.index === found}
									/>
								)}
							</div>
						);
					})}
				</div>
			</div>
			{log.error && (
				<p className="log-footer tone-failed">
					Could not read the log: {log.error}
				</p>
			)}
		</section>
	);
}

/**
 * Search in the log: the lines whose text holds the query, whatever the
 * case, and which of them is shown. Enter shows the next, Shift+Enter the
 * one before.
 */
function useSearch(lines: readonly LogLine[], count: number) {
	const [query, setQueryText] = useState("");
	const [current, setCurrent] = useState(0);
	const matches = useMemo(() => {
		const wanted = query.toLowerCase();
		if (wanted === "") return [];
		const found: number[] = [];
		for (let index = 0; index < count; index++) {
			if (lines[index]?.text.toLowerCase().includes(wanted)) found.push(index);
		}
		return found;
	}, [lines, count, query]);
	const setQuery = (text: string) => {
		setQueryText(text);
		setCurrent(0);
	};
	const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key !== "Enter" || matches.length === 0) return;
		const step = event.shiftKey ? -1 : 1;
		setCurrent((current + step + matches.length) % matches.length);
	};
	return { query, setQuery, matches, current, onKeyDown };
}

/** "copy", and why the clipboard refused it when it did. */
function CopyButton({
	lines,
	count,
}: {
	lines: readonly LogLine[];
	count: number;
}) {
	const [error, setError] = useState<string>();
	const copy = () =>
		copyLog(lines, count).then(
			() => setError(undefined),
			(failure: Error) => setError(failure.message),
		);
	return (
		<>
			<button type="button" className="log-button" onClick={() => void copy()}>
				copy
			</button>
			{error && (
				<span role="alert" className="tone-failed">
					! could not copy: {error}
				</span>
			)}
		</>
	);
}

/** Puts the log's text on the clipboard as the window shows it: no times, no terminal codes. */
async function copyLog(
	lines: readonly LogLine[],
	count: number,
): Promise<void> {
	const text = lines
		.slice(0, count)
		.map((line) => line.text)
		.join("\n");
	await navigator.clipboard.writeText(text);
}
