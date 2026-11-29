//! Shell command parse matching native `ShellCommandParsingResult`.
//!
//! Ground truth is composer `3d692101-3e9d-4ba5-a69d-7d42457788be` bubbles,
//! not a client that builds its own args. Foreground `020695f3` (`node
//! harness/next.cjs`) has `simple_commands: ["node"]` and one executable
//! whose arg type is `word`. Semicolon bubble `00d49534` splits into `npm`
//! and `node`. `02c31302` (`2>&1 | Out-String`) sets `has_output_redirect`,
//! `has_redirects`, and `all_redirects_are_dev_null`. File redirect
//! `126df879` sets `all_redirects_are_dev_null` false. An unclosed quote is
//! `parsing_failed`; a successful parse leaves that bool unset (proto3
//! false).

use crate::cursor::protocol::proto::agent::v1 as pb;

pub(super) struct ShellParse {
    pub simple_commands: Vec<String>,
    pub parsing_result: pb::ShellCommandParsingResult,
    pub has_input_redirect: bool,
    pub has_output_redirect: bool,
}

pub(super) fn parse_shell(command: &str) -> ShellParse {
    let has_command_substitution = has_command_substitution(command);
    let (segments, mut parsing_failed) = split_segments(command);
    let mut simple_commands = Vec::new();
    let mut executable_commands = Vec::new();
    let mut redirects = Vec::new();
    let mut has_input_redirect = false;
    let mut has_output_redirect = false;

    for segment in segments {
        let tokens = match tokenize(&segment) {
            Ok(tokens) => tokens,
            Err(()) => {
                parsing_failed = true;
                let name = segment.split_whitespace().next().unwrap_or("");
                if !name.is_empty() {
                    simple_commands.push(name.to_string());
                    executable_commands.push(executable(name, Vec::new(), &segment));
                }
                continue;
            }
        };
        let mut words = Vec::new();
        let mut index = 0;
        while index < tokens.len() {
            let token = &tokens[index];
            if let Some(found) = classify_redirect(token) {
                let (operator, fd, target) = if found.needs_target {
                    index += 1;
                    let target = tokens.get(index).cloned();
                    if target.is_none() {
                        parsing_failed = true;
                    }
                    (found.operator, found.fd, target)
                } else {
                    (found.operator, found.fd, found.target)
                };
                if operator == "<" {
                    has_input_redirect = true;
                } else {
                    has_output_redirect = true;
                }
                let target_text = target.unwrap_or_default();
                redirects.push(pb::shell_command_parsing_result::Redirect {
                    operator,
                    destination_fds: vec![fd],
                    target_node_type: arg_kind(&target_text).into(),
                    target_text: Some(target_text),
                });
            } else {
                words.push(token.clone());
            }
            index += 1;
        }
        let Some(name) = words.first() else {
            continue;
        };
        simple_commands.push(name.clone());
        let args = words
            .iter()
            .skip(1)
            .map(|value| pb::shell_command_parsing_result::ExecutableCommandArg {
                r#type: arg_kind(value).into(),
                value: value.clone(),
            })
            .collect();
        let full_text = words.join(" ");
        executable_commands.push(executable(name, args, &full_text));
    }

    let all_null = if redirects.is_empty() {
        None
    } else {
        Some(redirects.iter().all(|redirect| {
            redirect.operator == ">&" || is_null_target(redirect.target_text.as_deref().unwrap_or(""))
        }))
    };
    ShellParse {
        simple_commands,
        has_input_redirect,
        has_output_redirect,
        parsing_result: pb::ShellCommandParsingResult {
            parsing_failed,
            executable_commands,
            has_redirects: !redirects.is_empty(),
            has_command_substitution,
            all_redirects_are_dev_null: all_null,
            redirects,
        },
    }
}

fn executable(
    name: &str,
    args: Vec<pb::shell_command_parsing_result::ExecutableCommandArg>,
    full_text: &str,
) -> pb::shell_command_parsing_result::ExecutableCommand {
    pb::shell_command_parsing_result::ExecutableCommand {
        name: name.into(),
        args,
        full_text: full_text.into(),
    }
}

