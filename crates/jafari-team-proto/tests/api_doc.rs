//! Every route path of the contract is documented in `docs/teams/API.md`.
//!
//! The route constants (`pub const NAME: &str = "/…"`) are read from this
//! crate's own sources, so a new route fails this test until API.md names it.
//! Methods, roles and bodies are not checked here: API.md is reviewed against
//! the router by hand (its first lines say how).

use std::fs;
use std::path::Path;

/// `(constant, path)` of every `pub const …: &str = "/…"` in `src/`.
fn route_constants() -> Vec<(String, String)> {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files: Vec<_> = fs::read_dir(&src)
        .expect("src/")
        .map(|e| e.expect("dir entry").path())
        .filter(|p| p.extension().is_some_and(|x| x == "rs"))
        .collect();
    files.sort();
    let mut out = Vec::new();
    for file in files {
        let text = fs::read_to_string(&file).expect("source file");
        let mut rest = text.as_str();
        while let Some(at) = rest.find("pub const ") {
            rest = &rest[at + "pub const ".len()..];
            let Some(colon) = rest.find(':') else { break };
            let name = rest[..colon].trim().to_owned();
            let decl = &rest[colon..];
            // Only string constants; the value may wrap onto the next line.
            let Some(eq) = decl.find('=') else { break };
            if !decl[..eq].contains("&str") {
                continue;
            }
            let value = decl[eq + 1..].trim_start();
            let Some(value) = value.strip_prefix('"') else {
                continue;
            };
            let Some(end) = value.find('"') else { break };
            let path = &value[..end];
            if path.starts_with('/') {
                out.push((name, path.to_owned()));
            }
        }
    }
    out
}

/// The path appears in API.md at the start of a code span (`` `/api/…` ``),
/// after a method in one (`` `GET /api/…` ``) or right after a placeholder
/// (`` `<public URL>/scim/v2` ``), and ends there or goes on with a query
/// (`?…`), an optional segment (`[…]`) or a code-span end.
fn documented(doc: &str, path: &str) -> bool {
    const OPENERS: [&str; 7] = ["`", ">", "`GET ", "`POST ", "`PUT ", "`PATCH ", "`DELETE "];
    doc.match_indices(path).any(|(at, _)| {
        let head = &doc[..at];
        let after = doc[at + path.len()..].chars().next();
        OPENERS.iter().any(|o| head.ends_with(o)) && matches!(after, Some('`' | '?' | '['))
    })
}

#[test]
fn every_route_is_in_api_md() {
    let doc_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/teams/API.md");
    let doc = fs::read_to_string(&doc_path).expect("docs/teams/API.md");
    let routes = route_constants();
    // The contract has about a hundred routes; a parsing slip that finds
    // none would otherwise pass silently.
    assert!(
        routes.len() > 80,
        "found only {} route constants",
        routes.len()
    );
    let missing: Vec<String> = routes
        .iter()
        .filter(|(_, path)| !documented(&doc, path))
        .map(|(name, path)| format!("{name} = {path}"))
        .collect();
    assert!(
        missing.is_empty(),
        "routes missing from docs/teams/API.md:\n{}",
        missing.join("\n")
    );
}
