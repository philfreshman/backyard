// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
    ConnectionStatus,
    EngineOption,
    EngineStatus,
    GuideSnapshot,
    LinkedInstallation,
    PullRequestAnswer,
    RepositoryCheck,
    RunState,
    SetupAnswer,
    Starter,
} from "../src/api";
import { SetupGuide, type SetupGuideApi } from "../src/features/guide/guide";
import { claudeApi } from "./support/claude";
import { pullRequestApi } from "./support/pull-requests";

const RUNNING_ENGINE: EngineStatus = {
    choice: { mode: "auto" },
    engines: [],
    socket: "/o.sock",
    health: { state: "healthy", product: "OrbStack", version: "27.3.1", apiVersion: "1.47" },
};
const NO_ENGINE: EngineStatus = {
    choice: { mode: "auto" },
    engines: [],
    socket: null,
    health: { state: "unreachable", error: "no container engine found" },
};
const NOTHING_INSTALLED: EngineOption[] = [
    { kind: "orbstack", label: "OrbStack", setup: { name: "notInstalled" } },
    { kind: "docker-desktop", label: "Docker Desktop", setup: { name: "notInstalled" } },
];
const ONE: LinkedInstallation[] = [{ installationId: 5, repositories: ["octo/one"] }];
const TWO: LinkedInstallation[] = [...ONE, { installationId: 9, repositories: ["acme/two"] }];

const workflows = (state: "ready" | "not_set_up"): RepositoryCheck => ({
    state,
    workflows: [
        {
            name: "ci.yml",
            outcome: { checked: { state, problems: [], jobs: [] } },
            setup: { refusal: null, jobs: [{ id: "test", choice: "available" }] },
        },
    ],
    starter: null,
    image: null,
});
const STARTER: Starter = {
    file: "ci.yml",
    text: "on: push",
    branch: "main",
    languages: ["go"],
    withoutTests: [],
};
const NO_WORKFLOW: RepositoryCheck = {
    state: "not_set_up",
    workflows: [],
    starter: STARTER,
    image: null,
};
const PROPOSAL: SetupAnswer = {
    version: "v1",
    claudeCanTry: false,
    outcome: { proposal: { text: "new", rows: [], notes: [] } },
};

/** The app shell, with the facts of a test. */
class FakeShell {
    engine = NO_ENGINE;
    options = NOTHING_INSTALLED;
    links: LinkedInstallation[] = [];
    status: ConnectionStatus = "online";
    check = workflows("not_set_up");
    snapshot: GuideSnapshot = {
        revision: 1,
        view: "open",
        repository: null,
        firstJobRan: false,
        run: null,
        worker: { tellsRefusals: true, tellsResults: true },
        image: { name: "ready" },
    };
    private announce: (guide: GuideSnapshot) => void = () => {};
    private showWindow: (isShown: boolean) => void = () => {};

    /** Changes what the shell knows, as after an event there, and tells the window. */
    async change(overrides: Partial<GuideSnapshot>) {
        this.update(overrides);
        this.announce(this.snapshot);
        await settle();
    }

    private update(overrides: Partial<GuideSnapshot>) {
        const revision = this.snapshot.revision + 1;
        this.snapshot = { ...this.snapshot, revision, ...overrides };
        return this.snapshot;
    }

    async runIs(state: RunState, ranHere = false) {
        await this.change({ run: { runId: 42, repository: "octo/one", state, ranHere } });
    }

    async setWindowShown(isShown: boolean) {
        this.showWindow(isShown);
        await settle();
    }

