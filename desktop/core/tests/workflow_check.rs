//! Checks the sample workflows in `tests/workflows/` through the public function, the way the app
//! and later features use it.

use backyard_core::workflow::{
    check_repository, check_workflow, BlockerCode, FileContent, Placement, ProblemCode,
    RepositoryCheck, SetupState, SkipReason, WorkflowCheck, WorkflowFile,
};
use std::path::PathBuf;

fn read(sample: &str) -> String {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/workflows")
        .join(sample);
    std::fs::read_to_string(path).unwrap()
}

fn check(sample: &str) -> WorkflowCheck {
    check_workflow(&read(sample))
}

/// Each problem's code and the job it is about.
fn problems(check: &WorkflowCheck) -> Vec<(ProblemCode, Option<&str>)> {
    check
        .problems
        .iter()
        .map(|problem| (problem.code, problem.job.as_deref()))
        .collect()
}

fn placements(check: &WorkflowCheck) -> Vec<(&str, Placement)> {
    check
        .jobs
        .iter()
        .map(|job| (job.id.as_str(), job.placement))
        .collect()
}

#[track_caller]
fn assert_ready(check: &WorkflowCheck, jobs: &[(&str, Placement)]) {
    assert_eq!(check.state, SetupState::Ready);
    assert_eq!(problems(check), vec![]);
    assert_eq!(placements(check), jobs);
}

#[test]
fn a_job_that_goes_where_pick_says_is_ready() {
    let check = check("ready.yml");

    assert_ready(
        &check,
        &[("pick", Placement::Pick), ("test", Placement::FollowsPick)],
    );
}

#[test]
fn a_workflow_without_a_pick_job_is_not_set_up() {
    let check = check("no-pick-job.yml");

    assert_eq!(check.state, SetupState::NotSetUp);
    assert_eq!(problems(&check), vec![(ProblemCode::NoPickJob, None)]);
    assert_eq!(
        placements(&check),
        vec![
            ("lint", Placement::StaysOnGithub),
            ("test", Placement::StaysOnGithub)
        ]
    );
}

/// `ready.yml` with one part replaced.
fn ready_but(from: &str, to: &str) -> WorkflowCheck {
    let ready = read("ready.yml");
    assert!(ready.contains(from), "ready.yml doesn't contain {from:?}");
    check_workflow(&ready.replace(from, to))
}

#[test]
fn a_pick_job_without_id_token_write_needs_a_fix() {
    let check = check("no-id-token.yml");

    assert_eq!(check.state, SetupState::NeedsFix);
    assert_eq!(
        problems(&check),
        vec![(ProblemCode::NoIdToken, Some("pick"))]
    );
}

#[test]
fn id_token_can_be_granted_on_the_job_or_on_the_workflow() {
    const JOB: &str =
        "    permissions:\n      id-token: write # lets the action prove which run is asking\n";
    const JOBS: &str = "jobs:\n";
    let ready = read("ready.yml");
    let with = |workflow: &str, job: &str| {
        check_workflow(
            &ready
                .replace(JOB, job)
                .replace(JOBS, &format!("{workflow}{JOBS}")),
        )
        .state
    };

    for (workflow, job) in [
        ("permissions:\n  id-token: write\n", ""),
        ("permissions: write-all\n", ""),
        ("", "    permissions: write-all\n"),
        (
            "permissions: {}\n",
            "    permissions: { id-token: write }\n",
        ),
    ] {
        assert_eq!(with(workflow, job), SetupState::Ready, "{workflow}{job}");
    }
    for (workflow, job) in [
        ("permissions: read-all\n", ""),
        ("permissions:\n  id-token: none\n", ""),
        // A job's own permissions replace the workflow's, they don't add to them.
        (
            "permissions:\n  id-token: write\n",
            "    permissions:\n      contents: read\n",
        ),
        ("permissions: write-all\n", "    permissions: {}\n"),
    ] {
        assert_eq!(with(workflow, job), SetupState::NeedsFix, "{workflow}{job}");
    }
}

#[test]
fn a_pick_job_that_does_not_hand_on_its_answer_needs_a_fix() {
    let check = check("no-runner-output.yml");

    assert_eq!(check.state, SetupState::NeedsFix);
    assert_eq!(
        problems(&check),
        vec![(ProblemCode::NoRunnerOutput, Some("pick"))]
    );
}

