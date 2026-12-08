//! Tests of the automation (ADR-0032): validation, parameter binding,
//! building on a recorded server, reading recorded outputs, the runner
//! against a fake engine, the store, and the start rules on a real `Core`.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jafari_storage::Environment;
use tokio::sync::{Notify, watch};

use super::catalog::{self, Exec, PlanCtx};
use super::runner::{self, Backend, ExecTarget, Shared, TargetSudo};
use super::*;
use crate::remote::capabilities::{self, ServerCapabilities};
use crate::remote::docker::parse::DockerComposeProject;
use crate::remote::registry::{CommandDef, Danger};
use crate::remote::shell::Script;
use crate::remote::{CommandOutput, Sudo};

// ---- recorded inputs ---------------------------------------------------------------

/// Capability probe of an Ubuntu 24.04 server with systemd, Docker, git,
/// passwordless sudo (the same recording as `capabilities::tests::UBUNTU`).
const UBUNTU: &str = "@uname\nLinux\n6.8.0-45-generic\nx86_64\n@host\nweb-01\n@osrelease\n\
PRETTY_NAME=\"Ubuntu 24.04.1 LTS\"\nNAME=\"Ubuntu\"\nVERSION_ID=\"24.04\"\nID=ubuntu\nID_LIKE=debian\n\
@id\ndeploy\n1000\ndeploy sudo docker\n@shell\n/bin/bash\n@init\nsystemd\nsystemd-runtime\n\
@tools\nbash\nsudo\nsystemctl\njournalctl\ndocker\ngit\nopenssl\napt-get\nss\nip\n\
@sudo\nnopasswd\n@docker\n27.3.1\n@kubectl\n@git\ngit version 2.43.0\n@openssl\nOpenSSL 3.0.13 30 Jan 2024 (Library: OpenSSL 3.0.13 30 Jan 2024)\n@cpu\n8\n@end\n";

/// Alpine 3.20 in a container: no systemd, no Docker, no sudo.
const ALPINE: &str = "@uname\nLinux\n6.18.58.1-microsoft-standard-WSL2\nx86_64\n@host\njafari-terminal-target\n\
@osrelease\nNAME=\"Alpine Linux\"\nID=alpine\nVERSION_ID=3.20.3\nPRETTY_NAME=\"Alpine Linux v3.20\"\n\
@id\ntester\n1000\ntester\n@shell\n/bin/bash\n@init\nsh\n@tools\nbash\ndu\ndf\nps\ntop\nip\nping\napk\ntar\ngzip\n\
@sudo\nnone\n@docker\n@kubectl\n@git\n@openssl\n@cpu\n4\n@end\n";

/// `docker ps` + inspect, Docker 27.3 (recorded, see `docker::parse` tests).
const PS_27: &str = r#"@ps
{"Command":"\"/docker-entrypoint.…\"","CreatedAt":"2026-12-01 10:00:00 +0000 UTC","ID":"3f2a9c1d0e4b5a6978aa","Image":"nginx:1.27","Labels":"com.docker.compose.project=shop,com.docker.compose.service=web,maintainer=NGINX Docker Maintainers <docker-maint@nginx.com>","LocalVolumes":"0","Mounts":"","Names":"shop-web-1","Networks":"shop_default","Ports":"0.0.0.0:8080->80/tcp, [::]:8080->80/tcp","RunningFor":"2 hours ago","Size":"0B","State":"running","Status":"Up 2 hours (healthy)"}
{"Command":"\"docker-entrypoint.s…\"","CreatedAt":"2026-12-01 09:00:00 +0000 UTC","ID":"aa11bb22","Image":"redis:7","Labels":"","Mounts":"","Names":"cache","Networks":"bridge","Ports":"","State":"exited","Status":"Exited (0) 5 minutes ago"}
@inspect
3f2a9c1d0e4b5a6978aa|unless-stopped|healthy|2026-12-07T08:00:00.123456789Z|sha256:9f8e|
aa11bb22|no||2026-12-07T07:00:00Z|sha256:7a6b|
@end
"#;

/// Port check through bash `/dev/tcp` (recorded, see `net::diag` tests).
const PORTS: &str = "@tool\nbash\n@out\n80 1 bash: connect: Connection refused\n22 0 \n5432 124 \n81 1 bash: connect: No route to host\n@end\n";

const SVC_DETAIL: &str = include_str!("../system/fixtures/svc_detail_docker_ubuntu2404.txt");
const APT_PLAN: &str = include_str!("../sysadmin/testdata/debian12/pkg_plan_install.txt");

fn ubuntu() -> ServerCapabilities {
    capabilities::parse(UBUNTU, true, 1, 1)
}

fn alpine() -> ServerCapabilities {
    capabilities::parse(ALPINE, true, 1, 1)
}

fn out(code: u32, stdout: &str, stderr: &str) -> CommandOutput {
    CommandOutput {
        stdout: stdout.into(),
        stderr: stderr.into(),
        exit_code: Some(code),
        truncated: false,
        duration_ms: 3,
    }
}

// ---- builders ----------------------------------------------------------------------

fn text(v: &str) -> Binding {
    Binding::Value {
        value: Value::Text(v.into()),
    }
}

fn list(v: &[&str]) -> Binding {
    Binding::Value {
        value: Value::List(v.iter().map(|s| (*s).to_owned()).collect()),
    }
}

fn num(v: i64) -> Binding {
    Binding::Value {
        value: Value::Number(v),
    }
}

fn param(name: &str) -> Binding {
    Binding::Param { name: name.into() }
}

fn step(id: &str, command: &str, fields: &[(&str, Binding)]) -> RunbookStep {
    RunbookStep {
        id: id.into(),
        command: command.into(),
        fields: fields
            .iter()
            .map(|(k, v)| ((*k).to_owned(), v.clone()))
            .collect(),
        sudo: false,
        when: StepWhen::Always,
        expect: None,
        continue_on_failure: false,
        note: String::new(),
    }
}

fn input(steps: Vec<RunbookStep>) -> RunbookInput {
    RunbookInput {
        name: "Deploy".into(),
        description: String::new(),
        params: vec![],
        steps,
        parallel: 1,
    }
}

fn runbook(i: RunbookInput) -> Runbook {
    let i = validate(i).unwrap();
    Runbook {
        id: "rb".into(),
        name: i.name,
        description: i.description,
        params: i.params,
        steps: i.steps,
        parallel: i.parallel,
        created_at: 1,
        updated_at: 1,
    }
}

