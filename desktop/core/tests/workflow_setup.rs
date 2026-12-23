//! Changes sample workflows through the public functions, the way the app does.

mod support;

use backyard_core::workflow::{
    check_workflow, compare_setup, propose_setup, setup_options, JobChoice, Line, LineChange,
    NoteCode, ProblemCode, Proposal, Refusal, RefusalCode, Row, SetupState,
};
use support::actionlint::actionlint;

const NO_PICK_JOB: &str = include_str!("workflows/no-pick-job.yml");

fn propose(text: &str, jobs: &[&str]) -> Result<Proposal, Refusal> {
    let jobs: Vec<String> = jobs.iter().map(|job| job.to_string()).collect();
    propose_setup(text, &jobs)
}

#[test]
fn adds_a_pick_job_and_sends_the_ticked_job_where_it_says() {
    let proposal = propose(NO_PICK_JOB, &["test"]).unwrap();

    assert_eq!(
        proposal.text,
        r#"name: CI

on:
  push:
    branches: [main]

jobs:
  pick:
    runs-on: ubuntu-latest
    permissions:
      id-token: write # lets the action prove which run is asking
    outputs:
      runner: ${{ steps.pick.outputs.runner }}
    steps:
      - id: pick
        uses: philfreshman/backyard-ci@v1

  lint: # quick, so it comes first
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - run: make lint

  test:
    needs: [lint, pick]
    runs-on: ${{ needs.pick.outputs.runner }}
    steps:
      - uses: actions/checkout@v7
      - run: make test
"#
    );
    assert_eq!(check_workflow(&proposal.text).state, SetupState::Ready);
}

/// A workflow with the jobs `a` and `b`, and a job `test` with this body.
fn with_job(body: &str) -> String {
    format!(
        "on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: [{{ run: make }}]\n\n  b:\n    runs-on: ubuntu-latest\n    steps: [{{ run: make }}]\n\n  test:\n{body}"
    )
}

/// The body of the job `test` after it was ticked.
fn changed_body(body: &str) -> String {
    let proposal = propose(&with_job(body), &["test"]).unwrap_or_else(|r| panic!("{body}{r:?}"));
    let (_, changed) = proposal.text.split_once("  test:\n").unwrap();
    changed.to_owned()
}

#[test]
fn adds_pick_to_needs_however_it_is_written() {
    const FIXED: &str = "    runs-on: ubuntu-latest\n    steps: [{ run: make }]\n";
    const PICKED: &str =
        "    runs-on: ${{ needs.pick.outputs.runner }}\n    steps: [{ run: make }]\n";
    for (before, after) in [
        ("", "    needs: pick\n"),
        ("    needs: a\n", "    needs: [a, pick]\n"),
        (
            "    needs:   'a'   # first\n",
            "    needs:   ['a', pick]   # first\n",
        ),
        ("    needs: [a, b]\n", "    needs: [a, b, pick]\n"),
        (
            "    needs: [ a, 'b' , ]\n",
            "    needs: [ a, 'b', pick , ]\n",
        ),
        ("    needs: []\n", "    needs: [pick]\n"),
        (
            "    needs: [\n      a, # one\n      b # two\n    ]\n",
            "    needs: [\n      a, # one\n      b, pick # two\n    ]\n",
        ),
        (
            "    needs:\n      - a\n      # why b\n      - b # two\n",
            "    needs:\n      - a\n      # why b\n      - b # two\n      - pick\n",
        ),
        (
            "    needs:\n    -   \"a\"\n",
            "    needs:\n    -   \"a\"\n    -   pick\n",
        ),
        (
            "    name: Test\n    # needs Linux\n",
            "    name: Test\n    needs: pick\n    # needs Linux\n",
        ),
        (
            "    if: |\n      true\n      # not a comment\n",
            "    if: |\n      true\n      # not a comment\n    needs: pick\n",
        ),
    ] {
        assert_eq!(
            changed_body(&format!("{before}{FIXED}")),
            format!("{after}{PICKED}")
        );
    }
}

#[test]
fn replaces_runs_on_however_it_is_written() {
    const ANSWER: &str = "${{ needs.pick.outputs.runner }}";
    for (before, after) in [
        (
            "runs-on: ubuntu-24.04 # cheap",
            format!("runs-on: {ANSWER} # cheap"),
        ),
        ("runs-on:  \"ubuntu-latest\"", format!("runs-on:  {ANSWER}")),
        (
            "runs-on: [ubuntu-latest] # x",
            format!("runs-on: {ANSWER} # x"),
        ),
        (
            "runs-on:\n      # one\n      - ubuntu-latest # two",
            format!("runs-on:\n      # one\n      - {ANSWER} # two"),
        ),
    ] {
        let steps = "    steps: [{ run: make }]\n";
        assert_eq!(
            changed_body(&format!("    needs: a\n    {before}\n{steps}")),
            format!("    needs: [a, pick]\n    {after}\n{steps}")
        );
    }
}

