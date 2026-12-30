import type { AppApi, GuideView } from "../../src/api";
import { claudeApi } from "./claude";
import { deviceApi } from "./device";
import { engineApi } from "./engine";
import { githubLogApi } from "./github-log";
import { githubPagesApi } from "./github-pages";
import { guideApi } from "./guide";
import { jobHistoryApi } from "./job-history";
import { jobLogApi } from "./job-log";
import { notificationApi } from "./notifications";
import { problemReportApi } from "./problem-report";
import { pullRequestApi } from "./pull-requests";
import { savedLogsApi } from "./saved-logs";
import { spaceLimitApi } from "./space-limit";
import { updateApi } from "./updates";
import { workflowApi } from "./workflows";

/**
 * Answers for the app shell, with one file per topic as in src/api. Each part has the type of its
 * topic, so that the type check notices a new call, or one that needs another answer.
 */
export const madeUpApi = (guideView: GuideView): AppApi => ({
    ...deviceApi(),
    ...workflowApi,
    ...claudeApi,
    ...pullRequestApi(),
    ...engineApi(),
    ...guideApi(guideView),
    ...githubPagesApi,
    ...jobHistoryApi,
    ...jobLogApi,
    ...githubLogApi,
    ...savedLogsApi(),
    ...spaceLimitApi(),
    ...notificationApi(),
    ...updateApi(),
    ...problemReportApi,
});
