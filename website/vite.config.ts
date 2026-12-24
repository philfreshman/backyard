import { defineConfig } from "vitest/config";
import { FIRST_RELEASE_IS_OUT } from "./first-release.ts";
import { pageFor } from "./page-for.ts";

export default defineConfig({
    test: {
        // The tests look at the page's text, not at its style.
        environmentOptions: {
            happyDOM: { settings: { handleDisabledFileLoadingAsSuccess: true } },
        },
    },
    // The page then works at any address, also in a subfolder such as github.io/backyard/.
    base: "./",
    build: {
        target: "es2022",
        // Pictures inside the CSS or HTML would need a looser content security policy.
        assetsInlineLimit: 0,
        modulePreload: false,
    },
    plugins: [
        {
            name: "fit-page-to-release",
            transformIndexHtml: {
                order: "pre",
                handler: (html) => pageFor(html, { firstReleaseIsOut: FIRST_RELEASE_IS_OUT }),
            },
        },
    ],
});
