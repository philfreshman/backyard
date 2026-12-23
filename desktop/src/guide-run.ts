import type { ConnectionStatus, GuideSnapshot, RepositoryPage, RunState } from "./api";
import { element } from "./dom";
import { actionButton, paragraph } from "./guide-parts";

export interface RunStepState {
  guide: Pick<GuideSnapshot, "run" | "worker" | "firstJobRan">;
  status: ConnectionStatus;
  isImageReady: boolean;
}

/** Why `pick` sent a run to GitHub, and what helps; the reasons of docs/pick.md. */
const REFUSALS: Record<string, string> = {
  actor_not_owner:
    "Someone else started it. Only runs started by the person who linked the repository come here. Push a commit with your own GitHub account, or start the workflow yourself.",
  triggering_actor_not_owner:
    "Someone else, or an app, started it again. Only runs that you start come here. Start the workflow yourself.",
  fork_pull_request:
    "It belongs to a pull request from a fork, and code from forks never runs here. Push to a branch of the repository itself.",
  device_offline: "This machine was offline at that moment. Start the workflow again.",
  device_paused:
    "This machine was getting ready to update Backyard and took no new runs. Start the workflow again once the update is installed.",
};

const START_LIMIT = "GitHub takes over if the job hasn't started within 10 minutes.";

const CONCLUSIONS: Record<string, string> = {
  success: "It passed.",
  failure: "It failed. The log on GitHub says why. That it ran here worked.",
  cancelled: "It was cancelled.",
  timed_out: "It took too long, so GitHub stopped it.",
};

/** What happened to the first run, in one or two sentences. */
export function runText({ guide, isImageReady }: RunStepState): string {
  const { run, worker, firstJobRan } = guide;
  if (!run) {
    return firstJobRan
      ? "Your first job ran on this machine."
      : "Waiting for the first run. Committing the workflow file usually starts one.";
  }
  if (run.ranHere) return ranHereText(run.state, worker);
  switch (run.state.name) {
    case "approved":
      return "A run is coming to this machine. Its job arrives in a moment.";
    case "preparing":
    case "running":
      return isImageReady
        ? "The job arrived. Backyard is making its container ready."
        : `The job arrived and waits for the image, which is still being downloaded. ${START_LIMIT}`;
    case "finished":
      return "The run ended before its job started here.";
    case "refused":
      return `The run went to GitHub. ${refusalReason(run.state.reason)}`;
    case "handedBack":
      return `The run was meant for this machine, but its job didn't start here, so it went to GitHub.${handBackReason(run.state.detail)}`;
  }
}

function ranHereText(state: RunState, worker: GuideSnapshot["worker"]): string {
  const start = "Your first job ran on this machine.";
  if (state.name === "handedBack") {
    return `${start} Another job of the same run didn't start here, so the run went to GitHub.${handBackReason(state.detail)}`;
  }
  if (state.name !== "finished") return "Your first job is running on this machine.";
  if (state.conclusion !== null) {
    const result =
      CONCLUSIONS[state.conclusion] ?? `GitHub calls the result "${state.conclusion}".`;
    return `${start} ${result}`;
  }
  return worker?.tellsResults
    ? `${start} Waiting for GitHub to say how it ended.`
    : `${start} This version of the Backyard server can't tell the app whether it passed. GitHub shows it.`;
}

const refusalReason = (reason: string) =>
  REFUSALS[reason] ?? `The Backyard server gave the reason "${reason}".`;

const handBackReason = (detail: string | null) => (detail === null ? "" : ` Reason: ${detail}.`);

/** Shows the run live, and what to look at when nothing comes. */
export function runStep(
  state: RunStepState,
  openPage: (page: RepositoryPage) => void,
): HTMLElement[] {
  const { run, worker, firstJobRan } = state.guide;
  return [
    ...(state.status === "offline" && !firstJobRan
      ? [
          paragraph(
            "This machine is offline, so new runs go to GitHub. Backyard keeps trying to connect.",
            "error",
          ),
        ]
      : []),
    paragraph(runText(state), "guide-run"),
    run
      ? actionButton("Open the run on GitHub", () => openPage({ name: "run", runId: run.runId }))
      : actionButton("Open the runs on GitHub", () => openPage({ name: "runs" })),
    ...(firstJobRan || run?.ranHere ? [] : [hints(worker)]),
  ];
}

/** A run that never reached `pick` leaves no trace that the app could explain. */
function hints(worker: GuideSnapshot["worker"]): HTMLElement {
  const items = [
    "No run on GitHub? The file's on: section says what starts the workflow. Push a commit, or choose Run workflow on GitHub if the file allows it.",
    "A run on GitHub, but nothing here? Then its pick job never asked Backyard, or this machine was offline. Open the run and read the log of the pick job.",
    ...(worker && !worker.tellsRefusals
      ? [
          "This version of the Backyard server can't tell the app why a run went to GitHub. The log of the pick job says it.",
        ]
      : []),
  ];
  const list = element("ul", "guide-hints");
  list.append(...items.map((item) => element("li", "", item)));
  const details = element("details", "");
  details.append(element("summary", "", "Nothing happens?"), list);
  return details;
}
