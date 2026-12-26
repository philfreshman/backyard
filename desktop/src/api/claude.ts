import { invoke } from "./invoke";
import type { Handover, Proposal, SetupAnswer, WorkflowChoice } from "./workflows";

/** Everything that Claude would get to read, apart from the user's note. */
export interface ClaudePreview {
    /** Stands for the file on GitHub that is sent. */
    version: string;
    instructions: string;
    /** Includes the file and the ticked jobs. */
    message: string;
    isInstalled: boolean;
}

/** An answer that passed Backyard's rules. The sentences in it are Claude's. */
export interface ClaudeProposal {
    /** To take the new file by; null if every job stays as it is. */
    id: string | null;
    reviewed: {
        proposal: Proposal | null;
        changes: { job: string; what: string; why: string }[];
        leftAlone: { job: string; why: string }[];
        unsure: string[];
    };
    /** Of this computer. */
    processor: "arm" | "x64";
}

/** Why there is no answer; the codes of desktop/core/src/claude/output.rs. */
export type ClaudeFailure =
    | {
          code:
              | "not_installed"
              | "not_signed_in"
              | "too_old"
              | "timed_out"
              | "cancelled"
              | "broke_rules";
      }
    | { code: "limit_reached" | "failed"; detail: string };

/** A change that the user's own Claude Code proposes. */
export interface ClaudeApi {
    /** Reads the file again, and doesn't start Claude Code. */
    previewForClaude(
        choice: WorkflowChoice,
    ): Promise<{ preview: ClaudePreview } | { outdated: SetupAnswer }>;
    /** Sends nothing if the file is no longer the `version` from the preview. */
    askClaude(
        choice: WorkflowChoice,
        version: string,
        note: string,
    ): Promise<
        { proposed: ClaudeProposal } | { outdated: SetupAnswer } | { failed: ClaudeFailure }
    >;
    cancelClaude(): Promise<void>;
    /** Copies the proposal with this `id` and opens the file on GitHub. */
    editClaudeProposalOnGithub(choice: WorkflowChoice, id: string): Promise<Handover>;
}

export const claudeApi: ClaudeApi = {
    previewForClaude: (choice) => invoke("preview_for_claude", { choice }),
    askClaude: (choice, version, note) => invoke("ask_claude", { choice, version, note }),
    cancelClaude: () => invoke("cancel_claude"),
    editClaudeProposalOnGithub: (choice, id) =>
        invoke("edit_claude_proposal_on_github", { choice, id }),
};