#[test]
fn the_output_must_come_from_the_pick_step() {
    let check = ready_but("- id: pick", "- id: ask");

    assert_eq!(
        problems(&check),
        vec![(ProblemCode::NoRunnerOutput, Some("pick"))]
    );
}

#[test]
fn the_action_is_recognised_by_tag_branch_or_commit() {
    for version in [
        "v1.2.0",
        "main",
        "3b2f1c0d9e8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c # v1.2.0",
    ] {
        let check = ready_but("backyard-ci@v1", &format!("backyard-ci@{version}"));

        assert_eq!(check.state, SetupState::Ready, "{version}");
    }
}

#[test]
fn a_job_that_uses_picks_answer_without_waiting_for_it_needs_a_fix() {
    let check = check("no-needs-pick.yml");

    assert_eq!(check.state, SetupState::NeedsFix);
    assert_eq!(
        problems(&check),
        vec![(ProblemCode::NoNeedsPick, Some("test"))]
    );
}

#[test]
fn waiting_for_a_job_that_waits_for_pick_is_not_enough() {
    let check = ready_but(
        "  test:\n    needs: pick\n",
        "  lint:\n    needs: pick\n    runs-on: ubuntu-latest\n  test:\n    needs: lint\n",
    );

    // `needs.pick` is empty unless the job itself names pick, so nothing would run.
    assert!(problems(&check).contains(&(ProblemCode::NoNeedsPick, Some("test"))));
}

#[test]
fn a_job_that_waits_for_pick_but_has_a_fixed_runs_on_needs_a_fix() {
    let check = check("fixed-runs-on.yml");

    assert_eq!(check.state, SetupState::NeedsFix);
    assert_eq!(
        problems(&check),
        vec![(ProblemCode::FixedRunsOn, Some("test"))]
    );
    assert_eq!(check.problems[0].line, Some(16));
}

#[test]
fn a_pick_job_nobody_asks_makes_every_fixed_runs_on_a_problem() {
    let check = check_workflow(&read("fixed-runs-on.yml").replace("    needs: pick\n", ""));

    assert_eq!(
        problems(&check),
        vec![(ProblemCode::FixedRunsOn, Some("test"))]
    );
}

#[test]
fn a_workflow_is_ready_when_some_jobs_stay_on_github_on_purpose() {
    let check = check("some-jobs-stay.yml");

    assert_ready(
        &check,
        &[
            ("pick", Placement::Pick),
            ("test", Placement::FollowsPick),
            ("deploy", Placement::StaysOnGithub),
            ("all-green", Placement::StaysOnGithub),
        ],
    );
}

#[test]
fn a_pick_job_can_have_any_name() {
    let renamed = read("ready.yml")
        .replace("  pick:\n", "  where-to-run:\n")
        .replace("needs: pick", "needs: where-to-run")
        .replace("needs.pick.", "needs['where-to-run'].");

    assert_eq!(check_workflow(&renamed).state, SetupState::Ready);
}

#[test]
fn a_job_called_pick_that_is_not_backyards_does_not_count() {
    let check = ready_but("philfreshman/backyard-ci@v1", "someone/pick-a-runner@v1");

    assert_eq!(check.state, SetupState::NotSetUp);
    assert_eq!(problems(&check), vec![(ProblemCode::NoPickJob, None)]);
}

#[test]
fn jobs_that_ask_a_missing_pick_job_need_a_fix() {
    let ready = read("ready.yml");
    let (before, rest) = ready.split_once("  pick:\n").unwrap();
    let (_, after) = rest.split_once("\n\n").unwrap();

    let check = check_workflow(&format!("{before}{after}"));

    assert_eq!(check.state, SetupState::NeedsFix);
    assert_eq!(
        problems(&check),
        vec![
            (ProblemCode::NoPickJob, None),
            (ProblemCode::UnknownNeed, Some("test"))
        ]
    );
}

#[test]
fn a_job_must_ask_for_an_output_pick_has() {
    let check = ready_but("needs.pick.outputs.runner", "needs.pick.outputs.label");

    assert_eq!(check.state, SetupState::NeedsFix);
    assert_eq!(
        problems(&check),
        vec![(ProblemCode::UnknownOutput, Some("test"))]
    );
}