/// Why nothing is proposed for the job `test` with this body.
fn refusal_for(body: &str) -> (RefusalCode, Option<String>) {
    let refusal = propose(&with_job(body), &["test"]).expect_err(body);
    (refusal.code, refusal.job)
}

#[test]
fn refuses_a_job_it_cannot_change_by_its_rules() {
    use RefusalCode::*;
    const STEPS: &str = "    steps: [{ run: make }]\n";
    const FIXED: &str = "    runs-on: ubuntu-latest\n    steps: [{ run: make }]\n";
    for (body, code) in [
        // Can't run here, whatever the change.
        (format!("    services: {{ db: {{ image: x }} }}\n{FIXED}"), CannotRunHere),
        (format!("    runs-on: macos-latest\n{STEPS}"), CannotRunHere),
        ("    uses: ./.github/workflows/x.yml\n".into(), CannotRunHere),
        // Would need another expression than the plain answer.
        (
            format!("    strategy: {{ matrix: {{ os: [ubuntu-latest, macos-latest] }} }}\n    runs-on: ${{{{ matrix.os }}}}\n{STEPS}"),
            ComputedRunner,
        ),
        (
            format!("    strategy: {{ matrix: {{ v: [22.04, 24.04] }} }}\n    runs-on: ubuntu-${{{{ matrix.v }}}}\n{STEPS}"),
            ComputedRunner,
        ),
        (
            format!("    strategy: {{ matrix: {{ os: [ubuntu-latest] }} }}\n    runs-on: [\"${{{{ matrix.os }}}}\"]\n{STEPS}"),
            ComputedRunner,
        ),
        // Would run without an answer when `pick` failed.
        (format!("    needs: a\n    if: always()\n{FIXED}"), RunsAfterFailures),
        (format!("    if: ${{{{ ! Cancelled( ) }}}}\n{FIXED}"), RunsAfterFailures),
        (format!("    needs: a\n    if: ${{{{ !success() }}}}\n{FIXED}"), RunsAfterFailures),
        (format!("    if: success() || github.ref == 'x'\n{FIXED}"), RunsAfterFailures),
        // `pick` would become one of the jobs they look at.
        (
            format!("    needs: [a, b]\n    if: contains(needs.*.result, 'success')\n{FIXED}"),
            LooksAtAllNeeds,
        ),
        (
            format!("    needs: a\n    env: {{ ALL: \"${{{{ toJSON(needs) }}}}\" }}\n{FIXED}"),
            LooksAtAllNeeds,
        ),
        (
            "    needs: a\n    runs-on: ubuntu-latest\n    steps:\n      - run: test ${{ needs[matrix.job].result }}\n".into(),
            LooksAtAllNeeds,
        ),
        // Written in a way that can't be changed line by line.
        (format!("    runs-on: {{ labels: ubuntu-latest }}\n{STEPS}"), UnusualLayout),
        (format!("    runs-on: >-\n      ubuntu-latest\n{STEPS}"), UnusualLayout),
        (format!("    runs-on: [\n      ubuntu-latest ]\n{STEPS}"), UnusualLayout),
        (format!("    needs:\n{FIXED}"), UnusualLayout),
        (format!("    ? runs-on\n    : ubuntu-latest\n{STEPS}"), UnusualLayout),
        // Part of it may be used elsewhere.
        (format!("    runs-on: &os ubuntu-latest\n{STEPS}"), SharedText),
        (format!("    needs: &needs [a]\n{FIXED}"), SharedText),
    ] {
        assert_eq!(refusal_for(&body), (code, Some("test".into())), "{body}");
    }
}

#[test]
fn accepts_conditions_that_still_mean_the_same() {
    const FIXED: &str = "    runs-on: ubuntu-latest\n    steps: [{ run: make, if: always() }]\n";
    for before in [
        "    if: github.ref == 'refs/heads/main'\n",
        "    if: ${{ success() && github.event_name == 'push' }}\n",
        "    needs: a\n    if: needs.a.outputs.changed == 'true'\n",
        "    needs: a\n    env: { A: \"${{ needs['a'].result }}\" }\n",
        "    env: { NOTE: it needs.* nothing }\n",
    ] {
        let changed = changed_body(&format!("{before}{FIXED}"));
        assert!(changed.contains("needs.pick.outputs.runner"), "{changed}");
    }
}

