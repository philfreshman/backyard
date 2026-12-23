//! Asks a stand-in for Claude Code. None of these tests starts the real one.

use super::*;
use crate::workflow::RefusalCode;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use tempfile::TempDir;

const BEFORE: &str = include_str!("../../tests/workflows/several-systems.yml");
const AFTER: &str = include_str!("../../tests/proposals/several-systems.yml");

/// A script in the place of Claude Code. `$folder` is one where it can leave files.
struct StandIn {
    folder: TempDir,
    claude: Claude,
}

impl StandIn {
    fn new(script: &str) -> Self {
        Self::with_time(script, Duration::from_secs(20))
    }

    fn with_time(script: &str, time: Duration) -> Self {
        let folder = tempfile::tempdir().unwrap();
        let program = folder.path().join("claude");
        let start = format!("#!/bin/sh\nfolder='{}'\n", folder.path().display());
        std::fs::write(&program, start + script).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        let limits = Limits {
            time,
            output: 100_000,
        };
        let find = move || Some(program.clone());
        Self {
            folder,
            claude: Claude::found_by(Box::new(find), limits),
        }
    }

    /// Answers with each file in turn, and then again with the last one.
    fn answering(files: &[&str]) -> Self {
        let stand_in = Self::new(
            r#"echo x >> "$folder/count"
n=$(wc -l < "$folder/count" | tr -d ' ')
cat > "$folder/message-$n"
cat "$folder/answer-$n"
"#,
        );
        for (index, file) in files.iter().enumerate() {
            let path = stand_in.folder.path().join(format!("answer-{}", index + 1));
            std::fs::write(path, answer(file)).unwrap();
        }
        stand_in
    }

    async fn ask(&self) -> Result<Reviewed, Failure> {
        self.claude.begin().ask(&request()).await
    }

    fn read(&self, name: &str) -> String {
        std::fs::read_to_string(self.folder.path().join(name)).unwrap_or_default()
    }

    fn has(&self, name: &str) -> bool {
        self.folder.path().join(name).exists()
    }

