/** What a browser tells about the computer it runs on. */
export interface Browser {
    userAgent: string;
    platform: string;
    maxTouchPoints: number;
    /** What Chromium says about the processor when asked, such as "arm"; null in other browsers. */
    hints: Hints | null;
}

interface Hints {
    architecture: string;
}

const ARM = /aarch64|arm/i;

/** `navigator`, with the part that only Chromium has and TypeScript doesn't know. */
type BrowserNavigator = Pick<Navigator, "userAgent" | "platform" | "maxTouchPoints"> & {
    userAgentData?: { getHighEntropyValues(names: string[]): Promise<Hints> };
};

export type VisitorSystem =
    "mac" | "windows" | "windows-on-arm" | "linux" | "linux-on-arm" | "phone-or-tablet" | "unknown";

export async function readBrowser(navigator: BrowserNavigator): Promise<Browser> {
    const { userAgent, platform, maxTouchPoints, userAgentData } = navigator;
    // The other details still say enough when the browser refuses this.
    const hints = await userAgentData?.getHighEntropyValues(["architecture"]).catch(() => null);
    return { userAgent, platform, maxTouchPoints, hints: hints ?? null };
}

export function visitorSystem(browser: Browser): VisitorSystem {
    const { userAgent } = browser;
    if (isPhoneOrTablet(browser)) return "phone-or-tablet";
    // Nothing tells Apple silicon from Intel for sure, so a Mac is just a Mac.
    if (userAgent.includes("Macintosh")) return "mac";
    if (userAgent.includes("Windows")) return isOnArm(browser) ? "windows-on-arm" : "windows";
    if (userAgent.includes("Linux")) return isOnArm(browser) ? "linux-on-arm" : "linux";
    return "unknown";
}

function isPhoneOrTablet({ userAgent, platform, maxTouchPoints, hints }: Browser): boolean {
    if (/iPhone|iPad|iPod|Android/.test(userAgent)) return true;
    // Chrome on an Android tablet asks for desktop pages and then calls itself Linux on x86. Only
    // `platform` still says ARM, which it never does on a computer, whatever the processor.
    if (hints && ARM.test(platform)) return true;
    // iPads call themselves Macs. The touch screen gives them away, and that they give no hints.
    return userAgent.includes("Macintosh") && maxTouchPoints > 1 && !hints;
}

function isOnArm({ userAgent, platform, hints }: Browser): boolean {
    // Chromium's user agent says x86 on every processor, so its hints go first.
    return ARM.test(hints?.architecture || `${userAgent} ${platform}`);
}
