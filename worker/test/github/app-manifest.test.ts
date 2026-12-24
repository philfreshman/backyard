import { describe, expect, it } from "vitest";
import { appManifest } from "../../src/github/app-manifest";

const workerUrl = "https://backyard-ci.example.workers.dev";

describe("appManifest", () => {
    const manifest = appManifest(workerUrl);

    it("requests exactly the repository permissions backyard-ci needs", () => {
        expect(manifest.default_permissions).toEqual({
            actions: "write",
            administration: "write",
            contents: "read",
            metadata: "read",
        });
    });

    it("names the App Backyard CI", () => {
        expect(manifest.name).toBe("Backyard CI");
    });

    it("subscribes only to workflow_job events", () => {
        expect(manifest.default_events).toEqual(["workflow_job"]);
    });

    it("sends webhooks to the worker", () => {
        expect(manifest.hook_attributes).toEqual({
            url: `${workerUrl}/github/webhook`,
            active: true,
        });
    });

    it("asks the installer to authorize so the worker learns their user ID", () => {
        expect(manifest.request_oauth_on_install).toBe(true);
        expect(manifest.callback_urls).toEqual([`${workerUrl}/github/setup`]);
        expect(manifest.setup_url).toBe(`${workerUrl}/github/setup`);
    });

    it("can be installed by anyone who wants to opt in", () => {
        expect(manifest.public).toBe(true);
    });

    it("ignores a trailing slash on the worker URL", () => {
        expect(appManifest(`${workerUrl}/`).hook_attributes.url).toBe(
            `${workerUrl}/github/webhook`,
        );
    });

    it("rejects a worker URL that is not https", () => {
        expect(() => appManifest("http://backyard-ci.example.workers.dev")).toThrow(/https/);
    });
});
