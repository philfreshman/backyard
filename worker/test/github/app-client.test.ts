import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { decodeBase64Url } from "../../src/encoding";
import { GitHubApiError, GitHubAppClient } from "../../src/github/app-client";
import { mockGlobalFetch } from "../support/global-fetch";
import { createRsaKey, type RsaKey } from "../support/rsa";

const NOW = 1_800_000_000_000;
let key: RsaKey;

beforeAll(async () => {
    key = await createRsaKey();
});

afterEach(() => {
    vi.restoreAllMocks();
});

const runPayload = {
    id: 42,
    run_attempt: 2,
    event: "push",
    name: "Deploy by @mallory",
    path: ".github/workflows/ci.yml@refs/heads/main",
    actor: { id: 1001, login: "octocat" },
    triggering_actor: { id: 1001, login: "octocat" },
    repository: { id: 7, full_name: "octo/repo" },
    head_repository: { id: 7, full_name: "octo/repo" },
};

function fakeGitHub(overrides: Record<string, Response> = {}) {
    const requests: Request[] = [];
    const replies: Record<string, () => Response> = {
        "GET /repos/octo/repo/installation": () => Response.json({ id: 555 }),
        "POST /app/installations/555/access_tokens": () =>
            Response.json({ token: "ghs_installation" }, { status: 201 }),
        "GET /repos/octo/repo/actions/runs/42": () => Response.json(runPayload),
        "POST /repos/octo/repo/actions/runs/42/cancel": () => Response.json({}, { status: 202 }),
        "POST /repos/octo/repo/actions/runs/42/rerun": () => Response.json({}, { status: 201 }),
        "POST /repos/octo/repo/actions/runners/generate-jitconfig": () =>
            Response.json({ runner: { id: 23 }, encoded_jit_config: "encoded" }, { status: 201 }),
        "DELETE /repos/octo/repo/actions/runners/23": () => new Response(null, { status: 204 }),
    };
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        requests.push(request);
        const url = new URL(request.url);
        const route = `${request.method} ${url.pathname}`;
        return (
            overrides[route] ?? replies[route]?.() ?? new Response("unexpected", { status: 599 })
        );
    });
    return { fetchFn, requests };
}

const client = (fetchFn: typeof fetch, privateKey = key.pkcs1Pem) =>
    new GitHubAppClient({ appId: "123", privateKey }, fetchFn, () => NOW);

async function verifyAppJwt(authorization: string | null) {
    const token = authorization?.replace(/^Bearer /, "") ?? "";
    const [header, payload, signature] = token.split(".");
    const valid = await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        key.publicKey,
        decodeBase64Url(signature ?? "") ?? new Uint8Array(),
        new TextEncoder().encode(`${header}.${payload}`),
    );
    const decode = (part = "") =>
        JSON.parse(new TextDecoder().decode(decodeBase64Url(part) ?? new Uint8Array()));
    return { valid, header: decode(header), claims: decode(payload) };
}