fn check(fact: &str, op: CompareOp, value: Value) -> FactCheck {
    FactCheck {
        fact: fact.into(),
        op,
        value,
    }
}

// ---- validation --------------------------------------------------------------------

#[test]
fn a_valid_runbook_is_normalized() {
    let mut i = input(vec![
        step("a", "services.restart", &[("unit", param("unit"))]),
        step("b", catalog::WAIT, &[("seconds", num(3))]),
        step("c", "services.detail", &[("unit", param("unit"))]),
    ]);
    i.name = "  Restart web  ".into();
    i.params = vec![RunbookParam {
        name: "unit".into(),
        label: " Unit ".into(),
        kind: ParamKind::Text,
        default: Some(Value::Text("nginx.service".into())),
    }];
    i.steps[2].expect = Some(check(
        "activeState",
        CompareOp::Eq,
        Value::Text("active".into()),
    ));
    let v = validate(i).unwrap();
    assert_eq!(v.name, "Restart web");
    assert_eq!(v.params[0].label, "Unit");
}

#[test]
fn validation_refuses_what_cannot_run() {
    let refuse = |i: RunbookInput, needle: &str| {
        let e = validate(i).unwrap_err().to_string();
        assert!(e.contains(needle), "{e} should mention {needle}");
    };
    // Not in the catalog: free shell, a registry read with no step form, typos.
    refuse(input(vec![step("a", "rm -rf /", &[])]), "unknown command");
    refuse(
        input(vec![step("a", "processes.kill", &[])]),
        "unknown command",
    );
    refuse(input(vec![]), "needs a step");
    // Fields: unknown, missing, wrong type, out of range, bad choice.
    refuse(
        input(vec![step("a", "services.restart", &[("cmd", text("x"))])]),
        "no field",
    );
    refuse(input(vec![step("a", "services.restart", &[])]), "required");
    refuse(
        input(vec![step("a", "services.restart", &[("unit", num(1))])]),
        "expected text",
    );
    refuse(
        input(vec![step("a", catalog::WAIT, &[("seconds", num(601))])]),
        "1–600",
    );
    refuse(
        input(vec![step("a", "pkg.plan", &[("kind", text("purge"))])]),
        "one of",
    );
    refuse(
        input(vec![step(
            "a",
            "services.restart",
            &[("unit", text("a\nb"))],
        )]),
        "control",
    );
    // Step ids unique.
    refuse(
        input(vec![
            step("a", "pkg.refresh", &[]),
            step("a", "pkg.refresh", &[]),
        ]),
        "unique step id",
    );
    // Conditions: none on the first step, facts must exist.
    let mut first = input(vec![step("a", "pkg.refresh", &[])]);
    first.steps[0].when = StepWhen::PrevOk;
    refuse(first, "first step");
    let mut bad_fact = input(vec![
        step("a", "pkg.refresh", &[]),
        step("b", "pkg.refresh", &[]),
    ]);
    bad_fact.steps[1].when = StepWhen::Fact {
        check: check("changes", CompareOp::Gt, Value::Number(0)),
    };
    refuse(bad_fact, "no fact «changes»");
    let mut bad_expect = input(vec![step("a", "pkg.refresh", &[])]);
    bad_expect.steps[0].expect = Some(check("running", CompareOp::Eq, Value::Bool(true)));
    refuse(bad_expect, "no fact «running»");
    // A local pause has no sudo.
    let mut wait_sudo = input(vec![step("a", catalog::WAIT, &[])]);
    wait_sudo.steps[0].sudo = true;
    refuse(wait_sudo, "local step");
    // Parallelism bounded.
    let mut par = input(vec![step("a", "pkg.refresh", &[])]);
    par.parallel = 9;
    refuse(par, "1–4");
    // Names.
    let mut noname = input(vec![step("a", "pkg.refresh", &[])]);
    noname.name = "   ".into();
    refuse(noname, "required");
}

#[test]
fn parameters_are_typed_named_and_used() {
    let p = |name: &str, kind: ParamKind| RunbookParam {
        name: name.into(),
        label: String::new(),
        kind,
        default: None,
    };
    let mut i = input(vec![step(
        "a",
        "services.restart",
        &[("unit", param("unit"))],
    )]);
    i.params = vec![p("unit", ParamKind::List)];
    assert!(
        validate(i.clone())
            .unwrap_err()
            .to_string()
            .contains("needs text")
    );
    i.params = vec![p("1unit", ParamKind::Text)];
    assert!(validate(i.clone()).is_err());
    i.params = vec![p("unit", ParamKind::Text), p("unit", ParamKind::Text)];
    assert!(
        validate(i.clone())
            .unwrap_err()
            .to_string()
            .contains("twice")
    );
    i.params = vec![p("unit", ParamKind::Text), p("spare", ParamKind::Text)];
    assert!(
        validate(i.clone())
            .unwrap_err()
            .to_string()
            .contains("not used")
    );
    i.params = vec![];
    assert!(
        validate(i.clone())
            .unwrap_err()
            .to_string()
            .contains("no parameter")
    );
    i.params = vec![RunbookParam {
        default: Some(Value::Number(1)),
        ..p("unit", ParamKind::Text)
    }];
    assert!(validate(i).unwrap_err().to_string().contains("default"));
}

#[test]
fn every_catalog_step_is_a_registry_command() {
    for s in catalog::all() {
        if s.local {
            assert_eq!(s.command, catalog::WAIT);
            continue;
        }
        let def = crate::remote::registry::find(s.command)
            .unwrap_or_else(|| panic!("{} is not in the registry", s.command));
        assert_eq!(def.kind, s.kind, "{}", s.command);
    }
    let dto = catalog::describe();
    assert_eq!(dto.len(), catalog::all().len());
    // Every step reports the common facts last.
    assert!(dto.iter().all(|c| c.facts.iter().any(|f| f.name == "ok")));
}

// ---- binding -----------------------------------------------------------------------

