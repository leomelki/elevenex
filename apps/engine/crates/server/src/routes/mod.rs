//! Everything the engine answers.
//!
//! Each file lists its own part of the table, so what a route is, who may use
//! it and what it does can be read in one place.

mod apps;
mod artefacts;
mod branches;
mod browser;
mod chat;
mod code;
mod commits;
mod events;
mod info;
mod leads;
mod mcp;
mod projects;
mod server;
mod sessions;
mod start;
mod stream;
mod tasks;
mod terminals;

use crate::web::Table;

pub fn table() -> Table {
    let parts = [
        info::routes(),
        server::routes(),
        events::routes(),
        projects::routes(),
        branches::routes(),
        tasks::routes(),
        leads::routes(),
        start::routes(),
        commits::routes(),
        sessions::routes(),
        chat::routes(),
        terminals::routes(),
        code::routes(),
        artefacts::routes(),
        browser::routes(),
        apps::routes(),
        mcp::routes(),
    ];
    Table::new(parts.into_iter().flatten().collect())
}

/// How much of a list to read, as queries say it.
#[derive(serde::Deserialize)]
struct Paging {
    #[serde(default = "Paging::usual")]
    limit: usize,
    cursor: Option<String>,
}
impl Paging {
    fn usual() -> usize {
        50
    }
}

#[cfg(test)]
mod tests {
    use super::table;
    use crate::web::{
        Access, Principal,
        clients::{Client, Role},
    };
    use base::{Millis, SessionId, TaskId};
    use http::Method;
    use std::sync::Arc;

    fn window(role: Role) -> Principal {
        let expires = Millis::now();
        Principal::Client(Arc::new(Client {
            role,
            scope: String::new(),
            expires,
            ended: Default::default(),
        }))
    }

    #[test]
    fn checkout_reads_allow_a_cold_scan_but_end_before_the_desktop_lease() {
        let routes = table();
        for (method, tail) in [
            (Method::GET, "git"),
            (Method::GET, "review/files"),
            (Method::GET, "review/file"),
            (Method::POST, "commit-preview"),
            (Method::GET, "close-preview"),
        ] {
            let path = format!("/api/desktop-workspace/tasks/7/{tail}");
            let (route, _) = routes.find(&method, &path).unwrap();
            let seconds = route.within.limit().unwrap().as_secs();
            assert!((121..180).contains(&seconds), "{path}");
        }
    }

    #[test]
    fn nobody_gets_more_than_the_table_says() {
        let table = table();
        let task = TaskId::from_row(7);
        let agent = Principal::Agent(SessionId::from_row(1));
        for route in table.routes() {
            let path = route.example();
            let (found, params) = table.find(&route.method, &path).expect(&path);
            assert!(std::ptr::eq(found, route), "{path} is answered by another route");
            let open = route.access == Access::Public;
            assert_eq!(route.allows(&Principal::Anyone, &params), open, "{path}");
            assert_eq!(
                route.allows(&agent, &params),
                open || route.access == Access::Agent,
                "{path}"
            );
            let desktop = route.allows(&Principal::Native, &params);
            assert_eq!(desktop, route.access != Access::Agent, "{path}");
            let window_may = matches!(route.access, Access::Workspace | Access::Review);
            assert_eq!(
                route.allows(&window(Role::Workspace), &params),
                open || window_may,
                "{path}"
            );
            let review = open || route.access == Access::Review;
            assert_eq!(route.allows(&window(Role::Review(task)), &params), review, "{path}");
            let other = window(Role::Review(TaskId::from_row(8)));
            assert_eq!(route.allows(&other, &params), open, "{path}");
        }
    }

    #[test]
    fn paths_have_one_spelling() {
        let table = table();
        let root = "/api/desktop-workspace/";
        for path in [
            "tasks/07",
            "tasks/0",
            "tasks/+7",
            "tasks/7/",
            "tasks/7//git",
            "tasks/7/../7/git",
            "tasks/%37",
            "tasks/7/review%2Ffiles",
            "tasks/9007199254740992",
            "Tasks/7",
        ] {
            assert!(table.find(&Method::GET, &format!("{root}{path}")).is_none(), "{path}");
        }
        assert!(table.find(&Method::HEAD, &format!("{root}tasks/7")).is_none());
        assert!(table.find(&Method::GET, &format!("{root}tasks/7")).is_some());
    }
}
