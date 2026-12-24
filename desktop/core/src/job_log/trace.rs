//! Reads the runner's own trace (`_diag/Worker_*.log`): which steps there are, how they went, and
//! the lines that the runner hasn't written to a page file yet.
//!
//! The trace has much more in it, such as the whole job with its settings. Only what
//! [`TraceEvent`] holds is taken out of it, and nothing else is kept, shown or logged.
//!
//! The format isn't documented. It was read off the source of `actions/runner` 2.339.1:
//! `HostTraceListener`, `StepsRunner`, `JobRunner`, `ExecutionContext` and `JobServerQueue`. An
//! entry that looks different is skipped.

use super::lines::LineSplitter;
use super::StepState;
use serde::Deserialize;
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

/// Something the trace says about the job. Times are in ms since 1970, to the second.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TraceEvent {
    /// The job's own record, whose pages have the lines of all steps once more.
    Job {
        record: String,
    },
    /// A record was made or changed.
    Record {
        record: String,
        at: u64,
    },
    /// The steps that are known before the first one runs. A name is missing if it can't be told.
    Planned {
        names: Vec<Option<String>>,
    },
    Started {
        name: String,
        at: u64,
    },
    /// The step that started last is over.
    Ended {
        state: StepState,
        at: u64,
    },
    Report(StepReport),
    /// All steps are over, and the runner cleans up.
    Finalizing,
    /// The first line of a message for the window on GitHub, with the secrets already hidden.
    Line {
        text: String,
        at: u64,
    },
}

/// How a step went, with its record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepReport {
    pub record: String,
    pub state: StepState,
    pub started_at: Option<u64>,
    pub ended_at: Option<u64>,
}

/// A report is small. Without a limit, one that never ends would swallow the rest of the trace.
const MAX_REPORT_LINES: usize = 60;

const REPORT_BEGINS: &str = "Publish step telemetry for current step {";
const REPORT_ENDS: &str = "}.";

#[derive(Default)]
pub struct TraceReader {
    lines: LineSplitter,
    /// The report that is being read. It spreads over several lines.
    report: Option<Vec<String>>,
    steps: Option<usize>,
}

impl TraceReader {
    pub fn push(&mut self, bytes: &[u8]) -> Vec<TraceEvent> {
        let lines = self.lines.push(bytes);
        lines.iter().filter_map(|line| self.read(line)).collect()
    }

    fn read(&mut self, line: &str) -> Option<TraceEvent> {
        let Some(entry) = Entry::parse(line) else {
            return self.read_continuation(line);
        };
        self.report = None;
        self.read_entry(&entry)
    }

    /// Reads on in a report. A line that a step printed can go on here as well, but so can what a
    /// library writes past the runner, which hides no secrets in it. The pages have the rest of the
    /// line for sure.
    fn read_continuation(&mut self, line: &str) -> Option<TraceEvent> {
        let mut report = self.report.take()?;
        if line == REPORT_ENDS {
            return parse_report(&report).map(TraceEvent::Report);
        }
        if report.len() < MAX_REPORT_LINES {
            report.push(line.to_string());
            self.report = Some(report);
        }
        None
    }

    fn read_entry(&mut self, entry: &Entry<'_>) -> Option<TraceEvent> {
        let Entry {
            at,
            source,
            message,
        } = *entry;
        match source {
            "JobServerQueue" => {
                if let Some(text) = message.strip_prefix("Enqueue web console line queue: ") {
                    let text = text.to_string();
                    return Some(TraceEvent::Line { text, at });
                }
                let queued = message.strip_prefix("Enqueue timeline ")?;
                let (_, record) = queued.split_once(" update queue: ")?;
                let record = record.to_string();
                Some(TraceEvent::Record { record, at })
            }
            "StepsRunner" => {
                if let Some(name) = message.strip_prefix("Processing step: DisplayName='") {
                    let name = name.strip_suffix('\'').unwrap_or(name).to_string();
                    return Some(TraceEvent::Started { name, at });
                }
                let (_, result) = message.split_once("current step result '")?;
                let state = StepState::from_result(result.strip_suffix("'.")?)?;
                Some(TraceEvent::Ended { state, at })
            }
            "JobRunner" => self.read_job(message),
            "ExecutionContext" => {
                self.report = (message == REPORT_BEGINS).then(Vec::new);
                None
            }
            _ => None,
        }
    }

    fn read_job(&mut self, message: &str) -> Option<TraceEvent> {
        if let Some(record) = message.strip_prefix("Job ID ") {
            let record = record.to_string();
            return Some(TraceEvent::Job { record });
        }
        if let Some(count) = message.strip_prefix("Total job steps: ") {
            self.steps = count.strip_suffix('.')?.parse().ok();
            return None;
        }
        if let Some(names) = message.strip_prefix("Job steps: '") {
            let names = names.strip_suffix('\'').unwrap_or(names);
            let names = split_names(names, self.steps.take()?);
            return Some(TraceEvent::Planned { names });
        }
        (message == "Finalize job.").then_some(TraceEvent::Finalizing)
    }
}

/// Takes the list of names apart. A name can have a comma itself, and then nobody can tell where
/// one ends.
fn split_names(names: &str, count: usize) -> Vec<Option<String>> {
    let parts: Vec<&str> = names.split(", ").collect();
    if parts.len() == count {
        parts.into_iter().map(|name| Some(name.into())).collect()
    } else {
        vec![None; count.min(super::MAX_STEPS)]
    }
}

/// `[2026-12-24 09:47:37Z INFO StepsRunner] Starting the step.`
struct Entry<'a> {
    at: u64,
    source: &'a str,
    message: &'a str,
}

