import { type ClaudeApi, claudeApi } from "./claude";
import { type DeviceApi, deviceApi } from "./device";
import { type EngineApi, engineApi } from "./engine";
import { type GithubLogApi, githubLogApi } from "./github-log";
import { type GithubPagesApi, githubPagesApi } from "./github-pages";
import { type GuideApi, guideApi } from "./guide";
import { type JobHistoryApi, jobHistoryApi } from "./job-history";
import { type JobLogApi, jobLogApi } from "./job-log";
import { type NotificationApi, notificationApi } from "./notifications";
import { type ProblemReportApi, problemReportApi } from "./problem-report";
import { type PullRequestApi, pullRequestApi } from "./pull-requests";
import { type SavedLogsApi, savedLogsApi } from "./saved-logs";
import { type SpaceLimitApi, spaceLimitApi } from "./space-limit";
import { type UpdateApi, updateApi } from "./updates";
import { type WorkflowApi, workflowApi } from "./workflows";

export type * from "./device";
export type * from "./workflows";
export type * from "./claude";
export type * from "./pull-requests";
export type * from "./engine";
export type * from "./guide";
export type * from "./github-pages";
export type * from "./job-history";
export type * from "./job-log";
export type * from "./github-log";
export type * from "./saved-logs";
export type * from "./space-limit";
export type * from "./notifications";
export type * from "./updates";
export type * from "./problem-report";

/** Everything that the window can ask of the app shell. A part of the window names only what it uses. */
export type AppApi = DeviceApi &
    WorkflowApi &
    ClaudeApi &
    PullRequestApi &
    EngineApi &
    GuideApi &
    GithubPagesApi &
    JobHistoryApi &
    JobLogApi &
    GithubLogApi &
    SavedLogsApi &
    SpaceLimitApi &
    NotificationApi &
    UpdateApi &
    ProblemReportApi;

/** The Tauri commands and events of src-tauri/src/main.rs. */
export const tauriApi: AppApi = {
    ...deviceApi,
    ...workflowApi,
    ...claudeApi,
    ...pullRequestApi,
    ...engineApi,
    ...guideApi,
    ...githubPagesApi,
    ...jobHistoryApi,
    ...jobLogApi,
    ...githubLogApi,
    ...savedLogsApi,
    ...spaceLimitApi,
    ...notificationApi,
    ...updateApi,
    ...problemReportApi,
};
