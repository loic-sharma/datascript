fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "spike_workspace_ping",
            "spike_workspace_pick_folder",
            "spike_welcome_ping",
            "spike_welcome_pick_folder",
            "spike_report_probe",
        ]),
    ))
    .expect("failed to run tauri-build");
}
