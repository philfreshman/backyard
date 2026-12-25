import { beforeEach, describe, expect, it } from "vitest";
import {
    confirmLink,
    type LinkDependencies,
    LinkError,
    linkMessage,
    listRepositories,
    repositoriesMessage,
    startLink,
    unlink,
    unlinkMessage,
} from "../../src/links/flow";
import { StorageLinkStore } from "../../src/links/store";
import { createDevice } from "../support/device";
import { MemoryStorage } from "../support/memory-storage";

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;

let clock: number;
let deps: LinkDependencies;

beforeEach(() => {
    clock = NOW;
    deps = {
        store: new StorageLinkStore(new MemoryStorage()),
        resolveInstaller: async (code, installationId) => {
            if (code !== "good-code" || installationId !== 555) throw new LinkError(403, "nope");
            return 1001;
        },
        listRepositories: async (installationId) =>
            installationId === 555 ? ["octo/one", "octo/two"] : [],
        readWorkflows: async () => ({ files: [] }),
        listRunJobs: async () => "gone",
        jobLogAddress: async () => "gone",
        now: () => clock,
    };
});

async function confirmWith(device: Awaited<ReturnType<typeof createDevice>>, nonce: string) {
    return confirmLink(
        {
            nonce,
            publicKey: device.publicKeyText,
            signature: await device.sign(linkMessage(nonce)),
        },
        deps,
    );
}

