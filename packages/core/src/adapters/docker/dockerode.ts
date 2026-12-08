import { finished } from "node:stream/promises";
import Docker from "dockerode";
import type {
	Container,
	ContainerSettings,
	DockerApi,
	Labels,
	Volume,
} from "./docker-api.ts";
import { ContainerEngineError } from "./engine.ts";

/**
 * `DockerApi` through dockerode. `options` say how to reach Docker, such as
 * `{ socketPath: "/var/run/docker.sock" }`, the socket OrbStack serves on
 * the Mac.
 */
export function dockerodeApi(options: Docker.DockerOptions): DockerApi {
	return new DockerodeApi(new Docker(options));
}

/** The options dockerode's `ping` takes, which its types leave out. */
type Ping = (options: { abortSignal: AbortSignal }) => Promise<unknown>;

/** The options dockerode's `exec.start` takes, which its types leave out. */
type ExecStart = (options: {
	abortSignal: AbortSignal;
}) => Promise<NodeJS.ReadableStream>;

class DockerodeApi implements DockerApi {
	readonly #docker: Docker;

	constructor(docker: Docker) {
		this.#docker = docker;
	}

	async ping(timeoutMs: number): Promise<void> {
		const ping = this.#docker.ping.bind(this.#docker) as unknown as Ping;
		await call("Asking Docker", () =>
			ping({ abortSignal: AbortSignal.timeout(timeoutMs) }),
		);
	}

	async hasImage(reference: string): Promise<boolean> {
		const image = this.#docker.getImage(reference);
		const info = await call(`Inspecting ${reference}`, () =>
			image.inspect(),
		).catch(unlessGone);
		return info !== undefined;
	}

	async pullImage(reference: string): Promise<void> {
		const what = `Pulling ${reference}`;
		const events = await call(what, async () => {
			const stream = await this.#docker.pull(reference);
			return new Promise<Array<{ error?: string }>>((resolve, reject) => {
				this.#docker.modem.followProgress(stream, (error, output) =>
					error ? reject(error) : resolve(output),
				);
			});
		});
		const failed = events.find((event) => event.error);
		if (failed) throw new ContainerEngineError(`${what}: ${failed.error}`, 0);
	}

	async createVolume(name: string, labels: Labels): Promise<void> {
		await call(`Creating volume ${name}`, () =>
			this.#docker.createVolume({ Name: name, Labels: labels }),
		);
	}

	async listVolumes(label: string): Promise<Volume[]> {
		const answer = await call("Listing volumes", () =>
			this.#docker.listVolumes({ filters: { label: [label] } }),
		);
		return (answer.Volumes ?? []).map((each) => ({
			name: each.Name,
			labels: each.Labels ?? {},
		}));
	}

	async removeVolume(name: string): Promise<void> {
		await call(`Removing volume ${name}`, () =>
			this.#docker.getVolume(name).remove(),
		);
	}

	async runContainer(name: string, settings: ContainerSettings): Promise<void> {
		// dockerode puts every option in the query unless it is given the
		// query and body apart. The body holds the runner's registration,
		// which must never appear in a URL.
		const create = { _query: { name }, _body: createOptions(settings) };
		const container = await call(`Creating ${name}`, () =>
			this.#docker.createContainer(
				create as unknown as Docker.ContainerCreateOptions,
			),
		);
		await call(`Starting ${name}`, () => container.start());
	}

	async listContainers(label: string): Promise<Container[]> {
		const answer = await call("Listing containers", () =>
			this.#docker.listContainers({ all: true, filters: { label: [label] } }),
		);
		return answer.map((each) => ({
			name: (each.Names[0] ?? "").replace(/^\//, ""),
			labels: each.Labels,
			running: each.State === "running",
			createdAt: new Date(each.Created * 1000),
		}));
	}

	async isRunning(name: string): Promise<boolean | undefined> {
		const container = this.#docker.getContainer(name);
		const info = await call(`Inspecting ${name}`, () =>
			container.inspect(),
		).catch(unlessGone);
		return info?.State.Running;
	}

	async waitForExit(name: string): Promise<number> {
		const container = this.#docker.getContainer(name);
		const answer = (await call(`Waiting for ${name}`, () =>
			container.wait(),
		)) as { StatusCode: number };
		return answer.StatusCode;
	}

	async *logs(name: string): AsyncIterable<string> {
		const container = this.#docker.getContainer(name);
		const what = `Reading the output of ${name}`;
		const stream = await call(what, () =>
			container.logs({ follow: true, stdout: true, stderr: true }),
		);
		// stdout and stderr in the order Docker sent them. The runner writes
		// whole lines, so the two do not cut into each other's lines.
		const decoder = new TextDecoder();
		try {
			for await (const payload of demux(stream)) {
				yield decoder.decode(payload, { stream: true });
			}
		} catch (error) {
			throw new ContainerEngineError(
				`${what}: ${error instanceof Error ? error.message : String(error)}`,
				0,
			);
		}
		const rest = decoder.decode();
		if (rest) yield rest;
	}

	async exec(
		name: string,
		command: string[],
		timeoutMs: number,
	): Promise<number> {
		const what = `Running ${command.join(" ")} in ${name}`;
		const container = this.#docker.getContainer(name);
		return call(what, async () => {
			const exec = await container.exec({
				Cmd: command,
				AttachStdout: true,
				AttachStderr: true,
			});
			const start = exec.start.bind(exec) as unknown as ExecStart;
			const stream = await start({
				abortSignal: AbortSignal.timeout(timeoutMs),
			});
			stream.resume();
			await finished(stream);
			// Docker has no exit code yet only for a command still running.
			return (await exec.inspect()).ExitCode ?? -1;
		});
	}

	async stopContainer(name: string, seconds: number): Promise<void> {
		const container = this.#docker.getContainer(name);
		await call(`Stopping ${name}`, () => container.stop({ t: seconds }));
	}

	async removeContainer(name: string): Promise<void> {
		const container = this.#docker.getContainer(name);
		await call(`Removing container ${name}`, () =>
			container.remove({ force: true, v: true }),
		);
	}
}

