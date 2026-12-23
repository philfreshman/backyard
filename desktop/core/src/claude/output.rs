//! Reads what Claude Code prints with `-p --output-format json`.

use super::process::{Ended, RunError};
use crate::workflow::{plain_sentence, ChangedFile};
use serde::{Deserialize, Serialize};

/// Why there is no answer to show.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "code", content = "detail", rename_all = "snake_case")]
pub enum Failure {
    NotInstalled,
    NotSignedIn,
    /// What Claude Code says about it, such as when the limit ends.
    LimitReached(String),
    /// It doesn't know an option that turns its tools or settings off.
    TooOld,
    TimedOut,
    Cancelled,
    /// Two answers in a row broke a rule.
    BrokeRules,
    Failed(String),
}

impl From<RunError> for Failure {
    fn from(error: RunError) -> Self {
        match error {
            RunError::TimedOut => Self::TimedOut,
            RunError::Stopped => Self::Cancelled,
            RunError::TooMuchOutput => Self::Failed("The answer was too long.".into()),
            RunError::Io(problem) => Self::Failed(plain_sentence(&problem)),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Output {
    Answer(ChangedFile),
    /// Claude answered, but not in the way it was asked to.
    Unusable,
}

/// Unknown fields are left out, and every field can be missing.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Printed {
    subtype: String,
    is_error: bool,
    result: Option<String>,
    api_error: Option<String>,
    api_error_status: Option<u16>,
    structured_output: Option<serde_json::Value>,
}

impl Output {
    pub fn read(ended: Ended) -> Result<Self, Failure> {
        let Ok(printed) = serde_json::from_slice::<Printed>(&ended.stdout) else {
            return Err(failure(&Printed::default(), &ended));
        };
        // Claude Code's own limit for answers that don't have the asked form.
        if printed.subtype == "error_max_structured_output_retries" {
            return Ok(Self::Unusable);
        }
        if printed.is_error || !ended.is_success {
            return Err(failure(&printed, &ended));
        }
        let answer = printed.structured_output;
        let answer = answer.and_then(|answer| serde_json::from_value(answer).ok());
        Ok(answer.map_or(Self::Unusable, Self::Answer))
    }
}

/// Goes by the texts in https://code.claude.com/docs/en/errors, as there are no codes for most.
fn failure(printed: &Printed, ended: &Ended) -> Failure {
    let stderr = String::from_utf8_lossy(&ended.stderr);
    let stdout = String::from_utf8_lossy(&ended.stdout);
    let said = [printed.result.as_deref().unwrap_or(&stdout), &stderr];
    let said = said.into_iter().find(|text| !text.trim().is_empty());
    let detail = plain_sentence(said.unwrap_or("It ended without saying why."));
    let has = |part: &str| detail.to_lowercase().contains(part);

    let is_limit = printed.api_error.as_deref() == Some("usage_limit_reached")
        || (has("hit your") && has("limit"))
        || has("credit balance is too low")
        || has("usage limit reached");
    let is_signed_out = printed.api_error_status == Some(401)
        || has("/login")
        || has("not logged in")
        || has("failed to authenticate");
    if is_limit {
        Failure::LimitReached(detail)
    } else if is_signed_out {
        Failure::NotSignedIn
    } else if has("unknown option") {
        Failure::TooOld
    } else {
        Failure::Failed(detail)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(is_success: bool, stdout: &str, stderr: &str) -> Result<Output, Failure> {
        Output::read(Ended {
            is_success,
            stdout: stdout.into(),
            stderr: stderr.into(),
        })
    }

    #[test]
    fn reads_an_answer() {
        let answer = r#"{"type":"result","subtype":"success","is_error":false,"result":"","num_turns":2,"structured_output":{"file":"on: push\n","changes":[],"unchanged":[{"job":"a","why":"b"}],"unsure":[]}}"#;
        let Ok(Output::Answer(answer)) = read(true, answer, "") else {
            panic!("no answer");
        };
        assert_eq!(answer.file, "on: push\n");
        assert_eq!(answer.unchanged[0].job, "a");
    }

    #[test]
    fn an_answer_in_another_form_is_unusable() {
        for printed in [
            r#"{"subtype":"success","is_error":false,"result":"{\"file\":\"x\"}"}"#,
            r#"{"subtype":"success","is_error":false,"structured_output":{"file":"x"}}"#,
            r#"{"subtype":"success","is_error":false,"structured_output":"x"}"#,
        ] {
            assert_eq!(read(true, printed, ""), Ok(Output::Unusable), "{printed}");
        }
        let gave_up = r#"{"subtype":"error_max_structured_output_retries","is_error":true}"#;
        assert_eq!(read(false, gave_up, ""), Ok(Output::Unusable));
    }

    /// The first three were printed by Claude Code 2.1.357 when a stand-in for its server answered
    /// that way. The others are from its documentation.
    #[test]
    fn says_why_there_is_no_answer() {
        let error = |more: &str, result: &str| {
            read(
                false,
                &format!(r#"{{"subtype":"success","is_error":true{more},"result":"{result}"}}"#),
                "",
            )
            .unwrap_err()
        };
        let limit = |text: &str| Failure::LimitReached(text.into());

        assert_eq!(
            error(
                r#","api_error_status":401"#,
                "Failed to authenticate. API Error: 401 x"
            ),
            Failure::NotSignedIn
        );
        let text = "You've hit your 5-hour limit · resets 12:44am (UTC)";
        assert_eq!(
            error(
                r#","api_error_status":429,"api_error":"usage_limit_reached""#,
                text
            ),
            limit(text)
        );
        assert_eq!(
            read(false, "", "error: unknown option '--safe-mode'\n"),
            Err(Failure::TooOld)
        );
        assert_eq!(
            error("", "Not logged in · Please run /login"),
            Failure::NotSignedIn
        );
        assert_eq!(
            read(false, "Not logged in · Please run /login\n", ""),
            Err(Failure::NotSignedIn)
        );
        let text = "Credit balance is too low";
        assert_eq!(error("", text), limit(text));
        // Not the user's limit.
        let text = "API Error: Server is temporarily limiting requests (not your usage limit)";
        assert_eq!(error("", text), Failure::Failed(text.into()));
        assert_eq!(
            read(false, "", ""),
            Err(Failure::Failed("It ended without saying why.".into()))
        );
    }
}