impl<'a> Entry<'a> {
    fn parse(line: &'a str) -> Option<Self> {
        let (head, message) = line.strip_prefix('[')?.split_once("] ")?;
        let mut parts = head.split_ascii_whitespace();
        let (day, time) = (parts.next()?, parts.next()?);
        let (_level, source) = (parts.next()?, parts.next()?);
        Some(Self {
            at: parse_time(&format!("{day}T{time}"))?,
            source,
            message,
        })
    }
}

/// Reads a time such as `2026-12-24T09:47:37.5270989Z`.
pub(super) fn parse_time(text: &str) -> Option<u64> {
    let time = OffsetDateTime::parse(text, &Rfc3339).ok()?;
    u64::try_from(time.unix_timestamp_nanos() / 1_000_000).ok()
}

/// The fields of the runner's report that are used. It also has the texts of errors, which stay
/// where they are.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawReport {
    step_id: String,
    result: String,
    start_time: Option<String>,
    finish_time: Option<String>,
}

fn parse_report(lines: &[String]) -> Option<StepReport> {
    let raw: RawReport = serde_json::from_str(&format!("{{{}}}", lines.join("\n"))).ok()?;
    Some(StepReport {
        record: raw.step_id,
        state: StepState::from_result(&raw.result)?,
        started_at: raw.start_time.as_deref().and_then(parse_time),
        ended_at: raw.finish_time.as_deref().and_then(parse_time),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: u64 = 1_798_105_657_000;

    fn read(trace: &str) -> Vec<TraceEvent> {
        TraceReader::default().push(trace.as_bytes())
    }

    /// Entries as the runner writes them, all within one second.
    fn entries(messages: &[(&str, &str)]) -> String {
        messages
            .iter()
            .map(|(source, message)| format!("[2026-12-24 09:47:37Z {source}] {message}\n"))
            .collect()
    }

    fn line(text: &str) -> TraceEvent {
        TraceEvent::Line {
            text: text.into(),
            at: AT,
        }
    }

    #[test]
    fn reads_how_a_step_goes() {
        let trace = entries(&[
            ("INFO JobRunner", "Job ID job-1"),
            (
                "INFO StepsRunner",
                "Processing step: DisplayName='Say 'hi''",
            ),
            (
                "VERB JobServerQueue",
                "Enqueue timeline t-1 update queue: step-1",
            ),
            ("INFO StepsRunner", "Starting the step."),
            (
                "INFO StepsRunner",
                "Update job result with current step result 'Failed'.",
            ),
            ("INFO JobRunner", "Finalize job."),
        ]);

        assert_eq!(
            read(&trace),
            [
                TraceEvent::Job {
                    record: "job-1".into()
                },
                TraceEvent::Started {
                    name: "Say 'hi'".into(),
                    at: AT
                },
                TraceEvent::Record {
                    record: "step-1".into(),
                    at: AT
                },
                TraceEvent::Ended {
                    state: StepState::Failed,
                    at: AT
                },
                TraceEvent::Finalizing,
            ]
        );
    }

    #[test]
    fn reads_the_lines_that_go_to_github() {
        let trace = entries(&[
            (
                "VERB JobServerQueue",
                "Enqueue web console line queue: ##[error]first\nsecond",
            ),
            ("VERB Variables", "Get 'x' (not found)\nnot a console line"),
        ]);

        assert_eq!(read(&trace), [line("##[error]first")]);
    }

    #[test]
    fn leaves_out_what_a_library_writes_past_the_runner() {
        let printed = ("VERB JobServerQueue", "Enqueue web console line queue: hi");
        let trace = entries(&[printed]) + "DevTunnelRelay Verbose: 0 : not masked\n";

        assert_eq!(read(&trace), [line("hi")]);
    }

    #[test]
    fn reads_a_report_without_its_error_texts() {
        let trace = "[2026-12-24 09:47:37Z INFO ExecutionContext] Publish step telemetry for current step {\n  \
            \"stepId\": \"step-1\",\n  \"result\": \"canceled\",\n  \"errorMessages\": [\n    \"It broke\"\n  ],\n  \
            \"startTime\": \"2026-12-24T09:47:37.5270989Z\"\n}.\n";

        assert_eq!(
            read(trace),
            [TraceEvent::Report(StepReport {
                record: "step-1".into(),
                state: StepState::Cancelled,
                started_at: Some(AT + 527),
                ended_at: None,
            })]
        );
    }

    #[test]
    fn a_report_that_is_cut_off_does_not_swallow_the_rest() {
        let begin = ("INFO ExecutionContext", REPORT_BEGINS);
        let next = ("INFO JobRunner", "Finalize job.");

        assert_eq!(read(&entries(&[begin, next])), [TraceEvent::Finalizing]);
    }

    #[test]
    fn knows_the_names_of_the_steps_to_come() {
        let planned = |count: &str, names: &str| {
            read(&entries(&[
                ("INFO JobRunner", &format!("Total job steps: {count}.")),
                ("VERB JobRunner", &format!("Job steps: '{names}'")),
            ]))
        };

        assert_eq!(
            planned("2", "Check out, Test"),
            [TraceEvent::Planned {
                names: vec![Some("Check out".into()), Some("Test".into())]
            }]
        );
        assert_eq!(
            planned("2", "Lint, format, and test, Pack"),
            [TraceEvent::Planned {
                names: vec![None, None]
            }]
        );
    }

    #[test]
    fn takes_nothing_else_out_of_the_trace() {
        let trace = "[2026-12-24 09:47:37Z INFO Worker] Job message:\n {\n  \"steps\": []\n}\n\
            [2026-12-24 09:47:37Z INFO StepsRunner] No need for updating job result with current step result ''.\n\
            no entry at all\n[]\n[] \n";

        assert_eq!(read(trace), []);
    }
}
