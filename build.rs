use std::{env, fs, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=SORTUN_RELAY_BUNDLE");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    // Cross builds see the checked-out project, not the runner's temp directory.
    let workspace_bundle =
        PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap()).join(".release-relays");
    println!("cargo:rerun-if-changed=.release-relays");
    let dir = env::var_os("SORTUN_RELAY_BUNDLE")
        .map(PathBuf::from)
        .or_else(|| workspace_bundle.is_dir().then_some(workspace_bundle));
    let mut generated = String::new();
    for (var, name) in [
        ("GOST_V2", "gost-v2"),
        ("GOST_V3", "gost-v3"),
        ("HAPROXY", "haproxy"),
    ] {
        if let Some(dir) = &dir {
            let path = dir.join(name).canonicalize().unwrap_or_else(|e| {
                panic!("required relay {name} isn't in the release build directory: {e}")
            });
            assert!(fs::metadata(&path).unwrap().len() > 0, "empty relay {name}");
            println!("cargo:rerun-if-changed={}", path.display());
            generated.push_str(&format!(
                "pub const {var}: Option<&[u8]> = Some(include_bytes!({:?}));\n",
                path.to_str().expect("relay build path must be Unicode")
            ));
        } else {
            generated.push_str(&format!("pub const {var}: Option<&[u8]> = None;\n"));
        }
    }
    fs::write(out.join("relay_bundle.rs"), generated).unwrap();
}
