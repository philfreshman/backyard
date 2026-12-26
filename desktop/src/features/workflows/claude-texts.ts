import type { ClaudeFailure, ClaudeProposal } from "../../api";

export const OFFER =
    "Claude can read the file and propose a change. For this, Backyard starts the Claude Code on this computer. You see everything it would get before anything is sent.";

export const NOT_INSTALLED =
    "Claude Code isn't installed on this computer, or Backyard can't find it. Everything else in Backyard works without it. To use it here, install it from claude.com/claude-code, run claude in a terminal once and sign in.";

export const SENT_BY_CLAUDE_CODE =
    "Claude Code itself adds the path of an empty temporary folder, your system with its version and shell, the name of the model, today's date, and the form that the answer must have.";

export const WHERE_IT_GOES =
    "Your Claude Code sends this to Anthropic, and it counts towards the plan or account you signed in to it with. Backyard never sees that login. Claude gets no tools, so it can't open or change anything on this computer.";

export const SECOND_TRY =
    "Fixed rules check the answer. If it breaks one, Backyard sends the same again, together with that rule. After a second mistake it stops.";

export const WAITING = "Claude is working on it. This can take a few minutes.";
export const CHANGED_BEFORE_SENDING =
    "The file changed on GitHub since you saw it. Nothing was sent. ";
export const PROPOSED =
    "This is Claude's proposal. It passed Backyard's fixed rules: of your jobs, only the ones you ticked changed, and only in where they run. Look at it before you use it.";
export const LEFT_ALONE =
    "Claude left the jobs as they are, so there is nothing to change. Its reasons are below.";

export function failureText(failure: ClaudeFailure): string {
    switch (failure.code) {
        case "not_installed":
            return NOT_INSTALLED;
        case "not_signed_in":
            return "Claude Code isn't signed in. To fix that, run claude in a terminal and sign in. Then send it again.";
        case "limit_reached":
            return `Your Claude limit is reached, so there is no answer. Claude Code says: ${failure.detail}`;
        case "too_old":
            return "Your Claude Code is too old for this. Run claude update in a terminal, and then send it again.";
        case "timed_out":
            return "Claude took too long, so Backyard stopped it. You can send it again. If that keeps happening, run claude in a terminal to see whether it is online and signed in.";
        case "cancelled":
            return "Cancelled. Nothing was changed.";
        case "broke_rules":
            return "Claude's answer broke Backyard's rules twice, so Backyard doesn't show it. You can change the file yourself, or send it again with a note.";
        case "failed":
            return `Claude Code didn't answer. It says: ${failure.detail}`;
    }
}

const PROCESSOR_WARNINGS: Record<ClaudeProposal["processor"], string> = {
    arm: "On this computer jobs run on an ARM processor. GitHub's ubuntu-latest has an Intel or AMD one. Something that exists for only one of them can fail or behave differently.",
    x64: "This computer has an Intel or AMD processor, like GitHub's ubuntu-latest. On a computer with Apple silicon, the same jobs would run on ARM.",
};

/** True for every proposal, whatever Claude says. */
export const warnings = (processor: ClaudeProposal["processor"]) => [
    PROCESSOR_WARNINGS[processor],
    "If the pick job fails, GitHub skips the jobs that wait for it. A last job that only looks for failed jobs can then turn green, although nothing ran.",
];