#[test]
fn refuses_jobs_written_in_braces_or_shared_through_an_anchor() {
    let flow = "on: push\njobs:\n  test: { runs-on: ubuntu-latest, steps: [{ run: make }] }\n";
    let shared = "on: push\njobs:\n  test: &test\n    runs-on: ubuntu-latest\n    steps: [{ run: make }]\n  again: *test\n";
    for (file, job, code) in [
        (flow, "test", RefusalCode::UnusualLayout),
        (shared, "test", RefusalCode::SharedText),
        (shared, "again", RefusalCode::SharedText),
    ] {
        let refusal = propose(file, &[job]).unwrap_err();
        assert_eq!((refusal.code, refusal.job.as_deref()), (code, Some(job)));
    }
}

const READY: &str = include_str!("workflows/ready.yml");
const FIXED_RUNS_ON: &str = include_str!("workflows/fixed-runs-on.yml");
const EXTRA_JOB: &str =
    "\n  extra:\n    runs-on: ubuntu-latest\n    steps:\n      - run: make extra\n";

#[test]
fn uses_the_pick_job_that_is_already_there() {
    let before = format!("{READY}{EXTRA_JOB}")
        .replace("  pick:\n", "  where-to-run:\n")
        .replace("needs: pick", "needs: where-to-run")
        .replace("needs.pick.", "needs.where-to-run.")
        .replace("      runner: $", "      machine: $")
        .replace(
            "outputs.runner }}\n    steps:\n      - uses",
            "outputs.machine }}\n    steps:\n      - uses",
        );

    let proposal = propose(&before, &["extra"]).unwrap();

    assert_eq!(
        proposal.text,
        before.replace(
            "  extra:\n    runs-on: ubuntu-latest\n",
            "  extra:\n    needs: where-to-run\n    runs-on: ${{ needs.where-to-run.outputs.machine }}\n"
        )
    );
}

#[test]
fn finishes_a_job_that_already_waits_for_pick() {
    assert_eq!(propose(FIXED_RUNS_ON, &["test"]).unwrap().text, READY);
}

#[test]
fn finishes_a_job_that_does_not_wait_for_pick_yet() {
    let before = include_str!("workflows/no-needs-pick.yml");

    assert_eq!(propose(before, &["test"]).unwrap().text, READY);
}

#[test]
fn refuses_a_file_it_cannot_change_by_its_rules() {
    use RefusalCode::*;
    let ready = |from: &str, to: &str| {
        assert!(READY.contains(from), "{from}");
        format!("{}{EXTRA_JOB}", READY.replace(from, to))
    };
    let fresh = |from: &str, to: &str| {
        assert!(NO_PICK_JOB.contains(from), "{from}");
        NO_PICK_JOB.replace(from, to)
    };
    for (file, job, code) in [
        ("on: push\njobs: [".into(), "test", NotAWorkflow),
        (
            "on: push\njobs: { test: { runs-on: ubuntu-latest } }\n".into(),
            "test",
            UnusualLayout,
        ),
        (fresh("jobs:", "jobs: &jobs"), "test", SharedText),
        // The parser takes these for line ends, but no editor shows them like that.
        (NO_PICK_JOB.replace('\n', "\r"), "test", UnusualLayout),
        // The callers would have to allow `id-token: write` too.
        (
            fresh("  push:\n    branches: [main]\n", "  workflow_call:\n"),
            "test",
            CalledByOthers,
        ),
        (
            fresh(
                "on:\n  push:\n    branches: [main]\n",
                "on: [push, workflow_call]\n",
            ),
            "test",
            CalledByOthers,
        ),
        (
            fresh("  lint: #", "  Pick: #").replace("needs: lint", "needs: Pick"),
            "test",
            NameTaken,
        ),
        (
            ready("      id-token: write", "      id-token: none"),
            "extra",
            PickNeedsFix,
        ),
        (
            ready("  pick:\n", "  pick:\n    if: github.actor == 'me'\n"),
            "extra",
            PickCanBeSkipped,
        ),
        (
            ready("  pick:\n", "  pick:\n    needs: extra\n"),
            "extra",
            PickCanBeSkipped,
        ),
        // The answer would be empty whenever the step doesn't run or fails.
        (
            ready(
                "- id: pick\n",
                "- id: pick\n        if: github.actor == 'me'\n",
            ),
            "extra",
            PickCanBeSkipped,
        ),
        (
            ready(
                "- id: pick\n",
                "- id: pick\n        continue-on-error: true\n",
            ),
            "extra",
            PickCanBeSkipped,
        ),
        (
            ready("  pick:\n", "  pick:\n    continue-on-error: true\n"),
            "extra",
            PickCanBeSkipped,
        ),
        // Its output is something made of the answer, not the answer.
        (
            ready(
                "${{ steps.pick.outputs.runner }}",
                "${{ steps.pick.outputs.runner == 'ubuntu-latest' }}",
            ),
            "extra",
            PickNeedsFix,
        ),
        (
            ready(
                "${{ steps.pick.outputs.runner }}",
                "my-${{ steps.pick.outputs.runner }}",
            ),
            "extra",
            PickNeedsFix,
        ),
        (
            format!(
                "{READY}{}",
                READY
                    .split_once("jobs:\n")
                    .unwrap()
                    .1
                    .split_once("\n  test:")
                    .unwrap()
                    .0
                    .replace("  pick:\n", "\n  again:\n")
            ),
            "test",
            SeveralPicks,
        ),
        // Stands for bytes that weren't UTF-8. A copy of the file would lose them.
        (
            fresh("quick, so", "quick\u{fffd} so"),
            "test",
            UnreadableCharacters,
        ),
        (NO_PICK_JOB.into(), "tset", UnknownJob),
        (READY.into(), "test", NothingToChange),
        // Another job has a problem that ticking this one doesn't solve.
        (
            format!("{FIXED_RUNS_ON}{EXTRA_JOB}"),
            "extra",
            StillHasProblems,
        ),
        (
            fresh("    needs: lint\n", "    needs: lnt\n"),
            "test",
            StillHasProblems,
        ),
    ] {
        assert_eq!(propose(&file, &[job]).unwrap_err().code, code, "{file}");
    }
    assert_eq!(propose(NO_PICK_JOB, &[]).unwrap_err().code, NothingTicked);
}

