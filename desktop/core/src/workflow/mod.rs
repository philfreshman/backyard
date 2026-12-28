//! Says whether a workflow file can use Backyard, and what is missing (docs/workflow-check.md).
//!
//! [`check_workflow`] only looks at the text it is given, so everything that needs a verdict on a
//! workflow (the dashboard, a changed file, a proposal) can share it.

mod blockers;
mod docker;
mod evaluate;
mod expression;
mod jobs;
mod matrix;
mod pick;
mod repository;
mod runs_on;
mod setup;
mod starter;
mod suggested_image;
mod verdict;
mod yaml;

pub use blockers::{Blocker, BlockerCode};
use jobs::{Job, Picks};
pub use repository::{
    check_repository, FileCheck, FileContent, FileOutcome, RepositoryCheck, SkipReason,
    WorkflowFile,
};
use runs_on::Choice;
pub use setup::{
    claude_can_try, compare_setup, plain_sentence, propose_setup, review_setup, setup_options,
    BrokenRule, Change, ChangedFile, JobChoice, JobOption, LeftAlone, Line, LineChange, Note,
    NoteCode, Proposal, Refusal, RefusalCode, Reviewed, Row, RuleCode, SetupOptions,
};
pub use starter::{suggest_starter, Language, ProjectFiles, Starter};
pub use suggested_image::{suggest_image, SuggestedImage};
pub use verdict::{JobCheck, Placement, Problem, ProblemCode, SetupState, WorkflowCheck};
use yaml::Node;

/// Checks the text of one workflow file.
pub fn check_workflow(text: &str) -> WorkflowCheck {
    let workflow = match read(text) {
        Ok(workflow) => workflow,
        Err(problem) => return WorkflowCheck::unreadable(problem),
    };
    let jobs = Job::all_of(&workflow);
    let picks = Picks::of(&jobs);
    let problems = problems(&workflow, &jobs, &picks);
    WorkflowCheck {
        state: state(&problems, &jobs),
        problems,
        jobs: jobs.iter().map(|job| check_job(job, &picks)).collect(),
    }
}

fn read(text: &str) -> Result<Node, Problem> {
    let workflow = yaml::parse(text).map_err(|error| Problem {
        line: Some(error.line),
        detail: Some(error.message),
        ..Problem::with_file(ProblemCode::InvalidYaml)
    })?;
    let lacks = |key: &str| Problem {
        detail: Some(key.to_owned()),
        ..Problem::with_file(ProblemCode::NotAWorkflow)
    };
    let workflow = workflow.ok_or_else(|| lacks("jobs"))?;
    if Job::all_of(&workflow).is_empty() {
        return Err(lacks("jobs"));
    }
    if workflow.get("on").is_none_or(Node::is_empty) {
        return Err(lacks("on"));
    }
    Ok(workflow)
}

fn state(problems: &[Problem], jobs: &[Job]) -> SetupState {
    let only_lacks_pick = problems.iter().all(|p| p.code == ProblemCode::NoPickJob);
    if problems.is_empty() {
        SetupState::Ready
    } else if only_lacks_pick && !jobs::rely_on_missing_pick(jobs) {
        SetupState::NotSetUp
    } else {
        SetupState::NeedsFix
    }
}

fn check_job(job: &Job, picks: &Picks) -> JobCheck {
    let is_pick = picks.contains(job.id);
    let follows_pick = picks.are_asked_by(job);
    let choices = job.runner_choices();
    let mut blockers = blockers::job_blockers(job.body, picks);
    if follows_pick {
        // A called workflow that is told where to run can do so on the user's machine.
        blockers.retain(|blocker| blocker.code != BlockerCode::ReusableWorkflow);
    }
    let mut partial_blockers = vec![];
    if !is_pick {
        let runner_blockers = runner_blockers(&choices, picks);
        if follows_pick || choices.iter().any(Choice::is_standard_linux) {
            partial_blockers = runner_blockers;
        } else {
            blockers.extend(runner_blockers);
        }
    }
    JobCheck {
        id: job.id.to_owned(),
        placement: if is_pick {
            Placement::Pick
        } else if follows_pick {
            Placement::FollowsPick
        } else if blockers.is_empty() {
            Placement::StaysOnGithub
        } else {
            Placement::CannotRunHere
        },
        blockers,
        partial_blockers,
    }
}

