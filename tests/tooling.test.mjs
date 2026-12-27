import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";

const files = [
    "patcher.js", "preload.js", "renderer.js", "renderer.css",
    "vencordDesktopMain.js", "vencordDesktopPreload.js",
    "vencordDesktopRenderer.js", "vencordDesktopRenderer.css"
];

async function fixture(env = {}) {
    const root = await mkdtemp(join(tmpdir(), "vencord-stream-audio-test-"));
    const project = join(root, "project");
    const config = join(root, "config");
    const checkout = join(root, "checkout");
    await mkdir(join(project, "tools"), { recursive: true });
    await mkdir(join(project, "plugin"), { recursive: true });
    await mkdir(join(project, "dist"), { recursive: true });
    await mkdir(join(config, "dist"), { recursive: true });
    await mkdir(join(checkout, "src/userplugins/streamAudioSelector.desktop"), { recursive: true });
    await writeFile(join(config, "dist/original.txt"), "retain me");
    await writeFile(join(checkout, "src/userplugins/streamAudioSelector.desktop/legacy.ts"), "legacy source");
    await cp(resolve(import.meta.dirname, "../tools/manage.mjs"), join(project, "tools/manage.mjs"));
    if (process.platform === "linux") {
        const bin = join(root, "process-bin");
        await mkdir(bin);
        env.PATH = `${bin}${delimiter}${env.PATH ?? process.env.PATH}`;
        await writeFile(join(bin, "ps"),
            '#!/bin/sh\nprintf "%s\\n" "$TOOLING_PS_OUTPUT"\nexit "${TOOLING_PS_STATUS:-0}"\n',
            { mode: 0o755 });
    }
    function run(command, ...args) {
        return spawnSync(process.execPath, [join(project, "tools/manage.mjs"), command, ...args], {
            cwd: project,
            encoding: "utf8",
            env: { ...process.env, ...env, VENCORD_CONFIG: config, VENCORD_CHECKOUT: checkout }
        });
    }
    return { root, project, config, checkout, run, cleanup: () => rm(root, { recursive: true }) };
}

test("source linking retains legacy source outside plugin enumeration and is idempotent", async () => {
    const f = await fixture();
    try {
        assert.notEqual(f.run("link").status, 0);
        assert.equal(f.run("link", "--confirm").status, 0);
        assert.equal(f.run("link", "--confirm").status, 0);
        const backups = await readdir(join(f.project, ".source-backups"));
        assert.equal(backups.length, 1);
        assert.equal(await readFile(join(f.project, ".source-backups", backups[0], "legacy.ts"), "utf8"), "legacy source");
    } finally { await f.cleanup(); }
});

test("validation uses the checkout lint script and isolates Electron types from ancestor installs", {
    skip: process.platform === "win32"
}, async () => {
    const env = {};
    const f = await fixture(env);
    try {
        const bin = join(f.root, "bin");
        await mkdir(bin);
        env.PATH = `${bin}${delimiter}${process.env.PATH}`;
        env.TOOLING_COMMAND_LOG = join(f.root, "commands.log");
        await writeFile(join(bin, "pnpm"),
            '#!/bin/sh\nprintf "%s\\n" "$*" >> "$TOOLING_COMMAND_LOG"\n', { mode: 0o755 });
        await mkdir(join(f.project, "tests"));
        for (const file of ["plugin.test.mjs", "tooling.test.mjs"]) {
            await writeFile(join(f.project, "tests", file), "");
        }
        await writeFile(join(f.project, "plugin/index.tsx"), "");
        await writeFile(join(f.project, "plugin/native.ts"), "");
        assert.equal(f.run("link", "--confirm").status, 0);
        const checked = f.run("check");
        assert.equal(checked.status, 0, checked.stderr);
        assert.deepEqual((await readFile(env.TOOLING_COMMAND_LOG, "utf8")).trim().split("\n"), [
            "run lint --no-ignore src/userplugins/streamAudioSelector.desktop/index.tsx src/userplugins/streamAudioSelector.desktop/native.ts",
            "test:ts"
        ]);

        const checkout = process.env.VENCORD_CHECKOUT ?? join(homedir(), ".local/src/Vencord");
        const modules = join(f.checkout, "node_modules");
        await mkdir(join(modules, "standalone-electron-types"), { recursive: true });
        await symlink(resolve(checkout, "node_modules/typescript"), join(modules, "typescript"));
        await writeFile(join(modules, "standalone-electron-types/electron.d.ts"),
            'declare module "electron" { export const version: "checkout"; }');
        await mkdir(join(f.root, "node_modules/electron"), { recursive: true });
        await writeFile(join(f.root, "node_modules/electron/index.d.ts"), 'export const version: "ancestor";');
        await writeFile(join(f.checkout, "tsconfig.json"), JSON.stringify({
            compilerOptions: { moduleResolution: "bundler", module: "esnext", types: [], paths: { "@test": ["./src/test"] } },
            include: ["src"]
        }));
        await writeFile(join(f.checkout, "src/test.ts"), 'export { version } from "electron";');
        await writeFile(join(f.project, "plugin/native.ts"), 'import { version } from "@test"; const value: "checkout" = version;');
        await writeFile(join(bin, "pnpm"),
            '#!/bin/sh\nif [ "$1" = test:ts ]; then shift; exec node node_modules/typescript/bin/tsc --noEmit "$@"; fi\n');
        const isolated = f.run("check");
        assert.equal(isolated.status, 0, isolated.stdout + isolated.stderr);
        assert.ok(!(await readdir(f.checkout)).some(name => name.startsWith(".stream-audio-")));
    } finally { await f.cleanup(); }
});

