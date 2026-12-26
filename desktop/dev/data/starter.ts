import type { Starter } from "../../src/api";

/** What the app suggests for a project with npm. */
export const STARTER: Starter = {
    file: "ci.yml",
    text: `name: CI

on:
  push:
    branches: ["main"]
  pull_request:

permissions:
  contents: read

jobs:
  pick:
    runs-on: ubuntu-latest
    permissions:
      id-token: write # lets the action prove which run is asking
    outputs:
      runner: \${{ steps.pick.outputs.runner }}
    steps:
      - id: pick
        uses: philfreshman/backyard-ci@v1

  test:
    needs: pick
    runs-on: \${{ needs.pick.outputs.runner }}
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: lts/*
      - run: npm ci
      - run: npm test
`,
    branch: "main",
    languages: ["node"],
    withoutTests: [],
};
