const { app, BrowserWindow, session } = require("electron");
const { join } = require("node:path");
const assert = require("node:assert/strict");

function mockDiscord() {
    const handlers = new Set();
    const dispatcher = {
        dispatch() {},
        subscribe(name, callback) { if (name === "STREAM_START") handlers.add(callback); },
        unsubscribe(name, callback) { if (name === "STREAM_START") handlers.delete(callback); }
    };
    for (const [filter, register] of Vencord.Webpack.waitForSubscriptions) {
        if (filter(dispatcher)) register(dispatcher);
    }
    if (Vencord.Webpack.Common.FluxDispatcher !== dispatcher) throw new Error("Mock dispatcher unavailable");
    const original = () => {};
    const engine = { supports: () => true, setSoundshareSource: original, setGoLiveSource: original };
    const common = {
        MediaEngineStore: { getMediaEngine: () => engine },
        ApplicationStreamingStore: {
            addChangeListener() {}, removeChangeListener() {}, getCurrentUserActiveStream: () => true
        },
        React: { createElement() {} }, SearchableSelect() {}, openModal() {}
    };
    window.fixture = { engine, original, stock: Vencord, handlers, baseline: handlers.size };
    window.Vencord = { ...Vencord, Webpack: { onceReady: Promise.resolve(), Common: common } };
}

app.whenReady().then(async () => {
    const ses = session.defaultSession;
    ses.protocol.handle("https", () => new Response(`<!doctype html><title>Offline fixture</title>
        <script>if (location.origin === "https://discord.com") (${mockDiscord.toString()})();</script>`, {
        headers: { "Content-Type": "text/html" }
    }));
    const win = new BrowserWindow({
        title: "Offline fixture", show: false,
        webPreferences: { preload: join(__dirname, "preload.js"), contextIsolation: true }
    });
    const wc = win.webContents;
    const errors = [];
    wc.on("console-message", ({ level, message }) => {
        if (level === "error") errors.push(message);
        if (message?.includes("[StreamAudioSelector]")) console.log(message);
    });
    wc.on("preload-error", (_event, path, error) => errors.push(`${path}: ${error}`));
    await win.loadURL("https://discord.com/channels/@me");
    const result = await wc.executeJavaScript(`(async () => {
        for (let i = 0; i < 50 && !globalThis.StreamAudioNative; i++)
            await new Promise(resolve => setTimeout(resolve, 50));
        const { Plugins, Util, Components, Webpack } = fixture.stock;
        for (let i = 0; i < 50 && fixture.engine.setGoLiveSource === fixture.original; i++)
            await new Promise(resolve => setTimeout(resolve, 50));
        const started = fixture.engine.setGoLiveSource !== fixture.original && fixture.handlers.size === fixture.baseline + 1;
        const description = { id: "prepicked:window", soundshareId: 1, useLoopback: true };
        fixture.engine.setGoLiveSource({ desktopDescription: description }, "stream");
        const repicked = !window.dispatchEvent(new KeyboardEvent("keydown", {
            code: "KeyA", ctrlKey: true, shiftKey: true, altKey: true, cancelable: true
        }));
        window.dispatchEvent(new Event("pagehide"));
        return {
            started, repicked, stopped: fixture.engine.setGoLiveSource === fixture.original && fixture.handlers.size === fixture.baseline,
            platform: await StreamAudioNative.getPlatform(),
            stock: !Plugins.plugins.StreamAudioSelector,
            lifecycle: [Plugins.startPlugin, Plugins.stopPlugin, Webpack.onceReady?.then, Util.Logger,
                Components.ErrorBoundary.wrap].every(fn => typeof fn === "function")
        };
    })()`);
    assert.deepEqual(result, { platform: "linux", stock: true, lifecycle: true, started: true, repicked: true, stopped: true });
    await win.loadURL("https://example.invalid/");
    assert.equal(await wc.executeJavaScript("typeof globalThis.StreamAudioNative"), "undefined");
    assert.deepEqual(errors, []);
    console.log("Stock Vencord lifecycle, companion IPC and origin isolation passed.");
    app.exit(0);
}).catch(error => {
    console.error(error);
    app.exit(1);
});