describe("GitHubAppClient.fetchRun", () => {
    it("returns the run and the installation of its repository", async () => {
        const github = fakeGitHub();

        expect(await client(github.fetchFn).fetchRun("octo/repo", 42)).toEqual({
            installationId: 555,
            run: {
                id: 42,
                event: "push",
                actorId: 1001,
                triggeringActorId: 1001,
                triggeringActor: "octocat",
                repositoryId: 7,
                headRepositoryId: 7,
                attempt: 2,
                workflowFile: "ci.yml",
            },
        });
    });

    it("copes with a run whose attempt and workflow file GitHub leaves out", async () => {
        const { run_attempt: _attempt, path: _path, ...run } = runPayload;
        const github = fakeGitHub({
            "GET /repos/octo/repo/actions/runs/42": Response.json(run),
        });

        const answer = await client(github.fetchFn).fetchRun("octo/repo", 42);

        expect(answer.run.attempt).toBe(1);
        expect(answer.run).not.toHaveProperty("workflowFile");
    });

    it("uses the global fetch by default", async () => {
        mockGlobalFetch(fakeGitHub().fetchFn);
        const app = new GitHubAppClient({ appId: "123", privateKey: key.pkcs1Pem });

        expect(await app.fetchRun("octo/repo", 42)).toMatchObject({ installationId: 555 });
    });

    it.each([
        ["PKCS#1 (as GitHub hands it out)", () => key.pkcs1Pem],
        ["PKCS#8", () => key.pkcs8Pem],
    ])("authenticates as the App with an RS256 JWT from a %s key", async (_case, pem) => {
        const github = fakeGitHub();

        await client(github.fetchFn, pem()).fetchRun("octo/repo", 42);

        const jwt = await verifyAppJwt(github.requests[0]?.headers.get("authorization") ?? null);
        expect(jwt.valid).toBe(true);
        expect(jwt.header).toMatchObject({ alg: "RS256" });
        expect(jwt.claims).toEqual({ iss: "123", iat: NOW / 1000 - 60, exp: NOW / 1000 + 540 });
    });

    it("reads the run with an installation token limited to the repository", async () => {
        const github = fakeGitHub();

        await client(github.fetchFn).fetchRun("octo/repo", 42);

        const [, tokenRequest, runRequest] = github.requests;
        expect(await tokenRequest?.json()).toEqual({
            repositories: ["repo"],
            permissions: { actions: "read" },
        });
        expect(runRequest?.headers.get("authorization")).toBe("Bearer ghs_installation");
        expect(runRequest?.headers.get("user-agent")).toBe("backyard-ci");
    });

    it("reports a missing head repository (deleted fork) as null", async () => {
        const github = fakeGitHub({
            "GET /repos/octo/repo/actions/runs/42": Response.json({
                ...runPayload,
                event: "pull_request",
                head_repository: null,
            }),
        });

        const { run } = await client(github.fetchFn).fetchRun("octo/repo", 42);

        expect(run.headRepositoryId).toBeNull();
    });

    it("fails when GitHub answers with an error", async () => {
        const github = fakeGitHub({
            "GET /repos/octo/repo/installation": new Response("not found", { status: 404 }),
        });

        await expect(client(github.fetchFn).fetchRun("octo/repo", 42)).rejects.toThrow(/404/);
    });

    it("rejects a repository name that isn't owner/name", async () => {
        await expect(client(fakeGitHub().fetchFn).fetchRun("../../app", 42)).rejects.toThrow(
            /repository/,
        );
    });
});

describe("GitHubAppClient.isRunOver", () => {
    const RUN = "GET /repos/octo/repo/actions/runs/42";
    const isOver = (overrides: Record<string, Response>) =>
        client(fakeGitHub(overrides).fetchFn).isRunOver("octo/repo", 42);

    it.each([
        ["completed", true],
        ["in_progress", false],
        ["queued", false],
        ["waiting", false],
    ])("tells whether a run that is %s can still get jobs", async (status, over) => {
        expect(await isOver({ [RUN]: Response.json({ ...runPayload, status }) })).toBe(over);
    });

    it("takes a run that is gone as over", async () => {
        expect(await isOver({ [RUN]: new Response("not found", { status: 404 }) })).toBe(true);
    });

    it("fails when GitHub can't answer", async () => {
        await expect(isOver({ [RUN]: new Response("", { status: 503 }) })).rejects.toThrow(/503/);
    });
});

