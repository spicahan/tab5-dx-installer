// Classic script so the extracted release works offline under file://.
globalThis.Tab5Setup = (() => {
  "use strict";

  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const encoder = new TextEncoder();
  const states = new Set(["unavailable", "ready", "needs_setup", "confirm", "initializing", "protected", "failed"]);
  class ReplyTimeout extends Error {}

  class Console {
    constructor(port) {
      this.port = port;
      this.writer = port.writable.getWriter();
      this.reader = port.readable.getReader();
      this.pump = this.read();
    }

    fail(error) {
      this.error ??= error;
      this.pending?.finish(this.error);
    }

    async read() {
      const decoder = new TextDecoder();
      let partial = "";
      try {
        while (true) {
          const { value, done } = await this.reader.read();
          if (done) break;
          const lines = (partial + decoder.decode(value, { stream: true })).split("\n");
          partial = lines.pop();
          if (partial.length > 8192) throw new Error("Unexpected serial data. Select the Tab5 USB serial port.");
          for (const raw of lines) {
            const line = raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").trimEnd();
            if (this.connected && line.includes("ESP-ROM:esp32p4")) {
              throw new Error("The Tab5 restarted. Disconnect and reconnect to read its new state.");
            }
            if (!this.pending) continue;
            try {
              const result = this.pending.parse(line.replace(/^[VDIWE] \(\d+\) /, ""));
              if (result !== undefined) this.pending.finish(null, result);
            } catch (error) {
              this.pending.finish(error);
            }
          }
        }
        this.fail(new Error("Tab5 disconnected. Reconnect to check its state."));
      } catch (error) {
        this.fail(error);
      } finally {
        this.reader.releaseLock();
      }
    }

    request(command, parse, timeout = 4000, mutation = false) {
      if (this.error) throw this.error;
      if (this.pending) throw new Error("Another serial command is in progress.");
      return new Promise((resolve, reject) => {
        let writeDone = false;
        const finish = (error, result) => {
          if (this.pending?.finish !== finish) return;
          this.pending = null;
          clearTimeout(timer);
          if (error) reject(error);
          else resolve(result);
        };
        this.pending = { parse, finish };
        const timer = setTimeout(() => {
          const error = new ReplyTimeout(`No verified reply to "${command}". Check the Tab5 display and reconnect.`);
          if (mutation || !writeDone) this.fail(error);
          else finish(error);
        }, timeout);
        this.writer.write(encoder.encode(command + "\n")).then(
          () => { writeDone = true; },
          error => this.fail(error)
        );
      });
    }

    journal(timeout) {
      return this.request("ft8 journal status", line => {
        const match = /^ft8: JOURNAL SETUP state=(\w+) generation=(\d+)$/.exec(line);
        if (!match) return;
        const state = match[1], generation = Number(match[2]);
        if (!states.has(state) || generation > 0xffffffff || ((state === "confirm") !== (generation !== 0))) {
          throw new Error("Invalid journal status from the Tab5.");
        }
        return { state, generation };
      }, timeout);
    }

    async waitJournal(waiting, duration) {
      const end = performance.now() + duration;
      while (performance.now() < end) {
        try {
          const snapshot = await this.journal(Math.min(1500, Math.max(1, end - performance.now())));
          if (!waiting(snapshot)) return snapshot;
        } catch (error) {
          if (!(error instanceof ReplyTimeout) || this.error) throw error;
        }
        await pause(200);
      }
      throw new Error("Journal status timed out. Check that the Tab5 is running the release firmware.");
    }

    journalAction(action, generation) {
      const argument = generation === undefined ? "" : " " + generation;
      return this.request("ft8 journal " + action + argument, line => {
        const match = /^ft8: JOURNAL REQUEST (accepted|rejected)\b/.exec(line);
        if (!match) return;
        if (match[1] === "rejected") throw new Error("The Tab5 rejected this journal request. Read its current status.");
        return true;
      }, 4000, true);
    }

    async initializeJournal(confirm) {
      if (typeof confirm !== "function") throw new Error("Journal setup needs operator confirmation.");
      let snapshot = await this.waitJournal(s => s.state === "unavailable", 25000);
      if (snapshot.state === "needs_setup") {
        await this.journalAction("prepare");
        snapshot = await this.waitJournal(s => s.state === "needs_setup", 5000);
      }
      if (snapshot.state === "confirm") {
        const { generation } = snapshot;
        const approved = await confirm(generation) === true;
        const latest = await this.journal();
        if (latest.state !== "confirm" || latest.generation !== generation) {
          throw new Error("The displayed confirmation expired. Read the new journal status.");
        }
        await this.journalAction(approved ? "confirm" : "cancel", generation);
        snapshot = await this.waitJournal(s => s.state === "confirm" && s.generation === generation, 5000);
        if (!approved && snapshot.state === "needs_setup") return snapshot;
      }
      if (snapshot.state === "initializing") {
        snapshot = await this.waitJournal(s => s.state === "initializing", 180000);
      }
      if (snapshot.state !== "ready") {
        throw new Error(`Log storage is ${snapshot.state}. See Settings → Log setup on the Tab5 for recovery instructions.`);
      }
      return snapshot;
    }

    station() {
      return this.request("ft8 status", line => {
        const match = /^ft8: STATION call=([A-Z0-9/]*) grid=([A-Z0-9]*) offset=/.exec(line);
        if (match) return { callsign: match[1], grid: match[2] };
      });
    }

    clock() {
      return this.request("clock status", line => {
        const unset = /^rtc_clock: UTC unset\/untrusted: (.*); use clock set/.exec(line);
        if (unset) return { utc: null, reason: unset[1] };
        const valid = /^rtc_clock: UTC (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d); RTC=RX8130 valid;/.exec(line);
        if (valid) return { utc: valid[1] + "T" + valid[2] + "Z", reason: "" };
      });
    }

    // Synchronous acceptance and async consumer/persistence messages can reach
    // USB in either order. A submitted request alone cannot establish success.
    control(command, kind, persistence) {
      let accepted = false, applied = false, saved = !persistence;
      return this.request(command, line => {
        const ack = /^ft8: REQUEST (accepted|rejected)\b(.*)/.exec(line);
        if (ack) {
          if (ack[1] === "rejected") throw new Error(`Tab5 rejected "${command}" ${ack[2].trim()}`.trim());
          accepted = true;
        }
        const control = /^ft8: CONTROL kind=(\d+) result=(-?\d+)\b/.exec(line);
        if (control && Number(control[1]) === kind) {
          if (Number(control[2]) !== 0) throw new Error(`Tab5 could not apply "${command}" (result ${control[2]}).`);
          applied = true;
        }
        if (persistence?.test(line)) saved = true;
        if (kind === 3 && /^rtc_clock: Remote UTC persistence failed/.test(line)) {
          throw new Error("The Tab5 could not save UTC to its RTC.");
        }
        if (accepted && applied && saved) return true;
      }, 10000, true);
    }

    async setStation(callsign, grid) {
      callsign = callsign.trim();
      grid = grid.trim();
      if (!/^[A-Za-z0-9/]{3,11}$/.test(callsign) || !/[A-Za-z]/.test(callsign) || !/\d/.test(callsign)) {
        throw new Error("Enter a 3–11 character callsign with a letter and a digit. Slash is allowed.");
      }
      if (!/^[A-Ra-r]{2}\d{2}(?:[A-Xa-x]{2}(?:\d{2})?)?$/.test(grid)) {
        throw new Error("Enter a valid 4-, 6- or 8-character Maidenhead locator.");
      }
      callsign = callsign.toUpperCase();
      grid = grid.toUpperCase();
      const before = await this.station();
      const saved = /^ft8: SETTINGS SAVED: station and CQ;/;
      if (before.callsign !== callsign) {
        // On a new unit the firmware stages the call until it has a grid.
        await this.control("ft8 call " + callsign, 0, before.grid ? saved : null);
      }
      // After an interrupted save, the live pair can already match even if NVS
      // has not committed it. An explicit Save must still observe persistence.
      if (before.grid !== grid || before.callsign === callsign) {
        await this.control("ft8 grid " + grid, 1, saved);
      }
      const readback = await this.station();
      if (readback.callsign !== callsign || readback.grid !== grid) {
        throw new Error("Station readback differs from the requested callsign or locator. Read the current settings.");
      }
      return readback;
    }

    async syncClock() {
      const now = Date.now();
      if (now < Date.UTC(2000, 0) || now >= Date.UTC(2100, 0)) {
        throw new Error("Check the computer clock. The Tab5 RTC supports 2000–2099.");
      }
      await this.control("ft8 utc " + now, 3, /^rtc_clock: Remote UTC persisted;/);
      const checkedAt = Date.now();
      const clock = await this.clock();
      const readback = Date.parse(clock.utc);
      // Whole-second RTC plus serial round-trip time.
      if (!Number.isFinite(readback) || readback < checkedAt - 2000 || readback > Date.now() + 1000) {
        throw new Error("RTC readback differs from the computer's UTC. Check the computer clock and retry.");
      }
      return clock;
    }

    async exclusive(fn) {
      if (this.busy) throw new Error("Wait for the current setup operation to finish.");
      if (this.error) throw this.error;
      this.busy = true;
      try { return await fn(); }
      finally { this.busy = false; }
    }

    close() {
      this.closing ??= this.disconnect();
      return this.closing;
    }

    async disconnect() {
      this.fail(new Error("Setup connection closed."));
      // Cancel the outstanding read before releasing the Web Serial port.
      await this.reader.cancel().catch(() => {});
      await this.pump;
      await this.writer.abort().catch(() => {});
      this.writer.releaseLock();
      await this.port.close();
    }
  }

  async function open(port) {
    await port.open({ baudRate: 115200, flowControl: "none", bufferSize: 16384 });
    let device;
    try {
      await port.setSignals({ dataTerminalReady: false, requestToSend: false });
      device = new Console(port);
      // A USB open can reboot the device; only repeat a read-only handshake.
      await device.waitJournal(() => false, 25000);
      device.connected = true;
      return Object.freeze({
        journal: () => device.exclusive(() => device.journal()),
        initializeJournal: confirm => device.exclusive(() => device.initializeJournal(confirm)),
        station: () => device.exclusive(() => device.station()),
        setStation: (callsign, grid) => device.exclusive(() => device.setStation(callsign, grid)),
        clock: () => device.exclusive(() => device.clock()),
        syncClock: () => device.exclusive(() => device.syncClock()),
        close: () => device.close(),
      });
    } catch (error) {
      if (device) await device.close().catch(() => {});
      else await port.close().catch(() => {});
      throw error;
    }
  }

  return Object.freeze({ open });
})();
