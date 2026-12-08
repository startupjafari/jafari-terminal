//! Command lines, the overview probe, error classification and secret
//! masking, on outputs recorded from a k3s v1.31 cluster (admin, a
//! read-only service account, a broken context, no kubeconfig, a
//! kubeconfig the user cannot read).

use super::*;
use crate::remote::shell::SudoWrap;

fn ctx(name: &str) -> K8sTarget {
    K8sTarget {
        context: Some(name.into()),
        sudo: false,
    }
}

fn obj(kind: K8sKind, ns: Option<&str>, name: &str) -> K8sObjectRef {
    K8sObjectRef {
        kind,
        namespace: ns.map(str::to_owned),
        name: name.into(),
    }
}

/// What a `{ err=$(…) }` section of the probe prints for one command.
fn section(name: &str, stdout: &str, stderr: &str, rc: u32) -> String {
    format!("@{name}\n{stdout}\n@{name}_err\n{stderr}\n@{name}_rc\n{rc}\n")
}

/// A recorded `<stderr+stdout>\nrc=N` file split back into its parts.
fn recorded(file: &str) -> (String, u32) {
    let (body, rc) = file.trim_end().rsplit_once("rc=").unwrap();
    (body.to_owned(), rc.trim().parse().unwrap())
}

fn probe(config: (&str, &str, u32), version: (&str, &str, u32), ns: (&str, &str, u32)) -> String {
    format!(
        "@kubectl\n/usr/local/bin/kubectl\n@helm\n{}{}{}@end\n",
        section("config", config.0, config.1, config.2),
        section("version", version.0, version.1, version.2),
        section("namespaces", ns.0, ns.1, ns.2),
    )
}

const CONFIG: &str = include_str!("testdata/config_k3s.json");
const CONFIG_MULTI: &str = include_str!("testdata/config_multi_k3s.json");
const VERSION: &str = include_str!("testdata/version_k3s.json");
const NAMESPACES: &str = include_str!("testdata/namespaces_k3s.json");

// ---- command lines ----------------------------------------------------------------

#[test]
fn list_lines_use_fixed_resources_and_quoted_values() {
    let s = list_script(&K8sTarget::default(), K8sKind::Pods, None).unwrap();
    assert_eq!(
        s.body(),
        "kubectl --request-timeout=50s get pods -A -o json"
    );
    let s = list_script(
        &ctx("arn:aws:eks:eu-1:1:cluster/x y"),
        K8sKind::Deployments,
        Some("demo"),
    )
    .unwrap();
    assert_eq!(
        s.body(),
        "kubectl --context 'arn:aws:eks:eu-1:1:cluster/x y' --request-timeout=50s get deployments.apps -n demo -o json"
    );
    // Cluster-scoped kinds never get a namespace.
    let s = list_script(&K8sTarget::default(), K8sKind::Nodes, Some("demo")).unwrap();
    assert_eq!(s.body(), "kubectl --request-timeout=50s get nodes -o json");
    let s = list_script(&ctx("default"), K8sKind::HelmReleases, Some("demo")).unwrap();
    assert!(
        s.body()
            .starts_with("helm list --kube-context default -n demo -o json")
    );
}

#[test]
fn hostile_values_are_refused_or_quoted() {
    let t = K8sTarget::default();
    for bad in [
        "",
        "-A",
        "a b",
        "a;b",
        "$(id)",
        "Demo",
        "a/b",
        &"x".repeat(64),
    ] {
        assert!(
            list_script(&t, K8sKind::Pods, Some(bad)).is_err(),
            "{bad:?}"
        );
    }
    for bad in ["", "-x", ".x", "a b", "a;b", "$(id)", "a/b", "a\nb"] {
        assert!(
            describe_script(&t, &obj(K8sKind::Pods, Some("demo"), bad)).is_err(),
            "{bad:?}"
        );
    }
    for bad in ["", "-x", "a\nb", "a\rb"] {
        assert!(
            list_script(&ctx(bad), K8sKind::Pods, None).is_err(),
            "{bad:?}"
        );
    }
    // A context with shell metacharacters stays one quoted word.
    let s = list_script(&ctx("prod'; rm -rf / #"), K8sKind::Pods, None).unwrap();
    assert!(s.body().contains(r"--context 'prod'\''; rm -rf / #'"));
}

