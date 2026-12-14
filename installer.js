"use strict";

(() => {
  const byId = id => document.getElementById(id);
  const serial = navigator.serial;
  const usbFilter = { usbVendorId: 0x303a, usbProductId: 0x1001 };
  const usbAvailable = Boolean(window.isSecureContext && serial);
  const journalText = {
    ready: "Ready",
    confirm: "Blank storage. Confirm on the Tab5 or initialize here.",
    needs_setup: "Blank storage. Ready to initialize.",
    initializing: "Initializing. Refresh status to check progress.",
    unavailable: "Waiting for storage. Refresh status after startup.",
    protected: "Existing data found. See FT8 → Settings → Log setup on the Tab5 for backup and recovery.",
    failed: "Storage setup failed. See FT8 → Settings → Log setup for recovery."
  };
  let files = [];
  let busy = false;
  let session = null;
  let setupPort = null;
  let mediaState = null;
  let flashing = false;

  function updateControls() {
    byId("install-options").disabled = !usbAvailable || !files.length || busy || Boolean(session);
    byId("install").disabled = byId("install-options").disabled;
    byId("connect").disabled = !usbAvailable || !window.Tab5Setup || busy;
    byId("connect").textContent = session ? "Disconnect station" : "Connect to station";
    byId("preview").hidden = Boolean(session);
    byId("setup-intro").hidden = Boolean(session);
    byId("settings").hidden = !session;
    for (const control of byId("settings").querySelectorAll("button, input")) {
      control.disabled = busy || !session;
    }
    byId("initialize").hidden = !["needs_setup", "confirm"].includes(mediaState);
  }

  function message(id, text, error = false) {
    const el = byId(id);
    el.toggleAttribute("data-error", error);
    el.textContent = text;
  }

  async function run(statusId, action) {
    if (busy) return;
    busy = true;
    updateControls();
    try {
      await action();
    } catch (err) {
      if (err.name === "NotFoundError") message(statusId, "Port selection canceled.");
      else message(statusId, err.message || String(err), true);
    } finally {
      busy = false;
      updateControls();
    }
  }

  async function loadFirmware() {
    if (!window.Tab5Firmware || !window.Tab5Flasher) {
      throw new Error("Installer files are missing. Reload the release page or extract the complete ZIP.");
    }
    const pkg = window.Tab5Firmware;
    if (pkg.chip !== "esp32p4" || pkg.project !== "tab5_dx" || pkg.images.length !== 3) {
      throw new Error("This package does not contain Tab5 DX firmware.");
    }
    const decoded = [];
    for (const image of pkg.images) {
      const data = Uint8Array.from(atob(image.base64), c => c.charCodeAt(0));
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
      const hex = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
      if (data.length !== image.size || hex !== image.sha256) {
        throw new Error("Firmware integrity check failed for " + image.name + ". Reload or obtain a fresh package.");
      }
      decoded.push({ name: image.name, address: image.offset, data, sha256: hex, md5: image.md5 });
    }
    const app = decoded.find(image => image.address === 0x10000);
    if (!app) throw new Error("Missing Tab5 DX application.");
    // The application descriptor's build date travels with the verified image.
    const built = new TextDecoder().decode(app.data.subarray(128, 144)).split("\0")[0].trim();
    byId("release").textContent = "ESP32-P4 · " + (built || pkg.version) + " · SHA-256 " + app.sha256.slice(0, 8);
    files = decoded;
  }

  const choosePort = () => serial.requestPort({ filters: [usbFilter] });
  const eraseSelected = () => document.querySelector('input[name="mode"]:checked').value === "erase";

  function showInstallMode() {
    byId("install").textContent = eraseSelected() ? "Select Tab5 to erase and install" : "Select Tab5 and install";
    byId("install").classList.toggle("destructive", eraseSelected());
  }
  byId("install-options").onchange = showInstallMode;
  window.addEventListener("pageshow", showInstallMode);
  byId("install").onclick = () => run("flash-status", async () => {
    const eraseAll = eraseSelected();
    const port = await choosePort();
    if (eraseAll && !window.confirm("Erase all flash on the selected Tab5 DX? This permanently deletes its logbook, diagnostics and station settings, then installs the bundled firmware.")) {
      message("flash-status", "Erase canceled. Flash is unchanged.");
      return;
    }
    const progress = byId("progress");
    const log = byId("flash-log");
    const totalBytes = files.reduce((count, file) => count + file.data.length, 0);
    progress.hidden = false;
    progress.removeAttribute("value");
    log.textContent = "";
    byId("flash-details").hidden = false;
    message("flash-status", "Connecting to the ESP32-P4 bootloader…");
    flashing = true;
    try {
      await Tab5Flasher.flash({
        port, files, eraseAll,
        log(line) {
          if (!line.trim()) return;
          log.textContent = (log.textContent + line.trimEnd() + "\n").slice(-8192);
          log.scrollTop = log.scrollHeight;
          message("flash-status", line.trim());
        },
        progress(index, written, total) {
          if (!files[index] || !total) return;
          const previous = files.slice(0, index).reduce((count, file) => count + file.data.length, 0);
          progress.max = totalBytes;
          progress.value = previous + files[index].data.length * Math.min(1, written / total);
          message("flash-status", "Writing " + files[index].name + "…");
        }
      });
      document.querySelector('input[value="update"]').checked = true;
      showInstallMode();
      message("flash-status", eraseAll
        ? "Firmware verified. When the Initialize prompt appears, tap Initialize on the Tab5 or connect to the station here and choose Initialize blank logs."
        : "Firmware verified. Wait for the receiver screen, then connect to configure the station.");
    } finally {
      flashing = false;
      progress.hidden = true;
    }
  });

  function clearStation() {
    session = null;
    setupPort = null;
    mediaState = null;
    byId("station").reset();
    byId("clock").textContent = "";
    byId("journal").textContent = "";
    updateControls();
  }

  function showClock(clock) {
    byId("clock").textContent = clock.utc ? clock.utc.replace("T", " ").replace(/(\.\d+)?Z$/, " UTC")
      : (clock.reason || "Clock is unset.");
  }

  function showJournal(journal) {
    mediaState = journal.state;
    byId("journal").textContent = journalText[journal.state] || journal.state;
  }

  async function refresh(active) {
    const journal = await active.journal();
    const station = await active.station();
    const clock = await active.clock();
    if (active !== session) throw new Error("Tab5 disconnected. Reconnect to read its settings.");
    showJournal(journal);
    showClock(clock);
    byId("callsign").value = station.callsign || "";
    byId("grid").value = station.grid || "";
  }

  byId("connect").onclick = () => run("setup-status", async () => {
    if (session) {
      const active = session;
      clearStation();
      await active.close();
      message("setup-status", "Station disconnected.");
      return;
    }
    const port = await choosePort();
    setupPort = port;
    message("setup-status", "Waiting for the Tab5 firmware…");
    let active;
    try {
      active = await Tab5Setup.open(port);
      if (setupPort !== port) throw new Error("Tab5 disconnected during setup. Reconnect the USB cable.");
      session = active;
      await refresh(active);
    } catch (err) {
      clearStation();
      if (active) await active.close();
      throw err;
    }
    message("setup-status", "Connected to Tab5 DX.");
  });

  byId("refresh").onclick = () => run("setup-status", async () => {
    await refresh(session);
    message("setup-status", "Read current station settings.");
  });

  byId("station").onsubmit = event => {
    event.preventDefault();
    run("setup-status", async () => {
      const saved = await session.setStation(byId("callsign").value, byId("grid").value);
      byId("callsign").value = saved.callsign;
      byId("grid").value = saved.grid;
      message("setup-status", "Station identity verified on the Tab5.");
    });
  };

  byId("sync").onclick = () => run("setup-status", async () => {
    showClock(await session.syncClock());
    message("setup-status", "RTC synchronized and read back.");
  });

  byId("initialize").onclick = () => run("setup-status", async () => {
    message("setup-status", "Checking log storage. Keep the Tab5 connected.");
    const journal = await session.initializeJournal(() =>
      window.confirm("Create empty ADIF and diagnostic journals on this Tab5’s verified blank storage?"));
    showJournal(journal);
    message("setup-status", journal.state === "ready" ? "Log storage is ready." : byId("journal").textContent);
  });

  if (serial) serial.addEventListener("disconnect", event => {
    if (!setupPort || (event.target !== setupPort && event.port !== setupPort)) return;
    const active = session;
    clearStation();
    if (active) active.close().catch(() => {});
    message("setup-status", "Tab5 disconnected. Reconnect to configure it.", true);
  });

  window.addEventListener("beforeunload", event => {
    if (flashing) { event.preventDefault(); event.returnValue = true; }
  });

  if (!usbAvailable) {
    byId("compatibility").hidden = false;
    byId("compatibility").textContent = "Open this page directly in desktop Chrome or Edge over HTTPS, or open the extracted installer locally, to enable USB serial.";
  }
  loadFirmware().catch(err => message("release", err.message, true)).finally(updateControls);
})();