#[test]
fn a_refusal_names_the_problems_that_are_in_the_way() {
    let refusal = propose(&format!("{FIXED_RUNS_ON}{EXTRA_JOB}"), &["extra"]).unwrap_err();

    let [problem] = refusal.problems.as_slice() else {
        panic!("{refusal:?}");
    };
    assert_eq!(problem.code, ProblemCode::FixedRunsOn);
    assert_eq!(problem.job.as_deref(), Some("test"));
}

#[test]
fn keeps_line_endings_byte_order_mark_and_missing_final_newline() {
    let expected = propose(NO_PICK_JOB, &["test"]).unwrap().text;
    for restyle in [
        (|text| text.replace('\n', "\r\n")) as fn(&str) -> String,
        |text| format!("\u{feff}{text}"),
        |text| text.trim_end().to_owned(),
        |text| text.replace("name: CI", "name: Prüfung 🏡"),
    ] {
        let proposal = propose(&restyle(NO_PICK_JOB), &["test"]).unwrap();
        assert_eq!(proposal.text, restyle(&expected));
    }

    let unfinished = "on: push\njobs:\n  test:\n    steps: [{ run: make }]\n    runs-on: ubuntu-latest\n    needs:\n      - lint\n\n  lint:\n    steps: [{ run: make }]\n    runs-on: ubuntu-latest";
    let changed = propose(unfinished, &["test", "lint"]).unwrap().text;
    assert!(changed.ends_with("    needs: pick\n    runs-on: ${{ needs.pick.outputs.runner }}"));
}

#[test]
fn writes_the_pick_job_in_the_style_of_the_file() {
    let wide = "on: push\njobs:\n\n    # Runs often.\n    test:\n        runs-on: ubuntu-latest\n        steps:\n        - run: make\n";

    let changed = propose(wide, &["test"]).unwrap().text;

    assert_eq!(
        changed,
        "on: push\njobs:\n    pick:\n        runs-on: ubuntu-latest\n        permissions:\n            id-token: write # lets the action prove which run is asking\n        outputs:\n            runner: ${{ steps.pick.outputs.runner }}\n        steps:\n        - id: pick\n          uses: philfreshman/backyard-ci@v1\n\n    # Runs often.\n    test:\n        needs: pick\n        runs-on: ${{ needs.pick.outputs.runner }}\n        steps:\n        - run: make\n"
    );
}

/// The rows that aren't the same on both sides: what happened, and both line numbers and texts.
fn changes(before: &str, after: &str, job: &str) -> Vec<String> {
    compare_setup(before, after, &[job.to_owned()])
        .unwrap()
        .iter()
        .filter(|row| row.change != LineChange::Same)
        .map(|row| {
            let side = |line: &Option<Line>| {
                line.as_ref().map_or("-".into(), |line| {
                    format!("{} {}", line.number, line.text.trim())
                })
            };
            format!(
                "{:?}: {} => {}",
                row.change,
                side(&row.before),
                side(&row.after)
            )
        })
        .collect()
}

