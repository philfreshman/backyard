/**
 * What the tests of `DockerEngine` share: an engine on a `FakeDocker`, and a
 * job to start.
 */
import { DockerEngine } from "./docker.ts";
import type { JobSpec } from "./engine.ts";
import { FakeDocker } from "./fake-docker.ts";

export const TEST_JOB_IMAGE = "backyard-runner:test";
export const TEST_DIND_IMAGE = "backyard-dind-rootless:test";

/**
 * A `FakeDocker` that has the test images already, as after a `prepare`:
 * like Docker, it runs no container of an image it does not have.
 */
export function dockerWithImages(): FakeDocker {
	const docker = new FakeDocker();
	docker.images.add(TEST_JOB_IMAGE);
	docker.images.add(TEST_DIND_IMAGE);
	return docker;
}

export function dockerEngine(
	docker: FakeDocker,
	options: { actionArchivesFolder?: string; dindTimeoutMs?: number } = {},
): DockerEngine {
	return new DockerEngine({
		docker,
		jobImage: TEST_JOB_IMAGE,
		dindImage: TEST_DIND_IMAGE,
		...options,
	});
}

export function spec(overrides: Partial<JobSpec> = {}): JobSpec {
	return {
		name: "backyard-jit-1",
		repo: "me/app",
		runnerId: 7,
		encodedJitConfig: "eyJqaXQiOiJjb25maWcifQ==",
		diagFolder: "/data/job-folders/backyard-jit-1",
		dockerAccess: false,
		...overrides,
	};
}