fn runner_blockers(choices: &[Choice], picks: &Picks) -> Vec<Blocker> {
    let mut blockers: Vec<Blocker> = vec![];
    for blocker in choices
        .iter()
        .filter(|choice| !picks.are_asked_for(choice))
        .filter_map(Choice::blocker)
    {
        if !blockers.contains(&blocker) {
            blockers.push(blocker);
        }
    }
    blockers
}

fn problems(workflow: &Node, jobs: &[Job], picks: &Picks) -> Vec<Problem> {
    let mut problems = if picks.is_empty() {
        vec![Problem::with_file(ProblemCode::NoPickJob)]
    } else {
        setup_problems(workflow, jobs, picks)
    };
    let without_runner = jobs.iter().filter(|job| !job.has_runner());
    problems.extend(without_runner.map(|job| job.problem(ProblemCode::NoRunsOn)));
    problems.extend(jobs.iter().flat_map(|job| unknown_needs(job, jobs)));
    // One is enough: every job in the circle depends on itself.
    let waits_for_itself = |job: &&Job| jobs::depends_on(jobs, job, job.id);
    let circle = jobs.iter().find(waits_for_itself);
    problems.extend(circle.map(|job| job.problem(ProblemCode::CircularNeeds)));
    problems
}

fn unknown_needs(job: &Job, jobs: &[Job]) -> Vec<Problem> {
    job.needs()
        .filter(|need| !jobs.iter().any(|job| job.id.eq_ignore_ascii_case(need)))
        .map(|need| Problem {
            detail: Some(need.to_owned()),
            ..job.problem(ProblemCode::UnknownNeed)
        })
        .collect()
}

/// What keeps a workflow that has a `pick` job from using it.
fn setup_problems(workflow: &Node, jobs: &[Job], picks: &Picks) -> Vec<Problem> {
    let nobody_asks = !jobs.iter().any(|job| picks.are_asked_by(job));
    let mut problems: Vec<Problem> = jobs
        .iter()
        .flat_map(|job| match check_job(job, picks).placement {
            _ if picks.are_named_outside_braces_by(job) => {
                vec![job.problem(ProblemCode::MissingBraces)]
            }
            Placement::Pick => pick_problems(workflow, job),
            Placement::FollowsPick => follower_problems(job, picks),
            Placement::StaysOnGithub => {
                let forgot_to_ask = nobody_asks || picks.are_needed_by(job);
                if forgot_to_ask && job.has_runner() && !picks.are_only_reported_by(job) {
                    vec![job.problem(ProblemCode::FixedRunsOn)]
                } else {
                    vec![]
                }
            }
            Placement::CannotRunHere => vec![],
        })
        .collect();
    let explains = |code| matches!(code, ProblemCode::FixedRunsOn | ProblemCode::MissingBraces);
    let is_explained = problems.iter().any(|problem| explains(problem.code));
    if nobody_asks && !is_explained {
        problems.push(Problem::with_file(ProblemCode::NobodyAsksPick));
    }
    problems
}

fn pick_problems(workflow: &Node, pick: &Job) -> Vec<Problem> {
    let mut problems = vec![];
    if !pick::may_request_id_token(workflow, pick.body) {
        problems.push(pick.problem(ProblemCode::NoIdToken));
    }
    if pick::runner_outputs(pick.body).is_empty() {
        problems.push(pick.problem(ProblemCode::NoRunnerOutput));
    }
    problems
}

fn follower_problems(job: &Job, picks: &Picks) -> Vec<Problem> {
    let asks_for_more = job
        .runner_choices()
        .iter()
        .any(|choice| picks.are_asked_for(choice) && choice.asks_for_more_than_an_output());
    let cannot_run_here = !check_job(job, picks).blockers.is_empty();
    [
        (picks.are_asked_too_early_by(job), ProblemCode::NoNeedsPick),
        (picks.are_asked_wrongly_by(job), ProblemCode::UnknownOutput),
        (asks_for_more, ProblemCode::ExtraRunnerLabels),
        (cannot_run_here, ProblemCode::CannotRunHere),
    ]
    .into_iter()
    .filter(|(applies, _)| *applies)
    .map(|(_, code)| job.problem(code))
    .collect()
}
