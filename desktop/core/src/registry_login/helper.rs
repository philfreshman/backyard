//! Asks one of Docker's credential helpers, which keep logins in places such as the keychain.
//! https://github.com/docker/docker-credential-helpers

use super::{LoginProblem, Secret};
use crate::process::{self, Ended, Limits, RunError, Stop};
use serde::Deserialize;
use std::path::PathBuf;

/// Every helper says this in the same words, on its normal output.
const NOT_FOUND: &str = "credentials not found in native keychain";
/// Stands in the place of a user name if the secret is an identity token.
const TOKEN_USER: &str = "<token>";

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Answer {
    username: String,
    secret: String,
}

/// Asks the helper called `name` for the login that it keeps under `key`.
pub(super) async fn ask(
    name: &str,
    key: &str,
    folders: &[PathBuf],
    limits: &Limits,
) -> Result<Option<Secret>, LoginProblem> {
    let program_name = format!("docker-credential-{name}");
    let file = format!("{program_name}{}", std::env::consts::EXE_SUFFIX);
    let mut programs = folders.iter().map(|folder| folder.join(&file));
    let Some(program) = programs.find(|program| program.is_file()) else {
        return Err(LoginProblem::HelperMissing(program_name));
    };
    let mut command = process::command(&program);
    command.arg("get");
    match process::run(command, key, limits, &Stop::default()).await {
        Ok(ended) => read(&ended, program_name),
        Err(RunError::TimedOut) => Err(LoginProblem::HelperTooSlow {
            program: program_name,
            seconds: limits.time.as_secs(),
        }),
        Err(RunError::TooMuchOutput) => Err(LoginProblem::HelperAnswer(program_name)),
        Err(RunError::Stopped | RunError::Io(_)) => Err(LoginProblem::HelperFailed(program_name)),
    }
}

fn read(ended: &Ended, program_name: String) -> Result<Option<Secret>, LoginProblem> {
    if !ended.is_success {
        let says = String::from_utf8_lossy(&ended.stdout);
        return match says.trim() == NOT_FOUND {
            true => Ok(None),
            false => Err(LoginProblem::HelperFailed(program_name)),
        };
    }
    let answer: Answer = serde_json::from_slice(&ended.stdout)
        .map_err(|_| LoginProblem::HelperAnswer(program_name))?;
    Ok(match answer {
        Answer { secret, .. } if secret.is_empty() => None,
        Answer { username, secret } if username == TOKEN_USER => {
            Some(Secret::identity_token(secret))
        }
        Answer { username, secret } => Some(Secret::password(username, secret)),
    })
}
