/**
 * The watchdog each gate runs under, as a Node script for `node -e`, so it
 * needs no file of its own and runs with Electron's own Node
 * (`ELECTRON_RUN_AS_NODE=1`). It replaces the spike's bash watchdog
 * (`spikes/gate-runner/watchdog.sh`; see "Gate runners" in
 * docs/job-flow.md).
 *
 * Usage: `node -e WATCHDOG <pid file> <grace ms> <program> [args…]`
 *
 * The app starts it with a pipe as its stdin and never writes to it. When
 * the app ends, also through a crash or `kill -9`, the kernel closes the
 * pipe, and the watchdog stops the program with SIGTERM (not SIGINT, which a
 * program started in the background by a script ignores), so a gate ends its
 * session and GitHub shows it offline at once. A SIGTERM, SIGINT or SIGHUP
 * sent to the watchdog itself stops the program the same way. A program that
 * has not ended `grace ms` after the SIGTERM gets SIGKILL. The watchdog ends
 * with the program, with its exit code, or 128 plus the number of the signal
 * that ended it, or 127 when it could not start the program or write its
 * PID file.
 *
 * The program's output goes through the watchdog, never straight to the app:
 * once the app is gone, a write to its pipe would fail, and the program could
 * die of that before it has stopped cleanly. The watchdog ignores such
 * failures.
 */
export const WATCHDOG = `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const { constants } = require("node:os");

const [pidFile, graceMs, program, ...args] = process.argv.slice(1);
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"], env });
process.stdout.on("error", () => {});
child.stdout.on("data", (chunk) => process.stdout.write(chunk));
child.stderr.on("data", (chunk) => process.stdout.write(chunk));

let stopping = false;
function stop() {
	if (stopping) return;
	stopping = true;
	child.kill("SIGTERM");
	setTimeout(() => child.kill("SIGKILL"), Number(graceMs)).unref();
}

let failed = false;
function fail(message) {
	failed = true;
	process.stdout.write(\`\${message}\\n\`);
}
// Without its PID file, a program left over by a killed watchdog could not
// be found again, so it does not run at all.
child.on("spawn", () => {
	try {
		writeFileSync(pidFile, String(child.pid));
	} catch (error) {
		fail(\`Cannot write \${pidFile}: \${error.message}\`);
		stop();
	}
});
child.on("error", (error) => fail(\`Cannot start \${program}: \${error.message}\`));
// "close", not "exit": by then the program's output has all been passed on.
// Ending through the event loop, not process.exit, lets it reach the app.
child.on("close", (code, signal) => {
	process.exitCode = failed ? 127 : (code ?? 128 + constants.signals[signal]);
	process.stdin.destroy();
});

process.stdin.on("end", stop);
process.stdin.on("error", stop);
process.stdin.resume();
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, stop);
`;
