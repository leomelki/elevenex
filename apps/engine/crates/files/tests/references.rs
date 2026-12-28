#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod support;

use base::SessionId;
use bytes::Bytes;
use files::{Attachments, Link, MediaKind, MediaSources, Root, Staging, Target, TreePath, What};
use std::{fs, path::Path};
use support::{Place, at, base64, link_folder};

const PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const WEBM: &[u8] = &[0x1a, 0x45, 0xdf, 0xa3, 0, 0];

fn forward(path: &Path) -> String {
    path.to_str().unwrap().replace('\\', "/")
}
/// As in `file:` URLs and in what agents write on Windows.
fn slashed(path: &Path) -> String {
    let path = forward(path);
    if path.starts_with('/') { path } else { format!("/{path}") }
}

#[tokio::test]
async fn links_lead_to_places_with_positions() {
    let place = Place::new().await;
    place.put("src/hello #.ts", "x");
    let file = place.task().join("src/hello #.ts");
    let encoded = slashed(&file).replace(' ', "%20").replace('#', "%23");
    for (link, line, column) in [
        ("./src/hello%20%23.ts:2:3".to_owned(), Some(2), Some(3)),
        (format!("file://{encoded}#L3C2"), Some(3), Some(2)),
        (format!("file://localhost{encoded}"), None, None),
        (format!("{}:7", slashed(&file)), Some(7), None),
        ("src/hello #.ts".to_owned(), None, None),
        ("src/hello #.ts#L2-L9".to_owned(), Some(2), None),
        (format!("../{}/src/hello #.ts", "task"), None, None),
    ] {
        let found =
            Link::follow(&place.root, &link).await.unwrap_or_else(|e| panic!("{link}: {e:?}"));
        assert!(
            matches!(&found.target, Target::Inside(path) if path.as_str() == "src/hello #.ts"),
            "{link}"
        );
        assert_eq!((found.line, found.column, found.kind), (line, column, What::File), "{link}");
    }
    let root = Link::follow(&place.root, ".").await.unwrap();
    assert!(
        matches!(root.target, Target::Inside(path) if path.is_root()) && root.kind == What::Folder
    );
}

#[tokio::test]
async fn a_link_outside_grants_only_what_it_names() {
    let place = Place::new().await;
    fs::write(place.outside().join("report%20#L2.md"), "literal").unwrap();
    let Target::Outside(folder) = Link::follow(&place.root, "../outside/").await.unwrap().target
    else {
        panic!()
    };
    assert_eq!(&folder.read(&at("secret.txt")).await.unwrap().bytes[..], b"secret");
    link_folder(&place.task(), &place.outside().join("back"));
    assert!(folder.list(&at("back"), None, 5).await.is_err());

    let Target::Outside(file) =
        Link::follow(&place.root, "../outside/secret.txt").await.unwrap().target
    else {
        panic!()
    };
    assert_eq!(&file.read(&TreePath::root()).await.unwrap().bytes[..], b"secret");
    assert!(file.read(&at("report%20#L2.md")).await.is_err());

    // Changes name a file exactly, never by a similar name or a position.
    let exact = forward(&place.outside().join("report%20#L2.md"));
    assert!(matches!(Link::exact(&place.root, &exact).await.unwrap().target, Target::Outside(_)));
    for inexact in ["../outside/secret.txt", "secret.txt:1", &forward(&place.outside())] {
        assert!(Link::exact(&place.root, inexact).await.is_err(), "{inexact}");
    }
    fs::create_dir(place.outside().join(".git")).unwrap();
    fs::write(place.outside().join(".git/config"), "x").unwrap();
    for refused in [
        "file://example.test/etc/passwd",
        "//server/share/file",
        "\\\\server\\share\\file",
        "https://example.com/a",
        "/%2Fserver/share",
        "",
        "a\0b",
        "../outside/.git/config",
        "missing.rs:3",
        "/",
    ] {
        assert!(Link::follow(&place.root, refused).await.is_err(), "{refused:?}");
    }
    if cfg!(windows) {
        for refused in
            ["C:", "C:/", "src:stream", "../outside/secret.txt:stream", "\\\\?\\C:\\Windows"]
        {
            assert!(Link::follow(&place.root, refused).await.is_err(), "{refused:?}");
        }
    }
}

