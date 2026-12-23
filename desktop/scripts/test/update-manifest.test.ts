import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { plainNotes, updateManifest } from "../update-manifest.ts";
import { createKey, temporaryFolder, type UpdateKey } from "./support/update-key.ts";

const APPLE_SILICON = "Backyard-mac-apple-silicon.app.tar.gz";
const INTEL = "Backyard-mac-intel.app.tar.gz";
const WINDOWS = "Backyard-windows-x64-setup.exe";
const LINUX = "Backyard-linux-x64.AppImage";

let folder: string;
let key: UpdateKey;

beforeEach(() => {
  folder = temporaryFolder();
  key = createKey();
  for (const name of [APPLE_SILICON, INTEL, WINDOWS, LINUX]) {
    writeFileSync(join(folder, name), `the app in ${name}`);
    key.sign(join(folder, name), "0.2.0");
  }
});

const build = () =>
  updateManifest({
    publicKey: key.publicKey,
    version: "0.2.0",
    folder,
    downloadUrl: "https://github.com/octo/app/releases/download/v0.2.0",
    notes: "- Faster",
    date: new Date("2026-12-23T12:00:00Z"),
  });

const entry = (name: string) => ({
  url: `https://github.com/octo/app/releases/download/v0.2.0/${name}`,
  signature: readFileSync(join(folder, `${name}.sig`), "utf8"),
});

it("tells each system where its update is, and how it was signed", () => {
  expect(build()).toEqual({
    version: "0.2.0",
    notes: "- Faster",
    pub_date: "2026-12-23T12:00:00.000Z",
    platforms: {
      "darwin-aarch64": entry(APPLE_SILICON),
      "darwin-x86_64": entry(INTEL),
      "windows-x86_64": entry(WINDOWS),
      "linux-x86_64": entry(LINUX),
    },
  });
});

it("refuses an update that was changed after it was signed", () => {
  appendFileSync(join(folder, INTEL), "!");

  expect(build).toThrow(`${INTEL} is not what was signed.`);
});

it("refuses an update without a signature, or without the update itself", () => {
  rmSync(join(folder, `${INTEL}.sig`));
  expect(build).toThrow(`${INTEL}.sig is missing.`);

  rmSync(join(folder, APPLE_SILICON));
  expect(build).toThrow(`${APPLE_SILICON} is missing.`);
});

it("refuses an update that was signed with another key", () => {
  createKey().sign(join(folder, INTEL), "0.2.0");

  expect(build).toThrow(`${INTEL} was signed with another key than the app checks updates with.`);
});

it("refuses an update that was signed for another version, or for none", () => {
  key.sign(join(folder, INTEL), "0.1.9");
  expect(build).toThrow(`${INTEL} was signed for version 0.1.9, not for 0.2.0.`);

  key.sign(join(folder, INTEL));
  expect(build).toThrow(`${INTEL} was signed for no version, not for 0.2.0.`);
});

it("refuses a signature whose version was changed afterwards", () => {
  const path = key.sign(join(folder, INTEL), "0.1.9");
  const signature = Buffer.from(readFileSync(path, "utf8"), "base64").toString();
  writeFileSync(path, Buffer.from(signature.replace("0.1.9", "0.2.0")).toString("base64"));

  expect(build).toThrow(`${INTEL} is not what was signed.`);
});

it("refuses something that isn't a signature", () => {
  writeFileSync(join(folder, `${INTEL}.sig`), "nothing");

  expect(build).toThrow(`${INTEL}.sig is not a signature made by Tauri.`);
});

it("turns GitHub's notes into text that reads well without formatting", () => {
  const notes = `<!-- Release notes generated using configuration -->

## What's Changed
* feat: faster starts by @octo in https://github.com/octo/app/pull/7


**Full Changelog**: https://github.com/octo/app/compare/v0.1.0...v0.2.0
`;

  expect(plainNotes(notes)).toBe(`What's Changed
- feat: faster starts by @octo in https://github.com/octo/app/pull/7

Full Changelog: https://github.com/octo/app/compare/v0.1.0...v0.2.0`);
});
