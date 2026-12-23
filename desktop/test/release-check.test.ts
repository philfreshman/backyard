import { describe, expect, it } from "vitest";
import { releaseProblems } from "../scripts/release-check";

const ALL_SECRETS = {
  APPLE_CERTIFICATE: "certificate",
  APPLE_CERTIFICATE_PASSWORD: "password",
  APPLE_API_ISSUER: "issuer",
  APPLE_API_KEY: "key id",
  APPLE_API_KEY_P8: "private key",
};

describe("releaseProblems", () => {
  it("allows a tag for the app's version when every secret is set", () => {
    expect(
      releaseProblems({ tag: "v0.1.0", appVersion: "0.1.0", environment: ALL_SECRETS }),
    ).toEqual([]);
  });

  it("allows a test version", () => {
    expect(
      releaseProblems({
        tag: "v0.1.0-beta.1",
        appVersion: "0.1.0-beta.1",
        environment: ALL_SECRETS,
      }),
    ).toEqual([]);
  });

  it.each(["v0.2.0", "0.1.0", "v0.1.0-beta.1", "v0.1"])(
    "refuses the tag %s for version 0.1.0",
    (tag) => {
      expect(releaseProblems({ tag, appVersion: "0.1.0", environment: ALL_SECRETS })).toEqual([
        `The tag ${tag} does not match the app's version. For version 0.1.0 it must be v0.1.0.`,
      ]);
    },
  );

  it("names each secret that is missing", () => {
    // GitHub passes a secret that doesn't exist as an empty string.
    const environment = { ...ALL_SECRETS, APPLE_CERTIFICATE: "", APPLE_API_KEY_P8: undefined };

    expect(releaseProblems({ tag: "v0.1.0", appVersion: "0.1.0", environment })).toEqual([
      "The secret APPLE_CERTIFICATE is missing from the release environment. See docs/releasing-app.md.",
      "The secret APPLE_API_KEY_P8 is missing from the release environment. See docs/releasing-app.md.",
    ]);
  });
});
