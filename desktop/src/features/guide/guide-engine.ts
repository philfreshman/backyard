import type { EngineChoice, EngineKind, EngineOption, EngineStatus } from "../../api";
import { actionButton, paragraph, plainList } from "../../shared/controls";
import { element } from "../../shared/dom";

/** The engine that the user asked to start. */
export interface EngineStart {
    kind: EngineKind;
    label: string;
    /** Null while it is starting. */
    error: string | null;
    /** It should have answered by now. */
    isSlow: boolean;
}

export interface EngineStepState {
    /** Null until it has been asked. */
    engine: EngineStatus | null;
    options: EngineOption[];
    start: EngineStart | null;
}

export interface EngineStepActions {
    startEngine(option: EngineOption): void;
    openInstallPage(kind: EngineKind): void;
    useAnyEngine(): void;
}

const DESCRIPTIONS: Record<EngineKind, string> = {
    orbstack: "Small and fast, made for the Mac. Free for personal use.",
    "docker-desktop":
        "The best known one, with its own window. Free for personal use and small companies.",
    colima: "Free and open source. You install and start it in the terminal.",
    podman: "Free and open source, with an optional window (Podman Desktop).",
    docker: "Runs directly on Linux, without a virtual machine. Free and open source.",
};

const DOCKER_GROUP_COMMAND = "sudo usermod -aG docker $USER";

/** Explains what an engine is for, and helps to install or start one. */
export function engineStep(state: EngineStepState, actions: EngineStepActions): HTMLElement[] {
    if (!state.engine) return [paragraph("Looking for a container engine…")];
    const installed = state.options.filter(({ setup }) => setup.name !== "notInstalled");
    const missing = state.options.filter(({ setup }) => setup.name === "notInstalled");
    return [
        paragraph(
            "Jobs run in containers, away from your own files. That takes a program called a container engine. One is enough, and Backyard goes on by itself as soon as it answers.",
        ),
        ...fixedChoice(state.engine, actions),
        ...accessHint(state.engine),
        ...startState(state.start),
        ...(installed.length > 0
            ? [
                  paragraph("On this machine, but not running:", "guide-label"),
                  optionList(installed, actions),
                  ...otherEngines(missing, actions),
              ]
            : [
                  paragraph(
                      "None was found on this machine. Choose one, install it and open it once:",
                      "guide-label",
                  ),
                  optionList(missing, actions),
              ]),
    ];
}

/** With a choice in Settings, any other engine would go unnoticed. */
function fixedChoice({ choice, engines }: EngineStatus, actions: EngineStepActions): HTMLElement[] {
    if (choice.mode === "auto") return [];
    const name = choiceName(choice, engines);
    return [
        paragraph(`Settings tells Backyard to use only ${name}, which doesn't answer.`),
        actionButton("Use any engine that runs", () => actions.useAnyEngine()),
    ];
}

function choiceName(choice: EngineChoice, engines: EngineStatus["engines"]): string {
    if (choice.mode === "socket") return `the socket ${choice.path}`;
    const kind = choice.mode === "engine" ? choice.kind : null;
    return engines.find((engine) => engine.kind === kind)?.label ?? "one engine";
}

/** The usual obstacle on a fresh Linux: the engine runs, but only root may talk to it. */
function accessHint({ health }: EngineStatus): HTMLElement[] {
    if (health.state === "healthy" || !/permission denied/i.test(health.error)) return [];
    const hint = paragraph("An engine is running, but your user may not use it. Run ");
    hint.append(
        element("code", "", DOCKER_GROUP_COMMAND),
        " in a terminal, then log out and in again. This lets your user control Docker, which is as powerful as being root.",
    );
    return [hint];
}

function startState(start: EngineStart | null): HTMLElement[] {
    if (!start) return [];
    const { label, error, isSlow } = start;
    if (error !== null) return [paragraph(`${label} didn't start: ${error}`, "error")];
    if (!isSlow) return [paragraph(`${label} is starting. This can take a minute.`)];
    return [
        paragraph(
            `${label} is taking longer than usual to start. Open it yourself and see whether it asks you something. Backyard keeps waiting for it.`,
        ),
    ];
}

function otherEngines(options: EngineOption[], actions: EngineStepActions): HTMLElement[] {
    if (options.length === 0) return [];
    const details = element("details", "");
    details.append(element("summary", "", "Use another engine"), optionList(options, actions));
    return [details];
}

const optionList = (options: EngineOption[], actions: EngineStepActions) =>
    plainList(
        "guide-options",
        options.map((option) => optionRow(option, actions)),
    );

function optionRow(option: EngineOption, actions: EngineStepActions): HTMLElement {
    const { kind, label, setup } = option;
    const text = element("div", "guide-option-text");
    text.append(element("strong", "", label), paragraph(DESCRIPTIONS[kind], "hint"));
    const row = element("li", "guide-option");
    row.append(text);
    switch (setup.name) {
        case "notInstalled":
            row.append(actionButton(`Get ${label}`, () => actions.openInstallPage(kind)));
            break;
        case "startable":
            row.append(
                actionButton(`Start ${label}`, () => actions.startEngine(option), "primary"),
            );
            break;
        case "inTerminal": {
            const command = paragraph("Run this in a terminal: ");
            command.append(element("code", "", setup.command));
            text.append(command);
        }
    }
    return row;
}