fn parameterized() -> Runbook {
    let mut i = input(vec![
        step("a", "pkg.plan", &[("packages", param("pkgs"))]),
        step("b", "pkg.upgrade", &[("packages", param("pkgs"))]),
        step("c", "services.restart", &[("unit", param("unit"))]),
    ]);
    i.params = vec![
        RunbookParam {
            name: "pkgs".into(),
            label: String::new(),
            kind: ParamKind::List,
            default: Some(Value::List(vec![])),
        },
        RunbookParam {
            name: "unit".into(),
            label: String::new(),
            kind: ParamKind::Text,
            default: None,
        },
    ];
    runbook(i)
}

#[test]
fn binding_fills_defaults_and_checks_types() {
    let rb = parameterized();
    // `unit` has no default: asked for.
    let e = bind(&rb, &BTreeMap::new()).unwrap_err().to_string();
    assert!(e.contains("«unit» needs a value"), "{e}");
    let args = BTreeMap::from([("unit".to_owned(), Value::Text("nginx.service".into()))]);
    let b = bind(&rb, &args).unwrap();
    assert_eq!(b[0].list("packages"), &[] as &[String]);
    // Field default where the runbook set nothing.
    assert_eq!(b[0].text("kind"), Some("upgrade"));
    assert_eq!(b[2].text("unit"), Some("nginx.service"));
    // Wrong type and unknown names refused.
    let wrong = BTreeMap::from([("unit".to_owned(), Value::Number(3))]);
    assert!(bind(&rb, &wrong).is_err());
    let unknown = BTreeMap::from([
        ("unit".to_owned(), Value::Text("x.service".into())),
        ("cmd".to_owned(), Value::Text("id".into())),
    ]);
    assert!(
        bind(&rb, &unknown)
            .unwrap_err()
            .to_string()
            .contains("unknown parameter")
    );
    // A parameter value lands in the field's own checks too.
    let long = BTreeMap::from([("unit".to_owned(), Value::Text("x".repeat(2000)))]);
    assert!(bind(&rb, &long).is_err());
}

// ---- building on a recorded server ----------------------------------------------------

fn bound(steps: Vec<RunbookStep>) -> Vec<BoundStep> {
    bind(&runbook(input(steps)), &BTreeMap::new()).unwrap()
}

fn built(command: &str, fields: &[(&str, Binding)], caps: &ServerCapabilities) -> catalog::Planned {
    let b = bound(vec![step("a", command, fields)]);
    catalog::build(
        &b[0],
        &PlanCtx {
            caps,
            compose: None,
        },
    )
    .unwrap()
}

/// A script body without the quoter's single quotes: whether a word gets
/// quoted is the shell quoter's business, the words and order are ours.
fn plain(body: &str) -> String {
    body.replace('\'', "")
}

fn preview(p: &catalog::Planned) -> (String, String) {
    match &p.exec {
        Exec::Remote { def, script } => (def.id.to_owned(), script.body()),
        Exec::Wait(d) => ("wait".into(), d.as_secs().to_string()),
    }
}

#[test]
fn steps_are_built_by_the_modules_builders() {
    let caps = ubuntu();
    let (id, body) = preview(&built(
        "services.restart",
        &[("unit", text("nginx.service"))],
        &caps,
    ));
    assert_eq!(id, "services.restart");
    // Safe words go unquoted (the shell quoter only quotes what needs it).
    assert!(
        body.contains("systemctl --no-ask-password restart nginx.service"),
        "{body}"
    );
    // Stopping the way into the server resolves to the destructive entry.
    let p = built("services.stop", &[("unit", text("ssh.service"))], &caps);
    assert_eq!(p.def().unwrap().id, "services.stop_access");
    assert_eq!(p.def().unwrap().danger, Danger::Destructive);
    // Docker, packages, git, timers, network: each module's own script.
    let (id, body) = preview(&built(
        "docker.restart",
        &[("containers", list(&["web", "cache"]))],
        &caps,
    ));
    assert_eq!(id, "docker.restart");
    assert!(body.contains("docker restart web cache"), "{body}");
    let (_, body) = preview(&built(
        "pkg.install",
        &[("packages", list(&["nginx"]))],
        &caps,
    ));
    assert!(plain(&body).contains("apt-get -y install nginx"), "{body}");
    let (id, _) = preview(&built("git.pull", &[("repo", text("/srv/app"))], &caps));
    assert_eq!(id, "git.pull");
    let (_, body) = preview(&built(
        "sched.timer_run",
        &[("unit", text("backup.service"))],
        &caps,
    ));
    assert!(plain(&body).contains("backup.service"), "{body}");
    let (id, body) = preview(&built(
        "net.port_check",
        &[("ports", text("80, 443"))],
        &caps,
    ));
    assert_eq!(id, "net.port_check");
    assert!(plain(&body).contains("127.0.0.1 80 443"), "{body}");
    let (id, body) = preview(&built(
        "logs.journal",
        &[("unit", text("nginx.service"))],
        &caps,
    ));
    assert_eq!(id, "logs.journal");
    assert!(
        plain(&body).contains("-u nginx.service -p 3 --since -15min"),
        "{body}"
    );
    assert_eq!(
        preview(&built(catalog::WAIT, &[("seconds", num(7))], &caps)),
        ("wait".into(), "7".into())
    );
}

#[test]
fn hostile_values_are_refused_or_quoted() {
    let caps = ubuntu();
    let b = bound(vec![step(
        "a",
        "services.restart",
        &[("unit", text("nginx; rm -rf /"))],
    )]);
    let ctx = PlanCtx {
        caps: &caps,
        compose: None,
    };
    assert!(catalog::build(&b[0], &ctx).is_err());
    let b = bound(vec![step("a", "git.pull", &[("repo", text("srv/app"))])]);
    assert!(catalog::build(&b[0], &ctx).is_err(), "relative path");
    let b = bound(vec![step(
        "a",
        "docker.stop",
        &[("containers", list(&["--all"]))],
    )]);
    assert!(
        catalog::build(&b[0], &ctx).is_err(),
        "an option is not a name"
    );
    let b = bound(vec![step(
        "a",
        "pkg.install",
        &[("packages", list(&["$(reboot)"]))],
    )]);
    assert!(catalog::build(&b[0], &ctx).is_err());
}

