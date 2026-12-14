import { useVirtualizer } from "@tanstack/react-virtual";
import { useLayoutEffect, useRef, useState } from "react";
import type { BackyardApi } from "../../../shared/api.ts";
import { useJobLog } from "./job-log.ts";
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
	const lines = useVirtualizer({
		count: log.count,
		getScrollElement: () => scroller.current,
		estimateSize: () => LINE_HEIGHT,
		overscan: 20,
	});
	useLayoutEffect(() => {
		const element = scroller.current;
		if (following && element) element.scrollTop = element.scrollHeight;
	}, [following, log.count]);
	// Scrolling up stops following the log; scrolling back to its end follows it again.
	const followIfAtEnd = () => {
		const element = scroller.current;
		if (!element) return;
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
			</div>
			<div ref={scroller} className="log-scroller" onScroll={followIfAtEnd}>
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
								role="listitem"
								aria-setsize={log.count}
								aria-posinset={item.index + 1}
								className="log-line"
								style={{ transform: `translateY(${item.start}px)` }}
							>
								<span className="log-number">{item.index + 1}</span>
								<span className="log-text">
									{line?.pieces.map((piece, index) => (
										<span key={index} className={piece.style || undefined}>
											{piece.text}
										</span>
									))}
								</span>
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
