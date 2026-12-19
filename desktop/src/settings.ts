import type { EngineApi, EngineChoice, EngineHealth, EngineStatus } from "./api";
import { element, required } from "./dom";

/** Renders the container engine settings into `root`. */
export async function mountEngineSettings(root: HTMLElement, api: EngineApi): Promise<void> {
  const initial = await api.engineStatus();
  root.replaceChildren(layout());

  const options = required(root, "[data-engine-options]");
  const socketForm = required(root, "[data-socket-form]") as HTMLFormElement;
  const socketPath = required(root, "[data-socket-path]") as HTMLInputElement;
  const error = required(root, "[data-settings-error]");

  const show = (status: EngineStatus) => {
    error.hidden = true;
    options.replaceChildren(...engineOptions(status, choose));
    if (status.choice.mode === "socket") socketPath.value = status.choice.path;
    required(root, "[data-engine-socket]").textContent = status.socket ?? "None";
    const health = required(root, "[data-engine-health]");
    health.textContent = healthLabel(status.health);
    health.dataset.state = status.health.state;
  };
  const showError = (message: unknown) => {
    error.textContent = String(message);
    error.hidden = false;
  };
  const choose = (choice: EngineChoice) => {
    api.setEngine(choice).then(show, showError);
  };

  socketForm.addEventListener("submit", (event) => {
    event.preventDefault();
    choose({ mode: "socket", path: socketPath.value.trim() });
  });
  required(root, "[data-check-engine]").addEventListener("click", () => {
    api.engineStatus().then(show, showError);
  });
  show(initial);
}

export function healthLabel(health: EngineHealth): string {
  return health.state === "healthy"
    ? `Connected · ${health.product} ${health.version} (API ${health.apiVersion})`
    : `Not reachable: ${health.error}`;
}

function layout(): DocumentFragment {
  const template = document.createElement("template");
  template.innerHTML = `
    <section class="card">
      <h2>Container engine</h2>
      <p class="hint">Jobs run in containers on a Docker-compatible engine.</p>
      <div class="options" data-engine-options></div>
      <form class="socket-form" data-socket-form>
        <label class="hint" for="socket-path">Socket path</label>
        <input id="socket-path" type="text" spellcheck="false" placeholder="/var/run/docker.sock" data-socket-path />
        <button class="secondary" type="submit">Use this socket</button>
      </form>
      <dl class="engine-state">
        <dt class="hint">In use</dt>
        <dd><code data-engine-socket></code></dd>
        <dt class="hint">Health</dt>
        <dd class="health" data-engine-health></dd>
      </dl>
      <p class="error" role="alert" data-settings-error hidden></p>
      <button class="secondary" type="button" data-check-engine>Check again</button>
    </section>`;
  return template.content;
}

function engineOptions(
  status: EngineStatus,
  choose: (choice: EngineChoice) => void,
): HTMLElement[] {
  const { choice } = status;
  const rows = [
    option("auto", "Automatic", "First engine found", choice.mode === "auto", false, () =>
      choose({ mode: "auto" }),
    ),
    ...status.engines.map((engine) => {
      const row = option(
        engine.kind,
        engine.label,
        engine.socket ? "Detected" : "Not found",
        choice.mode === "engine" && choice.kind === engine.kind,
        engine.socket === null,
        () => choose({ mode: "engine", kind: engine.kind }),
      );
      row.dataset.engine = engine.kind;
      return row;
    }),
  ];
  // Picking "Custom socket" waits for a path; the form below saves it.
  rows.push(
    option(
      "socket",
      "Custom socket",
      "Set a path below",
      choice.mode === "socket",
      false,
      () => {},
    ),
  );
  return rows;
}

function option(
  value: string,
  label: string,
  hint: string,
  checked: boolean,
  disabled: boolean,
  onPick: () => void,
): HTMLElement {
  const row = element("label", "option");
  const input = element("input", "");
  input.type = "radio";
  input.name = "engine";
  input.value = value;
  input.checked = checked;
  input.disabled = disabled;
  input.addEventListener("change", () => {
    if (input.checked) onPick();
  });
  row.append(input, element("span", "", label), element("span", "hint", hint));
  return row;
}