describe("GitHubAppClient.createJitConfig", () => {
    const jitRequest = {
        installationId: 555,
        repository: "octo/repo",
        runnerName: "backyard-42-9001",
        label: "backyard-42",
    };

    it("returns the encoded JIT config and the runner's ID", async () => {
        expect(await client(fakeGitHub().fetchFn).createJitConfig(jitRequest)).toEqual({
            runnerId: 23,
            jitConfig: "encoded",
        });
    });

    it("registers a runner with exactly the run's label", async () => {
        const github = fakeGitHub();

        await client(github.fetchFn).createJitConfig(jitRequest);

        const generate = github.requests.at(-1);
        expect(generate?.headers.get("authorization")).toBe("Bearer ghs_installation");
        expect(await generate?.json()).toEqual({
            name: "backyard-42-9001",
            runner_group_id: 1,
            labels: ["backyard-42"],
            work_folder: "_work",
        });
    });

    it("uses an installation token limited to the repository and administration:write", async () => {
        const github = fakeGitHub();

        await client(github.fetchFn).createJitConfig(jitRequest);

        const [tokenRequest] = github.requests;
        expect((await verifyAppJwt(tokenRequest?.headers.get("authorization") ?? null)).valid).toBe(
            true,
        );
        expect(tokenRequest?.url).toBe(
            "https://api.github.com/app/installations/555/access_tokens",
        );
        expect(await tokenRequest?.json()).toEqual({
            repositories: ["repo"],
            permissions: { administration: "write" },
        });
    });

    it("fails when GitHub refuses", async () => {
        const github = fakeGitHub({
            "POST /repos/octo/repo/actions/runners/generate-jitconfig": new Response("conflict", {
                status: 409,
            }),
        });

        await expect(client(github.fetchFn).createJitConfig(jitRequest)).rejects.toThrow(/409/);
    });

    it("rejects a repository name that isn't owner/name", async () => {
        await expect(
            client(fakeGitHub().fetchFn).createJitConfig({ ...jitRequest, repository: "a/b/c" }),
        ).rejects.toThrow(/repository/);
    });
});

describe("GitHubAppClient.deleteRunner", () => {
    const runner = { installationId: 555, repository: "octo/repo", runnerId: 23 };

    it("removes the runner with a repository-scoped administration:write token", async () => {
        const github = fakeGitHub();

        await client(github.fetchFn).deleteRunner(runner);

        const [tokenRequest, deleteRequest] = github.requests;
        expect(await tokenRequest?.json()).toEqual({
            repositories: ["repo"],
            permissions: { administration: "write" },
        });
        expect(deleteRequest?.method).toBe("DELETE");
        expect(deleteRequest?.url).toBe(
            "https://api.github.com/repos/octo/repo/actions/runners/23",
        );
        expect(deleteRequest?.headers.get("authorization")).toBe("Bearer ghs_installation");
    });

    it("fails when GitHub refuses", async () => {
        const github = fakeGitHub({
            "DELETE /repos/octo/repo/actions/runners/23": new Response("busy", { status: 422 }),
        });

        await expect(client(github.fetchFn).deleteRunner(runner)).rejects.toThrow(/422/);
    });
});

describe("GitHubAppClient cancelling and re-running", () => {
    const run = { installationId: 555, repository: "octo/repo", runId: 42 };

    it("cancels a run with an actions:write token for the repository", async () => {
        const github = fakeGitHub();

        expect(await client(github.fetchFn).cancelRun(run)).toBe("done");

        const [tokenRequest, cancel] = github.requests;
        expect(await tokenRequest?.json()).toEqual({
            repositories: ["repo"],
            permissions: { actions: "write" },
        });
        expect(cancel?.url).toBe("https://api.github.com/repos/octo/repo/actions/runs/42/cancel");
        expect(cancel?.headers.get("authorization")).toBe("Bearer ghs_installation");
    });

    it("treats cancelling a run that already finished as done", async () => {
        const github = fakeGitHub({
            "POST /repos/octo/repo/actions/runs/42/cancel": new Response("completed", {
                status: 409,
            }),
        });

        expect(await client(github.fetchFn).cancelRun(run)).toBe("done");
    });

    it("re-runs the whole run", async () => {
        const github = fakeGitHub();

        expect(await client(github.fetchFn).rerunRun(run)).toBe("done");
        expect(github.requests.at(-1)?.url).toBe(
            "https://api.github.com/repos/octo/repo/actions/runs/42/rerun",
        );
    });

    it.each([403, 409])(
        "asks to retry a re-run GitHub refuses with %i (still running)",
        async (status) => {
            const github = fakeGitHub({
                "POST /repos/octo/repo/actions/runs/42/rerun": new Response("in progress", {
                    status,
                }),
            });

            expect(await client(github.fetchFn).rerunRun(run)).toBe("retry");
        },
    );

    it("fails on other errors", async () => {
        const github = fakeGitHub({
            "POST /repos/octo/repo/actions/runs/42/cancel": new Response("down", { status: 502 }),
        });

        await expect(client(github.fetchFn).cancelRun(run)).rejects.toThrow(/502/);
    });
});

