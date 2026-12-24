// Writes latest.json, which installed apps read to find a release, next to the update files:
//   node scripts/write-update-manifest.ts v0.2.0 <folder> <notes file>
// Stops the release if an installed app would refuse one of the updates.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import tauriConfig from "../src-tauri/tauri.conf.json" with { type: "json" };
import { plainNotes, updateManifest } from "./update-manifest.ts";

const [tag, folder, notesFile] = process.argv.slice(2);
const repository = process.env.GITHUB_REPOSITORY;
if (!tag || !folder || !notesFile || !repository) {
    console.error(
        "usage: GITHUB_REPOSITORY=<owner/name> node scripts/write-update-manifest.ts <tag> <folder> <notes file>",
    );
    process.exit(1);
}

try {
    const manifest = updateManifest({
        publicKey: tauriConfig.plugins.updater.pubkey,
        version: tag.replace(/^v/, ""),
        folder,
        downloadUrl: `https://github.com/${repository}/releases/download/${tag}`,
        notes: plainNotes(readFileSync(notesFile, "utf8")),
        date: new Date(),
    });
    writeFileSync(join(folder, "latest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
} catch (error) {
    // GitHub shows lines that start like this on the run's summary page.
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
}
