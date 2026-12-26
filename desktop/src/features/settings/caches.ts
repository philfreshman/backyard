import type { CacheGroup, CacheGroupSize, CacheSizes, ClearedCaches, EngineApi } from "../../api";
import { required } from "../../shared/dom";
import { formatBytes } from "../../shared/format-bytes";

/** The repositories' cache volumes: their size, and clearing them. */
export async function mountCaches(root: HTMLElement, api: EngineApi): Promise<void> {
    const note = required(root, "[data-caches-note]");
    const size = (group: CacheGroup) => required(root, `[data-cache="${group}"] [data-cache-size]`);

    const show = (sizes: CacheSizes) => {
        size("tools").textContent = cacheSizeLabel(sizes.tools);
        size("gitAndPackages").textContent = cacheSizeLabel(sizes.gitAndPackages);
    };
    const refresh = () =>
        api.cacheSizes().then(show, (error: unknown) => {
            note.textContent = `Could not read caches: ${String(error)}`;
        });

    for (const group of ["tools", "gitAndPackages"] as const) {
        required(root, `[data-cache="${group}"] button`).addEventListener("click", () => {
            api.clearCache(group).then(
                (cleared) => {
                    note.textContent = clearedLabel(cleared);
                    return refresh();
                },
                (error: unknown) => {
                    note.textContent = `Could not clear: ${String(error)}`;
                },
            );
        });
    }
    await api.onCachesChanged(() => {
        refresh();
    });
    refresh();
}

export function cacheSizeLabel({ volumes, size }: CacheGroupSize): string {
    if (volumes === 0) return "Empty";
    return size === null ? "Size unknown" : formatBytes(size);
}

export function clearedLabel({ removed, inUse }: ClearedCaches): string {
    if (inUse === 0) return removed === 0 ? "Nothing to clear" : "Cleared";
    const busy = inUse === 1 ? "1 cache is" : `${inUse} caches are`;
    return `Cleared what no job uses; ${busy} in use by a running job and stayed`;
}
