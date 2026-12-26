import type { UpdateApi, UpdatePhase, UpdateView } from "../../src/api";
import { nothing } from "./nothing";

/** The running job in the list holds the update up. */
const WAITING: UpdatePhase = { state: "waiting", oldWorker: false };
const FINISHING: UpdatePhase = { state: "finishing", jobs: 1, openRuns: 0 };

/** An update that is downloaded and waits. The button for it brings it to the dashboard too. */
export function updateApi(): UpdateApi {
    let view: UpdateView = {
        currentVersion: "0.1.0",
        automatic: true,
        byHand: false,
        updated: false,
        phase: WAITING,
        offer: { version: "0.2.0", notes: "- Jobs start faster\n- Logs can be searched" },
        problem: null,
    };
    let tell: (view: UpdateView) => void = () => {};
    const change = (news: Partial<UpdateView>) => {
        view = { ...view, ...news };
        tell(view);
    };
    return {
        updateState: async () => view,
        onUpdate: async (listener) => {
            tell = listener;
        },
        checkForUpdates: nothing,
        installUpdate: async () => change({ phase: FINISHING }),
        keepTakingRuns: async () => change({ phase: WAITING }),
        setAutomaticUpdates: async (automatic) => change({ automatic }),
        openReleasesPage: nothing,
    };
}