/** The header in front of each frame of a container's output. */
const FRAME_HEADER = 8;

/**
 * The text of Docker's frames of a container's output: each has an 8-byte
 * header with the stream (stdout or stderr) and the text's size. Docker
 * splits output into frames of at most 16 KB. Reading with `for await`
 * pauses the connection while the reader is busy, so a job that prints fast
 * cannot fill the app's memory, and closes it when the reader stops.
 */
async function* demux(
	stream: NodeJS.ReadableStream,
): AsyncGenerator<Uint8Array> {
	let pending = Buffer.alloc(0);
	for await (const chunk of stream) {
		pending = Buffer.concat([pending, chunk as Buffer]);
		while (pending.length >= FRAME_HEADER) {
			const end = FRAME_HEADER + pending.readUInt32BE(4);
			if (pending.length < end) break;
			yield pending.subarray(FRAME_HEADER, end);
			pending = pending.subarray(end);
		}
	}
}

function createOptions(settings: ContainerSettings) {
	return {
		Image: settings.image,
		User: settings.user,
		Entrypoint: settings.entrypoint,
		Cmd: settings.command,
		Env: Object.entries(settings.env).map(([key, value]) => `${key}=${value}`),
		Labels: settings.labels,
		HostConfig: {
			Mounts: settings.mounts.map((mount) => ({
				Type: mount.type,
				Source: mount.source,
				Target: mount.target,
				ReadOnly: mount.readOnly,
			})),
			NetworkMode: settings.network,
			Privileged: settings.privileged,
		},
	};
}

/** For `.catch`: undefined when Docker answered 404, else the error. */
function unlessGone(error: ContainerEngineError): undefined {
	if (error.status === 404) return undefined;
	throw error;
}

/** dockerode's error: the HTTP status and Docker's message, if it answered. */
interface DockerodeError {
	statusCode?: number;
	json?: { message?: string } | null;
	message?: string;
}

/** Runs a dockerode call, and turns its error into a `ContainerEngineError`. */
async function call<T>(what: string, run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (error instanceof ContainerEngineError) throw error;
		const failure = (error ?? {}) as DockerodeError;
		const detail = failure.json?.message ?? failure.message ?? String(error);
		throw new ContainerEngineError(
			`${what}: ${detail}`,
			failure.statusCode ?? 0,
		);
	}
}