#[test]
fn a_server_without_the_tool_says_so_per_step() {
    let caps = alpine();
    let ctx = PlanCtx {
        caps: &caps,
        compose: None,
    };
    let code = |command: &str, fields: &[(&str, Binding)]| {
        let b = bound(vec![step("a", command, fields)]);
        catalog::build(&b[0], &ctx).unwrap_err().code()
    };
    assert_eq!(
        code("docker.restart", &[("containers", list(&["x"]))]),
        "automation.no_docker"
    );
    assert_eq!(
        code("services.restart", &[("unit", text("x"))]),
        "services.no_manager"
    );
    assert_eq!(
        code("git.pull", &[("repo", text("/srv"))]),
        "automation.missing_tool"
    );
    // apk is there: a plan builds.
    let b = bound(vec![step("a", "pkg.plan", &[])]);
    assert!(catalog::build(&b[0], &ctx).is_ok());
}

#[test]
fn compose_steps_use_the_servers_own_project_files() {
    let caps = ubuntu();
    let projects = vec![DockerComposeProject {
        name: "shop".into(),
        status: "running(2)".into(),
        config_files: vec!["/srv/shop/compose.yaml".into()],
    }];
    let b = bound(vec![step(
        "a",
        "docker.compose_pull",
        &[("project", text("shop"))],
    )]);
    let ctx = PlanCtx {
        caps: &caps,
        compose: Some(&projects),
    };
    let (id, body) = preview(&catalog::build(&b[0], &ctx).unwrap());
    assert_eq!(id, "docker.compose_pull");
    assert!(
        body.contains("--project-name shop --file /srv/shop/compose.yaml pull"),
        "{body}"
    );
    let b = bound(vec![step(
        "a",
        "docker.compose_up",
        &[("project", text("blog"))],
    )]);
    assert_eq!(
        catalog::build(&b[0], &ctx).unwrap_err().code(),
        "automation.compose_not_found"
    );
}

#[test]
fn plan_shows_previews_confirmation_and_sudo_warnings() {
    let caps = ubuntu();
    let mut s = vec![
        step("a", "services.restart", &[("unit", text("nginx.service"))]),
        step("b", "services.detail", &[("unit", text("nginx.service"))]),
        step("c", "services.stop", &[("unit", text("sshd.service"))]),
    ];
    s[0].sudo = true;
    let b = bound(s);
    let ctx = PlanCtx {
        caps: &caps,
        compose: None,
    };
    let (shown, exec) = runner::plan_target(&b, &ctx, &TargetSudo::None, Environment::Staging);
    assert!(exec.is_some());
    assert_eq!(shown[0].warning.as_deref(), Some("sudoNotChosen"));
    assert!(!shown[0].sudo);
    assert!(shown[0].needs_confirmation, "restart is caution");
    assert!(!shown[1].needs_confirmation, "a read");
    assert_eq!(shown[2].danger, Danger::Destructive);
    let (_, with_sudo) = (
        0,
        runner::plan_target(&b, &ctx, &TargetSudo::NonInteractive, Environment::Staging),
    );
    assert!(with_sudo.0[0].sudo && with_sudo.0[0].warning.is_none());

    // Production: always confirmed; destructive there → type the name.
    let reads = bound(vec![step(
        "a",
        "services.detail",
        &[("unit", text("nginx.service"))],
    )]);
    let (r, _) = runner::plan_target(&reads, &ctx, &TargetSudo::None, Environment::Production);
    assert_eq!(
        runner::confirmation(&[(Environment::Development, &r)], "X"),
        (false, None)
    );
    assert_eq!(
        runner::confirmation(&[(Environment::Production, &r)], "X"),
        (true, None)
    );
    let (d, _) = runner::plan_target(&b, &ctx, &TargetSudo::None, Environment::Production);
    assert_eq!(
        runner::confirmation(
            &[
                (Environment::Development, &r),
                (Environment::Production, &d)
            ],
            "Deploy"
        ),
        (true, Some("Deploy".into()))
    );
    // A step that cannot be built makes the server not runnable.
    let broken = bound(vec![step(
        "a",
        "docker.compose_up",
        &[("project", text("x"))],
    )]);
    let (shown, exec) = runner::plan_target(&broken, &ctx, &TargetSudo::None, Environment::None);
    assert!(exec.is_none());
    assert_eq!(
        shown[0].error.as_ref().unwrap().code,
        "automation.compose_not_found"
    );
}

// ---- interpreting recorded outputs ---------------------------------------------------

fn interp_of(command: &str, fields: &[(&str, Binding)]) -> catalog::Interp {
    built(command, fields, &ubuntu()).interp
}

fn facts(i: &catalog::Interpreted) -> BTreeMap<String, Value> {
    i.facts
        .iter()
        .map(|f| (f.name.clone(), f.value.clone()))
        .collect()
}

#[test]
fn reads_become_typed_facts() {
    let i = catalog::interpret(
        &interp_of("services.detail", &[("unit", text("docker.service"))]),
        &out(0, SVC_DETAIL, ""),
    );
    assert_eq!(i.status, StepStatus::Ok);
    let f = facts(&i);
    assert_eq!(f["activeState"], Value::Text("active".into()));
    assert_eq!(f["running"], Value::Bool(true));

    let c = interp_of("docker.containers", &[("container", text("cache"))]);
    let f = facts(&catalog::interpret(&c, &out(0, PS_27, "")));
    assert_eq!(f["found"], Value::Bool(true));
    assert_eq!(f["state"], Value::Text("exited".into()));
    assert_eq!(f["running"], Value::Bool(false));
    let c = interp_of("docker.containers", &[("container", text("ghost"))]);
    assert_eq!(
        facts(&catalog::interpret(&c, &out(0, PS_27, "")))["found"],
        Value::Bool(false)
    );

    let p = interp_of(
        "pkg.plan",
        &[("kind", text("install")), ("packages", list(&["nginx"]))],
    );
    let i = catalog::interpret(&p, &out(0, APT_PLAN, ""));
    assert_eq!(i.status, StepStatus::Ok);
    assert_eq!(facts(&i)["changes"], Value::Number(10));
    let i = catalog::interpret(
        &p,
        &out(
            0,
            "@@jt:plan\nE: Unable to locate package nope-x\n@@jt:rc 100\n@@jt:end\n",
            "",
        ),
    );
    assert_eq!(
        i.status,
        StepStatus::Failed,
        "a failed dry run stops the runbook"
    );

    let p = interp_of(
        "net.port_check",
        &[("host", text("db")), ("ports", text("22,80,81,5432"))],
    );
    let f = facts(&catalog::interpret(&p, &out(0, PORTS, "")));
    assert_eq!(f["open"], Value::Number(1));
    assert_eq!(f["closed"], Value::Number(3));
    assert_eq!(f["allOpen"], Value::Bool(false));

    // journalctl -o json lines (shape of journald's export).
    let j = interp_of("logs.journal", &[("unit", text("nginx.service"))]);
    let lines = "{\"MESSAGE\":\"bind() to 0.0.0.0:80 failed\",\"PRIORITY\":\"3\",\"_SYSTEMD_UNIT\":\"nginx.service\",\"__REALTIME_TIMESTAMP\":\"1733563200000000\"}\n\
{\"MESSAGE\":\"worker crashed\",\"PRIORITY\":\"2\",\"_SYSTEMD_UNIT\":\"nginx.service\",\"__REALTIME_TIMESTAMP\":\"1733563201000000\"}\n";
    let i = catalog::interpret(&j, &out(0, lines, ""));
    assert_eq!(facts(&i)["errors"], Value::Number(2));
    assert_eq!(i.message, "worker crashed");
    let i = catalog::interpret(&j, &out(0, "", ""));
    assert_eq!(facts(&i)["lines"], Value::Number(0));

    // An action: exit code and the server's words.
    let a = interp_of("services.restart", &[("unit", text("nginx.service"))]);
    let i = catalog::interpret(
        &a,
        &out(1, "Failed to restart nginx.service: Access denied\n", ""),
    );
    assert_eq!(i.status, StepStatus::Failed);
    assert!(i.needs_root);
}

