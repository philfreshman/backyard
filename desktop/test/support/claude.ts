import { vi } from "vitest";
import type { ClaudeApi } from "../../src/api";

const unexpected = async () => Promise.reject("not expected");

/** The part of the app shell that asks Claude. Nothing may call it unless a test says so. */
export const claudeApi = () => ({
    previewForClaude: vi.fn<ClaudeApi["previewForClaude"]>(unexpected),
    askClaude: vi.fn<ClaudeApi["askClaude"]>(unexpected),
    cancelClaude: vi.fn<ClaudeApi["cancelClaude"]>(async () => {}),
    editClaudeProposalOnGithub: vi.fn<ClaudeApi["editClaudeProposalOnGithub"]>(unexpected),
});
