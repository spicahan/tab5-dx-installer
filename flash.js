/* global Tab5EspTool */
(() => {
  "use strict";

  // End each allowed write before the next region, including preserved NVS and logs.
  const regions = new Map([
    [0x2000, 0x8000],
    [0x8000, 0x9000],
    [0x10000, 0x650000],
  ]);

  class FlashTransport extends Tab5EspTool.Transport {
    // Upstream 0.7.1 releases its writer only on success. A rejected write
    // would leave disconnect() waiting indefinitely for this same stream.
    async write(data) {
      const writable = this.device.writable;
      if (!writable) throw new Error("Tab5 serial port disconnected.");
      const writer = writable.getWriter();
      try {
        await writer.write(this.slipWriter(data));
      } finally {
        writer.releaseLock();
      }
    }
  }

  function checkFiles(files) {
    if (!Array.isArray(files) || files.length !== regions.size) {
      throw new Error("The package must contain the bootloader, partition table and application.");
    }
    const seen = new Set();
    const revisions = [];
    for (const { address, data, md5 } of files) {
      const end = regions.get(address);
      if (!end || seen.has(address) || !(data instanceof Uint8Array) ||
          data.length === 0 || address + data.length > end || !/^[a-f0-9]{32}$/.test(md5)) {
        throw new Error("Invalid firmware image, flash address or checksum in the package.");
      }
      seen.add(address);
      if (address === 0x8000) continue;
      const header = new DataView(data.buffer, data.byteOffset, data.byteLength);
      // esp_image_header_t from the pinned SDK. Require DIO, 16 MiB and 80 MHz.
      if (data.length < 24 || data[0] !== 0xe9 || data[2] !== 2 || data[3] !== 0x4f ||
          header.getUint16(12, true) !== 18) {
        throw new Error("The firmware image header does not match this Tab5 DX build.");
      }
      revisions.push({ min: header.getUint16(15, true), max: header.getUint16(17, true) });
    }
    return revisions;
  }

  async function flash({ port, files, eraseAll, log, progress }) {
    if (typeof eraseAll !== "boolean") throw new Error("Choose an installation mode.");
    const revisions = checkFiles(files);
    const info = port.getInfo();
    if (info.usbVendorId !== 0x303a || info.usbProductId !== 0x1001) {
      throw new Error("Select the Tab5's built-in Espressif USB Serial/JTAG port.");
    }
    if (port.readable || port.writable) throw new Error("Close the serial console before flashing.");
    const transport = new FlashTransport(port);
    const loader = new Tab5EspTool.ESPLoader({
      transport,
      // USB Serial/JTAG does not need a baud change. Reopening may reset a Tab5.
      romBaudrate: 115200,
      baudrate: 115200,
      terminal: { clean() {}, write: log, writeLine: log },
    });

    let verified = false;
    try {
      await loader.detectChip("usb_reset");
      const security = await loader.getSecurityInfo();
      if (loader.chip.CHIP_NAME !== "ESP32-P4" || security.chipId !== 18) {
        throw new Error("This package requires an ESP32-P4. Check the selected port.");
      }
      // The P4 encrypts flash when its three-bit SPI_BOOT_CRYPT_CNT has odd parity.
      const plainFlash = [0b000, 0b011, 0b101, 0b110].includes(security.flashCryptCnt);
      if (security.parsedFlags.SECURE_DOWNLOAD_ENABLE || security.parsedFlags.SECURE_BOOT_EN || !plainFlash) {
        throw new Error("This package is for standard Tab5 units with secure boot and flash encryption disabled.");
      }
      const rev = await loader.chip.getChipRevision(loader);
      if (revisions.some(({ min, max }) => rev < min || (max !== 0 && rev > max))) {
        throw new Error(`This firmware does not support ESP32-P4 revision v${Math.trunc(rev / 100)}.${rev % 100}.`);
      }
      log(`ESP32-P4 revision v${Math.trunc(rev / 100)}.${rev % 100}.`);
      await loader.chip.postConnect(loader);
      await loader.runStub();
      if (!loader.IS_STUB || await loader.detectFlashSize() !== "16MB") {
        throw new Error("Could not confirm this Tab5's flasher stub and 16 MiB flash.");
      }
      if (eraseAll) await loader.eraseFlash();
      // Preserve the SPI configuration and appended digest encoded by the build.
      await loader.writeFlash({
        fileArray: files,
        flashMode: "keep", flashFreq: "keep", flashSize: "keep",
        compress: true, eraseAll: false, reportProgress: progress,
      });
      for (const file of files) {
        const digest = await loader.flashMd5sum(file.address, file.data.length);
        if (digest.toLowerCase() !== file.md5) {
          throw new Error(`Flash verification failed for ${file.name} at 0x${file.address.toString(16)}.`);
        }
        log(`Verified ${file.name} in device flash.`);
      }
      verified = true;
      // Pinned esptool-js HardReset deasserts RTS; assert first as in Python esptool.
      await transport.setRTS(true);
      await loader.after("hard_reset", false);
    } catch (error) {
      if (verified) {
        throw new Error("Firmware verified. Power-cycle the Tab5 to start it; automatic reset failed.", { cause: error });
      }
      throw error;
    } finally {
      if (port.readable || port.writable) {
        try {
          await transport.disconnect();
        } catch (error) {
          // Reset or unplug can remove the serial interface while it is closing.
          if (port.readable || port.writable) log(`Serial port close failed: ${error.message}`);
        }
      }
    }
  }

  globalThis.Tab5Flasher = Object.freeze({ flash });
})();
