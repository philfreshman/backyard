import { join } from "node:path";

/** The options dockerode takes for where Docker answers. */
export interface DockerConnection {
	socketPath?: string;
}

/**
 * Where Docker answers (see "Docker" in docs/docker.md). `DOCKER_HOST` when
 * it is set, which dockerode reads itself. Else the first of dockerode's
 * default sockets that leads to a socket: Docker Desktop's in the home folder,
 * then `/var/run/docker.sock`, a link that may point at a Docker that is not
 * installed. Else OrbStack's socket, the Docker this Mac runs, even before
 * OrbStack has started: the app then finds Docker once it does.
 */
export function dockerConnection(
	env: { DOCKER_HOST?: string },
	home: string,
	isSocket: (path: string) => boolean,
): DockerConnection {
	if (env.DOCKER_HOST) return {};
	const defaults = [
		join(home, ".docker", "run", "docker.sock"),
		"/var/run/docker.sock",
	];
	return {
		socketPath:
			defaults.find(isSocket) ?? join(home, ".orbstack", "run", "docker.sock"),
	};
}