#[test]
fn fact_checks_compare_by_type() {
    let f = vec![
        Fact::new("n", Value::Number(3)),
        Fact::new("s", Value::Text("active (running)".into())),
        Fact::new("b", Value::Bool(true)),
    ];
    assert!(check("n", CompareOp::Gt, Value::Number(2)).holds(&f));
    assert!(check("n", CompareOp::Le, Value::Number(3)).holds(&f));
    assert!(!check("n", CompareOp::Lt, Value::Number(3)).holds(&f));
    assert!(check("s", CompareOp::Contains, Value::Text("running".into())).holds(&f));
    assert!(check("s", CompareOp::Ne, Value::Text("failed".into())).holds(&f));
    assert!(
        !check("s", CompareOp::Gt, Value::Text("a".into())).holds(&f),
        "text does not order"
    );
    assert!(check("b", CompareOp::Eq, Value::Bool(true)).holds(&f));
    assert!(
        !check("n", CompareOp::Eq, Value::Text("3".into())).holds(&f),
        "no coercion"
    );
    assert!(!check("missing", CompareOp::Ne, Value::Number(0)).holds(&f));
}

// ---- the runner against a fake engine ------------------------------------------------

type Answer = Box<dyn Fn(&str, &str) -> crate::CoreResult<CommandOutput> + Send + Sync>;

struct Fake {
    answer: Answer,
    calls: Mutex<Vec<(String, String, String)>>,
    delay: Duration,
    running: AtomicUsize,
    max_running: AtomicUsize,
    /// When set, exec blocks until `cancel_running` is called.
    block: bool,
    released: Notify,
    cancels: AtomicUsize,
    done: Mutex<Vec<(String, RunStatus)>>,
}

impl Fake {
    fn new(
        answer: impl Fn(&str, &str) -> crate::CoreResult<CommandOutput> + Send + Sync + 'static,
    ) -> Self {
        Self {
            answer: Box::new(answer),
            calls: Mutex::default(),
            delay: Duration::from_millis(5),
            running: AtomicUsize::new(0),
            max_running: AtomicUsize::new(0),
            block: false,
            released: Notify::new(),
            cancels: AtomicUsize::new(0),
            done: Mutex::default(),
        }
    }

    fn calls(&self) -> Vec<(String, String, String)> {
        self.calls.lock().unwrap().clone()
    }
}

impl Backend for Fake {
    async fn exec(
        &self,
        session_id: &str,
        def: &'static CommandDef,
        _script: Script,
        sudo: Sudo,
    ) -> crate::CoreResult<CommandOutput> {
        let mode = match sudo {
            Sudo::No => "none",
            Sudo::NonInteractive => "n",
            Sudo::Password(_) => "password",
        };
        self.calls
            .lock()
            .unwrap()
            .push((session_id.into(), def.id.into(), mode.into()));
        let now = self.running.fetch_add(1, Ordering::SeqCst) + 1;
        self.max_running.fetch_max(now, Ordering::SeqCst);
        if self.block {
            self.released.notified().await;
            self.running.fetch_sub(1, Ordering::SeqCst);
            return Err(crate::CoreError::domain("remote.cancelled", "cancelled"));
        }
        tokio::time::sleep(self.delay).await;
        self.running.fetch_sub(1, Ordering::SeqCst);
        (self.answer)(session_id, def.id)
    }

    fn cancel_running(&self, _session_id: &str, _command: &str, _since_ms: i64) {
        self.cancels.fetch_add(1, Ordering::SeqCst);
        self.released.notify_waiters();
    }

    async fn target_done(&self, _run: &RunInfo, target: &TargetRun, _duration_ms: u32) {
        self.done
            .lock()
            .unwrap()
            .push((target.target.session_id.clone(), target.status));
    }
}

fn target(session: &str, env: Environment, steps: &[BoundStep], sudo: TargetSudo) -> ExecTarget {
    let caps = ubuntu();
    let ctx = PlanCtx {
        caps: &caps,
        compose: None,
    };
    let (_, exec) = runner::plan_target(steps, &ctx, &sudo, env);
    ExecTarget {
        target: RunTarget {
            session_id: session.into(),
            profile_id: format!("p-{session}"),
            profile_name: session.into(),
            address: format!("deploy@{session}:22"),
            environment: env,
        },
        sudo,
        steps: exec.expect("plannable"),
    }
}

async fn run_with(fake: Arc<Fake>, targets: Vec<ExecTarget>, parallel: usize) -> (RunInfo, usize) {
    let (_tx, rx) = watch::channel(false);
    run_cancellable(fake, targets, parallel, rx).await
}