    readonly api = {
        ...pullRequestApi(),
        ...claudeApi(),
        engineStatus: vi.fn(async () => this.engine),
        setEngine: vi.fn(async () => this.engine),
        engineOptions: vi.fn(async () => this.options),
        startEngine: vi.fn(async () => {}),
        openInstallPage: vi.fn(async () => {}),
        openOnGithub: vi.fn(async () => {}),
        startLink: vi.fn(async () => {}),
        refreshLinks: vi.fn(async () => this.links),
        checkWorkflows: vi.fn(async () => this.check),
        proposeWorkflow: vi.fn(async () => PROPOSAL),
        editWorkflowOnGithub: vi.fn(async () => ({ opened: { isEditor: true } })),
        createWorkflowOnGithub: vi.fn(async () => "filled_in" as const),
        guide: vi.fn(async () => this.snapshot),
        showGuide: vi.fn(async (view) => this.update({ view })),
        chooseGuideRepository: vi.fn(async (repository) => this.update({ repository })),
        fetchDefaultImage: vi.fn(async () => {}),
        onGuide: async (listener) => {
            this.announce = listener;
        },
        onWindowShown: async (listener) => {
            this.showWindow = listener;
        },
    } satisfies SetupGuideApi;
}

let shell: FakeShell;
let page: HTMLElement;
let guide: SetupGuide;
const leave = vi.fn();
const tellLinks = vi.fn();

/** Lets answers arrive without moving the clock. */
const settle = () => vi.advanceTimersByTimeAsync(0);
const seconds = (amount: number) => vi.advanceTimersByTimeAsync(amount * 1000);

beforeEach(() => {
    vi.useFakeTimers();
    leave.mockReset();
    tellLinks.mockReset();
    shell = new FakeShell();
    page = document.createElement("main");
    document.body.replaceChildren(page);
});
afterEach(() => {
    guide.setShown(false);
    vi.useRealTimers();
});

async function open() {
    const { snapshot, links, status } = shell;
    guide = new SetupGuide(
        page,
        shell.api,
        { guide: snapshot, links, status },
        {
            onLeave: leave,
            onLinks: tellLinks,
            onProgress: () => {},
        },
    );
    await guide.listen();
    guide.setShown(true);
    await settle();
}

/** The guide at the workflow step of octo/one. */
async function openLinked() {
    shell.engine = RUNNING_ENGINE;
    shell.links = ONE;
    shell.snapshot.repository = { installationId: 5, name: "octo/one" };
    await open();
}

/** The guide at the last step. */
async function openReady() {
    shell.check = workflows("ready");
    await openLinked();
}

const current = () => page.querySelector<HTMLElement>("[aria-current=step]");
const step = () => current()?.dataset.step;
const doneSteps = () =>
    [...page.querySelectorAll<HTMLElement>("[data-state=done]")].map((item) => item.dataset.step);
const text = () => page.textContent ?? "";
const buttons = () =>
    [...page.querySelectorAll("button")].filter((node) => node.closest("[hidden]") === null);
const button = (label: RegExp) => {
    const found = buttons().find((node) => label.test(node.textContent ?? ""));
    if (!found) throw new Error(`no button ${label} in: ${text()}`);
    return found;
};
const hasButton = (label: RegExp) => buttons().some((node) => label.test(node.textContent ?? ""));
const announced = () => page.querySelector("[role=status]")?.textContent ?? "";
async function click(label: RegExp) {
    button(label).click();
    await settle();
}

