import { describe, expect, test } from "vite-plus/test";
import { dockerConnection } from "./docker-connection.ts";

const home = "/Users/me";

/** Stands in for the file system: only the listed paths lead to a socket. */
function socketsAt(...paths: string[]): (path: string) => boolean {
	return (path) => paths.includes(path);
}

describe("dockerConnection", () => {
	test("leaves DOCKER_HOST to dockerode when it is set", () => {
		expect(
			dockerConnection(
				{ DOCKER_HOST: "tcp://localhost:2375" },
				home,
				socketsAt("/var/run/docker.sock"),
			),
		).toEqual({});
	});

	test("takes the socket in /var/run when it leads to Docker", () => {
		expect(
			dockerConnection(
				{},
				home,
				socketsAt(
					"/var/run/docker.sock",
					"/Users/me/.orbstack/run/docker.sock",
				),
			),
		).toEqual({ socketPath: "/var/run/docker.sock" });
	});

	test("prefers Docker Desktop's socket in the home folder, as dockerode does", () => {
		expect(
			dockerConnection(
				{},
				home,
				socketsAt("/Users/me/.docker/run/docker.sock", "/var/run/docker.sock"),
			),
		).toEqual({ socketPath: "/Users/me/.docker/run/docker.sock" });
	});

	test("falls back to OrbStack's socket when no default one leads to Docker", () => {
		expect(
			dockerConnection(
				{},
				home,
				socketsAt("/Users/me/.orbstack/run/docker.sock"),
			),
		).toEqual({ socketPath: "/Users/me/.orbstack/run/docker.sock" });
	});

	test("waits on OrbStack's socket when Docker has not started yet", () => {
		expect(dockerConnection({}, home, socketsAt())).toEqual({
			socketPath: "/Users/me/.orbstack/run/docker.sock",
		});
	});
});