/// Why each job can't run on the user's machine at all.
fn blockers(check: &WorkflowCheck) -> Vec<(&str, Vec<BlockerCode>)> {
    check
        .jobs
        .iter()
        .map(|job| {
            let codes = job.blockers.iter().map(|blocker| blocker.code).collect();
            (job.id.as_str(), codes)
        })
        .collect()
}

#[test]
fn says_which_jobs_cannot_run_here_and_why() {
    use BlockerCode::*;
    for (sample, expected) in [
        (
            "macos-and-windows.yml",
            vec![("mac", vec![Macos]), ("windows", vec![Windows])],
        ),
        ("services.yml", vec![("integration", vec![Services])]),
        (
            "container.yml",
            vec![("short", vec![Container]), ("long", vec![Container])],
        ),
        (
            "docker.yml",
            vec![
                ("build-action", vec![Docker]),
                ("command", vec![Docker]),
                ("compose", vec![Docker]),
                ("image-as-step", vec![Docker]),
                ("no-docker", vec![]),
            ],
        ),
        (
            "reusable-workflow.yml",
            vec![("shared", vec![ReusableWorkflow])],
        ),
        (
            "special-runner.yml",
            vec![
                ("self-hosted", vec![SpecialRunner]),
                ("group", vec![SpecialRunner]),
                ("arm", vec![SpecialRunner]),
                ("chosen-elsewhere", vec![UnknownRunner]),
            ],
        ),
    ] {
        let check = check(sample);

        assert_eq!(blockers(&check), expected, "{sample}");
        for job in &check.jobs {
            let expected = if job.blockers.is_empty() {
                Placement::StaysOnGithub
            } else {
                Placement::CannotRunHere
            };
            assert_eq!(job.placement, expected, "{sample} {}", job.id);
        }
    }
}

#[test]
fn names_the_part_of_a_blocker_that_is_in_the_file() {
    let detail = |sample: &str, job: usize| check(sample).jobs[job].blockers[0].detail.clone();

    assert_eq!(
        detail("docker.yml", 0).as_deref(),
        Some("docker/build-push-action@v7")
    );
    assert_eq!(
        detail("special-runner.yml", 0).as_deref(),
        Some("self-hosted, linux, x64")
    );
    assert_eq!(
        detail("special-runner.yml", 1).as_deref(),
        Some("big-machines")
    );
}

/// Why some variants of each job's matrix can't run on the user's machine.
fn partial_blockers(check: &WorkflowCheck) -> Vec<BlockerCode> {
    check
        .jobs
        .iter()
        .flat_map(|job| job.partial_blockers.iter().map(|blocker| blocker.code))
        .collect()
}

#[test]
fn a_matrix_can_run_here_in_part() {
    let check = check("matrix.yml");

    assert_eq!(placements(&check), vec![("test", Placement::StaysOnGithub)]);
    assert_eq!(
        partial_blockers(&check),
        vec![BlockerCode::Macos, BlockerCode::Windows]
    );
    assert_eq!(blockers(&check), vec![("test", vec![])]);
}

#[test]
fn a_matrix_is_ready_when_its_linux_part_follows_pick() {
    let check = check("matrix-ready.yml");

    assert_eq!(check.state, SetupState::Ready);
    assert_eq!(
        placements(&check),
        vec![
            ("pick", Placement::Pick),
            ("by-expression", Placement::FollowsPick),
            ("by-value", Placement::FollowsPick),
        ]
    );
    assert_eq!(partial_blockers(&check), vec![BlockerCode::Macos]);
}

#[test]
fn a_matrix_without_any_linux_cannot_run_here() {
    let matrix = read("matrix.yml").replace("ubuntu-latest", "macos-13");

    assert_eq!(
        blockers(&check_workflow(&matrix)),
        vec![(
            "test",
            vec![
                BlockerCode::Macos, // macos-13
                BlockerCode::Macos, // macos-latest
                BlockerCode::Windows
            ]
        )]
    );
}

