//! Opens the pull request with a changed workflow for the user (docs/pull-request.md).
//!
//! The user signs in to a second, small GitHub App. Its tokens stay on this machine: Backyard's
//! server never sees them, and neither does the window.

mod github;
mod sign_in;
mod token;

pub use github::Endpoints;
pub use sign_in::{SignIn, SignInEnd, SignInError, SignedInUser};
pub use token::{Token, TokenStore};
