import type { CacheSizes, EngineApi, EngineChoice, EngineStatus } from "../../src/api";
import { imageApi } from "./images";
import { nothing } from "./nothing";

const ORBSTACK_SOCKET = "/Users/mira/.orbstack/run/docker.sock";

const ENGINES: EngineStatus["engines"] = [
    { kind: "orbstack", label: "OrbStack", socket: ORBSTACK_SOCKET },
    {
        kind: "docker-desktop",
        label: "Docker Desktop",
        socket: "/Users/mira/.docker/run/docker.sock",
    },
    { kind: "colima", label: "Colima", socket: null },
    { kind: "podman", label: "Podman", socket: null },
];

const statusOf = (choice: EngineChoice): EngineStatus => ({
    choice,
    engines: ENGINES,
    socket: socketOf(choice),
    health: {
        state: "healthy",
        product: "Docker Engine - Community",
        version: "29.0.1",
        apiVersion: "1.52",
    },
});

function socketOf(choice: EngineChoice): string | null {
    if (choice.mode === "auto") return ORBSTACK_SOCKET;
    if (choice.mode === "socket") return choice.path;
    return ENGINES.find(({ kind }) => kind === choice.kind)?.socket ?? null;
}

export function engineApi(): EngineApi {
    let status = statusOf({ mode: "auto" });
    let caches: CacheSizes = {
        tools: { volumes: 2, size: 1_240_000_000 },
        gitAndPackages: { volumes: 3, size: 386_000_000 },
    };
    return {
        ...imageApi(),
        engineStatus: async () => status,
        setEngine: async (choice) => {
            status = statusOf(choice);
            return status;
        },
        cacheSizes: async () => caches,
        clearCache: async (group) => {
            const { volumes } = caches[group];
            caches = { ...caches, [group]: { volumes: 0, size: 0 } };
            return { removed: volumes, inUse: 0 };
        },
        onCachesChanged: nothing,
    };
}