#[test]
fn compares_both_files_line_by_line() {
    let after = propose(NO_PICK_JOB, &["test"]).unwrap().text;

    assert_eq!(
        changes(NO_PICK_JOB, &after, "test"),
        [
            "Added: - => 8 pick:",
            "Added: - => 9 runs-on: ubuntu-latest",
            "Added: - => 10 permissions:",
            "Added: - => 11 id-token: write # lets the action prove which run is asking",
            "Added: - => 12 outputs:",
            "Added: - => 13 runner: ${{ steps.pick.outputs.runner }}",
            "Added: - => 14 steps:",
            "Added: - => 15 - id: pick",
            "Added: - => 16 uses: philfreshman/backyard-ci@v1",
            "Added: - => 17 ",
            "Changed: 15 needs: lint => 25 needs: [lint, pick]",
            "Changed: 16 runs-on: ubuntu-24.04 => 26 runs-on: ${{ needs.pick.outputs.runner }}",
        ]
    );
    let rows = compare_setup(NO_PICK_JOB, &after, &["test".into()]).unwrap();
    let column = |side: fn(&Row) -> &Option<Line>| {
        let lines = rows.iter().filter_map(|row| side(row).as_ref());
        lines
            .map(|line| format!("{}\n", line.text))
            .collect::<String>()
    };
    assert_eq!(column(|row| &row.before), NO_PICK_JOB);
    assert_eq!(column(|row| &row.after), after);
}

#[test]
fn puts_lines_that_belong_together_next_to_each_other() {
    let before =
        with_job("    runs-on: ubuntu-latest\n    needs:\n      - a\n    steps: [{ run: make }]\n");
    let after = propose(&before, &["test"]).unwrap().text;

    let changes = changes(&before, &after, "test");

    assert_eq!(
        changes[changes.len() - 2..],
        [
            "Changed: 12 runs-on: ubuntu-latest => 22 runs-on: ${{ needs.pick.outputs.runner }}",
            "Added: - => 25 - pick",
        ]
    );
}

#[test]
fn finds_every_change_that_is_not_allowed() {
    let after = propose(NO_PICK_JOB, &["test"]).unwrap().text;
    let ticked = ["test".to_owned()];
    for (from, to) in [
        // Elsewhere in the file.
        ("name: CI\n", "name: Ci\n"),
        ("make lint\n", "make lint \n"),
        ("lint: # quick, so it comes first", "lint:"),
        ("branches: [main]\n\n", "branches: [main]\n"),
        (
            "      - run: make test\n",
            "      - run: make test\n      - run: make more\n",
        ),
        ("      - run: make test\n", "      - run: make test"),
        // In a job that wasn't ticked.
        (
            "first\n    runs-on: ubuntu-latest",
            "first\n    runs-on: ${{ needs.pick.outputs.runner }}",
        ),
        // In the ticked job, but not in what may change there.
        (
            "needs: [lint, pick]\n",
            "needs: [lint, pick]\n    if: always()\n",
        ),
        ("needs: [lint, pick]", "needs: [pick]"),
        ("needs: [lint, pick]", "needs: [lint, other, pick]"),
        ("needs: [lint, pick]", "needs: [lint, pick] # new"),
        // In the added job.
        (
            "      id-token: write",
            "      id-token: write\n      contents: write",
        ),
        (
            "        uses: philfreshman/backyard-ci@v1\n",
            "        uses: philfreshman/backyard-ci@v1\n      - run: make x\n",
        ),
        ("philfreshman/backyard-ci@v1", "someone/backyard-ci@v1"),
        // Comments and YAML extras could say anything there.
        ("  pick:\n", "  pick: # more\n"),
        ("      - id: pick\n", "      # more\n      - id: pick\n"),
        ("which run is asking", "who is asking"),
        ("id-token: write", "id-token: !!binary write"),
        ("id-token: write", "id-token: &write write"),
        // One more job.
        ("  lint:", "  more:\n    runs-on: ubuntu-latest\n  lint:"),
        // Not a workflow any more.
        ("jobs:", "jobs: ["),
    ] {
        assert!(after.contains(from), "{from}");
        let tampered = after.replacen(from, to, 1);

        assert!(
            compare_setup(NO_PICK_JOB, &tampered, &ticked).is_err(),
            "{from:?} became {to:?}"
        );
    }
}

