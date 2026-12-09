//! SCIM 2.0: what Entra ID and Okta really send, in the order they send it.

use axum::http::{Method, StatusCode};
use jafari_team_proto::phase2::{ScimStatus, ScimTokenIssued, routes as p};
use jafari_team_proto::{Device, IssuedCertificate, Member, PolicySubjects};
use serde_json::{Value, json};

use super::access::{assert_revoked, audit_log, krl_bytes};
use super::*;

const USER: &str = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP: &str = "urn:ietf:params:scim:schemas:core:2.0:Group";
const PATCH: &str = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const ERROR: &str = "urn:ietf:params:scim:api:messages:2.0:Error";
const LIST: &str = "urn:ietf:params:scim:api:messages:2.0:ListResponse";

struct Idp<'a> {
    app: &'a App,
    token: String,
}

impl Idp<'_> {
    fn call(&self, method: Method, path: &str, body: Option<Value>) -> Call {
        let call = match body {
            // Providers send `application/scim+json`.
            Some(b) => Call {
                method: Some(method),
                path: path.to_owned(),
                ..Default::default()
            }
            .raw(
                "application/scim+json; charset=utf-8",
                b.to_string().as_bytes(),
            ),
            None => Call {
                method: Some(method),
                path: path.to_owned(),
                ..Default::default()
            },
        };
        call.bearer(&self.token)
    }
    async fn get(&self, path: &str) -> Reply {
        self.app.call(self.call(Method::GET, path, None)).await
    }
    async fn post(&self, path: &str, body: Value) -> Reply {
        self.app
            .call(self.call(Method::POST, path, Some(body)))
            .await
    }
    async fn patch(&self, path: &str, operations: Value) -> Reply {
        self.app
            .call(self.call(
                Method::PATCH,
                path,
                Some(json!({"schemas": [PATCH], "Operations": operations})),
            ))
            .await
    }
    async fn put(&self, path: &str, body: Value) -> Reply {
        self.app
            .call(self.call(Method::PUT, path, Some(body)))
            .await
    }
    async fn delete(&self, path: &str) -> Reply {
        self.app.call(self.call(Method::DELETE, path, None)).await
    }
}

async fn idp<'a>(app: &'a App, owner: &Session) -> Idp<'a> {
    let issued: ScimTokenIssued = app
        .call(post(p::ADMIN_SCIM_TOKEN, &json!({})).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(issued.base_url, "https://team.acme.test/scim/v2");
    Idp {
        app,
        token: issued.token,
    }
}

fn user(id: &str) -> String {
    format!("/scim/v2/Users/{id}")
}

fn group(id: &str) -> String {
    format!("/scim/v2/Groups/{id}")
}

fn filter(resource: &str, expression: &str) -> String {
    let encoded: String = url::form_urlencoded::byte_serialize(expression.as_bytes()).collect();
    format!("/scim/v2/{resource}?filter={encoded}")
}

#[track_caller]
fn scim_error(reply: &Reply, status: StatusCode, scim_type: Option<&str>) {
    assert_eq!(reply.status, status, "{}", reply.text());
    let body = reply.value();
    assert_eq!(body["schemas"], json!([ERROR]));
    assert_eq!(body["status"], status.as_u16().to_string());
    assert!(body["detail"].is_string());
    if let Some(t) = scim_type {
        assert_eq!(body["scimType"], t);
    }
    assert!(
        reply.headers["content-type"]
            .to_str()
            .unwrap()
            .starts_with("application/scim+json")
    );
}