    async fn wait_for(&self, name: &str) {
        for _ in 0..500 {
            if !self.read(name).is_empty() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{name} is missing");
    }
}

fn request() -> Request {
    Request {
        file: BEFORE.into(),
        jobs: vec!["test".into()],
        computer: Computer {
            system: "macOS",
            processor: Processor::Arm,
        },
        note: String::new(),
    }
}

/// What Claude Code prints when Claude proposes `file`.
fn answer(file: &str) -> String {
    let change = |job: &str| serde_json::json!({ "job": job, "what": "a", "why": "b" });
    serde_json::json!({
        "type": "result",
        "subtype": "success",
        "is_error": false,
        "structured_output": {
            "file": file,
            "changes": [change("pick"), change("test")],
            "unchanged": [{ "job": "lint", "why": "It wasn't chosen." }],
            "unsure": ["Look at the first run."],
        },
    })
    .to_string()
}

#[tokio::test]
async fn returns_an_answer_that_breaks_no_rule() {
    let stand_in = StandIn::answering(&[AFTER]);

    let reviewed = stand_in.ask().await.unwrap();

    assert_eq!(reviewed.proposal.unwrap().text, AFTER);
    assert_eq!(reviewed.unsure, ["Look at the first run."]);
    assert_eq!(stand_in.read("message-1"), request().message(None));
    assert!(!stand_in.has("message-2"));
}

#[tokio::test]
async fn asks_once_more_and_says_which_rule_was_broken() {
    let broken = AFTER.replace(" # both must stay green", "");
    let stand_in = StandIn::answering(&[&broken, AFTER]);

    let reviewed = stand_in.ask().await.unwrap();

    assert_eq!(reviewed.proposal.unwrap().text, AFTER);
    let again = stand_in.read("message-2");
    assert!(again.starts_with(&request().message(None)));
    assert!(again.contains("Line 28 of the new file is not as it was"));
}

#[tokio::test]
async fn offers_nothing_after_two_broken_rules() {
    let broken = AFTER.replace("npm test", "npm test --all");
    let stand_in = StandIn::answering(&[&broken, &broken, AFTER]);

    assert_eq!(stand_in.ask().await, Err(Failure::BrokeRules));
    assert!(stand_in.has("message-2"));
    assert!(!stand_in.has("message-3"));
}

#[tokio::test]
async fn an_answer_without_a_file_gets_one_more_try() {
    let stand_in = StandIn::answering(&["", AFTER]);
    let text_only = r#"{"subtype":"success","is_error":false,"result":"Sure!"}"#;
    std::fs::write(stand_in.folder.path().join("answer-1"), text_only).unwrap();

    assert!(stand_in.ask().await.is_ok());
    assert!(stand_in.read("message-2").contains("not JSON"));
}

/// Neither the file nor the jobs are visible to other users of the computer.
#[tokio::test]
async fn starts_without_tools_or_settings_in_an_empty_folder() {
    let stand_in = StandIn::new(
        r#"cat > /dev/null
for argument in "$@"; do printf '[%s]\n' "$argument"; done > "$folder/arguments"
pwd > "$folder/pwd"
ls -A > "$folder/ls"
env > "$folder/env"
for file; do :; done
cat "$file" > "$folder/instructions"
exit 1
"#,
    );

    assert!(stand_in.ask().await.is_err());

    let arguments = stand_in.read("arguments");
    for expected in [
        "[--print]\n",
        "[--tools]\n[]\n",
        "[--disallowedTools]\n[mcp__*]\n",
        "[--strict-mcp-config]\n",
        "[--setting-sources]\n[]\n",
        "[--safe-mode]\n",
        "[--disable-slash-commands]\n",
        "[--no-session-persistence]\n",
        "[--no-chrome]\n",
    ] {
        assert!(arguments.contains(expected), "{expected}");
    }
    // It would leave out the login of the user's plan.
    assert!(!arguments.contains("--bare"));
    assert!(!arguments.contains("npm test"));
    assert_eq!(stand_in.read("ls"), "");
    assert!(!Path::new(stand_in.read("pwd").trim()).exists());
    assert_eq!(stand_in.read("instructions"), request().instructions());
    let env = stand_in.read("env");
    assert!(env.contains("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1"));
    assert!(!env.contains("ANTHROPIC_"));
}

#[test]
fn the_form_of_the_answer_is_json() {
    let schema: serde_json::Value = serde_json::from_str(program::ANSWER_SCHEMA).unwrap();
    assert_eq!(schema["required"].as_array().unwrap().len(), 4);
}

#[tokio::test]
async fn says_when_claude_code_is_not_there() {
    let claude = Claude::found_by(Box::new(|| None), LIMITS);

    assert!(!claude.is_installed());
    let answer = claude.begin().ask(&request()).await;
    assert_eq!(answer, Err(Failure::NotInstalled));
}

#[tokio::test]
async fn looking_for_claude_code_does_not_start_it() {
    let stand_in = StandIn::new("touch \"$folder/started\"\n");

    assert!(stand_in.claude.is_installed());
    drop(stand_in.claude.begin());

    assert!(!stand_in.has("started"));
}

#[tokio::test]
async fn does_not_ask_again_when_claude_code_fails() {
    let stand_in = StandIn::new(
        r#"echo x >> "$folder/count"
echo '{"is_error":true,"result":"Not logged in · Please run /login"}'
exit 1
"#,
    );

    assert_eq!(stand_in.ask().await, Err(Failure::NotSignedIn));
    assert_eq!(stand_in.read("count"), "x\n");
}

/// Starts a child that would leave a file later, and then waits for longer than any test.
const WITH_CHILD: &str =
    "(sleep 1; echo x > \"$folder/survived\") &\necho $! > \"$folder/started\"\nsleep 60\n";

async fn assert_nothing_survived(stand_in: &StandIn) {
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(!stand_in.has("survived"));
}

#[tokio::test]
async fn ends_every_process_when_it_takes_too_long() {
    let stand_in = StandIn::with_time(WITH_CHILD, Duration::from_millis(500));

    assert_eq!(stand_in.ask().await, Err(Failure::TimedOut));

    assert_nothing_survived(&stand_in).await;
}

#[tokio::test]
async fn ends_every_process_when_the_user_cancels() {
    let stand_in = StandIn::new(WITH_CHILD);

    let cancel = async {
        stand_in.wait_for("started").await;
        stand_in.claude.cancel();
    };
    let (answer, ()) = tokio::join!(stand_in.ask(), cancel);

    assert_eq!(answer, Err(Failure::Cancelled));
    assert_nothing_survived(&stand_in).await;
}

#[tokio::test]
async fn ends_every_process_when_nobody_waits_any_more() {
    let stand_in = StandIn::new(WITH_CHILD);

    tokio::select! {
        _ = stand_in.ask() => panic!("answered"),
        () = stand_in.wait_for("started") => {}
    }

    assert_nothing_survived(&stand_in).await;
}

/// The user can cancel while the app still reads the file from GitHub.
#[tokio::test]
async fn a_question_cancelled_early_starts_nothing() {
    let stand_in = StandIn::new("touch \"$folder/started\"\n");
    let question = stand_in.claude.begin();
    stand_in.claude.cancel();

    assert_eq!(question.ask(&request()).await, Err(Failure::Cancelled));
    assert!(!stand_in.has("started"));
}

#[tokio::test]
async fn a_new_question_ends_the_one_before() {
    let stand_in = StandIn::new("touch \"$folder/started\"\n");
    let before = stand_in.claude.begin();
    let _new = stand_in.claude.begin();

    assert_eq!(before.ask(&request()).await, Err(Failure::Cancelled));
}

#[tokio::test]
async fn children_that_stay_do_not_keep_it_waiting() {
    let script = format!(
        "cat > /dev/null\nsleep 60 &\ncat <<'END'\n{}\nEND\n",
        answer(AFTER)
    );
    let stand_in = StandIn::new(&script);

    assert!(stand_in.ask().await.is_ok());
}

#[tokio::test]
async fn stops_reading_endless_output() {
    let stand_in = StandIn::new("while :; do echo xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx; done\n");

    let answer = stand_in.ask().await;

    assert_eq!(
        answer,
        Err(Failure::Failed("The answer was too long.".into()))
    );
}

/// Both sides would wait for each other if one of them had to finish first.
#[tokio::test]
async fn a_program_can_write_a_lot_before_it_reads_a_lot() {
    let stand_in = StandIn::with_time(
        "head -c 90000 /dev/zero | tr '\\0' x >&2\ncat > \"$folder/message\"\ncat \"$folder/answer\"\n",
        Duration::from_secs(5),
    );
    std::fs::write(stand_in.folder.path().join("answer"), answer(AFTER)).unwrap();
    let long = Request {
        note: "x".into(),
        file: format!("{BEFORE}{}", "# x\n".repeat(50_000)),
        ..request()
    };

    let ended = stand_in.claude.begin().ask(&long).await;

    assert_eq!(ended, Err(Failure::BrokeRules));
    assert_eq!(stand_in.read("message").len(), {
        let rule = BrokenRule {
            line: Some(43),
            ..BrokenRule::of_file(RuleCode::LineChanged)
        };
        long.message(Some(&rule)).len()
    });
}

/// It ends without reading a message that is longer than a pipe holds.
#[tokio::test]
async fn a_program_that_does_not_read_can_still_say_why() {
    let stand_in = StandIn::new("echo \"error: unknown option '--safe-mode'\" >&2\nexit 1\n");
    let long = Request {
        file: format!("{BEFORE}{}", "# x\n".repeat(100_000)),
        ..request()
    };

    let answer = stand_in.claude.begin().ask(&long).await;

    assert_eq!(answer, Err(Failure::TooOld));
}

/// The app never offers to ask Claude where the rules refuse any answer.
#[test]
fn the_sample_needs_claude() {
    let refusal = crate::workflow::propose_setup(BEFORE, &["test".into()]).unwrap_err();
    assert_eq!(refusal.code, RefusalCode::ComputedRunner);
}