/// The real proof that a hostile context cannot escape: the probe runs
/// through `sh` with a fake `kubectl` that prints its arguments.
#[cfg(unix)]
#[test]
fn a_hostile_context_reaches_kubectl_as_one_argument() {
    let dir = std::env::temp_dir().join(format!("jt-k8s-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let fake = dir.join("kubectl");
    std::fs::write(
        &fake,
        "#!/bin/sh\nfor a in \"$@\"; do printf '[%s]' \"$a\"; done\n",
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    let hostile = "x'; touch /tmp/jt-k8s-pwned; echo '$(id)`id`";
    let line = describe_script(&ctx(hostile), &obj(K8sKind::Pods, Some("demo"), "web-1"))
        .unwrap()
        .command_line(SudoWrap::None)
        .unwrap();
    let out = std::process::Command::new("sh")
        .arg("-c")
        .arg(&line)
        .env("PATH", format!("{}:/usr/bin:/bin", dir.display()))
        .output()
        .unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(
        String::from_utf8(out.stdout).unwrap(),
        format!("[--context][{hostile}][--request-timeout=30s][describe][-n][demo][pods][web-1]")
    );
    assert!(!std::path::Path::new("/tmp/jt-k8s-pwned").exists());
}

#[test]
fn object_commands() {
    let t = K8sTarget::default();
    let web = obj(K8sKind::Deployments, Some("demo"), "web");
    assert_eq!(
        describe_script(&t, &web).unwrap().body(),
        "kubectl --request-timeout=30s describe -n demo deployments.apps web"
    );
    assert_eq!(
        manifest_script(&t, &web).unwrap().body(),
        "kubectl --request-timeout=30s get -n demo deployments.apps web -o yaml"
    );
    // A Secret is read as JSON so it can be masked before the UI sees it.
    let sec = obj(K8sKind::Secrets, Some("demo"), "db-credentials");
    assert!(
        manifest_script(&t, &sec)
            .unwrap()
            .body()
            .ends_with("-o json")
    );
    // Namespaced kinds need a namespace; cluster-scoped ones ignore it.
    assert!(describe_script(&t, &obj(K8sKind::Pods, None, "x")).is_err());
    assert_eq!(
        describe_script(&t, &obj(K8sKind::Nodes, None, "node-1"))
            .unwrap()
            .body(),
        "kubectl --request-timeout=30s describe nodes node-1"
    );
    assert!(describe_script(&t, &obj(K8sKind::HelmReleases, Some("demo"), "x")).is_err());
}

#[test]
fn rollout_scale_and_delete() {
    let t = ctx("default");
    let web = obj(K8sKind::Deployments, Some("demo"), "web");
    assert_eq!(
        scale_script(&t, &web, 3).unwrap().body(),
        "kubectl --context default --request-timeout=30s scale -n demo deployment/web --replicas=3"
    );
    assert!(scale_script(&t, &web, 1001).is_err());
    assert!(scale_script(&t, &obj(K8sKind::DaemonSets, Some("demo"), "agent"), 2).is_err());
    assert_eq!(
        restart_script(&t, &obj(K8sKind::DaemonSets, Some("demo"), "agent"))
            .unwrap()
            .body(),
        "kubectl --context default --request-timeout=30s rollout restart -n demo daemonset/agent"
    );
    assert!(restart_script(&t, &obj(K8sKind::Pods, Some("demo"), "x")).is_err());
    assert_eq!(
        undo_script(&t, &web, Some(2)).unwrap().body(),
        "kubectl --context default --request-timeout=30s rollout undo -n demo deployment/web --to-revision=2"
    );
    assert!(
        undo_script(&t, &web, None)
            .unwrap()
            .body()
            .ends_with("deployment/web")
    );
    assert!(undo_script(&t, &web, Some(0)).is_err());
    assert_eq!(
        history_script(&t, &obj(K8sKind::StatefulSets, Some("demo"), "db"))
            .unwrap()
            .body(),
        "kubectl --context default --request-timeout=30s rollout history -n demo statefulset/db"
    );
    assert_eq!(
        delete_script(&t, &obj(K8sKind::Pods, Some("demo"), "crasher"))
            .unwrap()
            .body(),
        "kubectl --context default --request-timeout=30s delete -n demo pods crasher --wait=false"
    );
    for kind in [
        K8sKind::Namespaces,
        K8sKind::Nodes,
        K8sKind::PersistentVolumes,
        K8sKind::Events,
    ] {
        assert!(
            delete_script(&t, &obj(kind, Some("demo"), "x")).is_err(),
            "{kind:?}"
        );
    }
}

#[test]
fn logs_lines() {
    let t = K8sTarget::default();
    let mut r = K8sLogsRequest {
        namespace: "demo".into(),
        pod: "web-1".into(),
        container: Some("nginx".into()),
        tail: 500,
        previous: true,
        timestamps: true,
    };
    assert_eq!(
        logs_script(&t, &r).unwrap().body(),
        "kubectl --request-timeout=50s logs -n demo web-1 -c nginx --tail=500 --previous --timestamps"
    );
    r.tail = 0;
    assert!(logs_script(&t, &r).is_err());
    r.tail = 50_001;
    assert!(logs_script(&t, &r).is_err());
    r.tail = 10;
    r.container = Some("-x".into());
    assert!(logs_script(&t, &r).is_err());
}

#[test]
fn top_lines() {
    let t = K8sTarget::default();
    assert_eq!(
        top_script(&t, true, Some("demo")).unwrap().body(),
        "kubectl --request-timeout=25s top nodes --no-headers"
    );
    assert_eq!(
        top_script(&t, false, None).unwrap().body(),
        "kubectl --request-timeout=25s top pods -A --no-headers"
    );
}

#[test]
fn exec_line_picks_a_shell_inside_the_container() {
    let r = K8sExecRequest {
        namespace: "demo".into(),
        pod: "web-1".into(),
        container: Some("nginx".into()),
    };
    assert_eq!(
        exec_line(&ctx("default"), &r).unwrap(),
        "kubectl --context default exec -it -n demo web-1 -c nginx -- sh -c 'command -v bash >/dev/null 2>&1 && exec bash || exec sh'"
    );
    let sudo = K8sTarget {
        context: None,
        sudo: true,
    };
    assert!(
        exec_line(&sudo, &r)
            .unwrap()
            .starts_with("sudo kubectl exec -it")
    );
    let bad = K8sExecRequest {
        pod: "x;reboot".into(),
        ..r
    };
    assert!(exec_line(&sudo, &bad).is_err());
}

#[test]
fn kind_names_are_kubectls() {
    // The UI and the core agree on these strings (serde camelCase).
    assert_eq!(
        serde_json::to_string(&K8sKind::PersistentVolumeClaims).unwrap(),
        "\"persistentVolumeClaims\""
    );
    let k: K8sKind = serde_json::from_str("\"statefulSets\"").unwrap();
    assert_eq!(k.resource(), "statefulsets.apps");
    assert!(serde_json::from_str::<K8sKind>("\"pods; rm\"").is_err());
}

#[test]
fn registered_with_honest_danger() {
    use crate::remote::registry::{self, CommandKind};
    for id in [
        "kube.overview",
        "kube.list",
        "kube.top",
        "kube.describe",
        "kube.manifest",
        "kube.logs",
    ] {
        assert_eq!(registry::find(id).unwrap().kind, CommandKind::Read, "{id}");
    }
    assert_eq!(registry::find("kube.diff").unwrap().kind, CommandKind::Read);
    assert_eq!(
        registry::find("kube.replace").unwrap().danger,
        Danger::Caution
    );
    assert_eq!(
        registry::find("kube.port_forward").unwrap().kind,
        CommandKind::Action
    );
    assert_eq!(
        registry::find("kube.delete").unwrap().danger,
        Danger::Destructive
    );
    assert_eq!(
        registry::find("kube.scale").unwrap().danger,
        Danger::Caution
    );
    // Revealing a secret is journaled like an action.
    assert_eq!(
        registry::find("kube.secret_reveal").unwrap().kind,
        CommandKind::Action
    );
}

// ---- the overview probe ------------------------------------------------------------

#[test]
fn overview_of_a_working_cluster() {
    let out = probe((CONFIG, "", 0), (VERSION, "", 0), (NAMESPACES, "", 0));
    let o = parse_overview(&out, None, 7);
    assert_eq!(o.problem, None);
    assert_eq!(o.kubectl_path.as_deref(), Some("/usr/local/bin/kubectl"));
    assert!(!o.helm);
    assert_eq!(o.current_context.as_deref(), Some("default"));
    assert_eq!(o.context.as_deref(), Some("default"));
    assert_eq!(o.contexts.len(), 1);
    assert_eq!(
        o.contexts[0].server.as_deref(),
        Some("https://127.0.0.1:6443")
    );
    assert_eq!(o.server_version.as_deref(), Some("v1.31.4+k3s1"));
    assert_eq!(o.client_version.as_deref(), Some("v1.31.4+k3s1"));
    assert!(o.namespaces.contains(&"demo".to_owned()));
    assert!(o.namespaces.windows(2).all(|w| w[0] <= w[1]));
    assert_eq!(o.namespaces_problem, None);
    assert_eq!(o.at, 7);
}

#[test]
fn overview_with_several_contexts_and_a_namespace_default() {
    let out = probe((CONFIG_MULTI, "", 0), (VERSION, "", 0), (NAMESPACES, "", 0));
    let o = parse_overview(&out, Some("viewer"), 0);
    let names: Vec<_> = o.contexts.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(names, ["broken", "default", "viewer"]);
    assert_eq!(o.context.as_deref(), Some("viewer"));
    assert_eq!(o.default_namespace.as_deref(), Some("demo"));
    let broken = o.contexts.iter().find(|c| c.name == "broken").unwrap();
    assert_eq!(broken.server.as_deref(), Some("https://10.255.255.1:6443"));
    // Credentials never travel: the context row has the user's name only.
    let json = serde_json::to_string(&o).unwrap();
    assert!(!json.contains("client-certificate") && !json.contains("token"));
}

#[test]
fn overview_problems() {
    // No kubectl at all.
    let o = parse_overview("@kubectl\n@helm\n@end\n", None, 0);
    assert_eq!(o.problem.unwrap().kind, K8sProblemKind::NoKubectl);

    // No kubeconfig: `config view` succeeds with nothing in it.
    let (ver_err, _) = recorded(include_str!("testdata/noconfig_version_k3s.txt"));
    let out = probe(
        (include_str!("testdata/noconfig_view_k3s.json"), "", 0),
        ("", &ver_err, 1),
        ("", &ver_err, 1),
    );
    let o = parse_overview(&out, None, 0);
    assert_eq!(o.problem.unwrap().kind, K8sProblemKind::NoConfig);

    // The kubeconfig is root's (k3s): the login user cannot read it.
    let (denied, rc) = recorded(include_str!("testdata/kubeconfig_denied_k3s.txt"));
    let out = probe(("", &denied, rc), ("", &denied, rc), ("", &denied, rc));
    let p = parse_overview(&out, None, 0).problem.unwrap();
    assert_eq!(p.kind, K8sProblemKind::KubeconfigDenied);
    // The headline is the error line, not k3s's warning before it.
    assert!(
        p.message.starts_with("error: error loading config file"),
        "{}",
        p.message
    );

    // An unknown context.
    let out = probe((CONFIG_MULTI, "", 0), (VERSION, "", 0), (NAMESPACES, "", 0));
    let o = parse_overview(&out, Some("nope"), 0);
    assert_eq!(o.problem.unwrap().kind, K8sProblemKind::NoContext);
    assert_eq!(o.contexts.len(), 3, "contexts are still offered");

    // The API server does not answer: the client version is still shown.
    let (unreach, rc) = recorded(include_str!("testdata/unreachable_version_k3s.txt"));
    let (json, err) = unreach.split_at(unreach.rfind("Unable").unwrap());
    let out = probe((CONFIG_MULTI, "", 0), (json, err, rc), ("", err, rc));
    let o = parse_overview(&out, Some("broken"), 0);
    assert_eq!(
        o.problem.as_ref().unwrap().kind,
        K8sProblemKind::Unreachable
    );
    assert_eq!(o.client_version.as_deref(), Some("v1.31.4+k3s1"));
    assert_eq!(o.server_version, None);

    // RBAC: may not list namespaces, but the cluster works.
    let (forbidden, rc) = recorded(include_str!("testdata/forbidden_ns_k3s.txt"));
    let err = &forbidden[..forbidden.find('{').unwrap()];
    let out = probe((CONFIG_MULTI, "", 0), (VERSION, "", 0), ("", err, rc));
    let o = parse_overview(&out, Some("viewer"), 0);
    assert_eq!(o.problem, None);
    assert!(o.namespaces.is_empty());
    assert_eq!(
        o.namespaces_problem.unwrap().kind,
        K8sProblemKind::Forbidden
    );
}

#[test]
fn errors_are_classified() {
    let kind = |file: &str| {
        let (text, rc) = recorded(file);
        classify(&text, Some(rc)).kind
    };
    assert_eq!(
        kind(include_str!("testdata/forbidden_k3s.txt")),
        K8sProblemKind::Forbidden
    );
    assert_eq!(
        kind(include_str!("testdata/forbidden_delete_k3s.txt")),
        K8sProblemKind::Forbidden
    );
    assert_eq!(
        kind(include_str!("testdata/notfound_k3s.txt")),
        K8sProblemKind::NotFound
    );
    assert_eq!(
        kind(include_str!("testdata/nocontext_k3s.txt")),
        K8sProblemKind::NoContext
    );
    assert_eq!(
        kind(include_str!("testdata/kubeconfig_denied_k3s.txt")),
        K8sProblemKind::KubeconfigDenied
    );
    assert_eq!(
        kind(include_str!("testdata/noconfig_version_k3s.txt")),
        K8sProblemKind::NoConfig
    );
    assert_eq!(
        kind(include_str!("testdata/unreachable_version_k3s.txt")),
        K8sProblemKind::Unreachable
    );
    assert_eq!(
        classify("sh: 1: kubectl: not found\n", Some(127)).kind,
        K8sProblemKind::NoKubectl
    );
    assert_eq!(
        classify("error: Metrics API not available\n", Some(1)).kind,
        K8sProblemKind::NoMetrics
    );
    // An expired service-account token.
    assert_eq!(
        kind(include_str!("testdata/unauthorized_k3s.txt")),
        K8sProblemKind::Unauthorized
    );
    let p = classify(&"x".repeat(5000), Some(1));
    assert_eq!(p.kind, K8sProblemKind::Failed);
    assert_eq!(p.message.chars().count(), 400);
    assert_eq!(classify("", Some(1)).message, "kubectl failed");
}

#[test]
fn edit_errors_are_classified() {
    let kind = |f: &str| {
        let (body, rc) = recorded(f);
        classify(&body, Some(rc)).kind
    };
    assert_eq!(
        kind(include_str!("testdata/replace_conflict_k3s.txt")),
        K8sProblemKind::Conflict
    );
    assert_eq!(
        kind(include_str!("testdata/manifest_invalid_k3s.txt")),
        K8sProblemKind::Invalid
    );
    assert_eq!(
        kind(include_str!("testdata/namespace_mismatch_k3s.txt")),
        K8sProblemKind::Invalid
    );
    // A pod's spec is mostly immutable: the API server says what it refused.
    assert_eq!(
        kind(include_str!("testdata/pod_immutable_k3s.txt")),
        K8sProblemKind::Invalid
    );
    assert_eq!(
        kind(include_str!("testdata/forbidden_replace_k3s.txt")),
        K8sProblemKind::Forbidden
    );
    assert_eq!(
        classify("error: the manifest names another object\n", Some(3)).kind,
        K8sProblemKind::Invalid
    );
    assert_eq!(K8sProblemKind::Conflict.code(), "k8s.conflict");
}

// ---- editing and port-forward ----------------------------------------------------------

#[test]
fn edited_manifests_are_checked_to_be_the_object() {
    let web = obj(K8sKind::Deployments, Some("demo"), "web");
    let file = "/home/u/.cache/jafari-terminal/k8s/edit-00ff.yaml";
    let s = replace_script(&ctx("default"), &web, file).unwrap();
    assert_eq!(
        s.body(),
        "id=$( kubectl --context default --request-timeout=30s get -n demo -f /home/u/.cache/jafari-terminal/k8s/edit-00ff.yaml -o name ) || exit $?; \
         test \"$id\" = deployment.apps/web || { echo 'error: the manifest names another object' >&2; exit 3; }; \
         kubectl --context default --request-timeout=30s replace -n demo -f /home/u/.cache/jafari-terminal/k8s/edit-00ff.yaml"
    );
    let d = diff_script(
        &K8sTarget::default(),
        &obj(K8sKind::Nodes, None, "n1"),
        file,
    )
    .unwrap();
    assert!(d.body().contains("get -f "), "{}", d.body());
    assert!(d.body().contains("test \"$id\" = node/n1"));
    assert!(d.body().ends_with("diff -f /home/u/.cache/jafari-terminal/k8s/edit-00ff.yaml ; rc=$?; test \"$rc\" -le 1 || exit \"$rc\""));
    // Secrets are never edited (their values never reach the UI), nor events.
    assert!(
        replace_script(
            &K8sTarget::default(),
            &obj(K8sKind::Secrets, Some("d"), "s"),
            file
        )
        .is_err()
    );
    assert!(
        replace_script(
            &K8sTarget::default(),
            &obj(K8sKind::Events, Some("d"), "e"),
            file
        )
        .is_err()
    );
    // A namespaced object needs its namespace; paths are absolute and one line.
    assert!(replace_script(&K8sTarget::default(), &obj(K8sKind::Pods, None, "p"), file).is_err());
    assert!(replace_script(&K8sTarget::default(), &web, "rel.yaml").is_err());
    assert!(replace_script(&K8sTarget::default(), &web, "/a\nb").is_err());
    assert!(
        replace_script(
            &K8sTarget::default(),
            &obj(K8sKind::Pods, Some("d"), "a b"),
            file
        )
        .is_err()
    );
}

#[test]
fn staging_paths_are_private_and_stable() {
    let a = staging_path("/home/u/", "kind: ConfigMap\n");
    assert!(
        a.starts_with("/home/u/.cache/jafari-terminal/k8s/edit-"),
        "{a}"
    );
    assert!(a.ends_with(".yaml"));
    assert_eq!(a, staging_path("/home/u", "kind: ConfigMap\n"));
    assert_ne!(a, staging_path("/home/u", "kind: Service\n"));
    // The path goes on a command line: plain characters, no quoting needed.
    assert_eq!(crate::remote::shell::quote(&a).unwrap(), a);
}

#[test]
fn port_forward_lines() {
    let r = K8sPortForwardRequest {
        kind: K8sKind::Services,
        namespace: "demo".into(),
        name: "web".into(),
        local_port: 18080,
        remote_port: 80,
    };
    assert_eq!(
        port_forward_line(&ctx("default"), &r).unwrap(),
        "kubectl --context default port-forward -n demo --address 127.0.0.1 service/web 18080:80"
    );
    let sudo = K8sTarget {
        context: None,
        sudo: true,
    };
    let pod = K8sPortForwardRequest {
        kind: K8sKind::Pods,
        ..r.clone()
    };
    assert_eq!(
        port_forward_line(&sudo, &pod).unwrap(),
        "sudo kubectl port-forward -n demo --address 127.0.0.1 pod/web 18080:80"
    );
    for bad in [
        K8sPortForwardRequest {
            kind: K8sKind::ConfigMaps,
            ..r.clone()
        },
        K8sPortForwardRequest {
            local_port: 80,
            ..r.clone()
        },
        K8sPortForwardRequest {
            remote_port: 0,
            ..r.clone()
        },
        K8sPortForwardRequest {
            name: "web;id".into(),
            ..r.clone()
        },
        K8sPortForwardRequest {
            namespace: "-A".into(),
            ..r.clone()
        },
    ] {
        assert!(port_forward_line(&sudo, &bad).is_err(), "{bad:?}");
    }
}

// ---- secrets ----------------------------------------------------------------------

#[test]
fn secret_manifests_are_masked_before_the_ui() {
    let raw = include_str!("testdata/secrets_k3s.json");
    let list: Value = serde_json::from_str(raw).unwrap();
    for item in list["items"].as_array().unwrap() {
        let masked = serde_json::to_string(&mask_secret(item.clone())).unwrap();
        for leaked in ["czNjcjN0LVBAc3M=", "s3cr3t-P@ss", "YWRtaW4=", "tok-123"] {
            assert!(!masked.contains(leaked), "{leaked} in {masked}");
        }
    }
    let with_annotation = serde_json::json!({
        "metadata": {"name": "s", "annotations": {
            "kubectl.kubernetes.io/last-applied-configuration": "{\"stringData\":{\"p\":\"hunter2\"}}",
            "team": "web"
        }},
        "stringData": {"p": "hunter2"},
        "data": {"p": "aHVudGVyMg=="}
    });
    let m = mask_secret(with_annotation);
    let text = m.to_string();
    assert!(!text.contains("hunter2") && !text.contains("aHVudGVyMg=="));
    assert_eq!(m["metadata"]["annotations"]["team"], "web");
    assert_eq!(m["data"]["p"], "***");
}

#[test]
fn one_secret_value_is_decoded_on_request() {
    let raw = include_str!("testdata/secrets_k3s.json");
    let list: Value = serde_json::from_str(raw).unwrap();
    let item = list["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["metadata"]["name"] == "db-credentials")
        .unwrap()
        .to_string();
    let v = secret_value(&item, "password").unwrap();
    assert_eq!(v.text.as_deref(), Some("s3cr3t-P@ss"));
    assert_eq!(v.size, 11);
    assert_eq!(
        secret_value(&item, "nope").unwrap_err().code(),
        "k8s.not_found"
    );
    // Binary values are reported by size only.
    let bin = r#"{"data":{"k":"/w=="}}"#;
    let v = secret_value(bin, "k").unwrap();
    assert_eq!((v.text, v.size), (None, 1));
    assert!(check_key("tls.crt").is_ok());
    assert!(check_key("a b").is_err() && check_key("").is_err());
}

// ---- live check against a real cluster ----------------------------------------------

/// Runs the real scripts in a k3s container and parses what kubectl printed:
/// `JT_K8S_CONTAINER=st6a-k3s cargo test -p jafari-core remote::k8s -- --ignored`.
/// The container needs the demo objects of ADR-0028 («Проверка»).
#[test]
#[ignore = "needs a k3s container (JT_K8S_CONTAINER)"]
fn live_k3s() {
    let Ok(container) = std::env::var("JT_K8S_CONTAINER") else {
        return;
    };
    let run = |script: Script, kubeconfig: &str| {
        let line = script.command_line(SudoWrap::None).unwrap();
        let out = std::process::Command::new("docker")
            .args([
                "exec",
                "-e",
                &format!("KUBECONFIG={kubeconfig}"),
                &container,
            ])
            .args(["sh", "-c", &line])
            .output()
            .unwrap();
        (
            String::from_utf8_lossy(&out.stdout).into_owned(),
            String::from_utf8_lossy(&out.stderr).into_owned(),
            out.status.code(),
        )
    };
    let admin = "/etc/rancher/k3s/k3s.yaml";
    let t = K8sTarget::default();
    let (out, _, _) = run(overview_script(&t).unwrap(), admin);
    let o = parse_overview(&out, None, 0);
    assert_eq!(o.problem, None, "{out}");
    assert!(o.namespaces.contains(&"demo".to_owned()));

    for kind in [
        K8sKind::Namespaces,
        K8sKind::Nodes,
        K8sKind::Pods,
        K8sKind::Deployments,
        K8sKind::StatefulSets,
        K8sKind::DaemonSets,
        K8sKind::Jobs,
        K8sKind::CronJobs,
        K8sKind::Services,
        K8sKind::Ingresses,
        K8sKind::ConfigMaps,
        K8sKind::Secrets,
        K8sKind::PersistentVolumes,
        K8sKind::PersistentVolumeClaims,
        K8sKind::Events,
    ] {
        let (out, err, rc) = run(list_script(&t, kind, None).unwrap(), admin);
        assert_eq!(rc, Some(0), "{kind:?}: {err}");
        let n = match kind {
            K8sKind::Namespaces => namespaces(&out).unwrap().len(),
            K8sKind::Nodes => nodes(&out).unwrap().len(),
            K8sKind::Pods => pods(&out).unwrap().len(),
            K8sKind::Deployments | K8sKind::StatefulSets => workloads(&out, false).unwrap().len(),
            K8sKind::DaemonSets => workloads(&out, true).unwrap().len(),
            K8sKind::Jobs => jobs(&out).unwrap().len(),
            K8sKind::CronJobs => cronjobs(&out).unwrap().len(),
            K8sKind::Services => services(&out).unwrap().len(),
            K8sKind::Ingresses => ingresses(&out).unwrap().len(),
            K8sKind::ConfigMaps => configmaps(&out).unwrap().len(),
            K8sKind::Secrets => secrets(&out).unwrap().len(),
            K8sKind::PersistentVolumes => pvs(&out).unwrap().len(),
            K8sKind::PersistentVolumeClaims => pvcs(&out).unwrap().len(),
            K8sKind::Events => events(&out).unwrap().len(),
            K8sKind::HelmReleases => unreachable!(),
        };
        assert!(n > 0, "{kind:?}");
    }
    let web = obj(K8sKind::Deployments, Some("demo"), "web");
    let (out, _, rc) = run(describe_script(&t, &web).unwrap(), admin);
    assert_eq!(rc, Some(0));
    assert!(out.contains("Name:") && out.contains("web"));
    let (out, _, _) = run(history_script(&t, &web).unwrap(), admin);
    assert!(!rollout_history(&out).is_empty(), "{out}");
    let (out, _, _) = run(top_script(&t, true, None).unwrap(), admin);
    assert!(!top(&out, true, false).is_empty(), "{out}");
    let (out, _, _) = run(
        manifest_script(&t, &obj(K8sKind::Secrets, Some("demo"), "db-credentials")).unwrap(),
        admin,
    );
    assert_eq!(
        secret_value(&out, "password").unwrap().text.as_deref(),
        Some("s3cr3t-P@ss")
    );

    // Editing: the manifest staged in a file, diffed, then replaced.
    let stage = |name: &str, text: &str| {
        use std::io::Write;
        let path = format!("/tmp/{name}");
        let mut child = std::process::Command::new("docker")
            .args([
                "exec",
                "-i",
                &container,
                "sh",
                "-c",
                &format!("cat > {path}"),
            ])
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(text.as_bytes())
            .unwrap();
        assert!(child.wait().unwrap().success());
        path
    };
    let cm = obj(K8sKind::ConfigMaps, Some("demo"), "web-config");
    let (yaml, _, rc) = run(manifest_script(&t, &cm).unwrap(), admin);
    assert_eq!(rc, Some(0));
    let same = stage("jt-same.yaml", &yaml);
    let (out, err, rc) = run(diff_script(&t, &cm, &same).unwrap(), admin);
    assert_eq!(rc, Some(0), "{err}");
    assert!(out.trim().is_empty(), "{out}");
    let changed = stage(
        "jt-changed.yaml",
        &yaml.replace("\ndata:\n", "\ndata:\n  jt-edit: \"1\"\n"),
    );
    let (out, err, rc) = run(diff_script(&t, &cm, &changed).unwrap(), admin);
    assert_eq!(rc, Some(0), "{err}");
    assert!(out.contains("+  jt-edit: \"1\""), "{out}");
    // Another object in the file is refused before kubectl writes anything.
    let other = obj(K8sKind::ConfigMaps, Some("demo"), "kube-root-ca.crt");
    let (_, err, rc) = run(replace_script(&t, &other, &changed).unwrap(), admin);
    assert_eq!(rc, Some(3));
    assert_eq!(classify(&err, Some(3)).kind, K8sProblemKind::Invalid);
    // A read-only user may diff nothing and replace nothing.
    let (_, err, rc) = run(
        replace_script(&t, &cm, &changed).unwrap(),
        "/tmp/viewer.yaml",
    );
    assert_ne!(rc, Some(0));
    assert_eq!(
        classify(&err, rc.map(|c| c as u32)).kind,
        K8sProblemKind::Forbidden
    );
    let (_, err, rc) = run(replace_script(&t, &cm, &changed).unwrap(), admin);
    assert_eq!(rc, Some(0), "{err}");
    // The copy read before the replace is stale now.
    let (_, err, rc) = run(replace_script(&t, &cm, &same).unwrap(), admin);
    assert_eq!(
        classify(&err, rc.map(|c| c as u32)).kind,
        K8sProblemKind::Conflict
    );
    // Put it back as it was (without the stale resourceVersion).
    let (now, _, _) = run(manifest_script(&t, &cm).unwrap(), admin);
    let restored = stage("jt-restored.yaml", &now.replace("  jt-edit: \"1\"\n", ""));
    let (_, err, rc) = run(replace_script(&t, &cm, &restored).unwrap(), admin);
    assert_eq!(rc, Some(0), "{err}");

    // A read-only service account: RBAC is kubectl's, reported as such.
    let viewer = "/tmp/viewer.yaml";
    let (out, _, _) = run(overview_script(&t).unwrap(), viewer);
    let o = parse_overview(&out, None, 0);
    assert_eq!(o.context.as_deref(), Some("viewer"));
    assert_eq!(
        o.namespaces_problem.map(|p| p.kind),
        Some(K8sProblemKind::Forbidden)
    );
    let (_, err, rc) = run(
        delete_script(&t, &obj(K8sKind::Pods, Some("demo"), "crasher")).unwrap(),
        viewer,
    );
    assert_ne!(rc, Some(0));
    assert_eq!(
        classify(&err, rc.map(|c| c as u32)).kind,
        K8sProblemKind::Forbidden
    );
    let (out, _, _) = run(overview_script(&ctx("broken")).unwrap(), viewer);
    assert_eq!(
        parse_overview(&out, Some("broken"), 0)
            .problem
            .map(|p| p.kind),
        Some(K8sProblemKind::Unreachable)
    );
}
