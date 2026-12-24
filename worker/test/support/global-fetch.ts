import { vi } from "vitest";

/**
 * Replaces the global `fetch`, and like the real one in Workers refuses to be called as a method
 * of another object (`this.fetchFn(…)`). A plain mock would hide that crash.
 */
export function mockGlobalFetch(handle: typeof fetch) {
    return vi.spyOn(globalThis, "fetch").mockImplementation(function (this: unknown, input, init) {
        if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
        return handle(input, init);
    });
}
