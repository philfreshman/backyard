import oddLines from "../../test/support/log-lines.json";

const RESET = "\u001b[0m";
const color = (code: string) => (text: string) => `\u001b[${code}m${text}${RESET}`;
const bold = color("1");
const red = color("31");
const green = color("32");
const yellow = color("33");
const cyan = color("36");
const onRed = color("41");

/** More than fit into the window, so that the log scrolls. */
const PASSED_TESTS = 120;

const passedTests = Array.from(
    { length: PASSED_TESTS },
    (_, index) => `  ${green("✓")} orders › case ${index + 1}`,
);

export const SET_UP = [
    "Current runner version: '2.337.1'",
    "##[group]Runner Image",
    "Image: ubuntu-24.04",
    "##[endgroup]",
    "##[group]GITHUB_TOKEN Permissions",
    "Contents: read",
    "Metadata: read",
    "##[endgroup]",
    "Complete job name: test",
];

export const CHECKOUT = [
    "##[group]Run actions/checkout@v7",
    "with:",
    "  fetch-depth: 1",
    "##[endgroup]",
    "##[command]git fetch --no-tags --depth=1 origin",
    `HEAD is now at ${yellow("b84e02d")} Search orders by customer`,
];

export const INSTALL = [
    "##[group]Run npm ci",
    "npm ci",
    "##[endgroup]",
    "##[warning]The package left-field@1.3.0 is no longer maintained.",
    "",
    `added ${bold("412")} packages in 9s`,
];

export const PASSING_TESTS = [
    "##[group]Run npm test",
    "npm test",
    "##[endgroup]",
    bold(cyan("RUN  orders")),
    ...passedTests,
];

export const FAILING_TESTS = [
    ...PASSING_TESTS,
    `  ${red("✗")} orders › finds an order by its customer`,
    "",
    `${onRed(" FAIL ")} test/orders.test.ts`,
    `${bold("AssertionError")}: expected 2 orders, but found 1`,
    red("- Expected: 2"),
    green("+ Received: 1"),
    "",
    `Tests  ${red("1 failed")} | ${green(`${PASSED_TESTS} passed`)}`,
    "##[error]Process completed with exit code 1.",
];

export const LINT = ["##[command]npm run lint", "Checking 212 files…"];
export const CANCELLED = [...LINT, "##[error]The operation was canceled."];

/** The lines that the tests read, with everything that a program can print. */
export const ODD_LINES = oddLines.map(({ line }) => line);
