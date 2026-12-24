/**
 * GitHub App manifest for Backyard. The App is named Backyard CI because GitHub reserves the
 * plain name for the `backyard` account.
 * See https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest
 */
export interface AppManifest {
    name: string;
    url: string;
    public: boolean;
    hook_attributes: { url: string; active: boolean };
    setup_url: string;
    callback_urls: string[];
    request_oauth_on_install: boolean;
    default_permissions: Record<string, "read" | "write">;
    default_events: string[];
}

export const WEBHOOK_PATH = "/github/webhook";
export const SETUP_PATH = "/github/setup";

export function appManifest(workerUrl: string, name = "Backyard CI"): AppManifest {
    const base = new URL(workerUrl);
    if (base.protocol !== "https:") throw new Error(`worker URL must use https: ${workerUrl}`);
    const origin = base.href.replace(/\/+$/, "");
    const setupUrl = `${origin}${SETUP_PATH}`;

    return {
        name,
        url: "https://github.com/philfreshman/backyard",
        public: true,
        hook_attributes: { url: `${origin}${WEBHOOK_PATH}`, active: true },
        setup_url: setupUrl,
        // With OAuth during installation GitHub redirects to the callback URL instead of the setup URL.
        callback_urls: [setupUrl],
        request_oauth_on_install: true,
        default_permissions: {
            actions: "write", // read runs, cancel and re-run them (both need write)
            administration: "write", // generate JIT runner configs
            contents: "read", // pass the workflow files on to the app, which checks them
            metadata: "read",
        },
        default_events: ["workflow_job"],
    };
}