/// Whether the job `test` may change from one body to the other, next to an added `pick` job.
fn may_become(before: &str, after: &str) -> bool {
    const STEPS: &str = "    steps: [{ run: make }]\n";
    let (_, with_pick) = propose(NO_PICK_JOB, &["test"])
        .map(|proposal| proposal.text)
        .unwrap()
        .split_once("jobs:\n")
        .map(|(on, jobs)| (on.to_owned(), jobs.to_owned()))
        .unwrap();
    let (pick, _) = with_pick.split_once("  lint:").unwrap();
    let old = with_job(&format!("{before}{STEPS}"));
    let new = with_job(&format!("{after}{STEPS}")).replace("jobs:\n", &format!("jobs:\n{pick}"));
    compare_setup(&old, &new, &["test".into()]).is_ok()
}

#[test]
fn a_ticked_job_may_only_wait_for_pick_as_well() {
    let needs = |needs: &str| {
        may_become(
            "    needs: a\n    runs-on: ubuntu-latest\n",
            &format!("    needs: {needs}\n    runs-on: ${{{{ needs.pick.outputs.runner }}}}\n"),
        )
    };

    assert!(needs("[a, pick]"));
    for other in [
        "[a, b]",
        "[a, test]",
        "[a, pick, b]",
        "[a, pick, ~]",
        "[a, pick, { b: c }]",
        "[a, &x pick]",
        "[a, !x pick]",
        "a",
        "{ a: pick }",
    ] {
        assert!(!needs(other), "{other}");
    }
}

#[test]
fn a_ticked_job_may_only_run_where_pick_says_or_where_it_ran_before() {
    const MATRIX: &str = "    strategy: { matrix: { os: [ubuntu-latest, macos-latest] } }\n";
    let becomes = |old: &str, new: &str| {
        may_become(
            &format!("{MATRIX}    runs-on: {old}\n"),
            &format!("{MATRIX}    needs: pick\n    runs-on: {new}\n"),
        )
    };

    for allowed in [
        "${{ matrix.os == 'ubuntu-latest' && needs.pick.outputs.runner || matrix.os }}",
        "${{ startsWith(matrix.os, 'ubuntu') && needs.pick.outputs.runner || matrix['os'] }}",
    ] {
        assert!(becomes("${{ matrix.os }}", allowed), "{allowed}");
    }
    for forbidden in [
        // The macOS part would come along.
        "${{ needs.pick.outputs.runner }}",
        "[\"${{ needs['pick'].outputs.runner }}\"]",
        "${{ matrix.os == 'macos-latest' && needs.pick.outputs.runner || matrix.os }}",
        // The Linux part would go to macOS.
        "${{ matrix.os == 'ubuntu-latest' && 'macos-latest' || needs.pick.outputs.runner }}",
        "someone-elses",
        "${{ needs.pick.outputs.runner || 'someone-elses' }}",
        "${{ needs.pick.outputs.runner || vars.RUNNER }}",
        "${{ github.actor == 'ubuntu' && needs.pick.outputs.runner || matrix.os }}",
        "${{ needs.pick.outputs.runner || toJSON(secrets) }}",
        "${{ needs.pick.outputs.runner || secrets['ubuntu'] }}",
        "${{ needs.pick.outputs.runner || needs.a.outputs.runner }}",
        "${{ needs.pick.outputs.other }}",
        "someone-elses-${{ needs.pick.outputs.runner }}",
        "[someone-elses, \"${{ needs.pick.outputs.runner }}\"]",
        "{ group: someone-elses, labels: \"${{ needs.pick.outputs.runner }}\" }",
    ] {
        assert!(!becomes("${{ matrix.os }}", forbidden), "{forbidden}");
    }
    let fixed = |runner: &str| {
        may_become(
            "    runs-on: ubuntu-latest\n",
            &format!("    needs: pick\n    runs-on: {runner}\n"),
        )
    };
    assert!(fixed("${{ needs.pick.outputs.runner }}"));
    assert!(fixed("[\"${{ needs['pick'].outputs.runner }}\"]"));
    // Without waiting for `pick`, there is no answer.
    assert!(!may_become(
        "    runs-on: ubuntu-latest\n",
        "    runs-on: ${{ needs.pick.outputs.runner }}\n",
    ));
    assert!(!may_become("    runs-on: ubuntu-latest\n", ""));
}

/// Some YAML readers, GitHub's among them, start a new line at these. No editor shows it, so what
/// looks like a comment can be a key.
#[test]
fn does_not_trust_line_breaks_that_nobody_sees() {
    for hidden in ['\u{85}', '\u{2028}', '\u{2029}', '\r'] {
        let before = NO_PICK_JOB.replace("quick, so", &format!("quick,{hidden}    if: x"));
        assert_eq!(
            propose(&before, &["test"]).unwrap_err().code,
            RefusalCode::UnusualLayout
        );

        let after = propose(NO_PICK_JOB, &["test"]).unwrap().text;
        let answer = "${{ needs.pick.outputs.runner }}\n";
        let tampered = after.replace(answer, &format!("{}{hidden} \n", answer.trim_end()));
        assert_ne!(tampered, after);
        assert!(compare_setup(NO_PICK_JOB, &tampered, &["test".into()]).is_err());
    }
}

