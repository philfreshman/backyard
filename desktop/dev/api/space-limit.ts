import type { SpaceLimitApi, SpaceUsage } from "../../src/api";
import { SPACE_ITEMS, UNKNOWN_SIZES } from "../data/space";

const GB = 1_000_000_000;
/** For every image. */
const ESTIMATE = 1.7 * GB;
const CHOICES = [20, 50, 100, 200, 500].map((size) => size * GB);

/** As the core chooses, so that each maximum shows something else. */
function usageBelow(maximum: number): SpaceUsage {
    const used = SPACE_ITEMS.reduce((sum, { size }) => sum + size, 0);
    const mayGo = SPACE_ITEMS.filter(({ stays }) => stays === null);
    let left = used;
    const goes = mayGo.filter(({ size }) => {
        const isTooMuch = left > maximum;
        if (isTooMuch) left -= size;
        return isTooMuch;
    });
    return {
        used,
        goes,
        firstInLine: goes.length === 0 ? (mayGo[0] ?? null) : null,
        stays: left > maximum ? SPACE_ITEMS.filter(({ stays }) => stays !== null) : [],
        unknownSizes: UNKNOWN_SIZES,
        leavesNoImage: false,
    };
}

/** What goes stays in the list, as in the first minutes after the start of the app. */
export function spaceLimitApi(): SpaceLimitApi {
    let maximum: number | null = null;
    return {
        spaceLimit: async () => ({
            maximum,
            choices: CHOICES,
            isStarting: true,
            usage: usageBelow(maximum ?? Number.POSITIVE_INFINITY),
            problem: null,
        }),
        previewMaxSpace: async (wanted) => usageBelow(wanted),
        setMaxSpace: async (wanted) => {
            maximum = wanted;
            return null;
        },
        tightDownload: async () => {
            const { used } = usageBelow(Number.POSITIVE_INFINITY);
            if (maximum === null || used + ESTIMATE <= maximum) return null;
            return { used, estimate: ESTIMATE, maximum };
        },
    };
}
