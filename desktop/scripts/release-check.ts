/** Without these the app can't be signed and checked by Apple, so macOS would block it. */
const REQUIRED_SECRETS = [
  "APPLE_CERTIFICATE",
  "APPLE_CERTIFICATE_PASSWORD",
  "APPLE_API_ISSUER",
  "APPLE_API_KEY",
  "APPLE_API_KEY_P8",
];

export interface ReleaseRequest {
  tag: string;
  appVersion: string;
  environment: Record<string, string | undefined>;
}

/** Why the release must not be built, in words for whoever pushed the tag. Empty when it may. */
export function releaseProblems({ tag, appVersion, environment }: ReleaseRequest): string[] {
  return [...tagProblems(tag, appVersion), ...missingSecretProblems(environment)];
}

function tagProblems(tag: string, appVersion: string): string[] {
  const expectedTag = `v${appVersion}`;
  if (tag === expectedTag) return [];
  return [
    `The tag ${tag} does not match the app's version. For version ${appVersion} it must be ${expectedTag}.`,
  ];
}

function missingSecretProblems(environment: ReleaseRequest["environment"]): string[] {
  return REQUIRED_SECRETS.filter((name) => !environment[name]).map(
    (name) =>
      `The secret ${name} is missing from the release environment. See docs/releasing-app.md.`,
  );
}
