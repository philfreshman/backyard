//! Works out simple expressions, such as the ones that choose a runner by a matrix value.
//!
//! Knows only what such an expression needs, and says so when it isn't sure what GitHub would do.

use std::iter::Peekable;
use std::str::Chars;

/// Longer ones aren't about a runner; keeps hostile files from exhausting the stack.
const MAX_TOKENS: usize = 200;

/// GitHub may see this differently, or only knows it when the workflow runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unsure;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Value {
    Text(String),
    Truth(bool),
    /// From the file, which doesn't say here whether `true` or `22.10` is a text.
    FromFile(String),
    /// Several labels from the file.
    Labels(Vec<String>),
    /// What `pick` answers. Never empty, and unknown otherwise.
    Answer,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Token {
    /// A function, a word such as `true`, or a path such as `matrix.os`.
    Name(String),
    Text(String),
    Sign(&'static str),
}

const SIGNS: [&str; 8] = ["==", "!=", "&&", "||", "!", "(", ")", ","];

/// The result of the expression. `look_up` knows the paths in it.
pub fn evaluate(
    expression: &str,
    look_up: &dyn Fn(&str) -> Result<Value, Unsure>,
) -> Result<Value, Unsure> {
    let tokens = tokens(expression)?;
    let mut reader = Reader {
        tokens: tokens.into_iter().peekable(),
        look_up,
    };
    let value = reader.either()?;
    match reader.tokens.next() {
        None => Ok(value),
        Some(_) => Err(Unsure),
    }
}

fn tokens(expression: &str) -> Result<Vec<Token>, Unsure> {
    let mut found = vec![];
    let mut rest = expression.trim_start();
    while let Some(next) = rest.chars().next() {
        let sign = SIGNS.iter().find(|sign| rest.starts_with(**sign));
        if let Some(sign) = sign {
            found.push(Token::Sign(sign));
            rest = &rest[sign.len()..];
        } else if next == '\'' {
            let mut characters = rest.chars();
            found.push(Token::Text(quoted(&mut characters)?));
            rest = characters.as_str();
        } else if next.is_ascii_alphabetic() || next == '_' {
            let (path, after) = path(rest)?;
            let is_name =
                |part: &str| part.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_');
            if !path.split('.').all(is_name) {
                return Err(Unsure);
            }
            found.push(Token::Name(path));
            rest = after;
        } else {
            return Err(Unsure);
        }
        if found.len() > MAX_TOKENS {
            return Err(Unsure);
        }
        rest = rest.trim_start();
    }
    Ok(found)
}

/// Reads a quoted text. Two quotes in a row stand for one.
fn quoted(characters: &mut Chars) -> Result<String, Unsure> {
    characters.next();
    let mut text = String::new();
    loop {
        match characters.next().ok_or(Unsure)? {
            '\'' if characters.as_str().starts_with('\'') => {
                characters.next();
                text.push('\'');
            }
            '\'' => return Ok(text),
            other => text.push(other),
        }
    }
}

/// Reads `matrix.os` or `matrix['os']`, both as `matrix.os`.
fn path(text: &str) -> Result<(String, &str), Unsure> {
    let is_part = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.');
    let mut path = String::new();
    let mut rest = text;
    loop {
        let end = rest.find(|c| !is_part(c)).unwrap_or(rest.len());
        path.push_str(&rest[..end]);
        rest = &rest[end..];
        let Some(index) = rest.trim_start().strip_prefix('[') else {
            return Ok((path, rest));
        };
        let mut characters = index.trim_start().chars();
        if !characters.as_str().starts_with('\'') {
            return Err(Unsure);
        }
        let key = quoted(&mut characters)?;
        if key.is_empty() || !key.chars().all(|c| is_part(c) && c != '.') {
            return Err(Unsure);
        }
        path.push('.');
        path.push_str(&key);
        rest = characters
            .as_str()
            .trim_start()
            .strip_prefix(']')
            .ok_or(Unsure)?;
        if rest.starts_with(|c| is_part(c) && c != '.') {
            return Err(Unsure);
        }
    }
}

struct Reader<'a, T: Iterator<Item = Token>> {
    tokens: Peekable<T>,
    look_up: &'a dyn Fn(&str) -> Result<Value, Unsure>,
}