async fn run_cancellable(
    fake: Arc<Fake>,
    targets: Vec<ExecTarget>,
    parallel: usize,
    rx: watch::Receiver<bool>,
) -> (RunInfo, usize) {
    let events = Arc::new(AtomicUsize::new(0));
    let ev = events.clone();
    let info = runner::initial_info(
        "r".into(),
        "rb".into(),
        "Deploy".into(),
        BTreeMap::new(),
        1,
        0,
        &targets,
    );
    let shared = Arc::new(Shared {
        info: Mutex::new(info),
        notify: Box::new(move |_| {
            ev.fetch_add(1, Ordering::SeqCst);
        }),
    });
    runner::run(fake, targets, parallel, rx, shared.clone()).await;
    (shared.snapshot(), events.load(Ordering::SeqCst))
}

fn statuses(t: &TargetRun) -> Vec<StepStatus> {
    t.steps.iter().map(|s| s.status).collect()
}

fn restart_check_steps() -> Vec<BoundStep> {
    let mut s = vec![
        step("a", "services.restart", &[("unit", text("nginx.service"))]),
        step("b", "services.detail", &[("unit", text("nginx.service"))]),
        step("c", "pkg.refresh", &[]),
    ];
    s[1].expect = Some(check("running", CompareOp::Eq, Value::Bool(true)));
    bound(s)
}

#[tokio::test]
async fn a_failure_stops_the_server_and_nothing_else() {
    let fake = Arc::new(Fake::new(|session, id| match (session, id) {
        ("bad", "services.restart") => Ok(out(1, "Job for nginx.service failed.\n", "")),
        (_, "services.detail") => Ok(out(0, SVC_DETAIL, "")),
        _ => Ok(out(0, "", "")),
    }));
    let steps = restart_check_steps();
    let targets = vec![
        target("good", Environment::Staging, &steps, TargetSudo::None),
        target("bad", Environment::Staging, &steps, TargetSudo::None),
    ];
    let (info, events) = run_with(fake.clone(), targets, 2).await;
    assert_eq!(info.status, RunStatus::Failed);
    assert_eq!(info.targets[0].status, RunStatus::Succeeded);
    assert_eq!(statuses(&info.targets[0]), [StepStatus::Ok; 3]);
    assert_eq!(info.targets[1].status, RunStatus::Failed);
    assert_eq!(
        statuses(&info.targets[1]),
        [StepStatus::Failed, StepStatus::Skipped, StepStatus::Skipped]
    );
    assert_eq!(info.targets[1].steps[1].reason, Some(StepReason::Stopped));
    assert!(
        info.targets[1].steps[0]
            .message
            .contains("Job for nginx.service failed")
    );
    // Facts kept on the good server; the common ones too.
    let f = &info.targets[0].steps[1].facts;
    assert!(f.contains(&Fact::new("activeState", Value::Text("active".into()))));
    assert!(f.contains(&Fact::new("exitCode", Value::Number(0))));
    assert!(info.finished_at.is_some());
    assert!(events > 6, "every step change is announced");
    // The bad server ran one command only.
    assert_eq!(fake.calls().iter().filter(|c| c.0 == "bad").count(), 1);
    let done = fake.done.lock().unwrap().clone();
    assert_eq!(done.len(), 2);
}

#[tokio::test]
async fn an_unmet_expectation_fails_the_step() {
    let fake = Arc::new(Fake::new(|_, id| match id {
        "services.detail" => Ok(out(
            0,
            &SVC_DETAIL.replace("ActiveState=active", "ActiveState=failed"),
            "",
        )),
        _ => Ok(out(0, "", "")),
    }));
    let steps = restart_check_steps();
    let (info, _) = run_with(
        fake,
        vec![target("s", Environment::None, &steps, TargetSudo::None)],
        1,
    )
    .await;
    let s = &info.targets[0].steps[1];
    assert_eq!(s.status, StepStatus::Failed);
    assert_eq!(s.reason, Some(StepReason::ExpectUnmet));
    assert!(s.facts.contains(&Fact::new("ok", Value::Bool(false))));
    assert_eq!(info.targets[0].steps[2].status, StepStatus::Skipped);
}

#[tokio::test]
async fn conditions_continue_and_fallbacks() {
    // plan → upgrade only when there is something to upgrade;
    // a tolerated failure; a fallback after a real one.
    let mut s = vec![
        step("plan", "pkg.plan", &[]),
        step("up", "pkg.upgrade", &[]),
        step("git", "git.fetch", &[("repo", text("/srv/app"))]),
        step(
            "restart",
            "services.restart",
            &[("unit", text("app.service"))],
        ),
        step(
            "rollback",
            "services.start",
            &[("unit", text("app-old.service"))],
        ),
        step("after", "pkg.refresh", &[]),
    ];
    s[1].when = StepWhen::Fact {
        check: check("changes", CompareOp::Gt, Value::Number(0)),
    };
    s[2].continue_on_failure = true;
    s[4].when = StepWhen::PrevFailed;
    let steps = bound(s);
    let fake = Arc::new(Fake::new(|_, id| match id {
        "pkg.plan" => Ok(out(
            0,
            "@@jt:plan\n0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\n@@jt:rc 0\n@@jt:end\n",
            "",
        )),
        "git.fetch" => Ok(out(128, "", "fatal: unable to access remote\n")),
        "services.restart" => Ok(out(1, "Job failed\n", "")),
        _ => Ok(out(0, "", "")),
    }));
    let (info, _) = run_with(
        fake.clone(),
        vec![target("s", Environment::None, &steps, TargetSudo::None)],
        1,
    )
    .await;
    let t = &info.targets[0];
    assert_eq!(
        statuses(t),
        [
            StepStatus::Ok,
            StepStatus::Skipped,
            StepStatus::Failed,
            StepStatus::Failed,
            StepStatus::Ok,
            StepStatus::Skipped
        ]
    );
    assert_eq!(t.steps[1].reason, Some(StepReason::Condition));
    assert_eq!(
        t.steps[5].reason,
        Some(StepReason::Stopped),
        "the fallback ran, then stop"
    );
    assert_eq!(t.status, RunStatus::Failed);
    let ids: Vec<String> = fake.calls().into_iter().map(|c| c.1).collect();
    assert_eq!(
        ids,
        [
            "pkg.plan",
            "git.fetch",
            "services.restart",
            "services.start"
        ]
    );

    // The same runbook on a server where all is well: the fallback is skipped.
    let fake = Arc::new(Fake::new(|_, id| match id {
        "pkg.plan" => Ok(out(0, APT_PLAN, "")),
        _ => Ok(out(0, "", "")),
    }));
    let (info, _) = run_with(
        fake,
        vec![target("s", Environment::None, &steps, TargetSudo::None)],
        1,
    )
    .await;
    assert_eq!(
        statuses(&info.targets[0]),
        [
            StepStatus::Ok,
            StepStatus::Ok,
            StepStatus::Ok,
            StepStatus::Ok,
            StepStatus::Skipped,
            StepStatus::Ok
        ]
    );
    assert_eq!(info.status, RunStatus::Succeeded);
}

