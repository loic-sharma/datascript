(() => {
  const logEl = document.getElementById("log");
  const lines = [];
  const log = (msg) => {
    lines.push(msg);
    if (logEl) logEl.textContent = lines.join("\n");
  };

  const invoke = (cmd, args) => {
    if (!window.__TAURI__?.core?.invoke) {
      return Promise.reject(new Error("window.__TAURI__.core.invoke is unavailable"));
    }
    return window.__TAURI__.core.invoke(cmd, args);
  };

  document.getElementById("btn-welcome-ping")?.addEventListener("click", async () => {
    try {
      const res = await invoke("spike_welcome_ping");
      log(`spike_welcome_ping OK: ${JSON.stringify(res)}`);
    } catch (err) {
      log(`spike_welcome_ping ERR: ${String(err)}`);
    }
  });

  document.getElementById("btn-welcome-pick")?.addEventListener("click", async () => {
    try {
      const res = await invoke("spike_welcome_pick_folder");
      log(`spike_welcome_pick_folder OK: ${JSON.stringify(res)}`);
    } catch (err) {
      log(`spike_welcome_pick_folder ERR: ${String(err)}`);
    }
  });

  document.getElementById("btn-workspace-ping")?.addEventListener("click", async () => {
    try {
      const res = await invoke("spike_workspace_ping");
      log(`UNEXPECTED: spike_workspace_ping succeeded: ${JSON.stringify(res)}`);
    } catch (err) {
      log(`EXPECTED DENIAL spike_workspace_ping: ${String(err)}`);
    }
  });
})();
