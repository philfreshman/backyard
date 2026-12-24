/** Worker secrets, set with `wrangler secret put <NAME>`. Never commit their values. */
const SECRETS = [
    "GITHUB_APP_ID",
    "GITHUB_APP_PRIVATE_KEY",
    "GITHUB_WEBHOOK_SECRET",
    "GITHUB_CLIENT_ID",
    "GITHUB_CLIENT_SECRET",
] as const;

type SecretName = (typeof SECRETS)[number];

export type SecretsEnv = Partial<Record<SecretName, string | undefined>>;

export interface Config {
    github: {
        appId: string;
        privateKey: string;
        webhookSecret: string;
        clientId: string;
        clientSecret: string;
    };
}

/** Validates that every secret is present. Errors name the missing secrets, never their values. */
export function loadConfig(env: SecretsEnv): Config {
    const missing = SECRETS.filter((name) => !env[name]?.trim());
    if (missing.length > 0) {
        throw new Error(`missing Worker secrets: ${missing.join(", ")}`);
    }
    const secret = (name: SecretName) => env[name] as string;

    return {
        github: {
            appId: secret("GITHUB_APP_ID"),
            privateKey: secret("GITHUB_APP_PRIVATE_KEY"),
            webhookSecret: secret("GITHUB_WEBHOOK_SECRET"),
            clientId: secret("GITHUB_CLIENT_ID"),
            clientSecret: secret("GITHUB_CLIENT_SECRET"),
        },
    };
}
