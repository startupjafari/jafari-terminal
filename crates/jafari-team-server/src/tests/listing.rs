//! Server-side paging of the admin lists (`http::listing`): every list route
//! keeps answering with the whole list without `?page=`, and with it returns
//! one page cut after the search, the filters and the sort.

use axum::http::StatusCode;
use jafari_team_proto::Member;
use jafari_team_proto::listing::Paged;
use serde_json::json;

use super::*;

#[tokio::test]
async fn members_page_searches_filters_sorts_and_counts_the_whole_list() {
    let (app, _) = App::new().await;
    let owner = app.owner_session().await;
    for (login, role) in [("alice", "member"), ("bob", "admin"), ("carol", "member")] {
        let body = json!({"login": login, "email": format!("{login}@acme.test"), "displayName": login.to_uppercase(), "role": role, "initialPassword": null});
        app.call(post(routes::ADMIN_MEMBERS, &body).bearer(&owner.token))
            .await
            .expect(StatusCode::OK);
    }

    // Without `page`: the whole list, as before.
    let all: Vec<Member> = app
        .call(get(routes::ADMIN_MEMBERS).bearer(&owner.token))
        .await
        .expect(StatusCode::OK)
        .json();
    let n = all.len() as u64;
    assert!(n >= 4);

    let page = |query: &str| {
        let token = owner.token.clone();
        let app = &app;
        let query = query.to_owned();
        async move {
            app.call(get(&format!("{}?{query}", routes::ADMIN_MEMBERS)).bearer(&token))
                .await
                .expect(StatusCode::OK)
                .json::<Paged<Member>>()
        }
    };

    let first = page("page=1&limit=2&sort=name&dir=desc").await;
    assert_eq!(
        (first.total, first.unfiltered, first.limit, first.page),
        (n, n, 2, 1)
    );
    assert_eq!(first.items.len(), 2);
    let mut names: Vec<String> = all.iter().map(|m| m.display_name.to_lowercase()).collect();
    names.sort();
    names.reverse();
    assert_eq!(first.items[0].display_name.to_lowercase(), names[0]);
    // Counts cover the whole list, whatever the page shows.
    assert_eq!(first.counts.get("active"), Some(&n));
    assert!(first.counts.get("privileged").copied().unwrap_or(0) >= 2);

    let found = page("page=1&q=ALI").await;
    assert_eq!(found.total, 1);
    assert_eq!(found.items[0].login, "alice");
    assert_eq!(found.unfiltered, n);

    let admins = page("page=1&role=admin").await;
    assert!(admins.items.iter().all(|m| m.role == Role::Admin));
    assert!(admins.items.iter().any(|m| m.login == "bob"));

    // A page past the end answers with the last one.
    let last = page("page=99&limit=3").await;
    assert_eq!(last.page, n.div_ceil(3) as u32);

    app.call(get(&format!("{}?page=1&sort=password", routes::ADMIN_MEMBERS)).bearer(&owner.token))
        .await
        .expect(StatusCode::BAD_REQUEST);
}