#[tokio::test]
async fn media_comes_only_from_its_sources_and_is_what_it_says() {
    let place = Place::new().await;
    let pictures = place.dir.path().join("generated");
    fs::create_dir(&pictures).unwrap();
    fs::write(pictures.join("robot.png"), base64(PNG)).unwrap();
    fs::write(pictures.join("clip.webm"), WEBM).unwrap();
    fs::write(place.outside().join("image.png"), base64(PNG)).unwrap();
    place.put("clips/my shot.png", base64(PNG));
    place.put("clips/demo.webm", WEBM);
    place.put("fake.png", "<script>");
    place.put("video.txt", WEBM);
    link_folder(&place.outside(), &place.task().join("escape"));
    link_folder(&pictures, &place.task().join("linked"));
    let mut sources = MediaSources {
        checkout: place.root.clone(),
        attachments: None,
        pictures: vec![Root::open(&pictures).await.unwrap()],
    };
    for (reference, kind, content_type) in [
        ("clips/my shot.png".to_owned(), MediaKind::Picture, "image/png"),
        ("clips/my%20shot.png".to_owned(), MediaKind::Picture, "image/png"),
        (slashed(&place.task().join("clips/my shot.png")), MediaKind::Picture, "image/png"),
        ("clips/demo.webm#t=2,5".to_owned(), MediaKind::Video, "video/webm"),
        (forward(&pictures.join("robot.png")), MediaKind::Picture, "image/png"),
        ("linked/robot.png".to_owned(), MediaKind::Picture, "image/png"),
    ] {
        let media = sources.open(&reference).await.unwrap_or_else(|e| panic!("{reference}: {e:?}"));
        assert_eq!((media.kind, media.content_type), (kind, content_type), "{reference}");
    }
    for refused in [
        "../outside/image.png".to_owned(),
        "escape/image.png".to_owned(),
        forward(&place.outside().join("image.png")),
        "missing.png".to_owned(),
        "fake.png".to_owned(),
        "video.txt".to_owned(),
        "linked/clip.webm".to_owned(),
        "https://example.com/image.png".to_owned(),
        "//server/share/image.png".to_owned(),
        "clips".to_owned(),
    ] {
        let error = sources.open(&refused).await.unwrap_err();
        assert!(
            error.has_code("media-unavailable") || error.has_code("not-a-file"),
            "{refused}: {error:?}"
        );
    }

    let data = place.dir.path().join("data");
    let attachments =
        Attachments::new(data.join("attachments"), Staging::new(data.join("uploads")));
    let (mine, other) = (SessionId::from_row(2), SessionId::from_row(3));
    assert!(attachments.root(mine).await.unwrap().is_none());
    let body = futures_util::stream::iter([Ok::<_, std::io::Error>(Bytes::from_static(WEBM))]);
    let file = attachments.add(mine, "../my recording.webm", body, Some(6)).await.unwrap();
    assert_eq!((file.name.as_str(), file.size), ("_my_recording.webm", 6));
    let path = file.path.to_str().unwrap();
    assert!(sources.open(path).await.is_err());
    sources.attachments = attachments.root(mine).await.unwrap();
    assert_eq!(sources.open(path).await.unwrap().kind, MediaKind::Video);
    let body = futures_util::stream::iter([Ok::<_, std::io::Error>(Bytes::from_static(b"x"))]);
    attachments.add(other, "x.txt", body, None).await.unwrap();
    sources.attachments = attachments.root(other).await.unwrap();
    assert!(sources.open(path).await.is_err(), "another conversation's attachment");
}