impl<T: Iterator<Item = Token>> Reader<'_, T> {
    fn takes(&mut self, sign: &str) -> bool {
        let is_sign = |token: &Token| matches!(token, Token::Sign(found) if *found == sign);
        self.tokens.next_if(is_sign).is_some()
    }

    fn either(&mut self) -> Result<Value, Unsure> {
        let mut value = self.both()?;
        while self.takes("||") {
            let other = self.both()?;
            if !value.is_true()? {
                value = other;
            }
        }
        Ok(value)
    }

    fn both(&mut self) -> Result<Value, Unsure> {
        let mut value = self.comparison()?;
        while self.takes("&&") {
            let other = self.comparison()?;
            if value.is_true()? {
                value = other;
            }
        }
        Ok(value)
    }

    fn comparison(&mut self) -> Result<Value, Unsure> {
        let mut value = self.single()?;
        loop {
            if self.takes("==") {
                value = Value::Truth(value.equals(&self.single()?)?);
            } else if self.takes("!=") {
                value = Value::Truth(!value.equals(&self.single()?)?);
            } else {
                return Ok(value);
            }
        }
    }

    fn single(&mut self) -> Result<Value, Unsure> {
        if self.takes("!") {
            return Ok(Value::Truth(!self.single()?.is_true()?));
        }
        if self.takes("(") {
            let value = self.either()?;
            return self.takes(")").then_some(value).ok_or(Unsure);
        }
        match self.tokens.next() {
            Some(Token::Text(text)) => Ok(Value::Text(text)),
            Some(Token::Name(name)) if self.takes("(") => self.function(&name),
            Some(Token::Name(name)) => match name.to_ascii_lowercase().as_str() {
                "true" => Ok(Value::Truth(true)),
                "false" => Ok(Value::Truth(false)),
                _ => (self.look_up)(&name),
            },
            _ => Err(Unsure),
        }
    }

    /// Functions that look for one text in another.
    fn function(&mut self, name: &str) -> Result<Value, Unsure> {
        let text = self.either()?.text()?;
        if !self.takes(",") {
            return Err(Unsure);
        }
        let part = self.either()?.text()?;
        if !self.takes(")") {
            return Err(Unsure);
        }
        Ok(Value::Truth(match name.to_ascii_lowercase().as_str() {
            "contains" => text.contains(&part),
            "startswith" => text.starts_with(&part),
            "endswith" => text.ends_with(&part),
            _ => return Err(Unsure),
        }))
    }
}

/// Whether GitHub could take a text from the file for something else, such as a number.
pub fn is_ambiguous(text: &str) -> bool {
    number(text).is_some()
        || text.starts_with(|c: char| c.is_ascii_digit() || matches!(c, '.' | '-' | '+'))
        || ["true", "false"]
            .iter()
            .any(|word| text.eq_ignore_ascii_case(word))
}

/// The number that GitHub makes of a text to compare it with one. An empty text is 0.
pub fn number(text: &str) -> Option<f64> {
    let text = text.trim().to_ascii_lowercase();
    let with_base = |digits, base| u32::from_str_radix(digits, base).ok().map(f64::from);
    if text.is_empty() {
        Some(0.0)
    } else if let Some(digits) = text.strip_prefix("0x") {
        with_base(digits, 16)
    } else if let Some(digits) = text.strip_prefix("0o") {
        with_base(digits, 8)
    } else {
        text.parse().ok()
    }
}

/// GitHub doesn't tell upper and lower case apart.
fn is_same_text(one: &str, two: &str) -> Result<bool, Unsure> {
    if one != two && !(one.is_ascii() && two.is_ascii()) {
        return Err(Unsure);
    }
    Ok(one.eq_ignore_ascii_case(two))
}

impl Value {
    fn is_true(&self) -> Result<bool, Unsure> {
        match self {
            Self::Truth(truth) => Ok(*truth),
            Self::Text(text) => Ok(!text.is_empty()),
            // Not true either way: an empty text, or no value at all.
            Self::FromFile(text) if text.is_empty() => Ok(false),
            Self::FromFile(text) if is_ambiguous(text) => Err(Unsure),
            Self::FromFile(_) => Ok(true),
            Self::Labels(_) | Self::Answer => Ok(true),
        }
    }

