import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { decodeBase64Url } from "../../src/encoding";
import { GitHubAppClient } from "../../src/github/app-client";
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
  event: "push",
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
    return overrides[route] ?? replies[route]?.() ?? new Response("unexpected", { status: 599 });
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
      },
    });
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
    expect(tokenRequest?.url).toBe("https://api.github.com/app/installations/555/access_tokens");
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
    expect(deleteRequest?.url).toBe("https://api.github.com/repos/octo/repo/actions/runners/23");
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
      "POST /repos/octo/repo/actions/runs/42/cancel": new Response("completed", { status: 409 }),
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
        "POST /repos/octo/repo/actions/runs/42/rerun": new Response("in progress", { status }),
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
      repositories: Array.from({ length: count }, (_, i) => ({ full_name: `octo/r${offset + i}` })),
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
