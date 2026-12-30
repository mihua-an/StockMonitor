"use strict";
// The main window's debounced bounds save and UI-scale refresh belong to the window that scheduled them: closing it
// cancels both, so a main window reopened right after is never saved or scaled by the old window's timers.
// A window minimized from full screen comes back full screen: no page sets it a maximum size, and while it is minimized or
// maximized nothing is saved, scaled or fitted from the place the system put it.
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { createDesktopWindows } = require("../ui/main/desktop_windows");

const root = path.resolve(__dirname, "..");
const userData = fs.mkdtempSync(path.join(os.tmpdir(), "window-timers-"));
const workArea = { x: 0, y: 0, width: 1600, height: 900 };
const display = { id: 1, workArea, workAreaSize: workArea, scaleFactor: 1 };
class Window extends EventEmitter {
  constructor(options) {
    super(); this.options = options; this.dead = false; this.boundsReads = 0; this.zooms = 0;
    this.webContents = new EventEmitter();
    this.webContents.setZoomFactor = () => { this.zooms += 1; };
    this.webContents.send = () => {};
  }
  static fromWebContents() { return null; }
  static getAllWindows() { return []; }
  loadFile() { return Promise.resolve(); }
  isDestroyed() { return this.dead; }
  isMinimized() { return Boolean(this.minimized); }
  isMaximized() { return Boolean(this.maximized); }
  getMinimumSize() { return [1300, 700]; }
  setBounds(bounds) { (this.fitted ||= []).push(bounds); }
  getBounds() { this.boundsReads += 1; return { x: 0, y: 0, width: 1300, height: 850 }; }
  getContentBounds() { return { x: 0, y: 0, width: 1300, height: 850 }; }
  setMinimumSize() {} setMaximumSize() { this.capped = true; } show() {} focus() {} maximize() {}
  close() { this.dead = true; this.emit("closed"); }
}
const api = createDesktopWindows({
  app: { getPath: () => userData }, BrowserWindow: Window,
  screen: { getPrimaryDisplay: () => display, getDisplayMatching: () => display, getAllDisplays: () => [display] },
  uiMainDir: path.join(root, "ui", "main"), getProjectRoot: () => root,
  onMainWindowCreated: () => {}, connectSources: () => [],
});

(async () => {
  const first = api.createWindow();
  first.emit("resize");
  first.close();
  const second = api.createWindow();
  const zoomsBefore = second.zooms;
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(first.boundsReads, 0, "the closed window's pending save did not run");
  assert.equal(second.boundsReads, 0, "nor did it save the new window");
  assert.equal(second.zooms, zoomsBefore, "nor scale the new window");
  // The new window's own timers still work.
  second.emit("move");
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.ok(second.boundsReads > 0);
  api.releasePageContentWidthLock();
  assert.ok(!second.capped, "leaving a page sets no maximum size");
  const fit = () => api.fitWindowToRendererContent({ mode: "realtime-right-edge", minimumCssWidth: 1300 });
  second.getBounds = () => { second.boundsReads += 1; return { x: -8, y: -8, width: 1616, height: 916 }; };
  second.maximized = true;
  fit();
  assert.equal(second.fitted, undefined, "a maximized window is not fitted");
  Object.assign(second, { maximized: false, minimized: true, boundsReads: 0 });
  second.getBounds = () => { second.boundsReads += 1; return { x: -32000, y: -32000, width: 160, height: 28 }; };
  fit();
  assert.equal(second.fitted, undefined, "nor a minimized one");
  second.boundsReads = 0;
  second.emit("move"); second.emit("resize");
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(second.boundsReads, 0, "the place of a minimized window is neither saved nor scaled for");
  second.minimized = false;
  second.emit("restore");
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.ok(second.boundsReads > 0, "it is asked again once it is back");
  fit();
  assert.equal(second.fitted.length, 1, "a normal window is still fitted");
  console.log("main window geometry timers contract passed");
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
