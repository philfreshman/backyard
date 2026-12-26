import type { DashboardState, DeviceApi } from "../../src/api";
import { DEFAULT_IMAGE } from "../data/images";
import { LINKS, READY } from "../data/repositories";
import { nothing } from "./nothing";

const FULL_IMAGE = "ghcr.io/catthehacker/ubuntu:full-24.04";

export function deviceApi(): DeviceApi {
    let links = LINKS;
    let repositoryImages: DashboardState["repositoryImages"] = { [READY]: "node:lts" };
    return {
        dashboard: async () => ({
            status: "online",
            deviceId: "made-up-device",
            links,
            repositoryImages,
            defaultImage: DEFAULT_IMAGE,
            suggestedImages: [DEFAULT_IMAGE, FULL_IMAGE],
        }),
        startLink: nothing,
        unlink: async (installationId) => {
            links = links.filter((link) => link.installationId !== installationId);
            return links;
        },
        refreshLinks: async () => links,
        setRepositoryImage: async (repository, image) => {
            const { [repository]: _before, ...others } = repositoryImages;
            repositoryImages = image === null ? others : { ...others, [repository]: image };
            return repositoryImages;
        },
        onStatus: nothing,
        onLinks: nothing,
        onLinkError: nothing,
    };
}
