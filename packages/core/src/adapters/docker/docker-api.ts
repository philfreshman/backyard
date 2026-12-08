/**
 * The calls `DockerEngine` makes to Docker, one function per operation, so
 * its tests can put a fake Docker in their place (`FakeDocker`). Every call
 * throws a `ContainerEngineError` that names the request and Docker's
 * answer; its status is Docker's HTTP status, such as 404 for a container
 * or volume that is gone.
 */
export interface DockerApi {
	/** Throws when Docker does not answer within `timeoutMs`. */
	ping(timeoutMs: number): Promise<void>;
	hasImage(reference: string): Promise<boolean>;
	pullImage(reference: string): Promise<void>;
	/** Creates a volume; one of that name that exists already is kept. */
	createVolume(name: string, labels: Labels): Promise<void>;
	/** The volumes with a label, given as `key` or `key=value`. */
	listVolumes(label: string): Promise<Volume[]>;
	removeVolume(name: string): Promise<void>;
	/** Creates a container and starts it. */
	runContainer(name: string, settings: ContainerSettings): Promise<void>;
	/** The containers with a label, given as `key` or `key=value`. */
	listContainers(label: string): Promise<Container[]>;
	/** Whether the container runs; undefined when there is none. */
	isRunning(name: string): Promise<boolean | undefined>;
	/** Waits until the container has exited, and answers its exit code. */
	waitForExit(name: string): Promise<number>;
	/** The container's output, stdout and stderr, until it stops. */
	logs(name: string): AsyncIterable<string>;
	/** Runs a command in the container, and answers its exit code. */
	exec(name: string, command: string[], timeoutMs: number): Promise<number>;
	/** SIGTERM, then SIGKILL after `seconds`. */
	stopContainer(name: string, seconds: number): Promise<void>;
	/** Removes a container, running or not, with its anonymous volumes. */
	removeContainer(name: string): Promise<void>;
}

export type Labels = Record<string, string>;

/** What a container is created with. */
export interface ContainerSettings {
	image: string;
	/** Default: the image's user. */
	user?: string;
	/** Default: the image's entrypoint. */
	entrypoint?: string[];
	command: string[];
	env: Record<string, string>;
	labels: Labels;
	mounts: Mount[];
	/** `none`, or `container:<name>` to share its network. Default: Docker's. */
	network?: string;
	privileged: boolean;
}

export interface Mount {
	type: "volume" | "bind";
	/** A volume's name, or an absolute path of the Mac. */
	source: string;
	target: string;
	readOnly: boolean;
}

export interface Volume {
	name: string;
	labels: Labels;
}

export interface Container {
	name: string;
	labels: Labels;
	running: boolean;
	createdAt: Date;
}
