// Gives the real worker of actions/runner a made-up job, the way its listener does, and answers it
// in GitHub's place. So the runner itself runs the steps, hides the secret and writes its files.
// Runs in a container, with the runner's own Node.js: node job.mjs <folder of the runner> <job>.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";

const NEW_JOB = 1;
const [runner, job] = process.argv.slice(2);
const { secret, steps, staysForMs } = JSON.parse(job);

const github = createServer((request, response) => {
    request.resume();
    response.setHeader("content-type", "application/json");
    response.end("{}");
});
await new Promise((listening) => github.listen(0, "127.0.0.1", listening));
const url = `http://127.0.0.1:${github.address().port}/`;

const settings = { agentId: 1, agentName: "test", poolId: 1, poolName: "Default", serverUrl: url };
writeFileSync(`${runner}/.runner`, JSON.stringify({ ...settings, workFolder: "_work" }));

const dictionary = (values) => ({ t: 2, d: Object.entries(values).map(([k, v]) => ({ k, v })) });
const message = {
    messageType: "RunnerJobRequest",
    plan: { scopeIdentifier: randomUUID(), planType: "free", planId: randomUUID(), version: 12 },
    timeline: { id: randomUUID() },
    jobId: randomUUID(),
    jobDisplayName: "test",
    jobName: "test",
    requestId: 1,
    variables: {
        "system.culture": { value: "en-US" },
        MY_SECRET: { value: secret, isSecret: true },
    },
    resources: {
        endpoints: [
            {
                name: "SystemVssConnection",
                url,
                authorization: { scheme: "OAuth", parameters: { AccessToken: "not-a-real-token" } },
            },
        ],
    },
    contextData: {
        github: dictionary({
            repository: "octo/live-log-test",
            run_id: "42",
            triggering_actor: "octocat",
        }),
    },
    steps: steps.map(({ name, run, if: condition = "success()" }) => ({
        type: "action",
        reference: { type: "script" },
        id: randomUUID(),
        name: "__run",
        contextName: "__run",
        condition,
        displayNameToken: name,
        inputs: { type: 2, map: [{ Key: "script", Value: run }] },
    })),
    fileTable: [".github/workflows/ci.yml"],
};

const number = (value) => {
    const bytes = Buffer.alloc(4);
    bytes.writeInt32LE(value);
    return bytes;
};
const body = Buffer.from(JSON.stringify(message), "utf16le");
const worker = spawn(`${runner}/bin/Runner.Worker`, ["spawnclient", "3", "4"], {
    cwd: runner,
    stdio: ["ignore", "inherit", "inherit", "pipe", "pipe"],
});
worker.stdio[3].write(Buffer.concat([number(NEW_JOB), number(body.length), body]));
// The container ends with this process.
worker.on("exit", () => setTimeout(() => process.exit(0), staysForMs));