describe("GitHubAppClient.listRepositories", () => {
    const page = (count: number, offset = 0) =>
        Response.json({
            total_count: 101,
            repositories: Array.from({ length: count }, (_, i) => ({
                full_name: `octo/r${offset + i}`,
            })),
        });

    it("reads every page with a metadata:read installation token", async () => {
        const github = fakeGitHub();
        const pages = [page(100), page(1, 100)];
        const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const request = new Request(input, init);
            if (new URL(request.url).pathname === "/installation/repositories") {
                github.requests.push(request);
                return pages.shift() ?? new Response("too many pages", { status: 599 });
            }
            return github.fetchFn(request);
        });

        const repositories = await client(fetchFn).listRepositories(555);

        expect(repositories).toHaveLength(101);
        expect(repositories[0]).toBe("octo/r0");
        expect(repositories.at(-1)).toBe("octo/r100");
        const tokenRequest = github.requests.find((r) => r.url.endsWith("/access_tokens"));
        expect(await tokenRequest?.json()).toEqual({ permissions: { metadata: "read" } });
        const listed = github.requests.filter((r) => r.url.includes("/installation/repositories"));
        expect(listed.map((r) => new URL(r.url).search)).toEqual([
            "?per_page=100&page=1",
            "?per_page=100&page=2",
        ]);
        expect(listed[0]?.headers.get("authorization")).toBe("Bearer ghs_installation");
    });

    it("fails when GitHub refuses", async () => {
        const github = fakeGitHub({
            "GET /installation/repositories": new Response("gone", { status: 404 }),
        });

        await expect(client(github.fetchFn).listRepositories(555)).rejects.toThrow(/404/);
    });
});