    fn equals(&self, other: &Self) -> Result<bool, Unsure> {
        match (self, other) {
            (Self::Truth(one), Self::Truth(two)) => Ok(one == two),
            (Self::Text(one), Self::Text(two)) => is_same_text(one, two),
            (Self::FromFile(file), Self::Text(text)) | (Self::Text(text), Self::FromFile(file)) => {
                let is_same = is_same_text(file, text)?;
                if !is_ambiguous(file) {
                    return Ok(is_same);
                }
                match (number(file), number(text)) {
                    (Some(_), Some(_)) if is_same => Ok(true),
                    (Some(one), Some(two)) if one != two => Ok(false),
                    (Some(_), None) if text.starts_with(|c: char| c.is_ascii_alphabetic()) => {
                        Ok(false)
                    }
                    _ => Err(Unsure),
                }
            }
            _ => Err(Unsure),
        }
    }

    fn text(self) -> Result<String, Unsure> {
        match self {
            Self::Text(text) if text.is_ascii() => Ok(text.to_ascii_lowercase()),
            Self::FromFile(text)
                if text.is_ascii() && (text.is_empty() || !is_ambiguous(&text)) =>
            {
                Ok(text.to_ascii_lowercase())
            }
            _ => Err(Unsure),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result(expression: &str) -> Result<Value, Unsure> {
        evaluate(expression, &|path| match path {
            "matrix.os" => Ok(Value::FromFile("ubuntu-latest".into())),
            "matrix.v" => Ok(Value::FromFile("22.10".into())),
            "matrix.on" => Ok(Value::FromFile("false".into())),
            "matrix.none" => Ok(Value::FromFile(String::new())),
            "needs.pick.outputs.runner" => Ok(Value::Answer),
            _ => Err(Unsure),
        })
    }

    #[test]
    fn chooses_a_value_the_way_github_does() {
        let mac = || Ok(Value::Text("mac".into()));
        for (expression, expected) in [
            (
                "matrix.os == 'Ubuntu-Latest' && needs.pick.outputs.runner || 'mac'",
                Ok(Value::Answer),
            ),
            (
                "matrix['os'] != 'ubuntu-latest' && needs.pick.outputs.runner || 'mac'",
                mac(),
            ),
            (
                "!(matrix.os == 'x') && needs['pick'].outputs['runner'] || 'mac'",
                Ok(Value::Answer),
            ),
            ("startsWith(matrix.os, 'ubuntu-') && 'mac'", mac()),
            ("contains( matrix.os , 'win' ) && 'x' || 'mac'", mac()),
            (
                "endsWith(matrix.os, 'latest') == false && 'x' || 'mac'",
                mac(),
            ),
            // `&&` comes before `||`.
            ("'mac' || 'x' && 'y'", mac()),
            ("true || false && false", Ok(Value::Truth(true))),
            ("matrix.none || 'mac'", mac()),
            ("'it''s'", Ok(Value::Text("it's".into()))),
            ("matrix.v == '22.10'", Ok(Value::Truth(true))),
            ("matrix.v == '24.04'", Ok(Value::Truth(false))),
        ] {
            assert_eq!(result(expression), expected, "{expression}");
        }
    }

    #[test]
    fn says_when_it_is_not_sure() {
        for expression in [
            // Depends on whether the file means a text.
            "matrix.on && 'x' || 'y'",
            "matrix.on == 'false'",
            "matrix.v == '22.1'",
            // Only known when the workflow runs.
            "github.actor == 'me'",
            "needs.pick.outputs.runner == 'ubuntu-latest'",
            // Not known here.
            "fromJSON('[1]')",
            "matrix.os < 'x'",
            "matrix.v == 22.10",
            "matrix[matrix.os]",
            "matrix.*",
            "'open",
            "('x'",
            "'x' 'y'",
            "",
        ] {
            assert_eq!(result(expression), Err(Unsure), "{expression}");
        }
        assert_eq!(result(&"!".repeat(100_000)), Err(Unsure));
    }
}
