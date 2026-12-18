/**
 * The image the tests against a real Docker run jobs in: the pinned job
 * image with a `run.sh` of the test's own in place of the runner's, so a job
 * does what the test needs without GitHub.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Docker from "dockerode";
import { JOB_IMAGE } from "./docker.ts";

/** Builds `tag` from the pinned job image, pulled first, with `runSh`. */
export async function buildJobImage(
	docker: Docker,
	tag: string,
	runSh: string,
): Promise<void> {
	await follow(docker, await docker.pull(JOB_IMAGE));
	const context = await mkdtemp(join(tmpdir(), "backyard-image-"));
	await writeFile(
		join(context, "Dockerfile"),
		`FROM ${JOB_IMAGE}\nCOPY --chown=runner:runner run.sh /home/runner/run.sh\n`,
	);
	await writeFile(join(context, "run.sh"), runSh, { mode: 0o755 });
	const stream = await docker.buildImage(
		{ context, src: ["Dockerfile", "run.sh"] },
		{ t: tag },
	);
	const events = await follow(docker, stream);
	await rm(context, { recursive: true });
	const failed = events.find((event) => event.error);
	if (failed) throw new Error(failed.error);
}

/** Docker's progress events of a pull or a build, once it has ended. */
function follow(
	docker: Docker,
	stream: NodeJS.ReadableStream,
): Promise<Array<{ error?: string }>> {
	return new Promise((resolve, reject) =>
		docker.modem.followProgress(stream, (error, output) =>
			error ? reject(error) : resolve(output),
		),
	);
}
