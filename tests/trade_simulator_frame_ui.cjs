"use strict";
// The one frame an App page may hold is 交易模擬's (run with Electron): the page that shows a round loads it from the same
// release, it gets no desktopAPI and is no page of the IPC contract, and no other page, file or address is let into a frame.
const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), { pathToFileURL } = require("node:url");
const { makeTempDir } = require("./support/temp_dirs.cjs");
const { secureWebContents } = require("../ui/main/desktop_application");
const { createRendererReleaseManager, SIMULATOR_FRAME, TRUSTED_PAGES } = require("../ui/main/renderer_release_manager.js");
const { CHANNELS } = require("../ui/main/ipc_contract.js");

app.disableHardwareAcceleration();
app.setPath("userData", makeTempDir("stockmonitor-simulator-frame-"));
app.on("window-all-closed", () => {});

app.whenReady().then(async () => {
  assert.ok(!TRUSTED_PAGES.includes(SIMULATOR_FRAME));
  for (const [channel, { pages = [] }] of Object.entries(CHANNELS)) assert.ok(!pages.includes(SIMULATOR_FRAME), channel);
  const release = createRendererReleaseManager({ app, BrowserWindow, uiMainDir: path.join(__dirname, "..", "ui", "main"), connectSources: () => "" });
  secureWebContents({ app, BrowserWindow, desktopWindows: release, clientAuthentication: { secureSession() {} } });
  const window = new BrowserWindow({ show: false, webPreferences: release.webPreferences() });
  const page = release.rendererFile("detached_view.html"), beside = (name) => pathToFileURL(path.join(path.dirname(page), name)).href;
  await window.loadFile(page);
  const outside = path.join(makeTempDir("simulator-frame-outside-"), SIMULATOR_FRAME);
  fs.writeFileSync(outside, "<p>outside</p>");
  const show = async (src) => {
    await window.webContents.executeJavaScript(`document.querySelectorAll("iframe").forEach((frame) => frame.remove()); { const frame = document.createElement("iframe"); frame.src = ${JSON.stringify(src)}; document.body.append(frame); } 0`);
    await new Promise((resolve) => setTimeout(resolve, 700));
    const [frame] = window.webContents.mainFrame.frames;
    return frame ? frame.executeJavaScript("location.href") : "";
  };
  assert.equal(await show(beside(SIMULATOR_FRAME)), beside(SIMULATOR_FRAME));
  assert.equal(await window.webContents.mainFrame.frames[0].executeJavaScript("typeof window.desktopAPI"), "undefined", "no preload reaches the frame");
  assert.equal(await window.webContents.executeJavaScript("typeof window.desktopAPI"), "object", "the page around it keeps its own");
  for (const src of [beside("trade_window.html"), beside("index.html"), pathToFileURL(outside).href, `${beside(SIMULATOR_FRAME)}?x=1`, "https://example.com/"]) assert.notEqual(await show(src), src, src);
  assert.equal(release.trustedFrame(beside(SIMULATOR_FRAME), beside("trade_window.html")), false, "only the pages that show a round hold one");
  console.log("trade simulator frame contract passed");
  app.exit(0);
}).catch((error) => { console.error(error); app.exit(1); });