#[tokio::test]
async fn sudo_only_where_the_step_asks_and_the_server_chose() {
    let mut s = vec![
        step("a", "pkg.refresh", &[]),
        step("b", "services.detail", &[("unit", text("nginx.service"))]),
    ];
    s[0].sudo = true;
    let steps = bound(s);
    let fake = Arc::new(Fake::new(|_, _| Ok(out(0, SVC_DETAIL, ""))));
    let targets = vec![
        target(
            "pw",
            Environment::None,
            &steps,
            TargetSudo::Password("hunter2".to_owned().into()),
        ),
        target("plain", Environment::None, &steps, TargetSudo::None),
    ];
    run_with(fake.clone(), targets, 1).await;
    let calls = fake.calls();
    assert!(calls.contains(&("pw".into(), "pkg.refresh".into(), "password".into())));
    assert!(calls.contains(&("pw".into(), "services.detail".into(), "none".into())));
    assert!(calls.contains(&("plain".into(), "pkg.refresh".into(), "none".into())));
}

#[tokio::test]
async fn parallelism_is_bounded() {
    let steps = bound(vec![
        step("a", "pkg.refresh", &[]),
        step("b", "pkg.refresh", &[]),
    ]);
    let mut fake = Fake::new(|_, _| Ok(out(0, "", "")));
    fake.delay = Duration::from_millis(30);
    let fake = Arc::new(fake);
    let targets: Vec<_> = (0..6)
        .map(|i| {
            target(
                &format!("s{i}"),
                Environment::None,
                &steps,
                TargetSudo::None,
            )
        })
        .collect();
    let (info, _) = run_with(fake.clone(), targets, 2).await;
    assert_eq!(info.status, RunStatus::Succeeded);
    assert_eq!(fake.max_running.load(Ordering::SeqCst), 2);
    assert_eq!(fake.calls().len(), 12);

    let fake = Arc::new(Fake::new(|_, _| Ok(out(0, "", ""))));
    let targets: Vec<_> = (0..3)
        .map(|i| {
            target(
                &format!("s{i}"),
                Environment::None,
                &steps,
                TargetSudo::None,
            )
        })
        .collect();
    run_with(fake.clone(), targets, 1).await;
    assert_eq!(
        fake.max_running.load(Ordering::SeqCst),
        1,
        "one server after another"
    );
}

#[tokio::test]
async fn cancel_stops_the_running_command_and_the_rest() {
    let steps = bound(vec![
        step("a", "pkg.refresh", &[]),
        step("b", "services.restart", &[("unit", text("nginx.service"))]),
    ]);
    let mut fake = Fake::new(|_, _| Ok(out(0, "", "")));
    fake.block = true;
    let fake = Arc::new(fake);
    let targets = vec![
        target("one", Environment::None, &steps, TargetSudo::None),
        target("two", Environment::None, &steps, TargetSudo::None),
    ];
    let (tx, rx) = watch::channel(false);
    let f = fake.clone();
    let handle = tokio::spawn(async move { run_cancellable(f, targets, 1, rx).await });
    // Wait until the first command is in flight, then cancel.
    for _ in 0..200 {
        if !fake.calls().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    tx.send(true).unwrap();
    let (info, _) = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("cancel ends the run")
        .unwrap();
    assert_eq!(info.status, RunStatus::Cancelled);
    assert_eq!(fake.cancels.load(Ordering::SeqCst), 1);
    assert_eq!(
        statuses(&info.targets[0]),
        [StepStatus::Cancelled, StepStatus::Cancelled]
    );
    // The second server never started.
    assert_eq!(info.targets[1].status, RunStatus::Cancelled);
    assert_eq!(fake.calls().len(), 1);
}

#[tokio::test]
async fn engine_errors_fail_the_step_with_their_code() {
    let steps = bound(vec![
        step("a", "pkg.refresh", &[]),
        step("b", "pkg.refresh", &[]),
    ]);
    let fake = Arc::new(Fake::new(|_, _| {
        Err(crate::CoreError::domain(
            "remote.sudo_denied",
            "sudo refused",
        ))
    }));
    let (info, _) = run_with(
        fake,
        vec![target(
            "s",
            Environment::None,
            &steps,
            TargetSudo::NonInteractive,
        )],
        1,
    )
    .await;
    let s = &info.targets[0].steps[0];
    assert_eq!(s.status, StepStatus::Failed);
    assert_eq!(s.reason, Some(StepReason::Error));
    assert!(s.needs_root && s.message.starts_with("remote.sudo_denied"));
}

// ---- store ---------------------------------------------------------------------------

#[tokio::test]
async fn runbooks_are_saved_listed_and_kept_across_versions() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().to_path_buf();
    let i = validate(input(vec![step("a", "pkg.refresh", &[])])).unwrap();
    let rb = store::save(data.clone(), None, i.clone(), 10)
        .await
        .unwrap();
    assert_eq!(rb.created_at, 10);
    // Names are unique regardless of case.
    let mut dup = i.clone();
    dup.name = "deploy".into();
    assert_eq!(
        store::save(data.clone(), None, dup.clone(), 11)
            .await
            .unwrap_err()
            .code(),
        "automation.name_taken"
    );
    // Updating keeps the id and the creation time.
    let mut edited = i.clone();
    edited.description = "nightly".into();
    let rb2 = store::save(data.clone(), Some(rb.id.clone()), edited, 20)
        .await
        .unwrap();
    assert_eq!(
        (rb2.id.as_str(), rb2.created_at, rb2.updated_at),
        (rb.id.as_str(), 10, 20)
    );
    assert!(
        store::save(data.clone(), Some("nope".into()), i.clone(), 1)
            .await
            .is_err()
    );

    // A runbook from a newer build (a step kind unknown here) is not listed
    // but survives this build's writes.
    let path = crate::remote::jsonstore::file(&data, "runbooks.json");
    let mut file: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    file["runbooks"].as_array_mut().unwrap().push(serde_json::json!({
        "id": "future", "name": "Future", "steps": [{"id": "x", "command": "x", "when": {"type": "onFullMoon"}}]
    }));
    std::fs::write(&path, serde_json::to_vec(&file).unwrap()).unwrap();
    assert_eq!(store::list(data.clone()).await.unwrap().len(), 1);
    let mut other = i.clone();
    other.name = "Other".into();
    store::save(data.clone(), None, other, 30).await.unwrap();
    let raw = std::fs::read_to_string(&path).unwrap();
    assert!(raw.contains("onFullMoon"));
    assert_eq!(store::list(data.clone()).await.unwrap().len(), 2);

    assert!(store::delete(data.clone(), rb.id.clone()).await.unwrap());
    assert!(!store::delete(data.clone(), rb.id).await.unwrap());
}

