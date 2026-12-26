import type { GuideApi, GuideSnapshot, GuideView } from "../../src/api";
import { GUIDE_REPOSITORY } from "../data/repositories";
import { nothing } from "./nothing";

export function guideApi(view: GuideView): GuideApi {
    let guide: GuideSnapshot = {
        revision: 1,
        view,
        repository: GUIDE_REPOSITORY,
        // The guide is over once a job ran, so here it knows nothing of the jobs in the list.
        firstJobRan: false,
        run: null,
        worker: { tellsRefusals: true, tellsResults: true },
        image: { name: "ready" },
    };
    const change = (news: Partial<GuideSnapshot>): GuideSnapshot => {
        guide = { ...guide, ...news, revision: guide.revision + 1 };
        return guide;
    };
    return {
        guide: async () => guide,
        showGuide: async (wanted) => change({ view: wanted }),
        chooseGuideRepository: async (repository) => change({ repository }),
        onGuide: nothing,
        fetchDefaultImage: nothing,
        engineOptions: async () => [],
        startEngine: nothing,
        openInstallPage: nothing,
        onWindowShown: nothing,
    };
}
