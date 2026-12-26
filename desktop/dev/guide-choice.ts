import type { GuideView } from "../src/api";

const PARAMETER = "guide";
/** Shows the dashboard first, with its offer to go on with the guide. */
const DEFAULT: GuideView = "setAside";

/** A record, so that the type check notices a view that is missing here. */
const VIEWS: Record<GuideView, true> = { open: true, setAside: true, closed: true };

/** How the address wants the setup guide, such as `?guide=open`. */
export function guideViewFrom(query: string): GuideView {
    const wanted = new URLSearchParams(query).get(PARAMETER) ?? DEFAULT;
    if (isGuideView(wanted)) return wanted;
    const known = Object.keys(VIEWS).join(", ");
    throw new Error(`"${PARAMETER}" can't be "${wanted}", only one of: ${known}`);
}

const isGuideView = (value: string): value is GuideView => Object.hasOwn(VIEWS, value);