#[test]
fn reads_every_shape_of_runs_on() {
    use Placement::*;
    for (strategy, runs_on, expected) in [
        ("", "[ubuntu-latest]", StaysOnGithub),
        ("", "\n      - ubuntu-22.04", StaysOnGithub),
        ("", "Ubuntu-Latest", StaysOnGithub),
        (
            "matrix: { version: [22.04, 24.04] }",
            "ubuntu-${{ matrix.version }}",
            StaysOnGithub,
        ),
        (
            "matrix: { on: [{ os: macos-15 }] }",
            "${{ matrix.on.os }}",
            CannotRunHere,
        ),
        (
            "matrix: { on: [[self-hosted, linux]] }",
            "${{ matrix.on }}",
            CannotRunHere,
        ),
        (
            "matrix: { include: [{ os: ubuntu-latest }] }",
            "${{ matrix['os'] }}",
            StaysOnGithub,
        ),
        (
            "matrix: ${{ fromJSON(vars.MATRIX) }}",
            "${{ matrix.os }}",
            CannotRunHere,
        ),
        (
            "matrix: { os: ['${{ matrix.os }}'] }",
            "${{ matrix.os }}",
            CannotRunHere,
        ),
        (
            "matrix: { beta: [true] }",
            "${{ matrix.beta && vars.A || vars.B }}",
            CannotRunHere,
        ),
        ("", "{ labels: [ubuntu-latest] }", StaysOnGithub),
    ] {
        let file = format!(
            "on: push\njobs:\n  test:\n    strategy:\n      {strategy}\n    runs-on: {runs_on}\n    steps: [{{ run: make }}]\n"
        );

        assert_eq!(
            placements(&check_workflow(&file)),
            vec![("test", expected)],
            "{file}"
        );
    }
}

#[test]
fn a_job_that_follows_pick_but_cannot_run_here_needs_a_fix() {
    let check = check("follows-pick-with-services.yml");

    assert_eq!(check.state, SetupState::NeedsFix);
    assert_eq!(
        problems(&check),
        vec![(ProblemCode::CannotRunHere, Some("integration"))]
    );
    assert_eq!(
        blockers(&check)[1],
        ("integration", vec![BlockerCode::Services])
    );
}

/// `ready.yml` whose job runs these steps.
fn ready_with_steps(steps: &str) -> WorkflowCheck {
    ready_but("      - run: make test\n", steps)
}

#[test]
fn a_docker_step_only_for_github_is_fine() {
    for condition in [
        "runner.environment == 'github-hosted'",
        "${{ needs.pick.outputs.runner == 'ubuntu-latest' }}",
    ] {
        let step = |line: &str| format!("      - run: docker build .\n{line}");

        let guarded = ready_with_steps(&step(&format!("        if: {condition}\n")));
        assert_eq!(guarded.state, SetupState::Ready, "{condition}");
        let unguarded = ready_with_steps(&step("        if: github.ref == 'refs/heads/main'\n"));
        assert_eq!(
            problems(&unguarded),
            vec![(ProblemCode::CannotRunHere, Some("test"))]
        );
    }
}

#[test]
fn a_docker_step_that_asks_another_job_is_not_only_for_github() {
    let check = ready_with_steps(
        "      - run: docker build .\n        if: needs.changes.outputs.image == 'true'\n",
    );

    assert_eq!(
        problems(&check),
        vec![(ProblemCode::CannotRunHere, Some("test"))]
    );
}

#[test]
fn finds_docker_behind_the_options_of_sudo() {
    let check = ready_with_steps("      - run: sudo -E docker build .\n");

    assert_eq!(
        problems(&check),
        vec![(ProblemCode::CannotRunHere, Some("test"))]
    );
}

#[test]
fn docker_as_an_argument_is_not_a_command() {
    let check = ready_with_steps(
        "      - run: |\n          sudo apt-get install -y \\\n            docker \\\n            curl\n",
    );

    assert_eq!(check.state, SetupState::Ready);
}

#[test]
fn asking_for_more_labels_than_picks_answer_needs_a_fix() {
    for runs_on in [
        "[self-hosted, \"${{ needs.pick.outputs.runner }}\"]",
        "{ group: big, labels: \"${{ needs.pick.outputs.runner }}\" }",
        "x-${{ needs.pick.outputs.runner }}",
    ] {
        let check = ready_but("${{ needs.pick.outputs.runner }}", runs_on);

        assert_eq!(
            problems(&check),
            vec![(ProblemCode::ExtraRunnerLabels, Some("test"))],
            "{runs_on}"
        );
    }
}

