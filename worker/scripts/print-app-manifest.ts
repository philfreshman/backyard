// Prints the GitHub App manifest for a deployed worker, e.g.
//   bun run app-manifest https://backyard-ci.<account>.workers.dev
import { appManifest } from "../src/github/app-manifest.ts";

const [workerUrl] = process.argv.slice(2);
if (!workerUrl) {
    console.error("usage: bun run app-manifest <worker-url>");
    process.exit(1);
}
console.log(JSON.stringify(appManifest(workerUrl), null, 2));
