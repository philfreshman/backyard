//! Puts the runner's trace and its page files together into the steps of a job.

use super::kept_lines::KeptLines;
use super::lines::LineSplitter;
use super::step::{page_line, StepLog};
use super::trace::{StepReport, TraceEvent, TraceReader};
use super::{LogLine, StepState, MAX_STEPS};

/// How much of a job's log stays in memory. The oldest lines of the longest step go first.
const MAX_JOB_BYTES: usize = 24 * 1024 * 1024;

/// GitHub's names for the two steps that the runner adds. The trace doesn't have them.
const FIRST_STEP: &str = "Set up job";
const LAST_STEP: &str = "Complete job";

/// The log of a job. Steps are only ever added, so the position of a step always means the same one.
#[derive(Default)]
pub struct JobLog {
    trace: TraceReader,
    /// The job's own record. Its pages repeat the lines of all steps.
    job: Option<String>,
    job_page: LineSplitter,
    /// Lines of the job's pages that may belong to a step whose own page was missed.
    spare: KeptLines,
    /// Records that came before the plan. They belong to the planned steps, in the same order.
    early: Vec<String>,
    is_planned: bool,
    is_finalizing: bool,
    /// The first planned step that hasn't started.
    next: usize,
    /// The step that started last.
    current: Option<usize>,
    steps: Vec<StepLog>,
}

impl JobLog {
    pub fn steps(&self) -> &[StepLog] {
        &self.steps
    }

    /// Whether the container was gone before all lines had arrived.
    pub fn may_lack_lines(&self) -> bool {
        self.steps.iter().any(StepLog::may_lack_lines)
    }

    pub fn add_trace(&mut self, bytes: &[u8]) {
        for event in self.trace.push(bytes) {
            self.on_event(event);
        }
        keep_within_limit(&mut self.steps);
    }

    /// Takes in a piece of a page file. `name` is the name of the file.
    pub fn add_page(&mut self, name: &str, bytes: &[u8]) {
        if self.job.is_some() && record_of_page(name) == self.job.as_deref() {
            return self.add_job_page(bytes);
        }
        if let Some(step) = self.step_of_page(name) {
            step.go_to_page(number_of_page(name));
            step.add_page(bytes);
            keep_within_limit(&mut self.steps);
        }
    }

    /// This many lines of a page file are left out.
    pub fn skip_page(&mut self, name: &str, lines: u32) {
        if self.job.is_some() && record_of_page(name) == self.job.as_deref() {
            self.job_page = LineSplitter::default();
            self.spare.skip(lines);
        } else if let Some(step) = self.step_of_page(name) {
            step.go_to_page(number_of_page(name));
            step.skip_page(lines);
        }
    }

    /// The runner has deleted this page, and everything in it has arrived.
    pub fn end_page(&mut self, name: &str) {
        if let Some(step) = self.step_of_page(name) {
            step.end_page();
        }
    }

    /// The container is gone, so nothing more will come.
    pub fn end(&mut self) {
        self.fill_steps_without_page(u64::MAX);
        self.spare.clear();
        for step in &mut self.steps {
            step.settle();
            if step.state == StepState::Running {
                step.end(StepState::Unknown, None);
            }
        }
    }

    fn add_job_page(&mut self, bytes: &[u8]) {
        let lines = self.job_page.push(bytes);
        if !self.steps.iter().any(StepLog::may_lack_page) {
            self.spare.clear();
            return;
        }
        let mut written_until = 0;
        for line in lines.into_iter().map(page_line) {
            written_until = line.at.unwrap_or(written_until);
            self.spare.add(line);
        }
        self.fill_steps_without_page(written_until);
    }

    /// Gives a step without a page the lines from its time. The job's pages must be written
    /// beyond that time, or some of its lines are still to come.
    fn fill_steps_without_page(&mut self, written_until: u64) {
        for position in 0..self.steps.len() {
            let Some(step) = self.steps.get_mut(position) else {
                return;
            };
            if !step.may_lack_page() {
                continue;
            }
            let (Some(from), Some(until)) = (step.started_at, step.ended_at) else {
                continue;
            };
            if written_until <= until {
                continue;
            }
            let begins = |line: &LogLine| line.at.is_some_and(|at| at >= from);
            let is_past = |line: &LogLine| line.at.is_some_and(|at| at > until);
            let from_begin = self.spare.iter().skip_while(|line| !begins(line));
            let lines = from_begin.take_while(|line| !is_past(line));
            if lines.clone().next().is_some() {
                step.add_from_job_page(lines);
                // Made-up steps can claim the same time, and each gets a copy of the lines.
                keep_within_limit(&mut self.steps);
            }
        }
    }