#[test]
fn a_pick_job_without_any_job_to_send_needs_a_fix() {
    let check = check_workflow(&read("fixed-runs-on.yml").replacen(
        "  test:\n    needs: pick\n    runs-on: ubuntu-latest",
        "  test:\n    runs-on: macos-latest",
        1,
    ));

    assert_eq!(check.state, SetupState::NeedsFix);
    assert_eq!(problems(&check), vec![(ProblemCode::NobodyAsksPick, None)]);
}

#[test]
fn a_called_workflow_can_be_told_where_to_run() {
    let call = "    uses: octo/workflows/.github/workflows/test.yml@v1\n    with:\n      runner: ${{ needs.pick.outputs.runner }}\n";
    let ready = read("ready.yml");
    let (start, _) = ready
        .split_once("    runs-on: ${{ needs.pick.outputs.runner }}\n")
        .unwrap();

    let check = check_workflow(&format!("{start}{call}"));

    assert_eq!(check.state, SetupState::Ready);
    assert_eq!(placements(&check)[1], ("test", Placement::FollowsPick));
    assert_eq!(blockers(&check)[1], ("test", vec![]));
}

#[test]
fn follows_yaml_anchors() {
    let check = check("anchors.yml");

    assert_eq!(check.state, SetupState::Ready);
    assert_eq!(
        placements(&check)[2..],
        [
            ("same-again", Placement::FollowsPick),
            ("publish", Placement::StaysOnGithub)
        ]
    );
}

#[test]
fn a_file_that_is_not_valid_yaml_needs_a_fix() {
    let check = check("invalid-yaml.yml");

    assert_eq!(check.state, SetupState::NeedsFix);
    assert_eq!(problems(&check), vec![(ProblemCode::InvalidYaml, None)]);
    assert!(check.problems[0].line.is_some());
    assert!(check.problems[0].detail.is_some());
    assert_eq!(check.jobs, vec![]);
}

#[test]
fn a_file_github_cannot_run_needs_a_fix() {
    let not_a_workflow = read("not-a-workflow.yml");
    for file in [
        &not_a_workflow,
        "",
        "# only a comment\n",
        "just text",
        "on: push\njobs:\n",
        "on: push\njobs: {}\n",
        "on: push\njobs: [test]\n",
        // Nothing starts it.
        "jobs:\n  test:\n    runs-on: ubuntu-latest\n",
    ] {
        let check = check_workflow(file);

        assert_eq!(check.state, SetupState::NeedsFix, "{file:?}");
        assert_eq!(
            problems(&check),
            vec![(ProblemCode::NotAWorkflow, None)],
            "{file:?}"
        );
    }
}

#[test]
fn a_job_without_a_runner_needs_a_fix() {
    for runs_on in ["", "    runs-on:\n", "    runs-on: []\n"] {
        let check = ready_with_job(&format!("    needs: pick\n{runs_on}"));

        assert_eq!(
            problems(&check),
            vec![(ProblemCode::NoRunsOn, Some("other"))],
            "{runs_on}"
        );
    }
}

/// `ready.yml` with one more job, called `other`.
fn ready_with_job(body: &str) -> WorkflowCheck {
    check_workflow(&format!("{}  other:\n{body}", read("ready.yml")))
}

#[test]
fn an_answer_outside_an_expression_needs_a_fix() {
    for runs_on in [
        "needs.pick.outputs.runner",
        "${{ needs.pick.outputs.runner }",
        "[needs.pick.outputs.runner]",
    ] {
        let check = ready_with_job(&format!("    needs: pick\n    runs-on: {runs_on}\n"));

        assert_eq!(
            problems(&check),
            vec![(ProblemCode::MissingBraces, Some("other"))],
            "{runs_on}"
        );
    }
}