#[tokio::test]
async fn the_scim_token_is_the_owners_to_give_and_take() {
    let (app, store) = App::new().await;
    let owner = app.owner_session().await;
    let (_, admin) = app.member("admin", Role::Admin).await;
    let (_, auditor) = app.member("auditor", Role::Auditor).await;

    // Off until a token exists.
    let status: ScimStatus = app
        .call(get(p::ADMIN_SCIM).bearer(&admin.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(!status.enabled && status.token_created_at.is_none());
    app.call(get(p::ADMIN_SCIM).bearer(&auditor.token))
        .await
        .expect(StatusCode::FORBIDDEN);
    let closed = app.call(get(p::SCIM_USERS).bearer("jtscim_guess")).await;
    scim_error(&closed, StatusCode::UNAUTHORIZED, None);
    assert!(closed.headers.contains_key("www-authenticate"));
    scim_error(
        &app.call(get(p::SCIM_USERS)).await,
        StatusCode::UNAUTHORIZED,
        None,
    );
    // A member's session is not a SCIM token.
    scim_error(
        &app.call(get(p::SCIM_USERS).bearer(&owner.token)).await,
        StatusCode::UNAUTHORIZED,
        None,
    );

    app.call(post(p::ADMIN_SCIM_TOKEN, &json!({})).bearer(&admin.token))
        .await
        .expect(StatusCode::FORBIDDEN);
    let first = idp(&app, &owner).await;
    first.get(p::SCIM_USERS).await.expect(StatusCode::OK);
    // Only a hash is kept.
    let at_rest = store.with(|s| format!("{:?}", s.space)).await;
    assert!(!at_rest.contains(&first.token));
    let status: ScimStatus = app
        .call(get(p::ADMIN_SCIM).bearer(&owner.token))
        .await
        .json();
    assert!(status.enabled && status.token_last_used_at.is_some());
    assert_eq!(
        (status.users, status.groups),
        (0, 0),
        "nobody is managed yet"
    );

    // Rotation: the old token dies at once.
    let second = idp(&app, &owner).await;
    scim_error(
        &first.get(p::SCIM_USERS).await,
        StatusCode::UNAUTHORIZED,
        None,
    );
    second.get(p::SCIM_USERS).await.expect(StatusCode::OK);
    app.call(delete(p::ADMIN_SCIM_TOKEN).bearer(&admin.token))
        .await
        .expect(StatusCode::FORBIDDEN);
    app.call(delete(p::ADMIN_SCIM_TOKEN).bearer(&owner.token))
        .await
        .expect(StatusCode::NO_CONTENT);
    scim_error(
        &second.get(p::SCIM_USERS).await,
        StatusCode::UNAUTHORIZED,
        None,
    );
    let log = audit_log(&app, &owner.token, "limit=50").await;
    for kind in [
        "scim.token.create",
        "scim.token.rotate",
        "scim.token.delete",
    ] {
        assert!(log.items.iter().any(|r| r.kind == kind), "{kind}");
    }
}

#[tokio::test]
async fn discovery_documents_say_what_is_supported() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let idp = idp(&app, &owner).await;
    let config = idp
        .get(p::SCIM_SERVICE_PROVIDER_CONFIG)
        .await
        .expect(StatusCode::OK);
    assert!(
        config.headers["content-type"]
            .to_str()
            .unwrap()
            .starts_with("application/scim+json")
    );
    let config = config.value();
    assert_eq!(config["patch"]["supported"], true);
    assert_eq!(config["filter"]["supported"], true);
    assert_eq!(config["bulk"]["supported"], false);
    assert_eq!(
        config["authenticationSchemes"][0]["type"],
        "oauthbearertoken"
    );
    let types = idp.get(p::SCIM_RESOURCE_TYPES).await.value();
    assert_eq!(types["totalResults"], 2);
    assert_eq!(types["Resources"][0]["endpoint"], "/Users");
    assert_eq!(
        idp.get("/scim/v2/ResourceTypes/Group").await.value()["schema"],
        GROUP
    );
    let schemas = idp.get(p::SCIM_SCHEMAS).await.value();
    assert_eq!(schemas["Resources"][0]["id"], USER);
    idp.get(&format!("/scim/v2/Schemas/{USER}"))
        .await
        .expect(StatusCode::OK);
    scim_error(
        &idp.get("/scim/v2/Schemas/nope").await,
        StatusCode::NOT_FOUND,
        None,
    );
    // An unknown SCIM path is a JSON error, not the admin's HTML.
    let lost = idp.get("/scim/v2/Bulk").await;
    assert_eq!(lost.status, StatusCode::NOT_FOUND);
    assert!(!lost.text().contains("<html"));
}

/// Entra ID: probe → filter → POST → PATCH (strings for booleans,
/// capitalised ops) → groups with `value` lists → soft delete → hard delete.
#[tokio::test]
async fn entra_id_provisions_updates_and_offboards() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    let idp = idp(&app, &owner).await;
    app.policy(
        &owner,
        &PolicyInput {
            subjects: PolicySubjects {
                idp_groups: vec!["SRE".into()],
                ..Default::default()
            },
            ..policy_for_roles("sre", &[], &[Environment::Production])
        },
    )
    .await;

    // "Test connection": a filter for a user that cannot exist.
    let probe = idp
        .get(&filter(
            "Users",
            "userName eq \"6f1c9a1e-0d4b-4f6e-9a57-3a3f0c1d2b7e\"",
        ))
        .await
        .expect(StatusCode::OK)
        .value();
    assert_eq!(probe["schemas"], json!([LIST]));
    assert_eq!(probe["totalResults"], 0);
    assert_eq!(probe["Resources"], json!([]));

    // Is she there? No → create.
    let looked = idp
        .get(&filter("Users", "userName eq \"Alice.Liddell@acme.test\""))
        .await
        .value();
    assert_eq!(looked["totalResults"], 0);
    let created = idp
        .post(
            p::SCIM_USERS,
            json!({
                "schemas": [USER, "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User"],
                "externalId": "0a21f0f2-8d2a-4f8e-bf98-7e4c5b5c7ed3",
                "userName": "Alice.Liddell@acme.test",
                "active": true,
                "displayName": "Alice Liddell",
                "emails": [{"primary": true, "type": "work", "value": "alice.liddell@acme.test"}],
                "meta": {"resourceType": "User"},
                "name": {"formatted": "Alice Liddell", "familyName": "Liddell", "givenName": "Alice"},
                "title": "Engineer",
                "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User": {"department": "R&D"},
            }),
        )
        .await
        .expect(StatusCode::CREATED);
    assert!(
        created.headers["location"]
            .to_str()
            .unwrap()
            .starts_with("https://team.acme.test/scim/v2/Users/")
    );
    let alice = created.value();
    let id = alice["id"].as_str().unwrap().to_owned();
    assert_eq!(alice["userName"], "Alice.Liddell@acme.test");
    assert_eq!(alice["active"], true);
    assert_eq!(alice["externalId"], "0a21f0f2-8d2a-4f8e-bf98-7e4c5b5c7ed3");
    assert_eq!(alice["emails"][0]["value"], "alice.liddell@acme.test");
    assert_eq!(alice["meta"]["resourceType"], "User");
    let member: Member = app
        .call(get(&path(routes::ADMIN_MEMBER, &id)).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(
        (member.login.as_str(), member.role, member.active),
        ("alice-liddell", Role::Member, true)
    );
    // Found now, whatever the case; a second POST is a conflict.
    let found = idp
        .get(&filter("Users", "userName eq \"alice.liddell@ACME.test\""))
        .await
        .value();
    assert_eq!(found["totalResults"], 1);
    assert_eq!(found["Resources"][0]["id"], id.as_str());
    assert_eq!(
        idp.get(&filter(
            "Users",
            "externalId eq \"0a21f0f2-8d2a-4f8e-bf98-7e4c5b5c7ed3\""
        ))
        .await
        .value()["totalResults"],
        1
    );
    scim_error(
        &idp.post(
            p::SCIM_USERS,
            json!({"schemas": [USER], "userName": "alice.liddell@acme.test"}),
        )
        .await,
        StatusCode::CONFLICT,
        Some("uniqueness"),
    );
    idp.get(&user(&id)).await.expect(StatusCode::OK);

    // She signs in and gets to work.
    let session = app.session_for(&id).await;
    let (device, key): (Device, _) = app.register_device(&session, "laptop").await;
    assert_eq!(
        app.request_certificate(&session, &device, &key)
            .await
            .code(),
        "no_access"
    );

    // A group arrives, then its members (Entra adds them in a second call).
    let sre = idp
        .post(
            p::SCIM_GROUPS,
            json!({"schemas": [GROUP], "externalId": "9d2c", "displayName": "SRE", "members": []}),
        )
        .await
        .expect(StatusCode::CREATED)
        .value();
    let gid = sre["id"].as_str().unwrap().to_owned();
    assert_eq!(
        idp.get(&format!(
            "{}&excludedAttributes=members",
            filter("Groups", "displayName eq \"SRE\"")
        ))
        .await
        .value()["Resources"][0]
            .get("members"),
        None
    );
    idp.patch(
        &group(&gid),
        json!([{"op": "Add", "path": "members", "value": [{"value": id}]}]),
    )
    .await
    .expect(StatusCode::OK);
    let read = idp.get(&group(&gid)).await.value();
    assert_eq!(read["members"][0]["value"], id.as_str());
    assert_eq!(
        idp.get(&user(&id)).await.value()["groups"][0]["display"],
        "SRE"
    );
    // The group is what the policy names: access follows.
    let issued: IssuedCertificate = app
        .request_certificate(&session, &device, &key)
        .await
        .expect(StatusCode::OK)
        .json();
    assert_eq!(issued.principals, ["env-prod"]);

    // An attribute update, Entra style.
    let patched = idp
        .patch(
            &user(&id),
            json!([
                {"op": "Replace", "path": "displayName", "value": "Alice L."},
                {"op": "Add", "path": "name.givenName", "value": "Alice"},
                {"op": "Replace", "path": "emails[type eq \"work\"].value", "value": "alice@acme.test"},
                {"op": "Add", "path": "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department", "value": "Ops"},
            ]),
        )
        .await
        .expect(StatusCode::OK)
        .value();
    assert_eq!(patched["displayName"], "Alice L.");
    assert_eq!(patched["emails"][0]["value"], "alice@acme.test");
    assert_eq!(patched["active"], true);

    // Removed from the group (members listed in `value`): access ends with
    // the next certificate.
    idp.patch(
        &group(&gid),
        json!([{"op": "Remove", "path": "members", "value": [{"value": id}]}]),
    )
    .await
    .expect(StatusCode::OK);
    assert_eq!(
        app.request_certificate(&session, &device, &key)
            .await
            .code(),
        "no_access"
    );
    idp.patch(
        &group(&gid),
        json!([{"op": "Add", "path": "members", "value": [{"value": id}]}]),
    )
    .await
    .expect(StatusCode::OK);

    // Disabled in the directory: `"False"` as a string. Offboarding.
    let off = idp
        .patch(
            &user(&id),
            json!([{"op": "Replace", "path": "active", "value": "False"}]),
        )
        .await
        .expect(StatusCode::OK)
        .value();
    assert_eq!(off["active"], false);
    app.call(get(routes::ME).bearer(&session.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    assert_revoked(&krl_bytes(&app).await, &issued.certificate, true);
    let devices: Vec<Device> = app
        .call(get(&format!("{}?memberId={id}", routes::ADMIN_DEVICES)).bearer(&owner.token))
        .await
        .json();
    assert_eq!(devices[0].status, jafari_team_proto::DeviceStatus::Disabled);
    // Entra repeats itself; that is not an error.
    idp.patch(
        &user(&id),
        json!([{"op": "Replace", "path": "active", "value": "False"}]),
    )
    .await
    .expect(StatusCode::OK);

    // Re-enabled, then removed for good.
    let on = idp
        .patch(
            &user(&id),
            json!([{"op": "Replace", "path": "active", "value": "True"}]),
        )
        .await
        .value();
    assert_eq!(on["active"], true);
    let session = app.session_for(&id).await;
    app.call(get(routes::ME).bearer(&session.token))
        .await
        .expect(StatusCode::OK);
    assert_eq!(idp.delete(&user(&id)).await.status, StatusCode::NO_CONTENT);
    app.call(get(routes::ME).bearer(&session.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    scim_error(&idp.get(&user(&id)).await, StatusCode::NOT_FOUND, None);
    scim_error(&idp.delete(&user(&id)).await, StatusCode::NOT_FOUND, None);
    assert_eq!(
        idp.get(&filter("Users", "userName eq \"Alice.Liddell@acme.test\""))
            .await
            .value()["totalResults"],
        0
    );
    assert_eq!(idp.get(&group(&gid)).await.value()["members"], json!([]));
    // Never erased: the audit log still knows her.
    let kept: Member = app
        .call(get(&path(routes::ADMIN_MEMBER, &id)).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    assert!(!kept.active);
    // Hired again: the same account comes back.
    let back = idp
        .post(
            p::SCIM_USERS,
            json!({"schemas": [USER], "userName": "alice@acme.test", "active": true}),
        )
        .await
        .expect(StatusCode::CREATED)
        .value();
    assert_eq!(back["id"], id.as_str());

    idp.delete(&group(&gid))
        .await
        .expect(StatusCode::NO_CONTENT);
    scim_error(&idp.get(&group(&gid)).await, StatusCode::NOT_FOUND, None);

    // All of it is in the audit log, as the server's own records.
    let log = audit_log(&app, &owner.token, "limit=200").await;
    for kind in [
        "scim.user.create",
        "scim.user.update",
        "scim.user.deactivate",
        "scim.user.activate",
        "scim.user.delete",
        "scim.group.create",
        "scim.group.update",
        "scim.group.delete",
        "member.deactivate",
        "member.revoke",
    ] {
        let record = log.items.iter().find(|r| r.kind == kind);
        assert!(record.is_some(), "{kind}");
        assert_eq!(record.unwrap().source, "server");
    }
    let off = log
        .items
        .iter()
        .find(|r| r.kind == "member.deactivate")
        .unwrap();
    assert_eq!(off.details["via"], "scim");
}

/// Okta: filter → POST with a password it must not get to set → path-less
/// PATCH objects → PUT for profile pushes → groups by PUT and by
/// `members[value eq …]` paths.
#[tokio::test]
async fn okta_provisions_updates_and_offboards() {
    let (app, store) = App::new().await;
    let owner = app.owner_session().await;
    let idp = idp(&app, &owner).await;

    assert_eq!(
        idp.get(&format!(
            "{}&startIndex=1&count=100",
            filter("Users", "userName eq \"bob@acme.test\"")
        ))
        .await
        .value()["totalResults"],
        0
    );
    let bob = idp
        .post(
            p::SCIM_USERS,
            json!({
                "schemas": [USER],
                "userName": "bob@acme.test",
                "name": {"givenName": "Bob", "familyName": "Builder"},
                "emails": [{"primary": true, "value": "bob@acme.test", "type": "work"}],
                "displayName": "Bob Builder",
                "locale": "en-US",
                "externalId": "00u1abcd",
                "groups": [],
                "password": "Sup3rSecret!",
                "active": true,
            }),
        )
        .await
        .expect(StatusCode::CREATED)
        .value();
    let id = bob["id"].as_str().unwrap().to_owned();
    assert_eq!(bob.get("password"), None);
    // A password pushed by the provider is not a way into a local account.
    let row = store
        .with(|s| s.members.iter().find(|m| m.id == id).cloned().unwrap())
        .await;
    assert_eq!(row.password_hash, None);
    assert_eq!(row.role, Role::Member);

    // Profile push: PUT of the whole resource.
    let put = idp
        .put(
            &user(&id),
            json!({
                "schemas": [USER],
                "id": id,
                "userName": "bob@acme.test",
                "name": {"givenName": "Robert", "familyName": "Builder"},
                "emails": [{"primary": true, "value": "bob@acme.test", "type": "work"}],
                "active": true,
            }),
        )
        .await
        .expect(StatusCode::OK)
        .value();
    assert_eq!(put["displayName"], "Robert Builder");

    // Groups: created with members, renamed and changed by PATCH.
    let g = idp
        .post(
            p::SCIM_GROUPS,
            json!({"schemas": [GROUP], "displayName": "Engineering",
                   "members": [{"value": id, "display": "bob@acme.test"}]}),
        )
        .await
        .expect(StatusCode::CREATED)
        .value();
    let gid = g["id"].as_str().unwrap().to_owned();
    let groups_of_bob = || async {
        store
            .with(|s| {
                s.members
                    .iter()
                    .find(|m| m.id == id)
                    .unwrap()
                    .idp_groups
                    .clone()
            })
            .await
    };
    assert_eq!(groups_of_bob().await, ["Engineering"]);
    scim_error(
        &idp.post(
            p::SCIM_GROUPS,
            json!({"schemas": [GROUP], "displayName": "Engineering"}),
        )
        .await,
        StatusCode::CONFLICT,
        Some("uniqueness"),
    );
    idp.patch(
        &group(&gid),
        json!([{"op": "replace", "value": {"id": gid, "displayName": "Platform"}}]),
    )
    .await
    .expect(StatusCode::OK);
    assert_eq!(groups_of_bob().await, ["Platform"]);
    idp.patch(
        &group(&gid),
        json!([{"op": "remove", "path": format!("members[value eq \"{id}\"]")}]),
    )
    .await
    .expect(StatusCode::OK);
    assert!(groups_of_bob().await.is_empty());
    idp.patch(
        &group(&gid),
        json!([{"op": "add", "path": "members", "value": [{"value": id, "display": "bob@acme.test"}]}]),
    )
    .await
    .expect(StatusCode::OK);
    // Full replacement.
    let replaced = idp
        .put(
            &group(&gid),
            json!({"schemas": [GROUP], "displayName": "Platform", "members": []}),
        )
        .await
        .expect(StatusCode::OK)
        .value();
    assert_eq!(replaced["members"], json!([]));
    assert!(groups_of_bob().await.is_empty());
    scim_error(
        &idp.patch(
            &group(&gid),
            json!([{"op": "add", "path": "members", "value": [{"value": "no-such-user"}]}]),
        )
        .await,
        StatusCode::BAD_REQUEST,
        Some("invalidValue"),
    );

    // Deactivation: a path-less replace with a real boolean.
    let session = app.session_for(&id).await;
    let off = idp
        .patch(
            &user(&id),
            json!([{"op": "replace", "value": {"active": false}}]),
        )
        .await
        .expect(StatusCode::OK)
        .value();
    assert_eq!(off["active"], false);
    app.call(get(routes::ME).bearer(&session.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);
    // Okta keeps deactivated users and may reactivate them.
    assert_eq!(
        idp.get(&filter("Users", "userName eq \"bob@acme.test\""))
            .await
            .value()["Resources"][0]["active"],
        false
    );
    let on = idp
        .patch(
            &user(&id),
            json!([{"op": "replace", "value": {"active": true}}]),
        )
        .await
        .value();
    assert_eq!(on["active"], true);
}

#[tokio::test]
async fn scim_cannot_take_the_space_over_or_break_it() {
    let (app, store) = App::new().await;
    let owner = app.owner_session().await;
    let (admin_row, admin) = app.member("admin", Role::Admin).await;
    let idp = idp(&app, &owner).await;

    // Existing members are found by their address and adopted on first write.
    let found = idp
        .get(&filter("Users", &format!("userName eq \"{OWNER_EMAIL}\"")))
        .await
        .value();
    assert_eq!(found["totalResults"], 1);
    assert_eq!(found["Resources"][0]["id"], app.owner_id.as_str());

    // The last owner cannot be switched off or deleted by the directory.
    let off = json!([{"op": "replace", "path": "active", "value": false}]);
    scim_error(
        &idp.patch(&user(&app.owner_id), off.clone()).await,
        StatusCode::CONFLICT,
        None,
    );
    scim_error(
        &idp.delete(&user(&app.owner_id)).await,
        StatusCode::CONFLICT,
        None,
    );
    app.call(get(routes::ME).bearer(&owner.token))
        .await
        .expect(StatusCode::OK);
    // Roles are not the directory's to give: whatever it sends, a created
    // user is a member, and an adopted administrator keeps exactly its role.
    let sneaky = idp
        .post(
            p::SCIM_USERS,
            json!({"schemas": [USER], "userName": "mallory@acme.test",
                   "roles": [{"value": "owner"}], "role": "owner", "userType": "owner",
                   "entitlements": [{"value": "admin"}]}),
        )
        .await
        .expect(StatusCode::CREATED)
        .value();
    let mallory = sneaky["id"].as_str().unwrap().to_owned();
    idp.patch(
        &user(&mallory),
        json!([{"op": "replace", "value": {"role": "owner", "roles": [{"value": "admin"}]}}]),
    )
    .await
    .expect(StatusCode::OK);
    idp.patch(
        &user(&admin_row.id),
        json!([{"op": "replace", "path": "displayName", "value": "Ada"}]),
    )
    .await
    .expect(StatusCode::OK);
    let roles = store
        .with(|s| {
            s.members
                .iter()
                .map(|m| (m.login.clone(), m.role))
                .collect::<Vec<_>>()
        })
        .await;
    assert!(roles.contains(&("mallory".into(), Role::Member)));
    assert!(roles.contains(&("admin".into(), Role::Admin)));
    // An administrator who leaves the company is offboarded like anybody.
    idp.patch(&user(&admin_row.id), off)
        .await
        .expect(StatusCode::OK);
    app.call(get(routes::ME).bearer(&admin.token))
        .await
        .expect(StatusCode::UNAUTHORIZED);

    // Malformed input gets SCIM errors, never a 500 or the admin's HTML.
    let raw = |body: &str| {
        Call {
            method: Some(Method::POST),
            path: p::SCIM_USERS.to_owned(),
            ..Default::default()
        }
        .raw("application/scim+json", body.as_bytes())
        .bearer(&idp.token)
    };
    scim_error(
        &app.call(raw("{not json")).await,
        StatusCode::BAD_REQUEST,
        Some("invalidSyntax"),
    );
    scim_error(
        &app.call(raw("[]")).await,
        StatusCode::BAD_REQUEST,
        Some("invalidSyntax"),
    );
    for bad in [
        json!({"schemas": [USER]}),
        json!({"schemas": [USER], "userName": "no-address"}),
        json!({"schemas": [USER], "userName": "x@acme.test", "active": "maybe"}),
        json!({"schemas": [USER], "userName": 5}),
    ] {
        scim_error(
            &idp.post(p::SCIM_USERS, bad).await,
            StatusCode::BAD_REQUEST,
            Some("invalidValue"),
        );
    }
    scim_error(
        &idp.get(&filter("Users", "userName co \"a\"")).await,
        StatusCode::BAD_REQUEST,
        Some("invalidFilter"),
    );
    scim_error(
        &idp.get(&filter("Users", "userName eq a")).await,
        StatusCode::BAD_REQUEST,
        Some("invalidFilter"),
    );
    scim_error(
        &idp.patch(
            &user(&mallory),
            json!([{"op": "explode", "path": "active"}]),
        )
        .await,
        StatusCode::BAD_REQUEST,
        Some("invalidSyntax"),
    );
    assert_eq!(
        idp.post(&user(&mallory), json!({})).await.status,
        StatusCode::METHOD_NOT_ALLOWED
    );
    scim_error(
        &idp.patch(&user("missing"), json!([])).await,
        StatusCode::NOT_FOUND,
        None,
    );
    // Another member's address cannot be claimed.
    scim_error(
        &idp.patch(
            &user(&mallory),
            json!([{"op": "replace", "path": "userName", "value": OWNER_EMAIL}]),
        )
        .await,
        StatusCode::CONFLICT,
        Some("uniqueness"),
    );

    // Pagination.
    for i in 0..5 {
        idp.post(
            p::SCIM_USERS,
            json!({"schemas": [USER], "userName": format!("user{i}@acme.test")}),
        )
        .await
        .expect(StatusCode::CREATED);
    }
    let page = idp.get("/scim/v2/Users?startIndex=3&count=2").await.value();
    assert_eq!(page["totalResults"], 8);
    assert_eq!(page["startIndex"], 3);
    assert_eq!(page["itemsPerPage"], 2);
    assert_eq!(page["Resources"].as_array().unwrap().len(), 2);
    let none = idp
        .get("/scim/v2/Users?startIndex=100&count=0")
        .await
        .value();
    assert_eq!(none["Resources"], json!([]));
    assert_eq!(none["totalResults"], 8);
}
