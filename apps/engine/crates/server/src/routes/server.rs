//! The engine as something that other computers find, share and replace.
//!
//! Engines and desktops of all versions have to agree on what is here, on the
//! greeting and on nothing else. See the `remote` crate.

use crate::{
    app::App,
    glue::{Desktop, changed, usage},
    listen,
    web::{Access, Answer, Body as Takes, Call, Route, Way, Within, reply::with_status, sse},
};
use axum::body::Body;
use base::{Error, Result};
use http::{HeaderValue, StatusCode, header};
use hyper::upgrade::OnUpgrade;
use hyper_util::rt::TokioIo;
use remote::{About, PROTOCOL, UPGRADE, Usage};
use serde::Deserialize;
use std::sync::Arc;

pub fn routes() -> Vec<Route> {
    vec![
        Route::get("/api/server", Access::Native, follow).within(Within::Open),
        Route::post("/api/server/stop", Access::Native, stop).takes(Takes::Json(256)),
        Route::get("/api/server/connection", Access::Native, connection).within(Within::Open),
    ]
}

/// What the engine is and who uses it, for as long as somebody listens.
async fn follow(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Asked {
        r#as: Option<Who>,
    }
    #[derive(Deserialize, PartialEq)]
    #[serde(rename_all = "camelCase")]
    enum Who {
        Desktop,
        Onlooker,
    }
    let desktop = call.query::<Asked>()?.r#as == Some(Who::Desktop);
    let _desktop = desktop.then(|| app.desktops.arrive());
    Ok(sse::answer(call, Follow { app, told: None, _desktop }))
}

struct Follow {
    app: Arc<App>,
    told: Option<Usage>,
    _desktop: Option<Desktop>,
}

impl sse::Source for Follow {
    async fn next(&mut self) -> Result<sse::Event> {
        let usage = match self.told {
            None => usage(&self.app),
            Some(told) => changed(&self.app, told).await,
        };
        self.told = Some(usage);
        let App { version, engine, background, .. } = &*self.app;
        let (version, engine) = (version.clone(), engine.clone());
        let about = About {
            version,
            protocol: PROTOCOL,
            leads: true,
            optional_lead_limits: true,
            engine,
            background: *background,
            usage,
        };
        sse::Event::new("", "about", &about)
    }
}

async fn stop(app: Arc<App>, call: Call) -> Result<Answer> {
    #[derive(Deserialize)]
    struct Asked {
        /// Also if somebody uses it.
        anyway: bool,
    }
    let Asked { anyway } = call.json()?;
    if !anyway && !usage(&app).is_none() {
        return Err(Error::conflict("Somebody uses this engine.").code("in-use"));
    }
    tracing::info!(anyway, "somebody asked the engine to stop");
    app.stop.cancel();
    Ok(Answer::accepted())
}

/// Turn a request that knew the key into a connection that need not repeat it.
async fn connection(app: Arc<App>, mut call: Call) -> Result<Answer> {
    let upgrade = call.parts.extensions.remove::<OnUpgrade>();
    let Some(upgrade) = upgrade.filter(|_| call.header("upgrade") == Some(UPGRADE)) else {
        return Err(Error::invalid("This is not a connection."));
    };
    app.life.clone().spawn_graceful(async move {
        match upgrade.await {
            Ok(stream) => listen::converse(app, TokioIo::new(stream), Way::Greeted).await,
            Err(error) => tracing::debug!(%error, "a connection was given up"),
        }
    });
    let mut response = with_status(StatusCode::SWITCHING_PROTOCOLS, Body::empty());
    let headers = response.headers_mut();
    headers.insert(header::CONNECTION, HeaderValue::from_static("upgrade"));
    headers.insert(header::UPGRADE, HeaderValue::from_static(UPGRADE));
    Ok(Answer::Whole(response))
}
