import { describe, expect, it } from "vitest";

/** What each part of the window may import, besides its own files. docs/window.md explains it. */
const ALLOWED: Record<string, string[]> = {
    main: ["api", "app", "styles"],
    app: [
        "api",
        "shared",
        "features/dashboard",
        "features/guide",
        "features/runs",
        "features/settings",
        "features/updates",
        "features/workflows",
    ],
    "features/dashboard": ["api", "shared", "features/updates", "features/workflows"],
    "features/guide": ["api", "shared", "features/workflows"],
    "features/runs": ["api", "shared", "features/workflows"],
    "features/settings": ["api", "shared", "features/updates"],
    "features/updates": ["api", "shared"],
    "features/workflows": ["api", "shared"],
    shared: ["api"],
    api: [],
};

/** The others get the calls to the app as a parameter, so that tests can pass a fake. */
const MAY_CALL_THE_APP = ["main", "api"];
const MAY_USE_TAURI = ["api"];

const SOURCES = import.meta.glob<string>("../src/**/*.ts", {
    query: "?raw",
    import: "default",
    eager: true,
});

const IMPORT = /^(?:import|export)\s+(?<type>type\s)?(?:[^;"]*?\sfrom\s+)?"(?<target>[^"]+)"/gm;
/** `import("…")` in the middle of the code. */
const LATE_IMPORT = /\bimport\(\s*"(?<target>[^"]+)"/g;

function violations(path: string, source: string): string[] {
    const part = partOf(path);
    const imports = [...source.matchAll(IMPORT), ...source.matchAll(LATE_IMPORT)];
    return imports.flatMap(({ groups }) => {
        const problem = problemWith(part, path, groups!.target!, groups!.type !== undefined);
        return problem ? [`${path}: ${problem}`] : [];
    });
}

function problemWith(part: string, path: string, target: string, isType: boolean): string | null {
    if (!target.startsWith(".")) {
        return MAY_USE_TAURI.includes(part) ? null : `${part} uses the package ${target}`;
    }
    const imported = partOf(resolve(path, target));
    if (imported === part) return null;
    if (!ALLOWED[part]?.includes(imported)) return `${part} uses ${imported}`;
    if (imported === "api" && !isType && !MAY_CALL_THE_APP.includes(part)) {
        return `${part} uses more than types of api`;
    }
    return null;
}

/** `features/runs/job-log` is in `features/runs`, `api/index` in `api`, and `main` in `main`. */
function partOf(path: string): string {
    const [first, second] = path.replace(/\.ts$/, "").split("/");
    return first === "features" ? `${first}/${second}` : first!;
}

function resolve(from: string, target: string): string {
    return new URL(target, `file:///${from}`).pathname.slice(1);
}

describe("the parts of the window", () => {
    it("import only what they may", () => {
        const files = Object.entries(SOURCES);

        expect(files.length).toBeGreaterThan(0);
        expect(
            files.flatMap(([path, source]) => violations(path.replace("../src/", ""), source)),
        ).toEqual([]);
    });

    it("are all known to this test", () => {
        const parts = new Set(
            Object.keys(SOURCES).map((path) => partOf(path.replace("../src/", ""))),
        );

        expect(parts).toEqual(new Set(Object.keys(ALLOWED)));
    });

    it.each([
        ["features/runs/job-log.ts", `import { Updates } from "../updates/updates";`],
        ["shared/dom.ts", `import type { Page } from "../features/runs/job-log";`],
        ["api/engine.ts", `export { element } from "../shared/dom";`],
        ["features/runs/job-log.ts", `import {\n    tauriApi,\n} from "../../api";`],
        ["features/runs/job-log.ts", `import { invoke } from "@tauri-apps/api/core";`],
        ["features/runs/job-log.ts", `    const { tauriApi } = await import("../../api");`],
        ["features/runs/job-log.ts", `import "../../styles/job-log.css";`],
    ])("may not break the rules, as %s would with %s", (path, source) => {
        expect(violations(path, source)).toHaveLength(1);
    });
});