#[test]
fn a_change_may_not_drop_a_comment_inside_needs() {
    let before = with_job("    needs:\n      # why\n      - a\n    runs-on: ubuntu-latest\n    steps: [{ run: make }]\n");
    let after = propose(&before, &["test"]).unwrap().text;

    let dropped = after.replace("      # why\n", "");

    assert!(compare_setup(&before, &after, &["test".into()]).is_ok());
    assert!(compare_setup(&before, &dropped, &["test".into()]).is_err());
}

#[test]
fn a_proposal_comes_with_both_files_side_by_side() {
    let proposal = propose(NO_PICK_JOB, &["test"]).unwrap();

    let expected = compare_setup(NO_PICK_JOB, &proposal.text, &["test".into()]).unwrap();
    assert_eq!(proposal.rows, expected);
}

/// What the user should know about a proposal, and the job and detail it is about.
fn notes(file: &str, jobs: &[&str]) -> Vec<(NoteCode, String, String)> {
    let notes = propose(file, jobs).unwrap().notes.into_iter();
    notes
        .map(|note| (note.code, note.job, note.detail))
        .collect()
}

#[test]
fn says_when_a_job_loses_its_ubuntu_version() {
    assert_eq!(
        notes(NO_PICK_JOB, &["test"]),
        [(NoteCode::LosesVersion, "test".into(), "ubuntu-24.04".into())]
    );
    assert_eq!(notes(NO_PICK_JOB, &["lint"]), []);
}

#[test]
fn says_when_a_job_that_collects_results_would_not_notice_that_pick_failed() {
    let with_collector = |needs: &str, condition: &str| {
        format!("{NO_PICK_JOB}\n  deploy:\n    needs: test\n    runs-on: ubuntu-latest\n    steps: [{{ run: make }}]\n\n  all-green:\n    if: {condition}\n    needs: {needs}\n    runs-on: ubuntu-latest\n    steps: [{{ run: make }}]\n")
    };
    let misses = |needs: &str, condition: &str| notes(&with_collector(needs, condition), &["lint"]);

    let expected = [(NoteCode::MissesPick, "all-green".into(), "lint".into())];
    assert_eq!(misses("[lint, test]", "always()"), expected);
    // `deploy` waits for `test`, which waits for `lint`.
    assert_eq!(misses("deploy", "${{ !cancelled() }}"), expected);
    // Skipped like the others, or told by GitHub.
    assert_eq!(misses("[lint, test]", "github.ref == 'x'"), []);
    assert_eq!(misses("[lint, test]", "failure()"), []);
    // Doesn't wait for the ticked job.
    assert_eq!(
        notes(&with_collector("lint", "always()"), &["test"]).len(),
        1
    );
}

#[test]
fn says_for_each_job_whether_it_can_be_ticked() {
    let file = format!(
        "{READY}{EXTRA_JOB}\n  mac:\n    runs-on: macos-latest\n    steps: [{{ run: make }}]\n\n  every-system:\n    strategy: {{ matrix: {{ os: [ubuntu-latest, macos-latest] }} }}\n    runs-on: ${{{{ matrix.os }}}}\n    steps: [{{ run: make }}]\n"
    );

    let options = setup_options(&file);

    assert_eq!(options.refusal, None);
    let choices = options.jobs.iter().map(|job| {
        let choice = match &job.choice {
            JobChoice::Available => "available".to_owned(),
            JobChoice::AlreadySetUp => "already".to_owned(),
            JobChoice::NeedsClaude(refusal) => format!("claude:{:?}", refusal.code),
            JobChoice::Refused(refusal) => format!("{:?}", refusal.code),
        };
        (job.id.as_str(), choice)
    });
    assert_eq!(
        choices.collect::<Vec<_>>(),
        [
            ("test", "already".to_owned()),
            ("extra", "available".to_owned()),
            ("mac", "CannotRunHere".to_owned()),
            ("every-system", "claude:ComputedRunner".to_owned()),
        ]
    );
}

#[test]
fn says_when_the_whole_file_cannot_be_changed() {
    let options =
        setup_options(&NO_PICK_JOB.replace("  push:\n    branches: [main]", "  workflow_call:"));

    assert_eq!(options.refusal.unwrap().code, RefusalCode::CalledByOthers);
    assert_eq!(options.jobs, []);
}

