import type { ChosenRepository, LinkedInstallation } from "../../src/api";

const ORGANIZATION = 4101;
const LAB = 4102;

/** Each one is there for the state of its workflows. */
export const READY = "octo-org/api";
export const NEEDS_FIX = "octo-org/web-shop";
export const NOT_SET_UP = "octo-org/mobile-app";
export const WITHOUT_WORKFLOW = "octo-org/handbook";
export const ALSO_READY = "octo-lab/parser";

export const LINKS: LinkedInstallation[] = [
    {
        installationId: ORGANIZATION,
        repositories: [READY, NEEDS_FIX, NOT_SET_UP, WITHOUT_WORKFLOW],
    },
    { installationId: LAB, repositories: [ALSO_READY] },
];

/** Leaves the guide at its step with the most to look at, the workflow file. */
export const GUIDE_REPOSITORY: ChosenRepository = {
    installationId: ORGANIZATION,
    name: NOT_SET_UP,
};
