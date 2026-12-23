/** What a browser tells about the computer it runs on. */
export interface Browser {
  userAgent: string;
  platform: string;
  maxTouchPoints: number;
  /** Chromium's more exact answer, such as "macOS" and "arm"; null in other browsers. */
  hints: Hints | null;
}

interface Hints {
  platform: string;
  architecture: string;
}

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

function isPhoneOrTablet({ userAgent, maxTouchPoints, hints }: Browser): boolean {
  // An Android tablet can ask for desktop pages, and then only the hints say Android.
  if (/iPhone|iPad|iPod|Android/.test(`${userAgent} ${hints?.platform}`)) return true;
  // iPads call themselves Macs. The touch screen gives them away, and that they give no hints.
  return userAgent.includes("Macintosh") && maxTouchPoints > 1 && !hints;
}

function isOnArm({ userAgent, platform, hints }: Browser): boolean {
  // Chromium's user agent says x86 on every processor, so its hints go first.
  return /aarch64|arm/i.test(hints?.architecture || `${userAgent} ${platform}`);
}