describe("startLink", () => {
    it("returns a fresh random nonce per installation", async () => {
        const first = await startLink({ installationId: 555, code: "good-code" }, deps);
        const second = await startLink({ installationId: 555, code: "good-code" }, deps);

        expect(first.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(first.nonce).not.toBe(second.nonce);
    });

    it("refuses when the installer can't be verified", async () => {
        await expect(startLink({ installationId: 555, code: "bad-code" }, deps)).rejects.toThrow(
            LinkError,
        );
    });
});

describe("confirmLink", () => {
    it("links the installation to the device and its owner", async () => {
        const device = await createDevice();
        const { nonce } = await startLink({ installationId: 555, code: "good-code" }, deps);

        const link = await confirmWith(device, nonce);

        expect(link).toEqual({ installationId: 555, deviceId: expect.any(String), ownerId: 1001 });
        expect(await deps.store.getLink(555)).toEqual(link);
        expect(await deps.store.getDevice(link.deviceId)).toEqual({ publicKey: device.publicKey });
    });

    it("can't be replayed with the same nonce", async () => {
        const device = await createDevice();
        const { nonce } = await startLink({ installationId: 555, code: "good-code" }, deps);
        await confirmWith(device, nonce);

        await expect(confirmWith(device, nonce)).rejects.toMatchObject({ status: 410 });
    });

    it("can't be replayed by another device either", async () => {
        const { nonce } = await startLink({ installationId: 555, code: "good-code" }, deps);
        await confirmWith(await createDevice(), nonce);

        await expect(confirmWith(await createDevice(), nonce)).rejects.toMatchObject({
            status: 410,
        });
    });

    it("refuses an expired nonce", async () => {
        const { nonce } = await startLink({ installationId: 555, code: "good-code" }, deps);
        clock += 11 * MINUTE;

        await expect(confirmWith(await createDevice(), nonce)).rejects.toMatchObject({
            status: 410,
        });
    });

    it("refuses an unknown nonce", async () => {
        await expect(confirmWith(await createDevice(), "made-up")).rejects.toMatchObject({
            status: 410,
        });
    });

    it("refuses a bad signature and keeps the nonce unusable", async () => {
        const device = await createDevice();
        const { nonce } = await startLink({ installationId: 555, code: "good-code" }, deps);

        await expect(
            confirmLink(
                { nonce, publicKey: device.publicKeyText, signature: await device.sign("other") },
                deps,
            ),
        ).rejects.toMatchObject({ status: 401 });
        await expect(confirmWith(device, nonce)).rejects.toMatchObject({ status: 410 });
        expect(await deps.store.getLink(555)).toBeUndefined();
    });

    it("moves an installation to the device that confirms a new link", async () => {
        const [oldDevice, newDevice] = [await createDevice(), await createDevice()];
        await confirmWith(
            oldDevice,
            (await startLink({ installationId: 555, code: "good-code" }, deps)).nonce,
        );

        const link = await confirmWith(
            newDevice,
            (await startLink({ installationId: 555, code: "good-code" }, deps)).nonce,
        );

        expect((await deps.store.getLink(555))?.deviceId).toBe(link.deviceId);
    });
});

describe("unlink", () => {
    async function linkedDevice() {
        const device = await createDevice();
        const { nonce } = await startLink({ installationId: 555, code: "good-code" }, deps);
        await confirmWith(device, nonce);
        return device;
    }

    const request = async (
        device: Awaited<ReturnType<typeof createDevice>>,
        timestamp = clock,
        installationId = 555,
    ) => ({
        installationId,
        publicKey: device.publicKeyText,
        timestamp,
        signature: await device.sign(unlinkMessage(installationId, timestamp)),
    });

    it("removes the mapping", async () => {
        const device = await linkedDevice();

        await unlink(await request(device), deps);

        expect(await deps.store.getLink(555)).toBeUndefined();
    });

    it("only lets the linked device unlink", async () => {
        await linkedDevice();
        const stranger = await createDevice();

        await expect(unlink(await request(stranger), deps)).rejects.toMatchObject({ status: 403 });
        expect(await deps.store.getLink(555)).toBeDefined();
    });

    it("refuses a bad signature", async () => {
        const device = await linkedDevice();
        const forged = { ...(await request(device)), signature: await device.sign("other") };

        await expect(unlink(forged, deps)).rejects.toMatchObject({ status: 401 });
    });

    it("refuses a stale request", async () => {
        const device = await linkedDevice();

        await expect(unlink(await request(device, clock - 6 * MINUTE), deps)).rejects.toMatchObject(
            {
                status: 401,
            },
        );
    });

    it("treats an installation that isn't linked as already unlinked", async () => {
        const device = await createDevice();

        await expect(unlink(await request(device), deps)).resolves.toBeUndefined();
    });
});

describe("listRepositories", () => {
    async function linkedDevice() {
        const device = await createDevice();
        const { nonce } = await startLink({ installationId: 555, code: "good-code" }, deps);
        await confirmWith(device, nonce);
        return device;
    }

    const request = async (
        device: Awaited<ReturnType<typeof createDevice>>,
        timestamp = clock,
        installationId = 555,
    ) => ({
        installationId,
        publicKey: device.publicKeyText,
        timestamp,
        signature: await device.sign(repositoriesMessage(installationId, timestamp)),
    });

    it("lists the installation's repositories for the linked device", async () => {
        const device = await linkedDevice();

        await expect(listRepositories(await request(device), deps)).resolves.toEqual({
            state: "linked",
            repositories: ["octo/one", "octo/two"],
        });
    });

    // Answers (not errors) the device can tell apart from a 404/403 of a worker without this route.
    it("tells another device only that the installation is linked elsewhere", async () => {
        await linkedDevice();

        await expect(listRepositories(await request(await createDevice()), deps)).resolves.toEqual({
            state: "linked_elsewhere",
        });
    });

    it("says when an installation isn't linked", async () => {
        await expect(listRepositories(await request(await createDevice()), deps)).resolves.toEqual({
            state: "not_linked",
        });
    });

    it("refuses a signature made for unlinking", async () => {
        const device = await linkedDevice();
        const forged = {
            ...(await request(device)),
            signature: await device.sign(unlinkMessage(555, clock)),
        };

        await expect(listRepositories(forged, deps)).rejects.toMatchObject({ status: 401 });
    });

    it("refuses a stale request", async () => {
        const device = await linkedDevice();

        await expect(
            listRepositories(await request(device, clock + 6 * MINUTE), deps),
        ).rejects.toMatchObject({ status: 401 });
    });
});