describe("GitHubAppClient.readWorkflows", () => {
    const DIRECTORY = "GET /repos/octo/repo/contents/.github/workflows";
    const ROOT = "GET /repos/octo/repo/contents/";
    const entry = (name: string, overrides: object = {}) => ({
        type: "file",
        name,
        size: 10,
        sha: `sha-${name}`,
        ...overrides,
    });

    /** GitHub with these entries in `.github/workflows` and `text of <sha>` as every file's text. */
    function fakeRepository(entries: object[], overrides: Record<string, Response> = {}) {
        const github = fakeGitHub({
            "POST /app/installations/555/access_tokens": Response.json(
                {
                    token: "ghs_installation",
                    repositories: [{ full_name: "octo/repo", default_branch: "trunk" }],
                },
                { status: 201 },
            ),
            [DIRECTORY]: Response.json(entries),
            [ROOT]: Response.json([]),
            ...overrides,
        });
        const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const request = new Request(input, init);
            const blob = new URL(request.url).pathname.match(
                /^\/repos\/octo\/repo\/git\/blobs\/(.+)$/,
            );
            if (!blob || overrides[`GET ${new URL(request.url).pathname}`])
                return github.fetchFn(request);
            github.requests.push(request);
            return new Response(`text of ${blob[1]}`);
        });
        return { fetchFn, requests: github.requests };
    }

    const readFolder = (fetchFn: typeof fetch) => client(fetchFn).readWorkflows(555, "octo/repo");
    const read = async (fetchFn: typeof fetch) => (await readFolder(fetchFn))?.files;

    it("names the default branch the files are from", async () => {
        const github = fakeRepository([entry("ci.yml")]);

        expect(await readFolder(github.fetchFn)).toMatchObject({ defaultBranch: "trunk" });
    });

    it("keeps a byte order mark, so the app gets the file as it is", async () => {
        const github = fakeRepository([entry("ci.yml")], {
            "GET /repos/octo/repo/git/blobs/sha-ci.yml": new Response("\ufeffon: push"),
        });

        expect(await read(github.fetchFn)).toEqual([{ name: "ci.yml", text: "\ufeffon: push" }]);
    });

    it("returns the text of every workflow file", async () => {
        const github = fakeRepository([entry("ci.yml"), entry("release.yaml")]);

        expect(await read(github.fetchFn)).toEqual([
            { name: "ci.yml", text: "text of sha-ci.yml" },
            { name: "release.yaml", text: "text of sha-release.yaml" },
        ]);
    });

    describe("in a repository without workflows", () => {
        const project = async (root: object[], overrides: Record<string, Response> = {}) => {
            const github = fakeRepository([], { [ROOT]: Response.json(root), ...overrides });
            return {
                project: (await readFolder(github.fetchFn))?.project,
                requests: github.requests,
            };
        };

        it("names only the files that say something about the language", async () => {
            const { project: found, requests } = await project([
                entry("Cargo.toml"),
                entry("customers.csv"),
                entry("go.mod", { type: "dir" }),
                entry(".env"),
            ]);

            expect(found).toEqual({ files: ["Cargo.toml"] });
            expect(requests).toHaveLength(3); // the token and the two folders, but no file
        });

        it("reads package.json, and no other file", async () => {
            const { project: found, requests } = await project([
                entry("package.json"),
                entry("pnpm-lock.yaml"),
            ]);

            expect(found).toEqual({
                files: ["package.json", "pnpm-lock.yaml"],
                packageJson: "text of sha-package.json",
            });
            expect(requests).toHaveLength(4);
        });

        it("doesn't read a very large package.json", async () => {
            const { project: found } = await project([
                entry("package.json", { size: 256 * 1024 + 1 }),
            ]);

            expect(found).toEqual({ files: ["package.json"] });
        });

        it("finds nothing in an empty repository", async () => {
            const { project: found } = await project([], {
                [ROOT]: new Response("This repository is empty.", { status: 404 }),
            });

            expect(found).toEqual({ files: [] });
        });

        it("fails when GitHub refuses the listing", async () => {
            const refused = project([], { [ROOT]: new Response("no", { status: 503 }) });

            await expect(refused).rejects.toMatchObject({ status: 503 });
        });
    });

    describe("in a repository with workflows", () => {
        const ROOT_ENTRIES = [
            entry("package.json"),
            entry("customers.csv"),
            entry("go.mod", { type: "dir" }),
        ];

        it("names the files that say something about the language, and reads none", async () => {
            const github = fakeRepository([entry("ci.yml")], {
                [ROOT]: Response.json(ROOT_ENTRIES),
            });

            expect(await readFolder(github.fetchFn)).toEqual({
                defaultBranch: "trunk",
                files: [{ name: "ci.yml", text: "text of sha-ci.yml" }],
                project: { files: ["package.json"] },
            });
            const blobs = github.requests.filter(({ url }) => url.includes("/git/blobs/"));
            expect(blobs.map(({ url }) => url.split("/").at(-1))).toEqual(["sha-ci.yml"]);
        });

        it("names them too if every workflow was too large to read", async () => {
            const github = fakeRepository([entry("huge.yml", { size: 256 * 1024 + 1 })], {
                [ROOT]: Response.json(ROOT_ENTRIES),
            });

            expect(await readFolder(github.fetchFn)).toMatchObject({
                files: [{ name: "huge.yml", skipped: "too_large" }],
                project: { files: ["package.json"] },
            });
        });

        it("still answers when GitHub refuses the listing of the main folder", async () => {
            const log = vi.spyOn(console, "error").mockImplementation(() => {});
            const github = fakeRepository([entry("ci.yml")], {
                [ROOT]: new Response("no", { status: 503 }),
            });

            const folder = await readFolder(github.fetchFn);

            expect(folder?.files).toEqual([{ name: "ci.yml", text: "text of sha-ci.yml" }]);
            expect(folder?.project).toBeUndefined();
            expect(log).toHaveBeenCalledOnce();
            expect(log.mock.calls.flat().join(" ")).toContain("503");
            expect(log.mock.calls.flat().join(" ")).not.toContain("octo/repo");
        });
    });

    it("uses a token that can only read the contents of this repository", async () => {
        const github = fakeRepository([entry("ci.yml")]);

        await read(github.fetchFn);

        const [tokenRequest, ...reads] = github.requests;
        expect(await tokenRequest?.json()).toEqual({
            repositories: ["repo"],
            permissions: { contents: "read" },
        });
        expect(reads.map((request) => request.method)).toEqual(["GET", "GET", "GET"]);
        const blob = reads.find(({ url }) => url.includes("/git/blobs/"));
        expect(blob?.headers.get("authorization")).toBe("Bearer ghs_installation");
        expect(blob?.headers.get("accept")).toBe("application/vnd.github.raw+json");
    });

    it("leaves out everything that isn't a workflow file", async () => {
        const github = fakeRepository([
            entry("README.md"),
            entry("shared", { type: "dir" }),
            entry("link.yml", { type: "symlink" }),
            entry("ci.yml"),
        ]);

        expect(await read(github.fetchFn)).toEqual([
            { name: "ci.yml", text: "text of sha-ci.yml" },
        ]);
    });

    it.each([
        ["has no workflow folder", new Response("not found", { status: 404 })],
        ["has a file in its place", Response.json({ type: "file", name: "workflows" })],
    ])("finds nothing when the repository %s", async (_case, listing) => {
        const github = fakeRepository([], { [DIRECTORY]: listing });

        expect(await read(github.fetchFn)).toEqual([]);
    });

    it("names large files without reading them", async () => {
        const github = fakeRepository([
            entry("ci.yml", { size: 256 * 1024 }),
            entry("huge.yml", { size: 256 * 1024 + 1 }),
        ]);

        expect(await read(github.fetchFn)).toEqual([
            { name: "ci.yml", text: "text of sha-ci.yml" },
            { name: "huge.yml", skipped: "too_large" },
        ]);
        expect(github.requests.some((request) => request.url.includes("sha-huge.yml"))).toBe(false);
    });

    it("reads at most 40 files", async () => {
        const names = Array.from({ length: 42 }, (_, i) => `w${i}.yml`);
        const github = fakeRepository(names.map((name) => entry(name)));

        const files = (await read(github.fetchFn)) ?? [];

        expect(files).toHaveLength(42);
        expect(files.filter((file) => "text" in file)).toHaveLength(40);
        expect(files.at(-1)).toEqual({ name: "w41.yml", skipped: "too_many_files" });
        expect(github.requests).toHaveLength(43); // the token, the two folders and 40 files
    });

    it("reads at most 2 MiB in total", async () => {
        const names = Array.from({ length: 9 }, (_, i) => `w${i}.yml`);
        const github = fakeRepository(names.map((name) => entry(name, { size: 256 * 1024 })));

        const files = (await read(github.fetchFn)) ?? [];

        expect(files.filter((file) => "text" in file)).toHaveLength(8);
        expect(files.at(-1)).toEqual({ name: "w8.yml", skipped: "too_large" });
    });

    it("reports a repository the installation doesn't cover", async () => {
        const tokens = "POST /app/installations/555/access_tokens";
        const refused = fakeRepository([], { [tokens]: new Response("no", { status: 422 }) });
        // The token request takes only the name, so another owner's repository could answer for it.
        const otherOwner = fakeRepository([], {
            [tokens]: Response.json({ token: "t", repositories: [{ full_name: "other/repo" }] }),
        });

        expect(await readFolder(refused.fetchFn)).toBeUndefined();
        expect(await readFolder(otherOwner.fetchFn)).toBeUndefined();
        expect(otherOwner.requests).toHaveLength(1);
    });

    it.each([
        ["listing", DIRECTORY],
        ["a file", "GET /repos/octo/repo/git/blobs/sha-ci.yml"],
    ])("fails when GitHub refuses %s", async (_case, route) => {
        const github = fakeRepository([entry("ci.yml")], {
            [route]: new Response("secret text", { status: 503 }),
        });

        const error = await read(github.fetchFn).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(GitHubApiError);
        expect(error).toMatchObject({ status: 503 });
        expect(String(error)).not.toContain("secret text");
    });

    it("rejects a repository name that isn't owner/name", async () => {
        await expect(client(fakeGitHub().fetchFn).readWorkflows(555, "../../app")).rejects.toThrow(
            /repository/,
        );
    });
});