#[tokio::test]
async fn the_history_is_bounded_and_redacted() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().to_path_buf();
    let steps = bound(vec![step("a", "pkg.refresh", &[])]);
    let t = target("s", Environment::None, &steps, TargetSudo::None);
    let mut run = runner::initial_info(
        "r0".into(),
        "rb".into(),
        "Deploy".into(),
        BTreeMap::new(),
        1,
        0,
        &[t],
    );
    run.targets[0].steps[0].message = format!(
        "token=ghp_abcdefghijklmnopqrstuvwxyz0123456789 {}",
        "x".repeat(5000)
    );
    store::push_run(data.clone(), run.clone()).await.unwrap();
    let saved = store::runs(data.clone()).await.unwrap();
    let msg = &saved[0].targets[0].steps[0].message;
    assert!(
        !msg.contains("ghp_abcdefghijklmnopqrstuvwxyz0123456789"),
        "{msg}"
    );
    assert!(msg.len() <= store::HISTORY_MESSAGE + 4);
    for i in 1..=(store::MAX_RUNS + 5) {
        let mut r = run.clone();
        r.id = format!("r{i}");
        store::push_run(data.clone(), r).await.unwrap();
    }
    let all = store::runs(data.clone()).await.unwrap();
    assert_eq!(all.len(), store::MAX_RUNS);
    assert_eq!(
        all[0].id,
        format!("r{}", store::MAX_RUNS + 5),
        "newest first"
    );
    store::clear_runs(data.clone()).await.unwrap();
    assert!(store::runs(data).await.unwrap().is_empty());
}

// ---- the start rules on a real Core ---------------------------------------------------

fn test_core(dir: &std::path::Path) -> Arc<crate::Core> {
    crate::Core::open_with(
        crate::Paths::under(dir),
        crate::CoreOptions {
            use_keychain: false,
            ..Default::default()
        },
    )
    .unwrap()
}

#[tokio::test]
async fn start_enforces_confirmation_and_the_typed_name() {
    let dir = tempfile::tempdir().unwrap();
    let core = test_core(dir.path());
    let rb = core
        .automation_runbook_save(
            None,
            input(vec![step("w", catalog::WAIT, &[("seconds", num(1))])]),
        )
        .await
        .unwrap();
    let steps = bind(&rb, &BTreeMap::new()).unwrap();
    let t = target("s1", Environment::Production, &steps, TargetSudo::None);
    let id = core.automation_test_plan(rb.clone(), vec![t], true, Some(rb.name.clone()));
    let e = core.automation_start(&id, false, None).unwrap_err();
    assert_eq!(e.code(), "automation.confirmation_required");
    let e = core
        .automation_start(&id, true, Some("deploy".into()))
        .unwrap_err();
    assert_eq!(e.code(), "automation.name_mismatch");
    let run = core
        .automation_start(&id, true, Some(" Deploy ".into()))
        .unwrap();
    assert_eq!(run.status, RunStatus::Running);
    // A plan runs once.
    assert_eq!(
        core.automation_start(&id, true, Some("Deploy".into()))
            .unwrap_err()
            .code(),
        "automation.plan_expired"
    );
    // The run ends, lands in the history and in the audit log.
    let mut last = None;
    for _ in 0..100 {
        let runs = core.automation_runs().await.unwrap();
        if let Some(r) = runs.iter().find(|r| r.id == run.id)
            && r.status != RunStatus::Running
        {
            last = Some(r.clone());
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let done = last.expect("the run finished");
    assert_eq!(done.status, RunStatus::Succeeded);
    assert_eq!(done.targets[0].steps[0].status, StepStatus::Ok);
    for _ in 0..50 {
        if store::runs(core.paths().data_dir.clone())
            .await
            .unwrap()
            .iter()
            .any(|r| r.id == run.id)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        store::runs(core.paths().data_dir.clone())
            .await
            .unwrap()
            .iter()
            .any(|r| r.id == run.id)
    );
    let audit = core.remote().audit().recent(50).await.unwrap();
    assert!(audit.iter().any(|a| a.command == "automation.run"
        && a.outcome == "ok"
        && a.environment == "production"));
    // Cancel of an unknown run is an error, not a panic.
    assert!(core.automation_cancel("nope").is_err());
}

#[tokio::test]
async fn planning_needs_live_servers() {
    let dir = tempfile::tempdir().unwrap();
    let core = test_core(dir.path());
    let rb = core
        .automation_runbook_save(None, input(vec![step("a", "pkg.refresh", &[])]))
        .await
        .unwrap();
    assert!(
        core.automation_plan(rb.id.clone(), BTreeMap::new(), vec![])
            .await
            .is_err()
    );
    let gone = api::PlanTarget {
        session_id: "closed".into(),
        sudo: Default::default(),
    };
    let plan = core
        .automation_plan(rb.id.clone(), BTreeMap::new(), vec![gone.clone()])
        .await
        .unwrap();
    assert!(!plan.runnable);
    assert!(plan.targets[0].error.is_some());
    assert_eq!(
        core.automation_start(&plan.id, true, None)
            .unwrap_err()
            .code(),
        "automation.plan_expired",
        "an unrunnable plan is never stored"
    );
    let twice = core
        .automation_plan(rb.id, BTreeMap::new(), vec![gone.clone(), gone])
        .await
        .unwrap_err();
    assert!(twice.to_string().contains("twice"));
    let _ = Danger::Safe;
}
