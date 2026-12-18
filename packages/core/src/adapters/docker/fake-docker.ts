import type {
	Container,
	ContainerSettings,
	DockerApi,
	Labels,
	Volume,
} from "./docker-api.ts";
import { ContainerEngineError } from "./engine.ts";

/** A container in the fake Docker. */
export interface FakeContainer {
	settings: ContainerSettings;
	running: boolean;
	exitCode: number;
	createdAt: Date;
	/** What it has printed, in the pieces it printed them. */
	output: string[];
}

/**
 * Docker in memory, for the tests of `DockerEngine`: it keeps containers,
 * volumes and images, and records the order things were created and removed
 * in `events`.
 */
export class FakeDocker implements DockerApi {
	/** By name, in the order they were created. */
	readonly containers = new Map<string, FakeContainer>();
	/** The containers removed, by name. */
	readonly removed = new Map<string, FakeContainer>();
	readonly volumes = new Map<string, Labels>();
	/** The images Docker has. */
	readonly images = new Set<string>();
	/** What happened, in order, such as `run backyard-1` or `remove volume x`. */
	readonly events: string[] = [];
	/** Whether `ping` answers. */
	reachable = true;
	/** Exit codes of the next execs, in order; 0 once it is empty. */
	readonly execExitCodes: number[] = [];
	/**
	 * Called when a container starts, so a test can let it exit at once or
	 * make its start fail. By default helper containers do their work and
	 * exit at once.
	 */
	onRun: (name: string, container: FakeContainer) => void = (
		name,
		container,
	) => {
		if (container.settings.labels["backyard.role"] === "helper") {
			this.exit(name, 0);
		}
	};

	/** Everyone waiting for a container to print or exit, whichever it is. */
	#waiting: Array<() => void> = [];

	/** The container prints text, which need not end a line. */
	print(name: string, text: string): void {
		this.#container(name).output.push(text);
		this.#changed();
	}

	/** The container exits with `code`. */
	exit(name: string, code: number): void {
		const container = this.#container(name);
		container.running = false;
		container.exitCode = code;
		this.#changed();
	}

	async ping(): Promise<void> {
		if (!this.reachable) {
			throw new ContainerEngineError("connect ENOENT /var/run/docker.sock", 0);
		}
	}

	async hasImage(reference: string): Promise<boolean> {
		return this.images.has(reference);
	}

	async pullImage(reference: string): Promise<void> {
		this.events.push(`pull ${reference}`);
		this.images.add(reference);
	}

	async createVolume(name: string, labels: Labels): Promise<void> {
		if (!this.volumes.has(name)) this.volumes.set(name, labels);
		this.events.push(`create volume ${name}`);
	}

	async listVolumes(label: string): Promise<Volume[]> {
		return [...this.volumes]
			.filter(([, labels]) => hasLabel(labels, label))
			.map(([name, labels]) => ({ name, labels }));
	}

	/** Refuses a volume a container mounts, as Docker does. */
	async removeVolume(name: string): Promise<void> {
		if (!this.volumes.has(name)) throw notFound(name);
		const mounted = [...this.containers.values()].some((container) =>
			container.settings.mounts.some((mount) => mount.source === name),
		);
		if (mounted) throw conflict(name);
		this.volumes.delete(name);
		this.events.push(`remove volume ${name}`);
	}

	/** Refuses an image it does not have, as Docker does: it never pulls one here. */
	async runContainer(name: string, settings: ContainerSettings): Promise<void> {
		if (!this.images.has(settings.image)) {
			throw new ContainerEngineError(`No such image: ${settings.image}`, 404);
		}
		if (this.containers.has(name)) throw conflict(name);
		const container = {
			settings,
			running: true,
			exitCode: 0,
			createdAt: new Date(),
			output: [],
		};
		this.containers.set(name, container);
		this.events.push(`run ${name}`);
		this.onRun(name, container);
	}

	async listContainers(label: string): Promise<Container[]> {
		return [...this.containers]
			.filter(([, container]) => hasLabel(container.settings.labels, label))
			.map(([name, { settings, running, createdAt }]) => ({
				name,
				labels: settings.labels,
				running,
				createdAt,
			}));
	}

	async isRunning(name: string): Promise<boolean | undefined> {
		return this.containers.get(name)?.running;
	}

	async waitForExit(name: string): Promise<number> {
		const container = this.#container(name);
		while (container.running) await this.#nextChange();
		return container.exitCode;
	}

	async *logs(name: string): AsyncIterable<string> {
		const container = this.#container(name);
		let next = 0;
		for (;;) {
			while (next < container.output.length) {
				yield container.output[next] as string;
				next += 1;
			}
			if (!container.running) return;
			await this.#nextChange();
		}
	}

	async exec(name: string, command: string[]): Promise<number> {
		if (!this.#container(name).running) {
			throw new ContainerEngineError(`${name} is not running`, 409);
		}
		this.events.push(`exec ${name} ${command.join(" ")}`);
		return this.execExitCodes.shift() ?? 0;
	}

	/** Answers 304, as Docker does, for a container that has stopped. */
	async stopContainer(name: string, seconds: number): Promise<void> {
		if (!this.#container(name).running) {
			throw new ContainerEngineError(`${name} has stopped already`, 304);
		}
		this.events.push(`stop ${name} ${seconds}`);
		this.exit(name, 143);
	}

	async removeContainer(name: string): Promise<void> {
		const container = this.#container(name);
		if (container.running) this.exit(name, 137);
		this.containers.delete(name);
		this.removed.set(name, container);
		this.events.push(`remove ${name}`);
	}

	/** Resolves when any container prints or exits. */
	#nextChange(): Promise<void> {
		return new Promise((resolve) => this.#waiting.push(resolve));
	}

	#changed(): void {
		const waiting = this.#waiting;
		this.#waiting = [];
		for (const resolve of waiting) resolve();
	}

	#container(name: string): FakeContainer {
		const container = this.containers.get(name);
		if (!container) throw notFound(name);
		return container;
	}
}

/** Whether the labels match a filter: `key`, or `key=value`. */
function hasLabel(labels: Labels, filter: string): boolean {
	const [key = "", value] = filter.split("=");
	return value === undefined ? key in labels : labels[key] === value;
}

function notFound(name: string): ContainerEngineError {
	return new ContainerEngineError(`No such container or volume: ${name}`, 404);
}

function conflict(name: string): ContainerEngineError {
	return new ContainerEngineError(`${name} is in use`, 409);
}
