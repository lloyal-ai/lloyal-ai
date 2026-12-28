/**
 * The desktop target — your harness in a native window. Electron's main
 * process is a thin host over `@lloyal-labs/desktop`: it forks THIS project's
 * own cli bin as the engine (with `RR_BRIDGE=1`, so the cli boot mounts the
 * `ipc` binding instead of the terminal view), serves the content plane on the
 * `attachment://` scheme, and owns the window.
 */
import { app, BrowserWindow, ipcMain, screen } from "electron";
import { join } from "node:path";
import { cannotRun, createEngine, createWindow, pickDisplaySource, placeHarness, prepareMicrophone, registerContentScheme, serveContentScheme, serveEngine, CHANNELS } from "@lloyal-labs/desktop";
import type { HarnessPlacement } from "@lloyal-labs/desktop";
import type { Engine } from "@lloyal-labs/desktop";
import { reduce, initialState, type AppState } from "../../src/ui/state.js";
import type { WorkflowEvent, Command } from "../../src/protocol.js";
import { APP } from "../../src/ui/presentation.js";
import { color } from "../../src/ui/theme.js";

// Before app ready, or it is ignored silently.
registerContentScheme();

let win: BrowserWindow | null = null;
let engine: Engine<Command, AppState> | null = null;
let screenBorder: BrowserWindow[] = [];
let screenHud: BrowserWindow | null = null;
let watchingDisplays = false;
let sharingDisplayId: string | null = null;

function refreshScreenBorder(): void {
  hideScreenBorder();
  showScreenBorder();
}