#[test]
fn a_job_that_only_compares_the_answer_does_not_go_there() {
    for runs_on in [
        "${{ needs.pick.outputs.runner == 'ubuntu-latest' && 'a' || 'b' }}",
        "${{ 'ubuntu-latest' != needs.pick.outputs.runner && 'a' || 'b' }}",
        "${{ needs.pick.outputs.runner && 'self-hosted' || 'ubuntu-latest' }}",
        "${{ !needs.pick.outputs.runner && 'self-hosted' || 'ubuntu-latest' }}",
    ] {
        let check = ready_but("${{ needs.pick.outputs.runner }}", runs_on);

        assert_eq!(check.state, SetupState::NeedsFix, "{runs_on}");
        assert_eq!(
            placements(&check)[1],
            ("test", Placement::CannotRunHere),
            "{runs_on}"
        );
    }
}

#[test]
fn reads_an_expression_with_braces_in_quotes() {
    let check = ready_but(
        "${{ needs.pick.outputs.runner }}",
        "${{ fromJSON('{\"a\":{\"b\":\"\"}}').a.b || needs.pick.outputs.runner }}",
    );

    assert_eq!(check.state, SetupState::Ready);
}

#[test]
fn a_job_that_waits_for_a_missing_job_needs_a_fix() {
    let check = ready_but("needs: pick", "needs: [PICK, lnt]");

    assert_eq!(
        problems(&check),
        vec![(ProblemCode::UnknownNeed, Some("test"))]
    );
    assert_eq!(check.problems[0].detail.as_deref(), Some("lnt"));
}

#[test]
fn only_a_job_that_waits_for_others_collects_results() {
    let job = |needs: &str| {
        let body = format!(
            "    needs: {needs}\n    if: ${{{{ !cancelled() }}}}\n    runs-on: ubuntu-latest\n"
        );
        problems(&ready_with_job(&body)).len()
    };

    assert_eq!(job("[pick, test]"), 0);
    assert_eq!(job("pick"), 1);
}

#[test]
fn a_key_that_appears_twice_is_invalid() {
    let check = ready_but("    needs: pick\n", "    needs: pick\n    needs: pick\n");

    assert_eq!(problems(&check), vec![(ProblemCode::InvalidYaml, None)]);
    assert_eq!(check.problems[0].line, Some(18));
}

#[test]
fn a_file_that_github_reads_differently_is_invalid() {
    let ready = read("ready.yml");
    for (file, line) in [
        // GitHub compares keys without upper and lower case.
        (
            format!("{ready}  TEST:\n    runs-on: ubuntu-latest\n"),
            Some(22),
        ),
        // It accepts a single document.
        (format!("{ready}---\nname: More\n"), Some(22)),
        (format!("{ready}...\n]]]\n"), Some(23)),
        // It knows anchors, but no merge keys.
        (
            ready
                .replace("  pick:\n", "  pick: &pick\n")
                .replace("  test:\n", "  test:\n    <<: *pick\n"),
            Some(17),
        ),
        (format!("{ready}  [a, b]: c\n"), Some(22)),
    ] {
        let check = check_workflow(&file);

        assert_eq!(
            problems(&check),
            vec![(ProblemCode::InvalidYaml, None)],
            "{file}"
        );
        assert_eq!(check.problems[0].line, line, "{file}");
    }
}

#[test]
fn reads_files_with_windows_line_ends_and_a_byte_order_mark() {
    let windows = format!("\u{feff}{}", read("ready.yml").replace('\n', "\r\n"));

    assert_eq!(check_workflow(&windows).state, SetupState::Ready);
}

#[test]
fn survives_hostile_files() {
    let nested_lists = "[".repeat(200_000);
    let nested_maps: String = (0..700).map(|n| format!("{}a:\n", " ".repeat(n))).collect();
    let mut aliases = String::from("a0: &a0 [x, x, x, x, x, x, x, x, x, x]\n");
    for n in 1..30 {
        let previous = format!("*a{}, ", n - 1).repeat(10);
        aliases.push_str(&format!("a{n}: &a{n} [{previous}]\n"));
    }
    let big_list = format!("a: &a [{}]\n", "x, ".repeat(1_000));
    let repeated = format!("{big_list}b: [{}]\n", "*a, ".repeat(200));

    for file in [nested_lists, nested_maps, aliases, repeated] {
        assert_eq!(
            problems(&check_workflow(&file)),
            vec![(ProblemCode::InvalidYaml, None)]
        );
    }
}

