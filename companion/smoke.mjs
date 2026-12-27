/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 corigne
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const stock = process.argv[2];
if (!stock) throw new Error("Pass a stock Vencord dist directory.");
const dir = await mkdtemp(join(tmpdir(), "stream-audio-stock-"));
const root = resolve(import.meta.dirname, "..");
try {
    const config = join(dir, "Vencord");
    const env = {
        ...process.env, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, XDG_STATE_HOME: dir,
        VENCORD_USER_DATA_DIR: config, VENCORD_CONFIG: config, DISABLE_UPDATER_AUTO_PATCHING: "1"
    };
    delete env.NODE_OPTIONS;
    await mkdir(join(config, "dist"), { recursive: true });
    for (const file of ["patcher.js", "preload.js", "renderer.js", "renderer.css"]) {
        const path = resolve(stock, file);
        if (file.endsWith(".js")) {
            const code = await readFile(path, "utf8");
            if (code.includes("StreamAudioSelector") || !code.includes("// Updater Disabled: false")) {
                throw new Error(`Expected unmodified stock ${file}`);
            }
        }
        await copyFile(path, join(config, "dist", file));
    }
    const stub = join(dir, "stub");
    await mkdir(stub);
    await writeFile(join(stub, "package.json"), JSON.stringify({ name: "discord", main: "index.js" }));
    await writeFile(join(stub, "preload.js"), "");
    await copyFile(join(import.meta.dirname, "smoke-host.cjs"), join(stub, "index.js"));
    execFileSync("asar", ["pack", stub, join(dir, "_app.asar")]);
    const loader = join(config, "loader.asar");
    const loaderSource = join(dir, "loader");
    await mkdir(loaderSource);
    await writeFile(join(loaderSource, "index.js"), `require(${JSON.stringify(join(config, "dist/patcher.js"))})`);
    await writeFile(join(loaderSource, "package.json"), JSON.stringify({ name: "discord", main: "index.js" }));
    execFileSync("asar", ["pack", loaderSource, loader]);
    const original = await readFile(loader);

    // This installation is private to the fixture; never inspect or stop the user's client.
    const bin = join(dir, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "ps"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    function manage(command) {
        execFileSync(process.execPath, [join(root, "tools/manage.mjs"), command, "--confirm"], {
            env: { ...env, PATH: `${bin}:${env.PATH}` }, stdio: "inherit"
        });
    }
    manage("companion-install");
    manage("companion-install");
    await copyFile(loader, join(dir, "app.asar"));
    // Electron's CLI uses default_app.asar as require.main, unlike packaged Discord.
    const entry = join(dir, "host.cjs");
    await writeFile(entry, `
process.on("uncaughtException", error => { console.error(error); require("electron").app.exit(1); });
require.main.path = __dirname + "/app.asar";
require.main.filename = require.main.path + "/index.js";
try { require(require.main.filename); }
catch (error) { console.error(error); require("electron").app.exit(1); }
`);
    execFileSync("electron", [entry], { env, stdio: "inherit", timeout: 15000 });
    manage("companion-remove");
    assert.deepEqual(await readFile(loader), original);
    for (const file of ["patcher.js", "preload.js", "renderer.js", "renderer.css"]) {
        assert.deepEqual(await readFile(join(config, "dist", file)), await readFile(resolve(stock, file)));
    }
    console.log("Stock files unchanged; managed loader restored byte for byte.");
} finally {
    await rm(dir, { recursive: true });
}