fn arg_kind(value: &str) -> &'static str {
    if value.contains('$') {
        "concatenation"
    } else if !value.is_empty() && value.chars().all(|character| character.is_ascii_digit()) {
        "number"
    } else {
        "word"
    }
}

fn is_null_target(target: &str) -> bool {
    let target = target.trim_matches(|character| character == '"' || character == '\'');
    target.eq_ignore_ascii_case("/dev/null")
        || target.eq_ignore_ascii_case("nul")
        || target.eq_ignore_ascii_case("\\\\.\\nul")
}

struct FoundRedirect {
    operator: String,
    fd: u32,
    target: Option<String>,
    needs_target: bool,
}

fn classify_redirect(token: &str) -> Option<FoundRedirect> {
    if let Some((fd, target)) = fd_duplicate(token) {
        return Some(FoundRedirect {
            operator: ">&".into(),
            fd,
            target: Some(target),
            needs_target: false,
        });
    }
    for operator in [">>", ">", "<"] {
        if let Some((fd, rest)) = strip_operator(token, operator) {
            if operator == ">" && rest.starts_with('&') {
                continue;
            }
            let needs_target = rest.is_empty();
            return Some(FoundRedirect {
                operator: operator.into(),
                fd,
                target: if needs_target { None } else { Some(rest) },
                needs_target,
            });
        }
    }
    None
}

fn fd_duplicate(token: &str) -> Option<(u32, String)> {
    let (fd, rest) = leading_fd(token).unwrap_or((1, token));
    let rest = rest.strip_prefix(">&")?;
    if rest.is_empty() || !rest.chars().all(|character| character.is_ascii_digit()) {
        return None;
    }
    Some((fd, rest.to_string()))
}

fn strip_operator<'a>(token: &'a str, operator: &str) -> Option<(u32, String)> {
    if let Some((fd, rest)) = leading_fd(token) {
        let rest = rest.strip_prefix(operator)?;
        return Some((fd, rest.to_string()));
    }
    let rest = token.strip_prefix(operator)?;
    let fd = if operator == "<" { 0 } else { 1 };
    Some((fd, rest.to_string()))
}

fn leading_fd(token: &str) -> Option<(u32, &str)> {
    let digits = token
        .chars()
        .take_while(|character| character.is_ascii_digit())
        .count();
    if digits == 0 || digits == token.len() {
        return None;
    }
    let (fd, rest) = token.split_at(digits);
    Some((fd.parse().ok()?, rest))
}

fn split_segments(input: &str) -> (Vec<String>, bool) {
    let mut segments = Vec::new();
    let mut current = String::new();
    let mut chars = input.chars().peekable();
    let mut quote: Option<char> = None;
    while let Some(character) = chars.next() {
        if let Some(open) = quote {
            current.push(character);
            if open == '"' && character == '\\' {
                if let Some(escaped) = chars.next() {
                    current.push(escaped);
                }
                continue;
            }
            if character == open {
                quote = None;
            }
            continue;
        }
        if character == '\'' || character == '"' {
            quote = Some(character);
            current.push(character);
            continue;
        }
        let split = if character == ';' {
            true
        } else if character == '&' && chars.peek() == Some(&'&') {
            chars.next();
            true
        } else if character == '|' && chars.peek() == Some(&'|') {
            chars.next();
            true
        } else {
            character == '|'
        };
        if split {
            push_segment(&mut segments, &mut current);
            continue;
        }
        current.push(character);
    }
    push_segment(&mut segments, &mut current);
    (segments, quote.is_some())
}

fn push_segment(segments: &mut Vec<String>, current: &mut String) {
    let segment = current.trim();
    if !segment.is_empty() {
        segments.push(segment.to_string());
    }
    current.clear();
}

fn tokenize(segment: &str) -> Result<Vec<String>, ()> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut chars = segment.chars().peekable();
    let mut quote: Option<char> = None;
    while let Some(character) = chars.next() {
        if let Some(open) = quote {
            if open == '"' && character == '\\' {
                let Some(escaped) = chars.next() else {
                    return Err(());
                };
                current.push(escaped);
                continue;
            }
            if character == open {
                quote = None;
                continue;
            }
            current.push(character);
            continue;
        }
        if character == '\'' || character == '"' {
            quote = Some(character);
            continue;
        }
        if character.is_whitespace() {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
            continue;
        }
        current.push(character);
    }
    if quote.is_some() {
        return Err(());
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    Ok(tokens)
}