/** An ambient glowing border on every display while the person shares their screen. */
function showScreenBorder(): void {
  if (screenBorder.length > 0) return;
  const accent = color.ember;
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html, body { margin: 0; width: 100%; height: 100%; background: transparent; overflow: hidden; }
    .border {
      position: fixed; inset: 0; box-sizing: border-box; border-radius: 0; pointer-events: none;
      border: 3px solid ${accent};
      box-shadow: inset 0 0 0 1px rgba(255,255,255,.18), inset 0 0 28px rgba(221,107,74,.42);
      animation: breathe 3.2s ease-in-out infinite;
    }
    @keyframes breathe {
      0%, 100% { opacity: .72; box-shadow: inset 0 0 0 1px rgba(255,255,255,.14), inset 0 0 22px rgba(221,107,74,.32); }
      50% { opacity: 1; box-shadow: inset 0 0 0 1px rgba(255,255,255,.22), inset 0 0 36px rgba(221,107,74,.58); }
    }
    @media (prefers-reduced-motion: reduce) { .border { animation: none; opacity: .9; } }
  </style></head><body><div class="border"></div></body></html>`;
  const displays = screen.getAllDisplays();
  const sharingDisplay = sharingDisplayId === null
    ? undefined
    : displays.find((display) => String(display.id) === sharingDisplayId);
  const borderDisplays = sharingDisplay ? [sharingDisplay] : displays;
  for (const display of borderDisplays) {
    const bounds = display.bounds;
    const overlay = new BrowserWindow({
      x: bounds.x, y: bounds.y,
      width: bounds.width, height: bounds.height,
      enableLargerThanScreen: true,
      transparent: true, frame: false, resizable: false, movable: false, hasShadow: false,
      focusable: false, skipTaskbar: true, alwaysOnTop: true, show: false,
      webPreferences: { sandbox: true },
    });
    overlay.setIgnoreMouseEvents(true, { forward: false });
    overlay.setAlwaysOnTop(true, "screen-saver");
    overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    overlay.setContentProtection(true);
    overlay.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).then(
      () => {
        if (overlay.isDestroyed()) return;
        overlay.setBounds(bounds);
        overlay.showInactive();
        overlay.setBounds(bounds);
      },
      () => undefined,
    );
    screenBorder.push(overlay);
  }

  const primary = sharingDisplay ?? screen.getPrimaryDisplay();
  const width = 272, height = 48;
  const hud = new BrowserWindow({
    x: primary.bounds.x + Math.round((primary.bounds.width - width) / 2),
    y: primary.bounds.y + 18,
    width, height,
    transparent: true, frame: false, resizable: false, movable: false, hasShadow: false,
    focusable: true, skipTaskbar: true, alwaysOnTop: true, show: false, acceptFirstMouse: true,
    webPreferences: { preload: join(__dirname, "../preload/preload.mjs"), contextIsolation: true, sandbox: false },
  });
  hud.setAlwaysOnTop(true, "screen-saver");
  hud.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  hud.setContentProtection(true);
  const hudHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
    html, body { margin: 0; width: 100%; height: 100%; background: transparent; overflow: hidden; font-family: system-ui, sans-serif; }
    .hud {
      box-sizing: border-box; width: 100%; height: 100%; display: flex; align-items: center; gap: 10px;
      padding: 0 10px 0 14px; border-radius: 999px; background: rgba(24,24,28,.86);
      border: 1px solid rgba(255,255,255,.14); box-shadow: 0 8px 28px rgba(0,0,0,.28), inset 0 1px 0 rgba(255,255,255,.08);
      color: #f6f6f3; font-size: 13px; letter-spacing: .01em; -webkit-user-select: none; user-select: none;
    }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: ${accent}; flex: none;
      box-shadow: 0 0 0 3px rgba(221,107,74,.22), 0 0 14px rgba(221,107,74,.8); animation: pulse 2.4s ease-in-out infinite; }
    .label { flex: 1; white-space: nowrap; }
    button {
      font: 600 12px system-ui, sans-serif; color: #f6f6f3; background: rgba(255,255,255,.10);
      border: 1px solid rgba(255,255,255,.16); border-radius: 999px; padding: 5px 11px; cursor: pointer;
    }
    button:hover { background: rgba(221,107,74,.28); border-color: rgba(221,107,74,.65); }
    @keyframes pulse { 50% { opacity: .45; transform: scale(.86); } }
    @media (prefers-reduced-motion: reduce) { .dot { animation: none; } }
  </style></head><body><div class="hud"><span class="dot"></span><span class="label">Sharing screen</span><button id="stop">Stop</button></div>
  <script>document.getElementById('stop').addEventListener('click', function () { window.harnessScreen.stopSharing(); });</script>
  </body></html>`;
  hud.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(hudHtml)}`).then(
    () => { if (!hud.isDestroyed()) hud.showInactive(); },
    () => undefined,
  );
  screenHud = hud;
  if (!watchingDisplays) {
    screen.on("display-added", refreshScreenBorder);
    screen.on("display-removed", refreshScreenBorder);
    screen.on("display-metrics-changed", refreshScreenBorder);
    watchingDisplays = true;
  }
}

function hideScreenBorder(): void {
  const overlays = screenBorder;
  screenBorder = [];
  for (const overlay of overlays) if (!overlay.isDestroyed()) overlay.destroy();
  if (screenHud && !screenHud.isDestroyed()) screenHud.destroy();
  screenHud = null;
  if (watchingDisplays) {
    screen.removeListener("display-added", refreshScreenBorder);
    screen.removeListener("display-removed", refreshScreenBorder);
    screen.removeListener("display-metrics-changed", refreshScreenBorder);
    watchingDisplays = false;
  }
}

/** Send to the renderer only if the window is still alive (a destroyed window's `send` throws). */
function safeSend(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function createTheEngine(place: HarnessPlacement): Engine<Command, AppState> {
  // The engine is THIS project's compiled cli boot; the package forks it, sets the bridge flag and pipes its output.
  // It runs where the app's own files are and works where this installation's work lives — the same place in a
  // project, two places once installed, because a bundle is read-only.
  return createEngine<WorkflowEvent, Command, AppState>({
    bin: join(place.appPath, "bin", "run.js"),
    cwd: place.cwd,
    projectRoot: place.dataRoot,
    initialState,
    reduce,
    // A harness that dictates asks for the microphone as its config arrives, before the models load.
    forward: (frame) => { safeSend(CHANNELS.event, frame); prepareMicrophone(frame.ev, () => win?.webContents ?? null); },
    log: (stream, text) => (stream === "stderr" ? console.error : console.log)(`[engine] ${text}`),
  });
}

app.whenReady().then(() => {
  const place = placeHarness();
  engine = createTheEngine(place);
  serveContentScheme(place.dataRoot, (bytes, signal) => engine!.ingest(bytes, signal));
  const open = (): void => {
    win = createWindow({
      // electron-vite names the preload bundle after its entry and emits ESM as .mjs.
      preload: join(__dirname, "../preload/preload.mjs"),
      page: join(__dirname, "../renderer/index.html"),
      title: APP.name,
      media: {
        pickSource: async (sources, contents) => {
          const screens = sources.filter((source) => source.id.startsWith("screen:"));
          const chosen = await pickDisplaySource(screens, contents);
          if (chosen) sharingDisplayId = chosen.display_id || null;
          return chosen;
        },
      },
      window: {
        backgroundColor: color.ground,
        // Live screen capture runs in the renderer; keep sampling while the app is backgrounded or occluded.
        webPreferences: { backgroundThrottling: false },
      },
    });
    win.on("closed", () => { win = null; hideScreenBorder(); });
    win.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => { if (isMainFrame && !isInPlace) hideScreenBorder(); });
    win.webContents.on("render-process-gone", () => hideScreenBorder());
  };
  open();
  serveEngine(engine, safeSend);
  ipcMain.on("harness:screen-sharing", (_event, on: unknown) => {
    if (on === true) showScreenBorder();
    else hideScreenBorder();
  });
  ipcMain.on("harness:screen-stop", () => {
    hideScreenBorder();
    if (win && !win.isDestroyed()) win.webContents.send("harness:screen-stop");
  });
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) open();
  });
  // Nothing above this line can be recovered from, and an installed app has no terminal to say so in.
}).catch(cannotRun);

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
app.on("quit", () => { hideScreenBorder(); engine?.kill(); });
