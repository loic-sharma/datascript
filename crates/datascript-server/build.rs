//! Ensures Cargo rebuilds `datascript-server` in release builds when `web/dist/` is created or
//! updated so release binaries embed the latest frontend bundle.
//!
//! In debug builds (`cfg(debug_assertions)`), `rust-embed` reads `web/dist/` dynamically from disk
//! at runtime, so watching `web/dist/` is unnecessary and would otherwise force recompilation on
//! fresh clones where `web/dist/` does not exist yet.

use std::path::Path;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var_os("CARGO_CFG_DEBUG_ASSERTIONS").is_none() {
        // Watching a nonexistent path makes Cargo treat it as changed on every build. Watch
        // `../../web` when `dist/` hasn't been created yet (its mtime updates when `dist/` is
        // created), and switch to `../../web/dist` once it exists.
        if Path::new("../../web/dist").exists() {
            println!("cargo:rerun-if-changed=../../web/dist");
        } else {
            println!("cargo:rerun-if-changed=../../web");
        }
    }
}
