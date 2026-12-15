import type { Locator } from "@playwright/test";
import { expect } from "./fixtures.ts";

// An obvious fake: no real token ever goes into a test.
export const token = "github_pat_FAKE_TEST_TOKEN_0123456789";

/**
 * Sends `value` from the password field of `form` and checks that core kept
 * it and that the field was cleared at once.
 */
export async function saveToken(form: Locator, value: string): Promise<void> {
	const field = form.locator("input[type=password]");
	await field.fill(value);
	await form.getByRole("button", { name: "save token" }).click();
	await expect(form.getByRole("status")).toHaveText("✓ saved");
	await expect(field).toHaveValue("");
}
