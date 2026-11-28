"use strict";

// The ledger's ingress: the one local pipe every other process hands its events in through
// (config/js/remediation_contract.js pipePath). Each connection's frames are decoded and admitted; a frame is
// acknowledged (a cumulative 8-byte count) only once it is settled -- refused, a duplicate, or written and fsync'd --
// so a Health that dies before its fsync leaves the event with the client to resend.

const net = require("net");
const contract = require("../../config/js/remediation_contract.js");

class RemediationIngress {
  /**
   * openSender() -> the ledger's settled count for one connection (ledger.js SettledPrefix).
   * `stats` gains listening / clients_connected / last_error.
   */
  constructor({ pipePath, fs, logger, stats, openSender }) {
    Object.assign(this, { pipePath, fs, logger, stats, openSender });
    this.server = null;
    this.sockets = new Set();
  }

  listen() {
    return new Promise((resolve) => {
      if (process.platform !== "win32") {
        try { this.fs.unlinkSync(this.pipePath); }
        catch (error) {
          // absent is not an error: no stale pipe to remove
          if (error?.code !== "ENOENT") console.warn("[removing a stale remediation pipe] failed", error);
        }
      }
      const server = net.createServer((socket) => this.serve(socket));
      server.on("error", (error) => {
        this.stats.listening = false;
        this.stats.last_error = `pipe ${this.pipePath}: ${error.message}`;
        this.logger.error?.(`[REMEDIATION] ledger pipe unavailable (${error.message}); other processes' events are counted by them as lost`);
        resolve(false);
      });
      server.listen(this.pipePath, () => {
        this.server = server;
        this.stats.listening = true;
        resolve(true);
      });
    });
  }

  serve(socket) {
    this.sockets.add(socket);
    this.stats.clients_connected += 1;
    const sender = this.openSender();
    let acked = 0;
    const decoder = contract.createFrameDecoder((event, error) => {
      if (error) sender.refuse(error);
      else sender.admit(event);
    });
    // Acknowledges the cumulative count of this connection's frames that are settled; the client keeps everything
    // beyond it and sends it again after a reconnect.
    const advance = () => {
      const settled = sender.settled();
      if (settled <= acked || socket.destroyed) return;
      acked = settled;
      const ack = Buffer.alloc(8);
      ack.writeBigUInt64LE(BigInt(settled), 0);
      socket.write(ack);
    };
    const unwatch = sender.watch(advance);
    socket.on("data", (chunk) => {
      const ok = decoder.push(chunk);
      advance();
      // A frame the full write queue could not take stops the connection's settled count before it: the connection
      // ends, and the client resends that frame and every later one after reconnecting.
      if (!ok || sender.stopped) socket.destroy();
    });
    const gone = () => {
      unwatch();
      this.sockets.delete(socket);
      this.stats.clients_connected = Math.max(0, this.stats.clients_connected - 1);
    };
    socket.once("close", gone);
    // not an error here: a connection error ends the connection, and "close" (above) is its record
    socket.on("error", () => {});
  }

  // server.close() resolves only once every client connection has ended, and Rust A/B and the daemons keep theirs
  // open: end them (whatever they had sent is already acknowledged or will be sent again to the next writer).
  async close() {
    if (this.server) {
      const closing = new Promise((resolve) => this.server.close(() => resolve()));
      for (const socket of this.sockets) socket.destroy();
      await closing;
    }
    this.server = null;
    this.stats.listening = false;
  }
}

module.exports = { RemediationIngress };