describe("container engine", () => {
    it("explains the choices and opens the install page", async () => {
        await open();

        expect(step()).toBe("engine");
        expect(text()).toMatch(/OrbStack/);
        expect(text()).toMatch(/Docker Desktop/);
        await click(/Get Docker Desktop/);
        expect(shell.api.openInstallPage).toHaveBeenCalledWith("docker-desktop");
        expect(shell.api.startEngine).not.toHaveBeenCalled();
    });

    it("goes on by itself as soon as an engine answers", async () => {
        await open();

        shell.engine = RUNNING_ENGINE;
        await seconds(3);

        expect(doneSteps()).toEqual(["engine"]);
        expect(step()).toBe("github");
        expect(announced()).toMatch(/Container engine.*done/i);
    });

    it("notices an engine that gets installed meanwhile", async () => {
        await open();

        shell.options = [{ kind: "orbstack", label: "OrbStack", setup: { name: "startable" } }];
        await seconds(3);

        expect(hasButton(/Start OrbStack/)).toBe(true);
    });

    it("starts an installed engine only when asked", async () => {
        shell.options = [{ kind: "orbstack", label: "OrbStack", setup: { name: "startable" } }];
        await open();
        await seconds(30);
        expect(shell.api.startEngine).not.toHaveBeenCalled();

        await click(/Start OrbStack/);

        expect(shell.api.startEngine).toHaveBeenCalledWith("orbstack");
        expect(text()).toMatch(/OrbStack is starting/);
        shell.engine = RUNNING_ENGINE;
        await seconds(3);
        expect(step()).toBe("github");
    });

    it("starts an engine once, and gives advice when that takes long", async () => {
        shell.options = [{ kind: "orbstack", label: "OrbStack", setup: { name: "startable" } }];
        await open();

        await click(/Start OrbStack/);
        await click(/Start OrbStack/);
        expect(shell.api.startEngine).toHaveBeenCalledTimes(1);

        await seconds(60);
        expect(text()).toMatch(/longer than usual/);
        await click(/Start OrbStack/);
        expect(shell.api.startEngine).toHaveBeenCalledTimes(2);
    });

    it("says why an engine didn't start", async () => {
        shell.options = [{ kind: "colima", label: "Colima", setup: { name: "startable" } }];
        shell.api.startEngine.mockRejectedValueOnce("no space left");
        await open();

        await click(/Start Colima/);

        expect(text()).toMatch(/Colima didn't start.*no space left/);
        expect(hasButton(/Start Colima/)).toBe(true);
    });

    it("measures how long a second try takes from its own start", async () => {
        shell.options = [{ kind: "colima", label: "Colima", setup: { name: "startable" } }];
        shell.api.startEngine.mockRejectedValueOnce("no space left");
        await open();
        await click(/Start Colima/);
        await seconds(30);
        await click(/Start Colima/);

        await seconds(40);
        expect(text()).not.toMatch(/longer than usual/);

        await seconds(20);
        expect(text()).toMatch(/longer than usual/);
    });

    it("says why a slow start failed in the end", async () => {
        shell.options = [{ kind: "colima", label: "Colima", setup: { name: "startable" } }];
        let fail: (reason: string) => void = () => {};
        shell.api.startEngine.mockImplementationOnce(
            () =>
                new Promise<void>((_resolve, reject) => {
                    fail = reject;
                }),
        );
        await open();
        await click(/Start Colima/);
        await seconds(60);

        fail("the virtual machine is broken");
        await settle();

        expect(text()).toMatch(/Colima didn't start.*the virtual machine is broken/);
    });

    it("shows the command for an engine the user has to start", async () => {
        shell.options = [
            {
                kind: "colima",
                label: "Colima",
                setup: { name: "inTerminal", command: "colima start" },
            },
        ];
        await open();

        expect(page.querySelector("code")?.textContent).toBe("colima start");
        expect(hasButton(/Start Colima/)).toBe(false);
    });

    it("offers to drop a choice in Settings that doesn't answer", async () => {
        shell.engine = {
            ...NO_ENGINE,
            choice: { mode: "engine", kind: "podman" },
            engines: [{ kind: "podman", label: "Podman", socket: null }],
        };
        await open();

        await click(/Use any engine/);

        expect(shell.api.setEngine).toHaveBeenCalledWith({ mode: "auto" });
    });

    it("doesn't fall back when a busy engine misses one question", async () => {
        await openLinked();
        const box = () => page.querySelector<HTMLInputElement>("input[value=test]");
        if (box()) (box() as HTMLInputElement).checked = true;
        shell.api.engineStatus.mockResolvedValueOnce(NO_ENGINE);

        await seconds(30);

        expect(step()).toBe("workflow");
        // Going back and forth would have built the step again.
        expect(box()?.checked).toBe(true);
    });

    it("says why it can't look for an engine", async () => {
        shell.api.engineStatus.mockRejectedValueOnce("settings.json is corrupt");
        await open();
        expect(text()).toMatch(/settings.json is corrupt/);

        await seconds(3);

        expect(text()).not.toMatch(/corrupt/);
    });

    it("comes back to this step when the engine stops later", async () => {
        await openLinked();
        expect(step()).toBe("workflow");

        shell.engine = NO_ENGINE;
        await seconds(30);

        expect(step()).toBe("engine");
        expect(doneSteps()).toEqual(["github", "repository"]);
    });

    it("doesn't call an engine starting that answered and stopped again", async () => {
        shell.options = [{ kind: "orbstack", label: "OrbStack", setup: { name: "startable" } }];
        await open();
        await click(/Start OrbStack/);
        shell.engine = RUNNING_ENGINE;
        await seconds(3);
        expect(step()).toBe("github");

        shell.engine = NO_ENGINE;
        await seconds(30);

        expect(step()).toBe("engine");
        expect(text()).not.toMatch(/OrbStack is starting/);
    });
});

describe("default image", () => {
    beforeEach(() => {
        shell.snapshot.image = { name: "notStarted" };
    });

    it("downloads only once an engine answers", async () => {
        await open();
        expect(shell.api.fetchDefaultImage).not.toHaveBeenCalled();
        expect(text()).toMatch(/about 590 MB/);

        shell.engine = RUNNING_ENGINE;
        await seconds(3);

        expect(shell.api.fetchDefaultImage).toHaveBeenCalledTimes(1);
    });

    it("shows how far the download is", async () => {
        await openLinked();

        await shell.change({
            image: {
                name: "downloading",
                received: 295_000_000,
                total: 590_000_000,
                isEstimate: true,
            },
        });

        const bar = page.querySelector("progress");
        expect(bar?.value).toBe(295_000_000);
        expect(bar?.max).toBe(590_000_000);
        expect(text()).toMatch(/295 MB of about 590 MB/);
        await shell.change({ image: { name: "unpacking" } });
        expect(bar?.hasAttribute("value")).toBe(false);
        await shell.change({ image: { name: "ready" } });
        expect(page.querySelector("progress")).toBeNull();
    });

    it("tries again by itself after a failure", async () => {
        await openLinked();
        await shell.change({ image: { name: "failed", error: "no space left on device" } });
        expect(text()).toMatch(/no space left on device/);

        await seconds(30);

        expect(shell.api.fetchDefaultImage).toHaveBeenCalledTimes(2);
    });

    it("looks for the engine right away when the download fails", async () => {
        await openLinked();
        shell.engine = NO_ENGINE;

        await shell.change({ image: { name: "failed", error: "connection closed" } });

        expect(step()).toBe("engine");
    });
});

describe("GitHub", () => {
    beforeEach(() => {
        shell.engine = RUNNING_ENGINE;
    });

    it("opens GitHub and goes on when the link arrives", async () => {
        await open();
        await click(/Connect GitHub/);
        expect(shell.api.startLink).toHaveBeenCalled();
        expect(text()).toMatch(/browser/);

        guide.showLinks(ONE);
        await shell.change({ repository: { installationId: 5, name: "octo/one" } });

        expect(doneSteps()).toEqual(["engine", "github", "repository"]);
        expect(step()).toBe("workflow");
    });

    it("shows why a link failed", async () => {
        await open();

        guide.showLinkError("this link was not started here");
        await settle();

        expect(text()).toMatch(/this link was not started here/);
        expect(announced()).toMatch(/this link was not started here/);
    });
});

describe("repository", () => {
    beforeEach(() => {
        shell.engine = RUNNING_ENGINE;
    });

    it("lets the user choose between several", async () => {
        shell.links = TWO;
        await open();
        expect(step()).toBe("repository");

        await click(/acme\/two/);

        expect(shell.api.chooseGuideRepository).toHaveBeenCalledWith({
            installationId: 9,
            name: "acme/two",
        });
        expect(step()).toBe("workflow");
        expect(shell.api.checkWorkflows).toHaveBeenCalledWith(9, "acme/two");
    });

    it("asks for the repositories again until there are some", async () => {
        shell.links = [{ installationId: 5, repositories: [] }];
        await open();
        expect(shell.api.refreshLinks).toHaveBeenCalledTimes(1);

        shell.links = ONE;
        await seconds(5);
        await shell.change({ repository: { installationId: 5, name: "octo/one" } });

        expect(step()).toBe("workflow");
        expect(tellLinks).toHaveBeenLastCalledWith(ONE);
        const asked = shell.api.refreshLinks.mock.calls.length;
        await seconds(600);
        expect(shell.api.refreshLinks).toHaveBeenCalledTimes(asked);
    });

    it("can go back to choose another one", async () => {
        shell.links = TWO;
        shell.snapshot.repository = { installationId: 5, name: "octo/one" };
        await open();

        await click(/another repository/);

        expect(step()).toBe("repository");
        await click(/octo\/one/);
        expect(step()).toBe("workflow");
    });

    describe("after another one was chosen", () => {
        const checked = () =>
            shell.api.checkWorkflows.mock.calls.map((asked: unknown[]) => asked[1]);

        beforeEach(() => {
            shell.links = TWO;
            shell.snapshot.repository = { installationId: 5, name: "octo/one" };
        });

        async function chooseTwo() {
            await click(/another repository/);
            // Long enough that a check of the first one could start at once.
            await seconds(10);
            await click(/acme\/two/);
        }

        it("checks only the new one", async () => {
            await open();

            await chooseTwo();

            expect(checked()).toEqual(["octo/one", "acme/two"]);
        });

        it("doesn't wait for the check of the old one, and ignores its answer", async () => {
            let answer: (check: RepositoryCheck) => void = () => {};
            shell.api.checkWorkflows.mockReturnValueOnce(
                new Promise((resolve) => (answer = resolve)),
            );
            await open();

            await chooseTwo();
            expect(checked()).toEqual(["octo/one", "acme/two"]);
            answer(workflows("ready"));
            await settle();

            expect(step()).toBe("workflow");
        });
    });
});

describe("workflow", () => {
    it("goes on once the change is on GitHub", async () => {
        await openLinked();
        expect(shell.api.checkWorkflows).toHaveBeenCalledWith(5, "octo/one");
        expect(step()).toBe("workflow");

        shell.check = workflows("ready");
        await seconds(15);

        expect(step()).toBe("firstRun");
    });

    it("asks GitHub less and less often, and not at all after the step", async () => {
        await openLinked();
        await seconds(15 + 30 + 60);
        expect(shell.api.checkWorkflows).toHaveBeenCalledTimes(4);
        await seconds(119);
        expect(shell.api.checkWorkflows).toHaveBeenCalledTimes(4);

        shell.check = workflows("ready");
        await seconds(1);
        expect(step()).toBe("firstRun");
        await seconds(3600);

        expect(shell.api.checkWorkflows).toHaveBeenCalledTimes(5);
    });

    it("looks right away when the user comes back from the browser", async () => {
        await openLinked();
        await seconds(60);
        const asked = shell.api.checkWorkflows.mock.calls.length;

        window.dispatchEvent(new Event("focus"));
        await settle();

        expect(shell.api.checkWorkflows).toHaveBeenCalledTimes(asked + 1);
    });

    it("keeps the ticks while nothing changed on GitHub", async () => {
        await openLinked();
        const box = () => page.querySelector<HTMLInputElement>("input[value=test]");
        if (box()) (box() as HTMLInputElement).checked = true;

        await seconds(15);

        expect(shell.api.checkWorkflows).toHaveBeenCalledTimes(2);
        expect(box()?.checked).toBe(true);
    });

    it("keeps the ticks when GitHub can't be asked for a moment", async () => {
        await openLinked();
        const box = () => page.querySelector<HTMLInputElement>("input[value=test]");
        if (box()) (box() as HTMLInputElement).checked = true;
        shell.api.checkWorkflows.mockRejectedValueOnce("no connection");

        await seconds(15);
        expect(text()).toMatch(/no connection/);
        expect(box()?.checked).toBe(true);

        await seconds(30);
        expect(text()).not.toMatch(/no connection/);
        expect(box()?.checked).toBe(true);
    });

    it("says why a run went to GitHub while the file isn't set up, and keeps the ticks", async () => {
        await openLinked();
        const box = () => page.querySelector<HTMLInputElement>("input[value=test]");
        if (box()) (box() as HTMLInputElement).checked = true;

        await shell.runIs({ name: "refused", reason: "fork_pull_request" });

        expect(step()).toBe("workflow");
        expect(text()).toMatch(/fork/);
        expect(box()?.checked).toBe(true);
    });

    it("says that it goes on by itself after the commit", async () => {
        await openLinked();
        const box = page.querySelector<HTMLInputElement>("input[value=test]");
        if (box) box.checked = true;
        page.querySelector("form")?.dispatchEvent(new Event("submit", { cancelable: true }));
        await settle();

        await click(/Copy the new file/);

        expect(text()).toMatch(/by itself/);
        expect(text()).not.toMatch(/Check again/);
    });

    describe("with a pull request that Backyard opened", () => {
        async function openPullRequest() {
            shell.api.pullRequestAccess.mockResolvedValue({ state: "signedIn", login: "octo" });
            await openLinked();
            page.querySelector<HTMLInputElement>("input[type=checkbox]")?.click();
            await click(/Show the change/);
            await click(/Open the pull request for me/);
        }

        it("waits until it is merged, and then goes on", async () => {
            await openPullRequest();

            expect(step()).toBe("workflow");
            expect(text()).toMatch(/in pull request #12\. Merge it on GitHub if you haven't yet/);
            shell.check = workflows("ready");
            await seconds(15);
            expect(step()).toBe("firstRun");
            expect(text()).not.toMatch(/pull request #12/);
        });

        it("reminds of it when its own run was the first job here", async () => {
            await openPullRequest();

            await shell.runIs({ name: "running" }, true);
            await shell.change({ firstJobRan: true });

            expect(step()).toBeUndefined();
            expect(text()).toMatch(/in pull request #12\. Merge it on GitHub if you haven't yet/);
        });

        it("doesn't take over the pull request of a repository that was left meanwhile", async () => {
            let finish: (answer: PullRequestAnswer) => void = () => {};
            shell.api.openPullRequest.mockReturnValue(new Promise((resolve) => (finish = resolve)));
            await openPullRequest();

            await shell.change({ repository: { installationId: 9, name: "acme/two" } });
            finish({ opened: { number: 12, isNew: true } });
            await seconds(1);

            expect(text()).not.toMatch(/#12/);
        });

        it("looks for the merge soon, however long the step took", async () => {
            await openLinked();
            await seconds(15 + 30 + 60 + 10);
            const asked = shell.api.checkWorkflows.mock.calls.length;
            shell.api.pullRequestAccess.mockResolvedValue({ state: "signedIn", login: "octo" });
            page.querySelector<HTMLInputElement>("input[type=checkbox]")?.click();
            await click(/Show the change/);

            await click(/Open the pull request for me/);

            expect(shell.api.checkWorkflows).toHaveBeenCalledTimes(asked + 1);
        });

        it("forgets it with the repository", async () => {
            await openPullRequest();

            await shell.change({ repository: { installationId: 9, name: "acme/two" } });

            expect(text()).not.toMatch(/#12/);
        });
    });

    it("suggests a workflow for a repository without one, and notices when it is there", async () => {
        shell.check = NO_WORKFLOW;
        await openLinked();
        expect(text()).toMatch(/no workflow yet/);
        expect(text()).toMatch(/found Go/);
        await seconds(15);
        const asked = shell.api.checkWorkflows.mock.calls.length;

        await click(/Create this file on GitHub/);

        expect(shell.api.createWorkflowOnGithub).toHaveBeenCalledWith("octo/one", STARTER);
        expect(text()).toMatch(/filled in.*this page goes on by itself/);
        // The wait starts over, as a commit is likely to follow.
        shell.check = workflows("ready");
        await seconds(15);
        expect(shell.api.checkWorkflows).toHaveBeenCalledTimes(asked + 1);
        expect(step()).toBe("firstRun");
    });

    it("still offers GitHub's own workflows", async () => {
        shell.check = NO_WORKFLOW;
        await openLinked();

        await click(/Choose a workflow on GitHub/);

        expect(shell.api.openOnGithub).toHaveBeenCalledWith("octo/one", { name: "newWorkflow" });
    });

    it("shows why the files can't be read, and tries again", async () => {
        shell.api.checkWorkflows.mockRejectedValueOnce("the server is too old");
        await openLinked();
        expect(text()).toMatch(/the server is too old/);

        await seconds(15);

        expect(text()).not.toMatch(/too old/);
    });

    it("goes on when a run asked Backyard from another branch", async () => {
        await openLinked();

        await shell.runIs({ name: "approved" });

        expect(step()).toBe("firstRun");
    });
});

describe("first run", () => {
    it("shows live how far the run is", async () => {
        await openReady();
        expect(text()).toMatch(/Waiting for the first run/);

        await shell.runIs({ name: "approved" });
        expect(text()).toMatch(/coming to this machine/);
        await shell.runIs({ name: "preparing" });
        expect(text()).toMatch(/arrived/);
        expect(announced()).toMatch(/arrived/);
    });

    it("ends when a job runs here, and then shows how it ended", async () => {
        await openReady();

        await shell.change({
            firstJobRan: true,
            run: { runId: 42, repository: "octo/one", state: { name: "running" }, ranHere: true },
        });
        expect(step()).toBeUndefined();
        expect(doneSteps()).toHaveLength(5);
        expect(text()).toMatch(/first job.*this machine/i);

        await shell.runIs({ name: "finished", conclusion: "failure" }, true);
        expect(text()).toMatch(/failed/);
        await click(/Open the run/);
        expect(shell.api.openOnGithub).toHaveBeenCalledWith("octo/one", { name: "run", runId: 42 });
    });

    it("says why a run went to GitHub", async () => {
        await openReady();

        await shell.runIs({ name: "refused", reason: "fork_pull_request" });
        expect(text()).toMatch(/fork/);
        expect(step()).toBe("firstRun");

        await shell.runIs({ name: "refused", reason: "device_paused" });
        expect(text()).toMatch(/getting ready to update Backyard/);

        await shell.runIs({ name: "refused", reason: "something_new" });
        expect(text()).toMatch(/something_new/);

        await shell.runIs({ name: "handedBack", detail: "could not pull the image" });
        expect(text()).toMatch(/could not pull the image/);
    });

    it("doesn't call a run that was handed back halfway running", async () => {
        await openReady();

        await shell.change({
            firstJobRan: true,
            run: {
                runId: 42,
                repository: "octo/one",
                state: { name: "handedBack", detail: "no space left" },
                ranHere: true,
            },
        });

        expect(text()).toMatch(/first job ran on this machine/i);
        expect(text()).toMatch(/another job.*no space left/i);
    });

    it("explains a run that never asked Backyard", async () => {
        await openReady();

        expect(text()).toMatch(/pick/);
        await click(/Open the runs on GitHub/);
        expect(shell.api.openOnGithub).toHaveBeenCalledWith("octo/one", { name: "runs" });
    });

    it("says what an older server can't tell", async () => {
        shell.snapshot.worker = { tellsRefusals: false, tellsResults: false };
        await openReady();
        expect(text()).toMatch(/server can't tell.*why/);

        await shell.change({
            firstJobRan: true,
            run: {
                runId: 42,
                repository: "octo/one",
                state: { name: "finished", conclusion: null },
                ranHere: true,
            },
        });

        expect(text()).toMatch(/server can't tell.*passed/);
    });

    it("warns while this machine is offline", async () => {
        await openReady();
        expect(text()).not.toMatch(/This machine is offline/);

        guide.showStatus("offline");
        expect(text()).toMatch(/This machine is offline/);
    });
});

describe("leaving and coming back", () => {
    it("is set aside with Finish later", async () => {
        await openLinked();

        await click(/Finish later/);

        expect(shell.api.showGuide).toHaveBeenCalledWith("setAside");
        expect(leave).toHaveBeenCalled();
    });

    it("says why it can't be set aside", async () => {
        shell.api.showGuide.mockRejectedValueOnce("the disk is full");
        await openLinked();

        await click(/Finish later/);

        const alert = page.querySelector<HTMLElement>("[role=alert]");
        expect(alert?.textContent).toMatch(/the disk is full/);
        expect(alert?.hidden).toBe(false);
        await click(/Finish later/);
        expect(alert?.hidden).toBe(true);
    });

    it("closes for good at the end", async () => {
        shell.snapshot.firstJobRan = true;
        await openReady();
        expect(hasButton(/Finish later/)).toBe(false);

        await click(/Go to the dashboard/);

        expect(shell.api.showGuide).toHaveBeenCalledWith("closed");
        expect(leave).toHaveBeenCalled();
    });

    it("asks nothing while it can't be seen", async () => {
        await openLinked();
        const asked = () =>
            [
                shell.api.engineStatus,
                shell.api.checkWorkflows,
                shell.api.fetchDefaultImage,
                shell.api.refreshLinks,
            ].reduce((sum, call) => sum + call.mock.calls.length, 0);

        await shell.setWindowShown(false);
        let before = asked();
        await seconds(3600);
        expect(asked()).toBe(before);

        await shell.setWindowShown(true);
        expect(asked()).toBeGreaterThan(before);

        const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
        document.dispatchEvent(new Event("visibilitychange"));
        before = asked();
        await seconds(3600);
        expect(asked()).toBe(before);
        hidden.mockRestore();
        document.dispatchEvent(new Event("visibilitychange"));
        await settle();
        expect(asked()).toBeGreaterThan(before);

        guide.setShown(false);
        await settle();
        before = asked();
        await seconds(3600);
        expect(asked()).toBe(before);
    });

    it("ignores news that is older than what it shows", async () => {
        await openReady();
        await shell.runIs({ name: "preparing" });
        const newest = shell.snapshot;

        await shell.change({ revision: newest.revision - 1, run: null });

        expect(text()).toMatch(/arrived/);
    });

    it("moves the keyboard to the next step when its button is gone", async () => {
        await open();
        button(/Get OrbStack/).focus();

        shell.engine = RUNNING_ENGINE;
        await seconds(3);

        expect(document.activeElement?.textContent).toMatch(/GitHub/);
    });

    it("keeps the keyboard on a button that is still there", async () => {
        shell.options = [{ kind: "orbstack", label: "OrbStack", setup: { name: "startable" } }];
        await open();
        button(/Start OrbStack/).focus();

        await click(/Start OrbStack/);

        expect(document.activeElement?.textContent).toBe("Start OrbStack");
    });

    it("takes the keyboard along from step to step", async () => {
        await open();
        button(/Get OrbStack/).focus();
        shell.engine = RUNNING_ENGINE;
        await seconds(3);

        guide.showLinks(TWO);
        await settle();

        expect(document.activeElement?.textContent).toBe("Repository");
    });

    it("moves the keyboard on when the guide ends and Finish later goes away", async () => {
        await openReady();
        button(/Finish later/).focus();

        await shell.change({ firstJobRan: true });

        expect(document.activeElement?.textContent).toBe("First run");
    });

    it("leaves the focus alone when the user is elsewhere", async () => {
        await open();
        button(/Finish later/).focus();

        shell.engine = RUNNING_ENGINE;
        await seconds(3);

        expect(document.activeElement?.textContent).toMatch(/Finish later/);
    });
});
