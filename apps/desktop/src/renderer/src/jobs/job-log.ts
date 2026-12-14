import { useEffect, useState } from "react";
import type { BackyardApi } from "../../../shared/api.ts";
import { callCore } from "../core-call.ts";
import { type LogLine, readLogLine } from "./log-line.ts";

/**
 * How long the window waits before it asks for more of the log, once it has
 * read all there was.
 */
const LOG_REFRESH_MS = 1000;

/** A job's log as the window has read it so far. */
interface JobLog {
	/** The lines so far. The same array grows as more come; `count` says how far. */
	lines: readonly LogLine[];
	count: number;
	/** Why the last read failed, until a read works again. */
	error?: string;
}

/**
 * Follows the log of the job `container` runs or ran: reads it from the
 * start, each answer from where the last one ended, until it has all there
 * is, then asks again every second for new lines.
 */
export function useJobLog(api: BackyardApi, container: string): JobLog {
	const [log, setLog] = useState<JobLog>({ lines: [], count: 0 });
	useEffect(() => {
		const lines: LogLine[] = [];
		let next = 0;
		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const read = async () => {
			try {
				let read = await callCore(api, {
					type: "job-log",
					container,
					from: next,
				});
				while (!stopped && read.lines.length > 0) {
					for (const line of read.lines) lines.push(readLogLine(line));
					next = read.next;
					setLog({ lines, count: lines.length });
					read = await callCore(api, {
						type: "job-log",
						container,
						from: next,
					});
				}
				if (!stopped) {
					setLog((shown) => (shown.error ? withoutError(shown) : shown));
				}
			} catch (error) {
				if (!stopped) {
					setLog({
						lines,
						count: lines.length,
						error: (error as Error).message,
					});
				}
			}
			if (!stopped) timer = setTimeout(read, LOG_REFRESH_MS);
		};
		setLog({ lines, count: 0 });
		void read();
		return () => {
			stopped = true;
			clearTimeout(timer);
		};
	}, [api, container]);
	return log;
}

/** `log` once a read worked again. */
function withoutError({ lines, count }: JobLog): JobLog {
	return { lines, count };
}