describe("GitHubAppClient and runs on GitHub", () => {
    const TOKENS = "POST /app/installations/555/access_tokens";
    const ATTEMPT = "GET /repos/octo/repo/actions/runs/42/attempts/2/jobs";
    const JOB = "GET /repos/octo/repo/actions/jobs/7";
    const LOGS = `${JOB}/logs`;
    const ADDRESS = "https://logs.blob.core.windows.net/job-logs.txt?sig=correct-horse";
    const job = {
        id: 7,
        name: "test",
        status: "completed",
        conclusion: "failure",
        started_at: "2027-01-15T08:00:00Z",
        completed_at: "2027-01-15T08:01:00Z",
        runner_name: "GitHub Actions 3",
        steps: [
            {
                number: 1,
                name: "Set up job",
                status: "completed",
                conclusion: "success",
                started_at: "2027-01-15T08:00:00Z",
                completed_at: "2027-01-15T08:00:02Z",
            },
            { number: 2, name: "Deploy", status: "completed", conclusion: "skipped" },
        ],
    };
    const runJob = {
        jobId: 7,
        name: "test",
        status: "completed",
        conclusion: "failure",
        startedAt: NOW,
        completedAt: NOW + 60_000,
    };
    const redirect = (headers: HeadersInit = { location: ADDRESS }) =>
        new Response(null, { status: 302, headers });

    const listJobs = (fetchFn: typeof fetch, attempt?: number) =>
        client(fetchFn).listRunJobs(555, { repository: "octo/repo", runId: 42, attempt });
    const findLog = (fetchFn: typeof fetch) =>
        client(fetchFn).jobLogAddress(555, { repository: "octo/repo", jobId: 7 });

    describe("listing the jobs", () => {
        it("reads what the user needs to choose one", async () => {
            const github = fakeGitHub({
                [ATTEMPT]: Response.json({ total_count: 1, jobs: [job] }),
            });

            expect(await listJobs(github.fetchFn, 2)).toEqual({ jobs: [runJob], total: 1 });
        });

        it("leaves out what a job that hasn't started doesn't have", async () => {
            const waiting = { id: 8, name: "later", status: "queued", conclusion: null };
            const github = fakeGitHub({
                "GET /repos/octo/repo/actions/runs/42/jobs": Response.json({
                    total_count: 1,
                    jobs: [waiting],
                }),
            });

            expect(await listJobs(github.fetchFn)).toEqual({
                jobs: [{ jobId: 8, name: "later", status: "queued" }],
                total: 1,
            });
        });

        it("reads at most five pages", async () => {
            const github = fakeGitHub();
            const full = { total_count: 900, jobs: Array.from({ length: 100 }, () => job) };
            const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
                new URL(new Request(input, init).url).pathname.endsWith("/jobs")
                    ? Response.json(full)
                    : github.fetchFn(input, init),
            );

            const answer = await listJobs(fetchFn, 2);

            expect(answer).toMatchObject({ total: 900 });
            expect(answer).toHaveProperty("jobs.length", 500);
            expect(fetchFn).toHaveBeenCalledTimes(6); // the token and five pages
        });

        it("says when GitHub doesn't know the attempt", async () => {
            const github = fakeGitHub({ [ATTEMPT]: new Response("no", { status: 404 }) });

            expect(await listJobs(github.fetchFn, 2)).toBe("gone");
        });
    });

    describe("finding a log", () => {
        it("returns the address, the job and its steps", async () => {
            const github = fakeGitHub({ [JOB]: Response.json(job), [LOGS]: redirect() });

            expect(await findLog(github.fetchFn)).toEqual({
                address: ADDRESS,
                job: runJob,
                steps: [
                    {
                        name: "Set up job",
                        conclusion: "success",
                        startedAt: NOW,
                        completedAt: NOW + 2000,
                    },
                    { name: "Deploy", conclusion: "skipped" },
                ],
            });
        });

        it("doesn't go to the address itself", async () => {
            const github = fakeGitHub({ [JOB]: Response.json(job), [LOGS]: redirect() });

            await findLog(github.fetchFn);

            const last = github.requests.at(-1);
            expect(last?.redirect).toBe("manual");
            expect(last?.url).toBe("https://api.github.com/repos/octo/repo/actions/jobs/7/logs");
        });

        it.each([404, 410])("says that the log is gone after a %i", async (status) => {
            const github = fakeGitHub({
                [JOB]: Response.json(job),
                [LOGS]: new Response("no", { status }),
            });

            expect(await findLog(github.fetchFn)).toBe("gone");
        });

        it("says that the job is gone", async () => {
            const github = fakeGitHub({ [JOB]: new Response("no", { status: 404 }) });

            expect(await findLog(github.fetchFn)).toBe("gone");
        });

        it("doesn't ask for the log of a job that is still running", async () => {
            const github = fakeGitHub({
                [JOB]: Response.json({ ...job, status: "in_progress", conclusion: null }),
            });

            expect(await findLog(github.fetchFn)).toBe("not_finished");
            expect(github.requests).toHaveLength(2);
        });

        it.each([
            ["refuses", new Response("secret text", { status: 503 })],
            ["names no address", redirect({})],
            ["sends the log itself", new Response("secret text")],
        ])("fails when GitHub %s", async (_case, response) => {
            const github = fakeGitHub({ [JOB]: Response.json(job), [LOGS]: response });

            const error = await findLog(github.fetchFn).catch((e: unknown) => e);

            expect(error).toBeInstanceOf(GitHubApiError);
            expect(String(error)).not.toContain("secret text");
        });
    });

    describe.each([
        ["listing jobs", (fetchFn: typeof fetch) => listJobs(fetchFn, 2)],
        ["finding a log", findLog],
    ])("%s", (_case, ask) => {
        it("uses a token that can only read the runs of this repository", async () => {
            const github = fakeGitHub({
                [ATTEMPT]: Response.json({ total_count: 0, jobs: [] }),
                [JOB]: Response.json(job),
                [LOGS]: redirect(),
            });

            await ask(github.fetchFn);

            expect(await github.requests[0]?.json()).toEqual({
                repositories: ["repo"],
                permissions: { actions: "read" },
            });
        });

        it("reports a repository the installation doesn't cover, without asking for it", async () => {
            const refused = fakeGitHub({ [TOKENS]: new Response("no", { status: 422 }) });
            const otherOwner = fakeGitHub({
                [TOKENS]: Response.json({
                    token: "t",
                    repositories: [{ full_name: "other/repo" }],
                }),
            });

            expect(await ask(refused.fetchFn)).toBeUndefined();
            expect(await ask(otherOwner.fetchFn)).toBeUndefined();
            expect(refused.requests).toHaveLength(1);
            expect(otherOwner.requests).toHaveLength(1);
        });
    });

    it("rejects a repository name that isn't owner/name", async () => {
        const app = client(fakeGitHub().fetchFn);

        await expect(app.listRunJobs(555, { repository: "../x", runId: 1 })).rejects.toThrow();
        await expect(app.jobLogAddress(555, { repository: "../x", jobId: 1 })).rejects.toThrow();
    });
});