    fn on_event(&mut self, event: TraceEvent) {
        match event {
            TraceEvent::Job { record } => self.job = Some(record),
            TraceEvent::Record { record, at } => self.on_record(record, at),
            TraceEvent::Planned { names } => self.plan(names),
            TraceEvent::Started { name, at } => self.start(name, at),
            TraceEvent::Ended { state, at } => {
                if let Some(step) = self.current().filter(|step| !step.state.is_over()) {
                    step.end(state, Some(at));
                }
            }
            TraceEvent::Report(report) => self.on_report(report),
            TraceEvent::Finalizing => self.is_finalizing = true,
            TraceEvent::Line { text, at } => {
                if let Some(step) = self.only_running() {
                    step.add_from_trace(LogLine { at: Some(at), text });
                }
            }
        }
    }

    fn on_record(&mut self, record: String, at: u64) {
        if self.job.as_ref() == Some(&record) || self.position(&record).is_some() {
            return;
        }
        if self.steps.is_empty() {
            self.add_own_step(FIRST_STEP, record, at);
        } else if !self.is_planned {
            if self.early.len() < MAX_STEPS && !self.early.contains(&record) {
                self.early.push(record);
            }
        } else if self.is_finalizing {
            self.is_finalizing = false;
            self.add_own_step(LAST_STEP, record, at);
        } else if let Some(step) = self.current().filter(|step| step.record.is_none()) {
            // A step that cleans up after another one. Its record changes as it starts.
            step.record = Some(record);
        }
    }

    /// Adds one of the steps that the runner itself does.
    fn add_own_step(&mut self, name: &str, record: String, at: u64) {
        let step = StepLog::new(Some(record), Some(name.into()), StepState::Pending);
        self.add_step(step);
        if let Some(step) = self.current() {
            step.start(at);
        }
    }

    fn plan(&mut self, names: Vec<Option<String>>) {
        self.is_planned = true;
        self.next = self.steps.len();
        let records = std::mem::take(&mut self.early);
        let are_known = records.len() == names.len();
        let mut records = records.into_iter().filter(|_| are_known);
        for name in names {
            if self.steps.len() < MAX_STEPS {
                let step = StepLog::new(records.next(), name, StepState::Pending);
                self.steps.push(step);
            }
        }
    }

    fn start(&mut self, name: String, at: u64) {
        let is_planned = |step: &StepLog| step.state == StepState::Pending;
        if self.steps.get(self.next).is_some_and(is_planned) {
            self.current = Some(self.next);
            self.next += 1;
        } else {
            self.add_step(StepLog::new(None, None, StepState::Pending));
        }
        if let Some(step) = self.current() {
            step.name = Some(name);
            step.start(at);
        }
    }

    fn add_step(&mut self, step: StepLog) {
        self.current = None;
        if self.steps.len() < MAX_STEPS {
            self.current = Some(self.steps.len());
            self.steps.push(step);
        }
    }

    fn on_report(&mut self, report: StepReport) {
        let position = self.position(&report.record);
        if let Some(step) = position.and_then(|position| self.steps.get_mut(position)) {
            step.started_at = report.started_at.or(step.started_at);
            step.end(report.state, report.ended_at);
        }
    }

    fn current(&mut self) -> Option<&mut StepLog> {
        self.steps.get_mut(self.current?)
    }

    /// With several steps at once, nobody can tell whose line it is. Their pages will.
    fn only_running(&mut self) -> Option<&mut StepLog> {
        let is_running = |step: &&mut StepLog| step.state == StepState::Running;
        let mut running = self.steps.iter_mut().filter(is_running);
        running.next().filter(|_| running.next().is_none())
    }

    fn position(&self, record: &str) -> Option<usize> {
        let has_it = |step: &StepLog| step.record.as_deref() == Some(record);
        self.steps.iter().position(has_it)
    }

    fn step_of_page(&mut self, name: &str) -> Option<&mut StepLog> {
        let record = record_of_page(name)?;
        if self.job.as_deref() == Some(record) {
            return None;
        }
        let position = match self.position(record) {
            Some(position) => position,
            None => self.adopt(record)?,
        };
        self.steps.get_mut(position)
    }

    /// Finds a step for a page that the trace didn't announce. If only one step can have written
    /// it, it is that one. Otherwise the page gets a step without a name, rather than a wrong one.
    fn adopt(&mut self, record: &str) -> Option<usize> {
        let position = self
            .steps
            .iter()
            .position(|step| step.state == StepState::Running && step.record.is_none());
        if let Some(step) = position.and_then(|position| self.steps.get_mut(position)) {
            step.record = Some(record.into());
            return position;
        }
        if self.steps.len() == MAX_STEPS {
            return None;
        }
        let step = StepLog::new(Some(record.into()), None, StepState::Unknown);
        self.steps.push(step);
        Some(self.steps.len() - 1)
    }
}

