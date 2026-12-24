import { describe, expect, it } from "vitest";
import { type Browser, readBrowser, visitorSystem } from "../src/visitor-system.ts";

const browser = (details: Partial<Browser>): Browser => ({
    userAgent: "",
    platform: "",
    maxTouchPoints: 0,
    hints: null,
    ...details,
});

describe("visitorSystem", () => {
    it("knows a Mac", () => {
        const safari = browser({
            userAgent:
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15",
            platform: "MacIntel",
        });

        expect(visitorSystem(safari)).toBe("mac");
    });

    it("knows Windows", () => {
        const firefox = browser({
            userAgent:
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:146.0) Gecko/20100101 Firefox/146.0",
            platform: "Win32",
        });

        expect(visitorSystem(firefox)).toBe("windows");
    });

    it("knows Linux", () => {
        const firefox = browser({
            userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0",
            platform: "Linux x86_64",
        });

        expect(visitorSystem(firefox)).toBe("linux");
    });

    it.each([
        ["FreeBSD", "Mozilla/5.0 (X11; FreeBSD amd64; rv:146.0) Gecko/20100101 Firefox/146.0"],
        [
            "ChromeOS",
            "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
        ],
    ])("doesn't guess on %s", (_name, userAgent) => {
        expect(visitorSystem(browser({ userAgent }))).toBe("unknown");
    });

    it.each([
        [
            "an iPhone",
            {
                userAgent:
                    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1",
                platform: "iPhone",
                maxTouchPoints: 5,
            },
        ],
        [
            "an Android phone",
            {
                userAgent:
                    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36",
                platform: "Linux armv81",
                maxTouchPoints: 5,
            },
        ],
        [
            "an iPad, which calls itself a Mac",
            {
                userAgent:
                    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
                platform: "MacIntel",
                maxTouchPoints: 5,
            },
        ],
    ])("offers no computer's download to %s", (_name, details) => {
        expect(visitorSystem(browser(details))).toBe("phone-or-tablet");
    });

    it("tells Linux on ARM apart, as there is no download for it", () => {
        const raspberryPi = browser({
            userAgent: "Mozilla/5.0 (X11; Linux aarch64; rv:146.0) Gecko/20100101 Firefox/146.0",
            platform: "Linux aarch64",
        });

        expect(visitorSystem(raspberryPi)).toBe("linux-on-arm");
    });

    describe("with Chromium's hints", () => {
        const CHROME_ON_WINDOWS =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
        const CHROME_ON_LINUX =
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
        const CHROME_ON_MAC =
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

        it("notices an ARM processor that the user agent calls x64", () => {
            const windows = browser({
                userAgent: CHROME_ON_WINDOWS,
                platform: "Win32",
                hints: { architecture: "arm" },
            });
            const linux = browser({
                userAgent: CHROME_ON_LINUX,
                platform: "Linux x86_64",
                hints: { architecture: "arm" },
            });

            expect(visitorSystem(windows)).toBe("windows-on-arm");
            expect(visitorSystem(linux)).toBe("linux-on-arm");
        });

        it("notices an Android tablet that asks for desktop pages, and then calls itself Linux on x86", () => {
            const tablet = browser({
                userAgent: CHROME_ON_LINUX,
                platform: "Linux armv81",
                maxTouchPoints: 5,
                hints: { architecture: "x86" },
            });

            expect(visitorSystem(tablet)).toBe("phone-or-tablet");
        });

        it("knows a Mac with a touch screen from an iPad, whose browsers give no hints", () => {
            const mac = browser({
                userAgent: CHROME_ON_MAC,
                platform: "MacIntel",
                maxTouchPoints: 5,
                hints: { architecture: "arm" },
            });

            expect(visitorSystem(mac)).toBe("mac");
        });
    });
});

describe("readBrowser", () => {
    const firefox = { userAgent: "Firefox", platform: "Win32", maxTouchPoints: 0 };

    it("asks Chromium for its hints", async () => {
        const chromium = {
            ...firefox,
            userAgentData: {
                getHighEntropyValues: async (names: string[]) => ({
                    architecture: names.includes("architecture") ? "arm" : "",
                }),
            },
        };

        expect((await readBrowser(chromium)).hints).toEqual({ architecture: "arm" });
    });

    it("does without hints in other browsers, and when they are refused", async () => {
        const refusing = {
            ...firefox,
            userAgentData: {
                getHighEntropyValues: () => Promise.reject(new Error("NotAllowedError")),
            },
        };

        expect(await readBrowser(firefox)).toEqual({ ...firefox, hints: null });
        expect(await readBrowser(refusing)).toEqual({ ...firefox, hints: null });
    });
});