fn repository(samples: &[&str]) -> RepositoryCheck {
    check_repository(
        samples
            .iter()
            .map(|sample| WorkflowFile {
                name: sample.to_string(),
                content: FileContent::Text(read(sample)),
            })
            .collect(),
    )
}

#[test]
fn a_repository_without_any_workflow_is_not_set_up() {
    let check = repository(&[]);

    assert_eq!(check.state, Some(SetupState::NotSetUp));
    assert_eq!(check.workflows, vec![]);
}

#[test]
fn one_ready_workflow_makes_the_repository_ready() {
    let check = repository(&["no-pick-job.yml", "ready.yml"]);

    assert_eq!(check.state, Some(SetupState::Ready));
    assert_eq!(check.workflows[1].name, "ready.yml");
}

#[test]
fn one_workflow_to_fix_makes_the_repository_need_a_fix() {
    let check = repository(&["ready.yml", "no-id-token.yml", "no-pick-job.yml"]);

    assert_eq!(check.state, Some(SetupState::NeedsFix));
}

#[test]
fn a_repository_whose_workflows_were_not_read_has_no_state() {
    let skipped = || WorkflowFile {
        name: "huge.yml".into(),
        content: FileContent::Skipped(SkipReason::TooLarge),
    };
    let not_set_up = WorkflowFile {
        name: "ci.yml".into(),
        content: FileContent::Text(read("no-pick-job.yml")),
    };
    let ready = WorkflowFile {
        name: "ci.yml".into(),
        content: FileContent::Text(read("ready.yml")),
    };
    let needs_fix = WorkflowFile {
        name: "ci.yml".into(),
        content: FileContent::Text(read("no-id-token.yml")),
    };

    // The file that was skipped may be the one that uses Backyard, or have a problem.
    assert_eq!(check_repository(vec![skipped()]).state, None);
    assert_eq!(check_repository(vec![not_set_up, skipped()]).state, None);
    assert_eq!(check_repository(vec![ready, skipped()]).state, None);
    assert_eq!(
        check_repository(vec![needs_fix, skipped()]).state,
        Some(SetupState::NeedsFix)
    );
}

#[test]
fn the_app_gets_the_result_with_stable_names() {
    let json = serde_json::to_value(repository(&["follows-pick-with-services.yml"])).unwrap();

    assert_eq!(
        json,
        serde_json::json!({
            "starter": null,
            "image": null,
            "state": "needs_fix",
            "workflows": [{
                "name": "follows-pick-with-services.yml",
                "outcome": { "checked": {
                    "state": "needs_fix",
                    "problems": [
                        { "code": "cannot_run_here", "job": "integration", "line": 17, "detail": null }
                    ],
                    "jobs": [
                        { "id": "pick", "placement": "pick", "blockers": [], "partialBlockers": [] },
                        {
                            "id": "integration",
                            "placement": "follows_pick",
                            "blockers": [{ "code": "services", "detail": null }],
                            "partialBlockers": []
                        }
                    ]
                } },
                "setup": {
                    "refusal": null,
                    "jobs": [{ "id": "integration", "choice": { "refused": {
                        "code": "cannot_run_here", "job": "integration", "line": 17, "problems": []
                    } } }]
                }
            }]
        })
    );
}

/// GitHub refuses the whole file.
#[test]
fn jobs_that_wait_for_each_other_need_a_fix() {
    let circle = |needs: &str| {
        let check = ready_but(
            "jobs:\n",
            &format!("jobs:\n  a:\n    needs: {needs}\n    runs-on: ubuntu-latest\n    steps: [{{ run: make }}]\n  b:\n    needs: a\n    runs-on: ubuntu-latest\n    steps: [{{ run: make }}]\n"),
        );
        problems(&check)
            .iter()
            .map(|(code, job)| (*code, job.unwrap().to_owned()))
            .collect::<Vec<_>>()
    };

    let expected = [(ProblemCode::CircularNeeds, "a".to_owned())];
    assert_eq!(circle("b"), expected);
    assert_eq!(circle("[A]"), expected);
    assert_eq!(circle("test"), []);
}
