import * as core from "@actions/core";
import { pickRunner } from "./pick-runner";
import { run } from "./run";

void run(pickRunner, core);