/// Lets go of the oldest lines of the longest step if the whole log takes too much memory.
pub(super) fn keep_within_limit(steps: &mut [StepLog]) {
    let bytes: usize = steps.iter().map(StepLog::bytes).sum();
    let surplus = bytes.saturating_sub(MAX_JOB_BYTES);
    let longest = steps.iter_mut().max_by_key(|step| step.bytes());
    if let Some(step) = longest.filter(|_| surplus > 0) {
        step.drop_oldest_bytes(surplus);
    }
}

/// A name that the runner doesn't give counts as the first page.
fn number_of_page(name: &str) -> u32 {
    let number = name
        .strip_suffix(".log")
        .and_then(|name| name.rsplit('_').next());
    number.and_then(|number| number.parse().ok()).unwrap_or(1)
}

/// `<timeline>_<record>_<number>.log`
fn record_of_page(name: &str) -> Option<&str> {
    let mut parts = name.strip_suffix(".log")?.split('_');
    let (_timeline, record, _number) = (parts.next()?, parts.next()?, parts.next()?);
    (parts.next().is_none() && !record.is_empty()).then_some(record)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TIME: &str = "2026-12-24T09:47:37.5270989Z";

    #[derive(Default)]
    struct Runner {
        log: JobLog,
    }

    impl Runner {
        /// A job whose first step is under way, with these steps to come.
        fn with_steps(steps: &[(&str, &str)]) -> Self {
            let mut runner = Self::default();
            runner.says("INFO JobRunner", "Job ID job");
            runner.record("job");
            runner.record("setup");
            for (record, _) in steps {
                runner.record(record);
            }
            runner.says(
                "INFO JobRunner",
                &format!("Total job steps: {}.", steps.len()),
            );
            let names: Vec<_> = steps.iter().map(|(_, name)| *name).collect();
            runner.says(
                "VERB JobRunner",
                &format!("Job steps: '{}'", names.join(", ")),
            );
            runner.report("setup", "succeeded");
            runner
        }

        fn says(&mut self, source: &str, message: &str) {
            let entry = format!("[2026-12-24 09:47:37Z {source}] {message}\n");
            self.log.add_trace(entry.as_bytes());
        }

        fn record(&mut self, record: &str) {
            self.says(
                "VERB JobServerQueue",
                &format!("Enqueue timeline t update queue: {record}"),
            );
        }

        fn report(&mut self, record: &str, result: &str) {
            self.says(
                "INFO ExecutionContext",
                &format!(
                    "Publish step telemetry for current step {{\n\"stepId\": \"{record}\",\n\"result\": \"{result}\"\n}}."
                ),
            );
        }

        fn starts(&mut self, name: &str) {
            self.says(
                "INFO StepsRunner",
                &format!("Processing step: DisplayName='{name}'"),
            );
        }

        fn ends(&mut self, result: &str) {
            self.says(
                "INFO StepsRunner",
                &format!("No need for updating job result with current step result '{result}'."),
            );
        }

        fn prints(&mut self, line: &str) {
            self.says(
                "VERB JobServerQueue",
                &format!("Enqueue web console line queue: {line}"),
            );
        }

        fn page(&mut self, record: &str, line: &str) {
            let page = format!("t_{record}_1.log");
            self.log
                .add_page(&page, format!("{TIME} {line}\n").as_bytes());
        }

        /// How long after the first second of the job a step ran, in ms.
        fn ran(&mut self, record: &str, from: u32, until: u32) {
            self.says(
                "INFO ExecutionContext",
                &format!(
                    "Publish step telemetry for current step {{\n\"stepId\": \"{record}\",\n\"result\": \"succeeded\",\n\
                    \"startTime\": \"2026-12-24T09:47:37.{from:03}Z\",\n\"finishTime\": \"2026-12-24T09:47:37.{until:03}Z\"\n}}."
                ),
            );
        }

        fn job_page(&mut self, lines: &[(u32, &str)]) {
            for (at, line) in lines {
                let line = format!("2026-12-24T09:47:37.{at:03}0000Z {line}\n");
                self.log.add_page("t_job_1.log", line.as_bytes());
            }
        }

        fn steps(&self) -> Vec<(&str, StepState, Vec<&str>)> {
            let steps = self.log.steps().iter();
            steps
                .map(|step| {
                    let lines = step.lines().iter().chain(step.newest());
                    (
                        step.name.as_deref().unwrap_or("?"),
                        step.state,
                        lines.map(|line| line.text.as_str()).collect(),
                    )
                })
                .collect()
        }
    }

    use StepState::{Failed, Pending, Running, Skipped, Succeeded, Unknown};

    #[test]
    fn follows_a_job_from_step_to_step() {
        let mut runner = Runner::with_steps(&[("a", "Build"), ("b", "Test"), ("c", "Publish")]);
        assert_eq!(
            runner.steps(),
            [
                ("Set up job", Succeeded, vec![]),
                ("Build", Pending, vec![]),
                ("Test", Pending, vec![]),
                ("Publish", Pending, vec![]),
            ]
        );

        runner.starts("Build");
        runner.record("a");
        runner.prints("compiling");
        runner.ends("Succeeded");
        runner.starts("Test");
        runner.prints("1 failed");
        runner.ends("Failed");
        runner.starts("Publish");
        runner.ends("Skipped");
        runner.says("INFO JobRunner", "Finalize job.");
        runner.record("end");
        runner.prints("Cleaning up");
        runner.record("job");

        assert_eq!(
            runner.steps(),
            [
                ("Set up job", Succeeded, vec![]),
                ("Build", Succeeded, vec!["compiling"]),
                ("Test", Failed, vec!["1 failed"]),
                ("Publish", Skipped, vec![]),
                ("Complete job", Running, vec!["Cleaning up"]),
            ]
        );
    }

    #[test]
    fn a_page_belongs_to_the_step_with_its_record() {
        let mut runner = Runner::with_steps(&[("a", "Build"), ("b", "Test")]);
        runner.starts("Build");
        runner.ends("Succeeded");
        runner.starts("Test");

        runner.page("b", "of the test");
        runner.page("a", "of the build");
        runner.page("job", "of the build");
        runner.page("setup", "of the setup");

        assert_eq!(
            runner.steps(),
            [
                ("Set up job", Succeeded, vec!["of the setup"]),
                ("Build", Succeeded, vec!["of the build"]),
                ("Test", Running, vec!["of the test"]),
            ]
        );
    }

    #[test]
    fn a_step_whose_page_was_missed_gets_its_lines_from_the_page_of_the_job() {
        let mut runner = Runner::with_steps(&[("a", "Quick"), ("b", "Slow")]);
        runner.log.add_page("t_setup_1.log", b"");
        runner.starts("Quick");
        runner.prints("1");
        runner.ran("a", 100, 110);
        runner.ends("Succeeded");
        runner.starts("Slow");
        runner.log.add_page("t_b_1.log", b"");

        runner.job_page(&[(99, "setup"), (100, "1"), (105, "2"), (110, "3")]);
        assert_eq!(runner.steps()[1].2, ["1"], "there may be more to come");
        runner.job_page(&[(112, "of the slow one")]);

        assert_eq!(
            runner.steps()[1..],
            [
                ("Quick", Succeeded, vec!["1", "2", "3"]),
                ("Slow", Running, vec![]),
            ]
        );
    }

    #[test]
    fn a_page_that_turns_up_late_replaces_the_lines_from_the_job() {
        let mut runner = Runner::with_steps(&[("a", "Quick")]);
        runner.starts("Quick");
        runner.ran("a", 100, 110);
        runner.job_page(&[(105, "1"), (120, "next")]);

        runner.page("a", "1");

        assert_eq!(runner.steps()[1].2, ["1"]);
        assert_eq!(runner.log.steps()[1].lines().first(), 0);
    }

    #[test]
    fn a_step_that_cleans_up_gets_its_record_as_it_starts() {
        let mut runner = Runner::with_steps(&[("a", "Check out")]);
        runner.starts("Check out");
        runner.record("post-of-a");
        runner.ends("Succeeded");
        runner.starts("Post Check out");
        runner.record("post-of-a");

        runner.page("post-of-a", "cleaned");

        assert_eq!(
            runner.steps()[2],
            ("Post Check out", Running, vec!["cleaned"])
        );
    }

    #[test]
    fn lines_of_steps_that_run_at_once_wait_for_their_pages() {
        let mut runner = Runner::with_steps(&[("a", "Server"), ("b", "Client")]);
        runner.starts("Server");
        runner.starts("Client");
        runner.prints("whose is it?");
        runner.page("a", "whose is it?");
        runner.report("a", "failed");

        assert_eq!(
            runner.steps()[1..],
            [
                ("Server", Failed, vec!["whose is it?"]),
                ("Client", Running, vec![]),
            ]
        );
    }

    #[test]
    fn without_records_the_page_goes_to_the_only_step_that_can_have_written_it() {
        let mut runner = Runner::default();
        runner.starts("Build");

        runner.page("a", "compiling");

        assert_eq!(runner.steps(), [("Build", Running, vec!["compiling"])]);
    }

    #[test]
    fn a_page_of_an_unknown_step_gets_no_name() {
        let mut runner = Runner::default();

        runner.page("a", "first");
        runner.page("b", "second");
        runner.log.add_page("something else.log", b"no page");

        assert_eq!(
            runner.steps(),
            [
                ("?", Unknown, vec!["first"]),
                ("?", Unknown, vec!["second"])
            ]
        );
    }

    #[test]
    fn a_job_that_breaks_off_leaves_no_step_running() {
        let mut runner = Runner::with_steps(&[("a", "Build"), ("b", "Test")]);
        runner.starts("Build");
        runner.prints("compiling");

        runner.log.end();

        assert_eq!(
            runner.steps()[1..],
            [
                ("Build", Unknown, vec!["compiling"]),
                ("Test", Pending, vec![])
            ]
        );
    }

    #[test]
    fn long_steps_together_cannot_fill_the_memory() {
        let names = [
            ("a", "1"),
            ("b", "2"),
            ("c", "3"),
            ("d", "4"),
            ("e", "Quiet"),
        ];
        let mut runner = Runner::with_steps(&names);
        runner.page("e", "stays");
        let line = "x".repeat(7 * 1024);
        for n in 0..1200 {
            for record in ["a", "b", "c", "d"] {
                runner.page(record, &format!("{n} {line}"));
            }
        }

        let steps = runner.log.steps();
        let bytes: usize = steps.iter().map(|step| step.lines().bytes()).sum();

        assert!(bytes <= MAX_JOB_BYTES, "{bytes}");
        assert_eq!(steps[5].lines().len(), 1);
        for step in &steps[1..5] {
            let newest = step.lines().iter().last().unwrap();
            assert!(newest.text.starts_with("1199 "));
        }
    }

    #[test]
    fn made_up_steps_cannot_fill_the_memory_through_the_trace_or_with_empty_lines() {
        let names: Vec<_> = (0..200).map(|n| n.to_string()).collect();
        let steps: Vec<_> = names.iter().map(|n| (n.as_str(), n.as_str())).collect();
        let line = "x".repeat(7 * 1024);
        let mut runner = Runner::with_steps(&steps);
        for name in &names {
            runner.starts(name);
            for _ in 0..100 {
                runner.prints(&line);
            }
            runner.ends("Succeeded");
            let empty = "\n".repeat(20_000);
            runner
                .log
                .add_page(&format!("t_{name}_1.log"), empty.as_bytes());
        }

        let used = |step: &StepLog| {
            let lines = step.lines().iter().chain(step.newest());
            lines
                .map(|line| line.text.len() + size_of::<LogLine>())
                .sum::<usize>()
        };
        let bytes: usize = runner.log.steps().iter().map(used).sum();
        assert!(bytes <= MAX_JOB_BYTES, "{bytes}");
    }

    #[test]
    fn steps_that_claim_the_same_time_cannot_fill_the_memory_from_the_page_of_the_job() {
        let names: Vec<_> = (0..20).map(|n| n.to_string()).collect();
        let steps: Vec<_> = names.iter().map(|n| (n.as_str(), n.as_str())).collect();
        let mut runner = Runner::with_steps(&steps);
        for name in &names {
            runner.starts(name);
            runner.ran(name, 100, 110);
        }
        let line = "x".repeat(7 * 1024);
        runner.job_page(&vec![(105, line.as_str()); 1000]);

        runner.job_page(&[(120, "next")]);

        let bytes: usize = runner.log.steps().iter().map(StepLog::bytes).sum();
        assert!(bytes <= MAX_JOB_BYTES, "{bytes}");
    }

    #[test]
    fn a_step_that_prints_made_up_entries_cannot_add_steps_without_end() {
        let mut runner = Runner::default();
        for _ in 0..MAX_STEPS + 5 {
            runner.starts("Again");
            runner.prints("line");
        }
        runner.page("a", "page");

        assert_eq!(runner.log.steps().len(), MAX_STEPS);
    }

    #[test]
    fn a_made_up_number_of_a_page_breaks_nothing() {
        let mut log = JobLog::default();

        for number in [u32::MAX, 0, 1] {
            log.add_page(&format!("t_build_{number}.log"), b"line\n");
        }

        assert!(log.may_lack_lines());
    }
}
