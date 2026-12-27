/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 corigne
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const config = resolve(process.env.VENCORD_CONFIG ?? join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "Vencord"));
const destination = process.argv[2] ?? join(root, "dist/stream-audio.asar");
const output = dirname(destination);
await mkdir(output, { recursive: true });
const temp = await mkdtemp(join(output, ".companion-"));
const app = join(temp, "app");
const archive = join(temp, "loader.asar");

function bundle(name, destination, ...flags) {
    execFileSync("esbuild", [`companion/${name}.cjs`, "--bundle", "--tsconfig-raw={}",
        `--outfile=${destination}`, "--log-level=warning", ...flags], { cwd: root, stdio: "inherit" });
}

try {
    await mkdir(app);
    const renderer = join(temp, "renderer.js");
    bundle("renderer", renderer, "--platform=browser", "--define:IS_VESKTOP=false",
        "--define:VencordNative.pluginHelpers.StreamAudioSelector=StreamAudioNative",
        "--jsx-factory=Vencord.Webpack.Common.React.createElement",
        "--jsx-fragment=Vencord.Webpack.Common.React.Fragment",
        "--alias:@components/ErrorBoundary=./companion/boundary.js",
        ...["@utils/types", "@utils/Logger", "@components/Button", "@components/Paragraph", "@webpack/common"]
            .map(name => `--alias:${name}=./companion/runtime.js`));
    bundle("preload", join(app, "preload.cjs"), "--platform=node", "--external:electron",
        `--define:RENDERER_SOURCE=${JSON.stringify(await readFile(renderer, "utf8"))}`);
    bundle("main", join(app, "main.cjs"), "--platform=node", "--external:electron");
    await writeFile(join(app, "package.json"), JSON.stringify({ name: "discord", main: "index.js" }));
    await writeFile(join(app, "index.js"), `
// StreamAudioSelector original loader: ${process.argv[3] ?? "standalone"}
if (!process.argv.includes("--vanilla")) {
    try { require("./main.cjs"); } catch (error) { console.error("[StreamAudioSelector]", error); }
}
require(${JSON.stringify(join(config, "dist/patcher.js"))});
`);
    execFileSync("asar", ["pack", app, archive], { stdio: "inherit" });
    await rename(archive, destination);
    console.log(`Companion built for ${config}`);
} finally {
    await rm(temp, { recursive: true });
}
