//! Only the fixed output of the production Angular phone target can be packaged.
use std::{
    env, fs, io,
    path::{Path, PathBuf},
};

fn collect(root: &Path, dir: &Path, assets: &mut Vec<String>) -> io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let kind = entry.file_type()?;
        if kind.is_symlink() {
            return Err(io::Error::other("linked phone asset"));
        }
        if kind.is_dir() {
            collect(root, &path, assets)?;
            continue;
        }
        let name =
            path.strip_prefix(root).map_err(io::Error::other)?.to_string_lossy().replace('\\', "/");
        if !kind.is_file()
            || !name.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_./".contains(&c))
            || name.ends_with(".map")
        {
            return Err(io::Error::other("unexpected phone asset"));
        }
        let ext = name.rsplit('.').next().unwrap_or_default();
        if matches!(ext, "js" | "css") {
            let stem = name.split_once('.').map(|(s, _)| s).unwrap_or_default();
            if !stem.split_once('-').is_some_and(|(prefix, hash)| {
                matches!((prefix, ext), ("main" | "chunk", "js") | ("styles", "css"))
                    && hash.len() == 8
                    && hash.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
            }) {
                return Err(io::Error::other("unhashed phone code"));
            }
        } else if name != "index.html"
            && name != "manifest.webmanifest"
            && !matches!(ext, "png" | "ico" | "jpg" | "webp" | "woff2" | "woff" | "ttf" | "svg")
        {
            continue;
        }
        if entry.metadata()?.len() > 16 << 20 || assets.len() >= 1024 {
            return Err(io::Error::other("oversize phone bundle"));
        }
        assets.push(name);
    }
    Ok(())
}

fn bundle(root: &Path, out: &Path) -> io::Result<String> {
    if root.symlink_metadata()?.is_symlink() {
        return Err(io::Error::other("linked phone directory"));
    }
    let mut assets = Vec::new();
    collect(root, root, &mut assets)?;
    assets.sort();
    let index = fs::read_to_string(root.join("index.html"))?;
    if index.len() > 1 << 20
        || !index.to_ascii_lowercase().contains("ngcspnonce=\"__elevenex_phone_nonce__\"")
        || !index.contains("<ex-phone-root")
        || !index.contains("</head>")
        || index.contains("elevenex-connect")
        || !["main-", "styles-"].iter().all(|prefix| {
            assets.iter().any(|name| name.starts_with(prefix) && index.contains(name))
        })
        || ![
            "icons/phone-180.png",
            "icons/phone-192.png",
            "icons/phone-512.png",
            "fonts/instrument-sans.woff2",
            "manifest.webmanifest",
        ]
        .iter()
        .all(|required| assets.iter().any(|s| s == required))
    {
        return Err(io::Error::other("incomplete phone build"));
    }
    let mut source = String::from("static ASSETS: &[(&str, &[u8])] = &[\n");
    for (i, name) in assets.iter().enumerate() {
        fs::copy(root.join(name), out.join(format!("asset-{i}")))?;
        source.push_str(&format!("(\"/{name}\",include_bytes!(\"asset-{i}\")),\n"));
    }
    source.push_str("];");
    Ok(source)
}

fn main() -> io::Result<()> {
    let root = Path::new("../../../desktop/phone");
    println!("cargo:rerun-if-changed={}", root.display());
    let out =
        PathBuf::from(env::var_os("OUT_DIR").ok_or_else(|| io::Error::other("Missing OUT_DIR"))?);
    let source = match bundle(root, &out) {
        Ok(source) => source,
        Err(e) if env::var("PROFILE").as_deref() == Ok("debug") => {
            println!(
                "cargo:warning=phone assets unavailable ({e}), run pnpm phone:build before launching"
            );
            "static ASSETS: &[(&str, &[u8])] = &[];".into()
        }
        Err(e) => panic!("Run pnpm phone:build before packaging phone-host ({e})"),
    };
    fs::write(out.join("assets.rs"), source)
}
