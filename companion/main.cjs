const { app, ipcMain, session } = require("electron");
const { join } = require("node:path");
const native = require("../plugin/native.ts");

const methods = new Map([
    ["getPlatform", native.getPlatform],
    ["listAudioSources", native.listAudioSources],
    ["getSuggestedSource", native.getSuggestedSource],
    ["resolveAutomaticSelection", native.resolveAutomaticSelection],
    ["resolveSelection", native.resolveSelection],
    ["auditCaptureRoute", native.auditCaptureRoute]
]);

app.whenReady().then(() => {
    const discord = session.defaultSession;
    ipcMain.handle("stream-audio:invoke", (event, method, arg) => {
        const frame = event.senderFrame;
        if (!frame || frame !== event.sender.mainFrame || event.sender.session !== discord
            || new URL(frame.url).origin !== "https://discord.com" || !methods.has(method)) {
            throw new Error("Invalid stream audio request.");
        }
        if (method === "resolveSelection" || method === "auditCaptureRoute") {
            if (!Number.isSafeInteger(arg?.pid) || arg.pid <= 1 || typeof arg.processStartTime !== "string") {
                throw new Error("Invalid process selection.");
            }
        }
        return methods.get(method)(event, arg);
    });
    discord.registerPreloadScript({ type: "frame", filePath: join(__dirname, "preload.cjs") });
}).catch(error => console.error("[StreamAudioSelector] Companion unavailable", error));
