import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

export interface UpdateKey {
    publicKey: string;
    /** Signs `file` for `version`, and returns the path of the signature. */
    sign(file: string, version?: string): string;
}

export function temporaryFolder(): string {
    const folder = mkdtempSync(join(tmpdir(), "backyard-release-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    return folder;
}

/**
 * A new key pair from Tauri's own tool, as the docs tell the maintainer to make one.
 * It is deleted when the test ends.
 */
export function createKey(): UpdateKey {
    const keyFile = join(temporaryFolder(), "key");
    const password = randomUUID();
    signer("generate", "--ci", "--password", password, "--write-keys", keyFile);
    return {
        publicKey: readFileSync(`${keyFile}.pub`, "utf8"),
        sign(file, version) {
            const versionOption = version === undefined ? [] : ["--app-version", version];
            signer(
                "sign",
                "--private-key-path",
                keyFile,
                "--password",
                password,
                ...versionOption,
                file,
            );
            return `${file}.sig`;
        },
    };
}

// Not the command in node_modules/.bin: on Windows that is a script, which Node can't start itself.
const TAURI = createRequire(import.meta.url).resolve("@tauri-apps/cli/tauri.js");

function signer(...options: string[]): void {
    execFileSync(process.execPath, [TAURI, "signer", ...options], { stdio: "pipe" });
}
