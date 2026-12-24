import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readPublicKey, readSignature, type UpdatePublicKey } from "./update-signature.ts";

/**
 * The update file of each system. Another system only needs its line here and a job that makes it.
 * Windows and Linux are on hold, see docs/releasing-app.md.
 */
const UPDATE_FILES = {
    "darwin-aarch64": "Backyard-mac-apple-silicon.app.tar.gz",
    "darwin-x86_64": "Backyard-mac-intel.app.tar.gz",
};

export interface UpdateRelease {
    /** `plugins.updater.pubkey` in tauri.conf.json. */
    publicKey: string;
    version: string;
    /** Where the update files and their signatures are. */
    folder: string;
    /** The address of the release's files. */
    downloadUrl: string;
    notes: string;
    date: Date;
}

/**
 * What installed apps read to find the release. Throws unless every update file is there and an
 * installed app would accept it.
 */
export function updateManifest(release: UpdateRelease) {
    const publicKey = readPublicKey(release.publicKey);
    if (!publicKey) throw new Error("The app has no valid public key for updates.");
    const platforms = Object.entries(UPDATE_FILES).map(([system, file]) => [
        system,
        {
            url: `${release.downloadUrl}/${file}`,
            signature: checkedSignature(release, file, publicKey),
        },
    ]);
    return {
        version: release.version,
        notes: release.notes,
        pub_date: release.date.toISOString(),
        platforms: Object.fromEntries(platforms),
    };
}

function checkedSignature(
    release: UpdateRelease,
    file: string,
    publicKey: UpdatePublicKey,
): string {
    const update = readRequired(release.folder, file);
    const text = readRequired(release.folder, `${file}.sig`).toString();
    const signature = readSignature(text);
    if (!signature) throw new Error(`${file}.sig is not a signature made by Tauri.`);
    if (!signature.keyId.equals(publicKey.id)) {
        throw new Error(`${file} was signed with another key than the app checks updates with.`);
    }
    if (!signature.isRightFor(update, publicKey))
        throw new Error(`${file} is not what was signed.`);
    if (signature.version !== release.version) {
        const signedFor =
            signature.version === null ? "no version" : `version ${signature.version}`;
        throw new Error(`${file} was signed for ${signedFor}, not for ${release.version}.`);
    }
    return text;
}

function readRequired(folder: string, file: string): Buffer {
    const path = join(folder, file);
    if (!existsSync(path)) throw new Error(`${file} is missing.`);
    return readFileSync(path);
}

/** GitHub's notes are Markdown, but the app shows them as plain text. */
export function plainNotes(markdown: string): string {
    return markdown
        .replace(/<!--.*?-->/gs, "")
        .replace(/^#+ +/gm, "")
        .replace(/^\* /gm, "- ")
        .replaceAll("**", "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}