/// Sample workflows and the jobs to tick in them.
const CHANGED_SAMPLES: [(&str, &[&str]); 8] = [
    ("no-pick-job.yml", &["lint", "test"]),
    ("docker.yml", &["no-docker"]),
    ("fixed-runs-on.yml", &["test"]),
    ("no-needs-pick.yml", &["test"]),
    ("some-jobs-stay.yml", &["deploy"]),
    ("many-shapes.yml", &["changes", "build", "test", "report"]),
    ("many-shapes.yml", &["test"]),
    ("wide-indent.yml", &["lint"]),
];

fn read(sample: &str) -> String {
    let folder = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/workflows");
    std::fs::read_to_string(format!("{folder}/{sample}")).unwrap()
}

#[test]
fn changed_samples_are_ready_and_only_the_intended_lines_differ() {
    for (sample, jobs) in CHANGED_SAMPLES {
        let before = read(sample);
        let after = propose(&before, jobs).unwrap_or_else(|r| panic!("{sample}: {r:?}"));

        assert_eq!(check_workflow(&after.text).state, SetupState::Ready);
        // Compared without the code under test: the old lines without the changed ones are still
        // there, in the same order.
        let is_kept = |line: &&str| !line.contains("needs:") && !line.contains("runs-on");
        let mut new_lines = after.text.lines();
        for line in before.lines().filter(is_kept) {
            let is_replaced = line.trim_start().starts_with("- ubuntu-");
            assert!(
                is_replaced || new_lines.any(|new| new == line),
                "{sample} lost {line:?}"
            );
        }
    }
}

#[test]
fn changes_a_file_with_many_shapes() {
    let before = read("many-shapes.yml");

    let after = propose(&before, &["build", "test", "report"]).unwrap().text;

    let expected = [
        (
            "    needs: 'changes'\n",
            "    needs: ['changes', pick]\n",
        ),
        (
            "    # Any Linux will do.\n    runs-on: [ubuntu-latest]\n",
            "    # Any Linux will do.\n    runs-on: ${{ needs.pick.outputs.runner }}\n",
        ),
        (
            "[ changes, build ]   # in this order",
            "[ changes, build, pick ]   # in this order",
        ),
        (
            "    - ubuntu-22.04\n",
            "    - ${{ needs.pick.outputs.runner }}\n",
        ),
        (
            "    # and the results\n    - test\n    runs-on: ubuntu-latest\n",
            "    # and the results\n    - test\n    - pick\n    runs-on: ${{ needs.pick.outputs.runner }}\n",
        ),
        (
            "jobs:\n",
            "jobs:\n  pick:\n    runs-on: ubuntu-latest\n    permissions:\n      id-token: write # lets the action prove which run is asking\n    outputs:\n      runner: ${{ steps.pick.outputs.runner }}\n    steps:\n    - id: pick\n      uses: philfreshman/backyard-ci@v1\n",
        ),
    ]
    .iter()
    .fold(before, |text, (from, to)| {
        assert_eq!(text.matches(&format!("\n{from}")).count().max(1), 1, "{from}");
        text.replacen(from, to, 1)
    });
    assert_eq!(after, expected);
}

/// GitHub's own rules, as far as a tool outside GitHub knows them.
#[test]
fn changed_samples_pass_actionlint() {
    for (sample, jobs) in CHANGED_SAMPLES {
        let after = propose(&read(sample), jobs).unwrap().text;
        let Some(complaints) = actionlint(&after) else {
            return;
        };
        assert_eq!(complaints, "", "{sample}");
    }
    // Would notice something wrong.
    let broken = read("no-needs-pick.yml");
    assert_ne!(actionlint(&broken).as_deref(), Some(""));
}

/// Where the job runs doesn't depend on its matrix, so nobody has to know that.
#[test]
fn a_matrix_that_is_only_known_later_does_not_matter_for_a_fixed_runner() {
    for matrix in [
        "${{ fromJSON(needs.a.outputs.matrix) }}",
        "{ v: \"${{ fromJSON('[1, 2]') }}\" }",
        "{ v: [1], include: \"${{ fromJSON(vars.MORE) }}\" }",
    ] {
        let before = with_job(&format!(
            "    needs: a\n    strategy:\n      matrix: {matrix}\n    runs-on: ubuntu-latest\n    steps: [{{ run: make }}]\n"
        ));
        let changed = propose(&before, &["test"]).expect(matrix);
        assert!(changed
            .text
            .contains("    runs-on: ${{ needs.pick.outputs.runner }}\n"));
    }
}