fn has_command_substitution(command: &str) -> bool {
    let mut chars = command.chars().peekable();
    let mut quote: Option<char> = None;
    while let Some(character) = chars.next() {
        if let Some(open) = quote {
            if open == '\'' {
                if character == '\'' {
                    quote = None;
                }
                continue;
            }
            if character == '\\' {
                chars.next();
                continue;
            }
            if character == '"' {
                quote = None;
                continue;
            }
            if character == '`' || (character == '$' && chars.peek() == Some(&'(')) {
                return true;
            }
            continue;
        }
        if character == '\'' || character == '"' {
            quote = Some(character);
            continue;
        }
        if character == '`' || (character == '$' && chars.peek() == Some(&'(')) {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_script_is_one_executable_named_node() {
        let parsed = parse_shell("node harness/next.cjs");
        assert_eq!(parsed.simple_commands, vec!["node".to_string()]);
        assert!(!parsed.parsing_result.parsing_failed);
        assert!(!parsed.parsing_result.has_redirects);
        assert!(!parsed.has_output_redirect);
        let command = &parsed.parsing_result.executable_commands[0];
        assert_eq!(command.name, "node");
        assert_eq!(command.full_text, "node harness/next.cjs");
        assert_eq!(command.args[0].r#type, "word");
        assert_eq!(command.args[0].value, "harness/next.cjs");
    }

    #[test]
    fn semicolon_splits_into_executable_names() {
        let parsed = parse_shell("npm run harness -- usage buzzoid --selftest; node lab/tmp/probe-real.cjs");
        assert_eq!(parsed.simple_commands, vec!["npm".to_string(), "node".to_string()]);
        assert_eq!(parsed.parsing_result.executable_commands.len(), 2);
        assert_eq!(
            parsed.parsing_result.executable_commands[0].full_text,
            "npm run harness -- usage buzzoid --selftest"
        );
        assert_eq!(
            parsed.parsing_result.executable_commands[1].full_text,
            "node lab/tmp/probe-real.cjs"
        );
    }

    #[test]
    fn stderr_to_stdout_and_a_pipe_are_redirects() {
        let parsed = parse_shell("node harness/next.cjs 2>&1 | Out-String -Width 200");
        assert_eq!(
            parsed.simple_commands,
            vec!["node".to_string(), "Out-String".to_string()]
        );
        assert!(parsed.has_output_redirect);
        assert!(parsed.parsing_result.has_redirects);
        assert_eq!(parsed.parsing_result.all_redirects_are_dev_null, Some(true));
        let out = &parsed.parsing_result.executable_commands[1];
        assert_eq!(out.args[0].value, "-Width");
        assert_eq!(out.args[1].r#type, "number");
        assert_eq!(out.args[1].value, "200");
        assert_eq!(parsed.parsing_result.redirects[0].operator, ">&");
        assert_eq!(parsed.parsing_result.redirects[0].destination_fds, vec![2]);
        assert_eq!(
            parsed.parsing_result.redirects[0].target_text.as_deref(),
            Some("1")
        );
    }

    #[test]
    fn a_file_redirect_is_not_a_null_redirect() {
        let parsed = parse_shell("node harness/next.cjs > lab/tmp/next-out.txt");
        assert_eq!(parsed.simple_commands, vec!["node".to_string()]);
        assert!(parsed.has_output_redirect);
        assert_eq!(parsed.parsing_result.all_redirects_are_dev_null, Some(false));
        assert_eq!(parsed.parsing_result.redirects[0].operator, ">");
        assert_eq!(
            parsed.parsing_result.redirects[0].target_text.as_deref(),
            Some("lab/tmp/next-out.txt")
        );
        assert_eq!(
            parsed.parsing_result.executable_commands[0].full_text,
            "node harness/next.cjs"
        );
    }

    #[test]
    fn command_substitution_and_an_unclosed_quote_are_flagged() {
        let parsed = parse_shell("echo $(date)");
        assert!(parsed.parsing_result.has_command_substitution);
        let broken = parse_shell("echo \"unterminated");
        assert!(broken.parsing_result.parsing_failed);
    }
}