test("deployment requires explicit confirmation and rejects changed plugin source", async () => {
    const f = await fixture();
    try {
        assert.notEqual(f.run("deploy").status, 0);
        await writeFile(join(f.project, "dist/.stream-audio-build.json"), JSON.stringify({ plugin: "changed" }));
        const result = f.run("deploy", "--confirm");
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /changed since validation/);
        assert.equal(await readFile(join(f.config, "dist/original.txt"), "utf8"), "retain me");
    } finally { await f.cleanup(); }
});

async function preparedBuild(f, transform = contents => contents) {
    const hashes = {};
    for (const file of files) {
        const contents = transform(file.endsWith(".js")
            ? "// Updater Disabled: true\n// StreamAudioSelector\n" : "/* style */\n", file);
        await writeFile(join(f.project, "dist", file), contents);
        hashes[file] = createHash("sha256").update(contents).digest("hex");
    }
    await writeFile(join(f.project, "dist/.stream-audio-build.json"), JSON.stringify({
        plugin: createHash("sha256").digest("hex"), files, hashes
    }));
}

test("deployment and rollback refuse a running Discord before touching installed artifacts", {
    skip: process.platform !== "linux"
}, async () => {
    const env = { TOOLING_PS_OUTPUT: "node\nDiscord\n" };
    const f = await fixture(env);
    try {
        await preparedBuild(f);
        const refused = f.run("deploy", "--confirm");
        assert.notEqual(refused.status, 0);
        assert.match(refused.stderr, /Quit Discord/);
        assert.deepEqual(await readdir(f.config), ["dist"]);
        assert.equal(await readFile(join(f.config, "dist/original.txt"), "utf8"), "retain me");
        env.TOOLING_PS_OUTPUT = "node\n";
        const deployed = f.run("deploy", "--confirm");
        assert.equal(deployed.status, 0, deployed.stderr);
        const backup = (await readdir(f.config)).find(file => file.startsWith("dist.pre-stream-audio-"));
        env.TOOLING_PS_OUTPUT = "DiscordCanary\n";
        const rolled = f.run("rollback", "--confirm", "--backup", join(f.config, backup));
        assert.notEqual(rolled.status, 0);
        assert.match(rolled.stderr, /Quit Discord/);
        assert.ok((await readdir(join(f.config, "dist"))).includes("renderer.js"));
        assert.equal(await readFile(join(f.config, backup, "original.txt"), "utf8"), "retain me");
    } finally { await f.cleanup(); }
});

test("deployment fails closed when running-process inspection fails", {
    skip: process.platform !== "linux"
}, async () => {
    const f = await fixture({ TOOLING_PS_STATUS: "1" });
    try {
        await preparedBuild(f);
        const result = f.run("deploy", "--confirm");
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /verify.*Discord/i);
        assert.deepEqual(await readdir(f.config), ["dist"]);
        assert.equal(await readFile(join(f.config, "dist/original.txt"), "utf8"), "retain me");
    } finally { await f.cleanup(); }
});

test("atomic deployment preserves unrelated artifacts and rollback preserves both versions", async () => {
    const f = await fixture();
    try {
        await preparedBuild(f);
        const deployed = f.run("deploy", "--confirm");
        assert.equal(deployed.status, 0, deployed.stderr);
        assert.equal(await readFile(join(f.config, "dist/original.txt"), "utf8"), "retain me");
        const backup = (await readdir(f.config)).find(file => file.startsWith("dist.pre-stream-audio-"));
        const rolled = f.run("rollback", "--confirm", "--backup", join(f.config, backup));
        assert.equal(rolled.status, 0, rolled.stderr);
        assert.equal(await readFile(join(f.config, "dist/original.txt"), "utf8"), "retain me");
        assert.ok(!(await readdir(join(f.config, "dist"))).includes("renderer.js"));
        const retained = (await readdir(f.config)).filter(file => file.startsWith("dist.pre-stream-audio-"));
        assert.equal(retained.length, 1);
        assert.ok((await readdir(join(f.config, retained[0]))).includes("renderer.js"));
    } finally { await f.cleanup(); }
});

test("enabled updater, absent plugin and corrupted artifacts are refused before swapping", async () => {
    const f = await fixture();
    try {
        for (const [transform, error] of [
            [contents => contents.replace("Updater Disabled: true", "Updater Disabled: false"), /enabled updater/],
            [contents => contents.replace("StreamAudioSelector", "Absent"), /does not include the plugin/]
        ]) {
            await preparedBuild(f, transform);
            const result = f.run("deploy", "--confirm");
            assert.notEqual(result.status, 0);
            assert.match(result.stderr, error);
        }
        await preparedBuild(f);
        await writeFile(join(f.project, "dist/renderer.css"), "corrupt");
        const result = f.run("deploy", "--confirm");
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /Artifact changed since validation/);
        assert.equal(await readFile(join(f.config, "dist/original.txt"), "utf8"), "retain me");
        assert.equal((await readdir(f.config)).filter(file => file.startsWith("dist.pre-stream-audio-")).length, 0);
    } finally { await f.cleanup(); }
});

test("rollback rejects paths outside retained Vencord backups", async () => {
    const f = await fixture();
    try {
        const result = f.run("rollback", "--confirm", "--backup", f.project);
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /only retained/);
        assert.equal(await readFile(join(f.config, "dist/original.txt"), "utf8"), "retain me");
    } finally { await f.cleanup(); }
});
