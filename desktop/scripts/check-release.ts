// Stops the release workflow before anything is built, e.g.
//   node scripts/check-release.ts v0.1.0
import tauriConfig from "../src-tauri/tauri.conf.json" with { type: "json" };
import { releaseProblems } from "./release-check.ts";

const [tag] = process.argv.slice(2);
if (!tag) {
  console.error("usage: node scripts/check-release.ts <tag>");
  process.exit(1);
}

const problems = releaseProblems({
  tag,
  appVersion: tauriConfig.version,
  environment: process.env,
});
// GitHub shows lines that start like this on the run's summary page.
for (const problem of problems) console.error(`::error::${problem}`);
process.exit(problems.length > 0 ? 1 : 0);
