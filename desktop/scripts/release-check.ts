import { readPublicKey } from "./update-signature.ts";

/** Without these the app can't be signed and checked by Apple, so macOS would block it. */
const REQUIRED_SECRETS = [
    "APPLE_CERTIFICATE",
    "APPLE_CERTIFICATE_PASSWORD",
    "APPLE_API_ISSUER",
    "APPLE_API_KEY",
    "APPLE_API_KEY_P8",
];

/** Without these the update can't be signed, so installed apps would refuse it. */
const UPDATE_SECRETS = ["TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD"];

export interface ReleaseRequest {
    tag: string;
    appVersion: string;
    /** `plugins.updater.pubkey` in tauri.conf.json. While it is empty, the app has no updates. */
    updatePublicKey: string;
    environment: Record<string, string | undefined>;
}

/** Why the release must not be built, in words for whoever pushed the tag. Empty when it may. */
export function releaseProblems(request: ReleaseRequest): string[] {
    const { tag, appVersion, updatePublicKey, environment } = request;
    const secrets = updatePublicKey ? [...REQUIRED_SECRETS, ...UPDATE_SECRETS] : REQUIRED_SECRETS;
    return [
        ...tagProblems(tag, appVersion),
        ...publicKeyProblems(updatePublicKey),
        ...missingSecretProblems(secrets, environment),
    ];
}

function tagProblems(tag: string, appVersion: string): string[] {
    const expectedTag = `v${appVersion}`;
    if (tag === expectedTag) return [];
    return [
        `The tag ${tag} does not match the app's version. For version ${appVersion} it must be ${expectedTag}.`,
    ];
}

function publicKeyProblems(publicKey: string): string[] {
    if (!publicKey || readPublicKey(publicKey)) return [];
    return [
        "plugins.updater.pubkey in tauri.conf.json is not a public key made by `tauri signer generate`.",
    ];
}

function missingSecretProblems(
    secrets: string[],
    environment: ReleaseRequest["environment"],
): string[] {
    return secrets
        .filter((name) => !environment[name])
        .map(
            (name) =>
                `The secret ${name} is missing from the release environment. See docs/releasing-app.md.`,
        );
}
