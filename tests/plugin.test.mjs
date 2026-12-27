import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import vm from "node:vm";

const checkout = resolve(process.env.VENCORD_CHECKOUT ?? join(homedir(), ".local/src/Vencord"));
const require = createRequire(join(checkout, "package.json"));
const { build } = require("esbuild");
const pluginDir = resolve(import.meta.dirname, "../plugin");

async function bundle(file, mocks) {
    const result = await build({
        entryPoints: [join(pluginDir, file)],
        bundle: true,
        write: false,
        format: "cjs",
        platform: "node",
        jsx: "transform",
        jsxFactory: "__jsx",
        jsxFragment: "__fragment",
        plugins: mocks ? [{
            name: "mock-vencord",
            setup(build) {
                build.onResolve({ filter: /^@/ }, args => ({ path: args.path, namespace: "mock" }));
                build.onLoad({ filter: /.*/, namespace: "mock" }, args => ({
                    contents: args.path === "@utils/types"
                        ? "export default x => x;"
                        : args.path === "@components/ErrorBoundary"
                            ? "export default globalThis.__mocks.ErrorBoundary;"
                            : args.path === "@utils/Logger"
                                ? "export const Logger = globalThis.__mocks.Logger;"
                                : `const m=globalThis.__mocks;export const {
                                    Paragraph, Button, ApplicationStreamingStore, closeModal, MediaEngineStore,
                                    Modal, openModal, RunningGameStore, SearchableSelect, showToast, useState
                                }=m;`
                }));
            }
        }] : []
    });
    return result.outputFiles[0].text;
}

function load(code, overrides = {}) {
    const module = { exports: {} };
    const context = {
        module,
        exports: module.exports,
        require,
        console,
        process,
        ...overrides
    };
    vm.runInNewContext(code, context);
    return module.exports;
}

const routingCode = await bundle("routing.ts");
const sessionCode = await bundle("session.ts");
const nativeCode = await bundle("native.ts");
const rendererCode = await bundle("index.tsx", true);
const { listSources, resolveSource } = load(routingCode);
const { createSession } = load(sessionCode);

function input(pid, name = "Player", index = 12) {
    return {
        index,
        properties: {
            "application.process.id": String(pid),
            "application.name": name,
            "application.process.binary": name.toLowerCase(),
            "node.name": name,
            "object.id": String(index + 100),
            "object.serial": String(index + 1000)
        }
    };
}

const settle = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
    await new Promise(resolve => setImmediate(resolve));
};

test("application selection captures all streams from one PID regardless of stream identity", () => {
    const nodes = [input(42), input(43), input(42)];
    const sources = listSources(nodes);
    assert.equal(sources.length, 2);
    const source = sources.find(source => source.selection.pid === 42);
    assert.equal(resolveSource(nodes, source.selection).pid, 42);
    assert.equal(resolveSource([input(43)], source.selection).pid, 0);
    assert.equal(resolveSource([input(42, "Other")], source.selection).pid, 42);
    assert.equal(resolveSource([...nodes, input(42, "Other")], source.selection).pid, 42);
    assert.equal(listSources([...nodes, input(42, "Other")]).length, 2);
});

test("invalid PIDs, empty selectors and Discord playback cannot become application capture", () => {
    assert.equal(listSources([input(0), input(1), input(-2), input(42, "Discord")]).length, 0);
    assert.throws(() => resolveSource([], { pid: 42, properties: {} }), /Invalid application selection/);
    assert.throws(() => resolveSource([], { pid: 1, properties: { "node.name": "Player" } }), /Invalid/);
    assert.throws(() => resolveSource([], { pid: 42, properties: { arbitrary: "x" } }), /Invalid/);
});

test("stop, source switch and restart invalidate in-flight application resolution", async () => {
    const calls = [];
    const session = createSession(pid => calls.push(pid));
    let finish;
    const first = session.begin();
    const pending = session.resolve(first, () => new Promise(resolve => { finish = resolve; }));
    session.end();
    const second = session.begin();
    await session.resolve(second, async () => 43);
    finish(42);
    await pending;
    assert.deepEqual(calls, [0, 0, 43]);
    assert.equal(session.isCurrent(first), false);
});

test("route failure silences capture and stays blocked until another stream begins", async () => {
    const calls = [];
    const session = createSession(pid => calls.push(pid));
    const token = session.begin();
    await session.resolve(token, async () => 42);
    await assert.rejects(session.resolve(token, async () => { throw new Error("backend unavailable"); }), /backend unavailable/);
    await session.resolve(token, async () => 43);
    assert.deepEqual(calls, [0, 42, 0]);
    const next = session.begin();
    await session.resolve(next, async () => 43);
    assert.deepEqual(calls, [0, 42, 0, 0, 43]);
});

test("unchanged routes are not repeatedly sent to the media engine", async () => {
    const calls = [];
    const session = createSession(pid => calls.push(pid));
    const token = session.begin();
    await session.resolve(token, async () => 42);
    await session.resolve(token, async () => 42);
    assert.deepEqual(calls, [0, 42]);
});

function nativeHarness({
    platform = "linux", casts = [], inputs = [], outputs = [], clients = [], graph = [],
    windows = [{ id: 7, pid: 42, app_id: "player", title: "Player" }],
    processes = new Map([[42, "100"]])
} = {}) {
    const commands = [];
    const fakeExec = () => { throw new Error("Only promisified execution is expected."); };
    fakeExec[promisify.custom] = async (command, args, options) => {
        commands.push({ command, args, options });
        assert.equal(options.timeout, 3000);
        assert.equal(options.maxBuffer, 4 * 1024 * 1024);
        if (command === "niri") return { stdout: JSON.stringify(args.at(-1) === "casts" ? casts : windows) };
        if (command === "pw-dump") return { stdout: JSON.stringify(graph) };
        assert.equal(command, "pactl");
        const data = { "sink-inputs": inputs, "source-outputs": outputs, clients };
        return { stdout: JSON.stringify(data[args.at(-1)]) };
    };
    const exports = load(nativeCode, {
        process: { platform, pid: 500, env: { NIRI_SOCKET: "/mock/niri.sock" } },
        require(name) {
            if (name === "node:child_process") return { execFile: fakeExec };
            if (name === "node:fs/promises") return {
                readFile: async path => {
                    if (path.endsWith("/stat")) {
                        const pid = Number(path.split("/")[2]);
                        const start = processes.get(pid);
                        if (!start) throw Object.assign(new Error("Process exited"), { code: "ENOENT" });
                        return `${pid} (test process) S ${Array(18).fill("0").join(" ")} ${start} 0`;
                    }
                    if (path === "/proc/501/status") return "PPid:\t500\n";
                    return "PPid:\t1\n";
                }
            };
            return require(name);
        }
    });
    return { ...exports, commands };
}

function videoGraph(...sources) {
    return sources.flatMap(({ source, pid = 501 }, index) => [
        {
            id: source, type: "PipeWire:Interface:Node",
            info: { props: { "media.class": "Stream/Output/Video" } }
        },
        {
            id: 100 + index, type: "PipeWire:Interface:Node",
            info: { props: { "media.class": "Stream/Input/Video", "client.id": 200 + index } }
        },
        {
            id: 200 + index, type: "PipeWire:Interface:Client",
            info: { props: { "application.process.id": String(pid) } }
        },
        {
            id: 300 + index, type: "PipeWire:Interface:Link",
            info: { "output-node-id": source, "input-node-id": 100 + index, state: "active" }
        }
    ]);
}

test("client-owned playback supports discovery, automatic selection and process-scoped capture audits", async () => {
    const stream = (index = 12) => {
        const node = input(42, "supersonic", index);
        delete node.properties["application.process.id"];
        delete node.properties["application.process.binary"];
        return { ...node, client: "70" };
    };
    const inputs = [stream(), input(43, "Other", 30)];
    const outputs = [{
        client: 17,
        properties: { "application.name": "discord_capture", "target.object": "1012" }
    }];
    const clients = [
        { index: 70, properties: { "application.process.id": "42", "application.process.binary": "supersonic-desktop" } },
        { index: 17, properties: { "application.process.id": "501" } }
    ];
    const backend = nativeHarness({
        inputs, outputs, clients,
        casts: [{ is_active: true, stream_id: 1, pw_node_id: 10, target: { Window: { id: 7 } } }],
        graph: videoGraph({ source: 10 })
    });
    const source = (await backend.listAudioSources(null)).find(source => source.selection.pid === 42);
    assert.ok(source, "Playback PID must fall back to its exact owning client");
    assert.equal(source.selection.processStartTime, "100");
    assert.match(source.label, /^supersonic /);
    assert.equal((await backend.resolveAutomaticSelection(null, "prepicked:window")).source.selection.pid, 42);
    assert.equal((await backend.getSuggestedSource(null)).selection.pid, 42);
    const initial = await backend.resolveSelection(null, source.selection);
    assert.equal(initial.pid, 42);
    assert.equal(await backend.auditCaptureRoute(null, source.selection), true);
    inputs.shift();
    assert.equal((await backend.resolveSelection(null, source.selection)).pid, 0);
    inputs.push(stream(20), stream(21));
    const resumed = await backend.resolveSelection(null, source.selection);
    assert.equal(resumed.pid, 42);
    assert.notEqual(resumed.revision, initial.revision);
    outputs[0].properties["target.object"] = "1021";
    assert.equal(await backend.auditCaptureRoute(null, source.selection), true);
    outputs[0].properties["target.object"] = "1030";
    assert.equal(await backend.auditCaptureRoute(null, source.selection), false);
    clients[0].properties["application.process.id"] = "43";
    assert.equal((await backend.resolveSelection(null, source.selection)).pid, 0);
});

test("client metadata never replaces explicit stream ownership or admits unknown and Discord playback", async () => {
    const explicit = { ...input(42), client: 70 };
    const missing = { ...input(42, "Unknown"), client: 71 };
    const discord = { ...input(42, "Music"), client: 72 };
    delete missing.properties["application.process.id"];
    delete discord.properties["application.process.id"];
    delete discord.properties["application.process.binary"];
    const backend = nativeHarness({
        inputs: [explicit, missing, discord],
        clients: [
            { index: 70, properties: { "application.process.id": "43" } },
            { index: 72, properties: { "application.process.id": "42", "application.process.binary": "Discord" } }
        ]
    });
    assert.equal((await backend.listAudioSources(null)).length, 1);
    const { selection } = (await backend.listAudioSources(null))[0];
    assert.equal(selection.pid, 42);
    assert.equal((await backend.resolveSelection(null, selection)).pid, 0);
});

test("automatic audio requires an owned video link and exact window process", async () => {
    const backend = nativeHarness({
        casts: [{ is_active: true, stream_id: 1, pw_node_id: 10, target: { Window: { id: 7 } } }],
        graph: videoGraph({ source: 10 }),
        inputs: [input(42), input(43)]
    });
    const result = await backend.resolveAutomaticSelection(null, "prepicked:window");
    assert.equal(result.status, "matched");
    assert.equal(result.source.selection.pid, 42);
});

test("an unrelated newer cast does not prevent identifying Discord's owned cast", async () => {
    const backend = nativeHarness({
        casts: [
            { is_active: true, stream_id: 1, pw_node_id: 10, target: { Window: { id: 7 } } },
            { is_active: true, stream_id: 2, pw_node_id: 20, target: { Window: { id: 8 } } }
        ],
        graph: videoGraph({ source: 10 }, { source: 20, pid: 999 }),
        inputs: [input(42)]
    });
    assert.equal((await backend.resolveAutomaticSelection(null, "prepicked:window")).source.selection.pid, 42);
});

test("exact window PID without verified capture ownership never auto-selects", async () => {
    for (const graph of [[], videoGraph({ source: 10, pid: 999 })]) {
        const backend = nativeHarness({
            casts: [{ is_active: true, stream_id: 1, pw_node_id: 10, target: { Window: { id: 7 } } }],
            graph, inputs: [input(42)]
        });
        assert.equal((await backend.resolveAutomaticSelection(null, "prepicked:window")).status, "pending");
    }
});

test("multiple owned casts remain ambiguous rather than choosing the newest", async () => {
    const backend = nativeHarness({
        casts: [
            { is_active: true, stream_id: 1, pw_node_id: 10, target: { Window: { id: 7 } } },
            { is_active: true, stream_id: 2, pw_node_id: 20, target: { Window: { id: 8 } } }
        ],
        graph: videoGraph({ source: 10 }, { source: 20 }), inputs: [input(42)]
    });
    assert.equal((await backend.resolveAutomaticSelection(null, "prepicked:window")).status, "pending");
});

test("PID mismatch requires manual selection; distinct streams in the exact PID do not", async () => {
    for (const inputs of [[input(43)], [input(42), input(42, "Other")]]) {
        const backend = nativeHarness({
            casts: [{ is_active: true, stream_id: 1, pw_node_id: 10, target: { Window: { id: 7 } } }],
            graph: videoGraph({ source: 10 }), inputs
        });
        assert.equal((await backend.resolveAutomaticSelection(null, "prepicked:window")).status,
            inputs.length === 1 ? "manual" : "matched");
    }
});

test("screen sharing never becomes an automatic entire-system audio selection", async () => {
    const backend = nativeHarness({ graph: videoGraph({ source: 10 }), inputs: [input(42)] });
    assert.equal((await backend.resolveAutomaticSelection(null, "prepicked:screen")).status, "manual");
    assert.equal(backend.commands.length, 0);
});

test("ambiguous compositor casts never guess the newest window", async () => {
    const cast = { is_active: true, stream_id: 1, target: { Window: { id: 7 } } };
    const backend = nativeHarness({ casts: [cast, { ...cast, stream_id: 2 }], inputs: [input(42)] });
    assert.equal(await backend.getSuggestedSource(null), null);
    assert.equal(backend.commands.length, 1);
});

test("compositor suggestion requires an exact window PID", async () => {
    const casts = [{ is_active: true, stream_id: 1, target: { Window: { id: 7 } } }];
    const backend = nativeHarness({ casts, inputs: [input(42), input(43, "Player")] });
    assert.equal((await backend.getSuggestedSource(null)).selection.pid, 42);
    const mismatch = nativeHarness({ casts, inputs: [input(43, "Player")] });
    assert.equal(await mismatch.getSuggestedSource(null), null);
});

test("capture audit accepts PipeWire object IDs and serials but rejects unrelated targets", async () => {
    const app = input(42);
    const selection = { ...listSources([app])[0].selection, processStartTime: "100" };
    const client = { index: 17, properties: { "application.process.id": "501" } };
    const capture = target => ({
        index: 40,
        client: 17,
        properties: { "application.name": "discord_capture", "target.object": target }
    });
    for (const target of ["12", "112", "1012"]) {
        const backend = nativeHarness({ inputs: [app], outputs: [capture(target)], clients: [client] });
        assert.equal(await backend.auditCaptureRoute(null, selection), true);
        assert.ok(backend.commands.every(call => call.command === "pactl"));
    }
    const backend = nativeHarness({ inputs: [app], outputs: [capture("999")], clients: [client] });
    assert.equal(await backend.auditCaptureRoute(null, selection), false);
    assert.ok(backend.commands.every(call => !call.args.includes("destroy")));
});

test("capture audit does not interfere with another Discord process or microphone", async () => {
    const app = input(42);
    const backend = nativeHarness({
        inputs: [app],
        outputs: [
            { client: 18, properties: { "application.name": "discord_capture", "target.object": "999" } },
            { client: 17, properties: { "application.name": "WEBRTC VoiceEngine", "target.object": "999" } }
        ],
        clients: [
            { index: 17, properties: { "application.process.id": "501" } },
            { index: 18, properties: { "application.process.id": "999" } }
        ]
    });
    assert.equal(await backend.auditCaptureRoute(null, {
        ...listSources([app])[0].selection, processStartTime: "100"
    }), true);
});

test("process selection survives silence and accepts replacement and additional streams, not a reused PID", async () => {
    const inputs = [input(42, "Firefox"), input(43, "Other")];
    const processes = new Map([[42, "100"]]);
    const backend = nativeHarness({ inputs, processes });
    const { selection } = (await backend.listAudioSources(null)).find(source => source.selection.pid === 42);
    assert.equal(selection.processStartTime, "100");
    const first = await backend.resolveSelection(null, selection);
    assert.equal(first.pid, 42);
    inputs.splice(0, 1);
    assert.equal((await backend.resolveSelection(null, selection)).pid, 0);
    inputs.push(input(42, "Firefox new stream", 20));
    const resumed = await backend.resolveSelection(null, selection);
    assert.equal(resumed.pid, 42);
    assert.notEqual(resumed.revision, first.revision);
    inputs.push(input(42, "Firefox another stream", 21));
    const added = await backend.resolveSelection(null, selection);
    assert.notEqual(added.revision, resumed.revision);
    inputs.reverse();
    assert.equal((await backend.resolveSelection(null, selection)).revision, added.revision);
    inputs.splice(inputs.findIndex(stream => stream.index === 20), 1);
    assert.notEqual((await backend.resolveSelection(null, selection)).revision, added.revision);
    processes.set(42, "200");
    assert.equal((await backend.resolveSelection(null, selection)).pid, 0);
    assert.equal(await backend.auditCaptureRoute(null, selection), false);
    processes.delete(42);
    assert.equal((await backend.resolveSelection(null, selection)).pid, 0);
});

for (const automatic of [false, true]) {
    test(`${automatic ? "automatic" : "manual"} process consent survives Firefox stream churn without a picker or failure`, async () => {
        const inputs = [input(42, "Firefox")];
        const backend = nativeHarness({ inputs });
        const source = (await backend.listAudioSources(null))[0];
        const h = rendererHarness({ verifiedAutomatic: automatic ? source : null });
        h.setApplications([source]);
        h.setResolver(selection => backend.resolveSelection(null, selection));
        h.setAudit(selection => backend.auditCaptureRoute(null, selection));
        h.plugin.start();
        h.startShare();
        await h.tick();
        if (!automatic) await h.choose("0");
        assert.equal(h.calls.filter(call => call[0] === "audio").at(-1)[1], 42);
        inputs.length = 0;
        await h.tick();
        assert.equal(h.calls.filter(call => call[0] === "audio").at(-1)[1], 0);
        inputs.push(input(43, "Other"), input(42, "Firefox resumed", 20));
        await h.tick();
        assert.equal(h.calls.filter(call => call[0] === "audio").at(-1)[1], 42);
        const count = h.calls.filter(call => call[0] === "audio").length;
        inputs.push(input(42, "Firefox second stream", 21));
        await h.tick();
        assert.deepEqual(h.calls.filter(call => call[0] === "audio").slice(count).map(call => call[1]), [0, 42]);
        const stable = h.calls.filter(call => call[0] === "audio").length;
        await h.tick();
        assert.equal(h.calls.filter(call => call[0] === "audio").length, stable);
        inputs.splice(inputs.findIndex(stream => stream.index === 20), 1);
        await h.tick();
        assert.deepEqual(h.calls.filter(call => call[0] === "audio").slice(stable).map(call => call[1]), [0, 42]);
        assert.equal(h.modals.size, 0);
        assert.equal(h.calls.some(call => call[0] === "toast"), false);
        h.plugin.stop();
    });
}

test("audit accepts every stream from the selected process but no foreign process", async () => {
    const inputs = [input(42, "Firefox", 20), input(42, "Firefox new stream", 21), input(43, "Other", 22)];
    const outputs = [20, 21].map(index => ({
        client: 17,
        properties: { "application.name": "discord_capture", "target.object": String(index + 1000) }
    }));
    const backend = nativeHarness({
        inputs, outputs, clients: [{ index: 17, properties: { "application.process.id": "501" } }]
    });
    const { selection } = (await backend.listAudioSources(null)).find(source => source.selection.pid === 42);
    assert.equal(await backend.auditCaptureRoute(null, selection), true);
    outputs[1].properties["target.object"] = "1022";
    assert.equal(await backend.auditCaptureRoute(null, selection), false);
});

for (const platform of ["win32", "darwin"]) {
    test(`${platform} never invokes Linux commands`, async () => {
        const backend = nativeHarness({ platform });
        assert.equal(backend.getPlatform(null), platform);
        assert.equal(await backend.getSuggestedSource(null), null);
        await assert.rejects(backend.listAudioSources(null), /Linux-only/);
        assert.equal(backend.commands.length, 0);
    });
}

function rendererHarness({
    platform = "linux", supported = true, vesktop = false, automatic = null,
    verifiedAutomatic = null, pendingAutomatic = false
} = {}) {
    const calls = [];
    const modals = new Map();
    let active = true;
    const streamListeners = new Set();
    let tick;
    let choice = "none";
    let sourcePid = null;
    let now = 0;
    let audioSources = [listSources([input(42)])[0]];
    let resolveSelection = async selection => ({ pid: selection.pid });
    let audit = async () => true;
    let getSources = async () => audioSources;
    let resolveAutomatic = async () => verifiedAutomatic
        ? { status: "matched", source: verifiedAutomatic }
        : { status: pendingAutomatic ? "pending" : "manual" };
    const original = function (source, context) {
        assert.equal(this, engine);
        calls.push(["original", source, context]);
    };
    const engine = {
        setGoLiveSource: original,
        setSoundshareSource: (...args) => calls.push(["audio", ...args]),
        supports: () => supported,
        getDesktopSource: async () => ({ id: "window:7", sourcePid })
    };
    const mocks = {
        ErrorBoundary: { wrap: component => component },
        Logger: class { error() {} warn() {} },
        ApplicationStreamingStore: {
            getCurrentUserActiveStream: () => active,
            addChangeListener: listener => streamListeners.add(listener),
            removeChangeListener: listener => streamListeners.delete(listener)
        },
        MediaEngineStore: { getMediaEngine: () => engine },
        RunningGameStore: {
            getRunningGames: () => audioSources.map(source => ({
                pid: source.selection.pid, name: "Player", exePath: "player"
            })),
            getRunningNonGames: () => []
        },
        closeModal(key) { const modal = modals.get(key); modals.delete(key); modal?.options.onCloseCallback(); },
        openModal(render, options) {
            const key = String(modals.size + 1);
            modals.set(key, { render, options });
            return key;
        },
        showToast: toast => calls.push(["toast", toast]),
        useState: () => [choice, () => {}],
        Modal: "Modal",
        Button: "Button",
        Paragraph: "Paragraph",
        SearchableSelect: "SearchableSelect"
    };
    const keys = new EventTarget();
    const plugin = load(rendererCode, {
        __mocks: mocks,
        __jsx: (type, props, ...children) => ({ type, props: { ...props, children } }),
        __fragment: "Fragment",
        Date: { now: () => now },
        IS_VESKTOP: vesktop,
        window: Object.assign(keys, { setInterval: callback => { tick = callback; return 1; }, clearInterval: () => {} }),
        VencordNative: { pluginHelpers: { StreamAudioSelector: {
            getPlatform: async () => platform,
            listAudioSources: () => getSources(),
            getSuggestedSource: async () => automatic,
            resolveAutomaticSelection: () => resolveAutomatic(),
            resolveSelection: selection => resolveSelection(selection),
            auditCaptureRoute: selection => audit(selection)
        } } }
    }).default;

    async function choose(value) {
        choice = value;
        const [key, modal] = [...modals][0];
        assert.ok(modal, "audio picker must be open");
        const element = modal.render({ onClose: () => mocks.closeModal(key) });
        const rendered = element.type(element.props);
        rendered.props.actions[0].onClick();
        await settle();
        await tick?.();
        await settle();
    }
    return {
        plugin, engine, original, calls, modals, choose,
        repick(overrides = {}) {
            return !keys.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), {
                ctrlKey: true, altKey: true, shiftKey: true, code: "KeyA", ...overrides
            }));
        },
        tick: async () => { await tick?.(); await settle(); },
        startShare(id = "prepicked:window", context = "stream") {
            engine.setGoLiveSource({ desktopDescription: { id, soundshareId: 1, useLoopback: true } }, context);
        },
        setActive(value) { active = value; for (const listener of streamListeners) listener(); },
        setSourcePid(value) { sourcePid = value; },
        setAudit(fn) { audit = fn; },
        setResolver(fn) { resolveSelection = fn; },
        setSources(fn) { getSources = fn; },
        setAutomaticResolver(fn) { resolveAutomatic = fn; },
        advanceTime(ms) { now += ms; },
        setApplications(value) { audioSources = value; }
    };
}

test("startup suppresses default system capture, enables selected audio and stops cleanly", async () => {
    const h = rendererHarness();
    h.plugin.start();
    h.plugin.start();
    h.startShare();
    const initial = h.calls.find(call => call[0] === "original")[1];
    assert.equal(initial.desktopDescription.soundshareId, 0);
    assert.equal(initial.desktopDescription.useLoopback, false);
    await h.tick();
    assert.equal(h.modals.size, 1);
    await h.choose("0");
    assert.ok(h.calls.some(call => call[0] === "audio" && call[1] === 42 && call[2] === false && call[3] === "stream"));
    h.plugin.stop();
    assert.equal(h.engine.setGoLiveSource, h.original);
    assert.deepEqual(h.calls.filter(call => call[0] === "audio").at(-1), ["audio", 0, false, "stream"]);
});

test("repick shortcut silences the old route and changes application without restarting video", async () => {
    const h = rendererHarness();
    h.plugin.start();
    assert.equal(h.repick(), false);
    h.startShare();
    await h.tick();
    await h.choose("0");
    assert.equal(h.repick({ repeat: true }), false);
    assert.equal(h.repick({ shiftKey: false }), false);
    h.setSources(async () => [{ label: "Other", selection: { pid: 88, properties: {} } }]);
    assert.equal(h.repick(), true);
    assert.deepEqual(h.calls.at(-1), ["audio", 0, false, "stream"]);
    await h.tick();
    await h.choose("0");
    assert.deepEqual(h.calls.filter(c => c[0] === "audio").at(-1), ["audio", 88, false, "stream"]);
    assert.equal(h.calls.filter(c => c[0] === "original").length, 1);
    h.plugin.stop();
    assert.equal(h.repick(), false);
});

test("screen sharing and cancelled selection do not implicitly opt into entire system", async () => {
    const h = rendererHarness();
    h.plugin.start();
    h.startShare("prepicked:screen");
    await h.tick();
    await h.choose("none");
    await h.tick();
    assert.ok(!h.calls.some(call => call[0] === "audio" && call[1] === 1));
    h.plugin.stop();
});

test("entire-system capture requires explicit selection", async () => {
    const h = rendererHarness();
    h.plugin.start();
    h.startShare("prepicked:screen");
    await h.tick();
    await h.choose("all");
    assert.ok(h.calls.some(call => call[0] === "audio" && call[1] === 1 && call[2] === false));
    h.plugin.stop();
});

test("late picker enumeration after stop cannot open a modal", async () => {
    const h = rendererHarness();
    let finish;
    h.setSources(() => new Promise(resolve => { finish = resolve; }));
    h.plugin.start();
    h.startShare();
    await h.tick();
    h.plugin.stop();
    finish([]);
    await settle();
    assert.equal(h.modals.size, 0);
});

test("late resolution cannot affect a different stream or plugin restart", async () => {
    const h = rendererHarness();
    h.plugin.start();
    h.startShare();
    await h.tick();
    await h.choose("0");
    let finish;
    h.setResolver(() => new Promise(resolve => { finish = resolve; }));
    const pending = h.tick();
    await settle();
    h.plugin.stop();
    h.plugin.start();
    h.startShare();
    finish({ pid: 42 });
    await pending;
    assert.deepEqual(h.calls.filter(call => call[0] === "audio").at(-1), ["audio", 0, false, "stream"]);
    h.plugin.stop();
});

test("unexpected capture blocks the session without destroying or restarting native nodes", async () => {
    const h = rendererHarness();
    h.plugin.start();
    h.startShare();
    await h.tick();
    h.setAudit(async () => false);
    await h.choose("0");
    await h.tick();
    assert.deepEqual(h.calls.filter(call => call[0] === "audio").at(-1), ["audio", 0, false, "stream"]);
    assert.equal(h.calls.filter(call => call[0] === "toast").length, 1);
    h.plugin.stop();
});

test("stopping does not overwrite a subsequently installed engine wrapper", async () => {
    const h = rendererHarness();
    h.plugin.start();
    const other = () => {};
    h.engine.setGoLiveSource = other;
    h.plugin.stop();
    assert.equal(h.engine.setGoLiveSource, other);
});

test("unsupported native engine and Vesktop remain unchanged", () => {
    for (const options of [{ supported: false }, { vesktop: true }]) {
        const h = rendererHarness(options);
        h.plugin.start();
        h.plugin.stop();
        assert.equal(h.engine.setGoLiveSource, h.original);
        assert.equal(h.calls.length, 0);
    }
});

for (const platform of ["win32", "darwin"]) {
    test(`${platform} uses native application identity and stream-context capture`, async () => {
        const h = rendererHarness({ platform });
        h.setSourcePid(42);
        h.plugin.start();
        h.startShare("window:7");
        await h.tick();
        assert.ok(h.calls.some(call => call[0] === "audio" && call[1] === 42 && call[3] === "stream"));
        assert.equal(h.modals.size, 0);
        h.setApplications([]);
        await h.tick();
        assert.deepEqual(h.calls.filter(call => call[0] === "audio").at(-1), ["audio", 0, false, "stream"]);
        h.plugin.stop();
    });
}

test("stream end invalidates pending resolution immediately, not after the next polling tick", async () => {
    const h = rendererHarness();
    h.plugin.start();
    h.startShare();
    await h.tick();
    await h.choose("0");
    let finish;
    h.setResolver(() => new Promise(resolve => { finish = resolve; }));
    const pending = h.tick();
    await settle();
    h.setActive(false);
    finish({ pid: 42 });
    await pending;
    assert.deepEqual(h.calls.filter(call => call[0] === "audio").at(-1), ["audio", 0, false, "stream"]);
    h.plugin.stop();
});

test("a Niri suggestion never enables audio without user selection", async () => {
    const h = rendererHarness({ automatic: listSources([input(42)])[0] });
    h.plugin.start();
    h.startShare();
    await h.tick();
    assert.equal(h.modals.size, 1);
    assert.ok(!h.calls.some(call => call[0] === "audio" && call[1] !== 0));
    h.plugin.stop();
});

test("pending resolution cannot replace a newer manual selection", async () => {
    const calls = [];
    const session = createSession(pid => calls.push(pid));
    const first = session.begin();
    let finish;
    const pending = session.resolve(first, () => new Promise(resolve => { finish = resolve; }));
    const selected = session.changeSelection(first);
    await session.resolve(selected, async () => 43);
    finish(42);
    await pending;
    assert.deepEqual(calls, [0, 43]);
});

test("later native updates cannot widen a plugin-owned route and default context stays unchanged", async () => {
    const h = rendererHarness();
    h.plugin.start();
    h.startShare();
    await h.tick();
    await h.choose("0");
    h.engine.setSoundshareSource(1, true, "stream");
    assert.deepEqual(h.calls.filter(call => call[0] === "audio").at(-1), ["audio", 42, false, "stream"]);
    h.engine.setSoundshareSource(42, false, "stream");
    assert.deepEqual(h.calls.filter(call => call[0] === "audio").at(-1), ["audio", 42, false, "stream"]);
    h.engine.setSoundshareSource(0, false, "stream");
    assert.deepEqual(h.calls.filter(call => call[0] === "audio").at(-1), ["audio", 0, false, "stream"]);
    h.engine.setSoundshareSource(1, true, "default");
    assert.deepEqual(h.calls.filter(call => call[0] === "audio").at(-1), ["audio", 1, true, "default"]);
    h.plugin.stop();
});

test("native resolution errors silence capture without an unhandled rejection or retry", async () => {
    const h = rendererHarness();
    h.plugin.start();
    h.startShare();
    await h.tick();
    await h.choose("0");
    h.setResolver(async () => { throw new Error("pactl unavailable"); });
    await h.tick();
    await h.tick();
    assert.deepEqual(h.calls.filter(call => call[0] === "audio").at(-1), ["audio", 0, false, "stream"]);
    assert.equal(h.calls.filter(call => call[0] === "toast").length, 1);
    h.plugin.stop();
});

test("same-stream source refresh preserves audio selection without reopening picker", async () => {
    const h = rendererHarness();
    h.plugin.start();
    h.startShare();
    await h.tick();
    await h.choose("0");
    h.startShare();
    await h.tick();
    assert.equal(h.modals.size, 0);
    const source = h.calls.filter(call => call[0] === "original").at(-1)[1];
    assert.equal(source.desktopDescription.soundshareId, 42);
    assert.equal(source.desktopDescription.useLoopback, false);
    h.plugin.stop();
});

test("temporary native clear and restore during an active share keeps application selection", async () => {
    const h = rendererHarness();
    h.plugin.start();
    h.startShare();
    await h.tick();
    await h.choose("0");
    h.engine.setGoLiveSource(null, "stream");
    h.startShare();
    await h.tick();
    assert.equal(h.modals.size, 0);
    const source = h.calls.filter(call => call[0] === "original").at(-1)[1];
    assert.equal(source.desktopDescription.soundshareId, 42);
    h.plugin.stop();
});

test("a real new Wayland stream resets selection even when portal source ID is reused", async () => {
    const h = rendererHarness();
    h.plugin.start();
    h.startShare();
    await h.tick();
    await h.choose("0");
    h.plugin.flux?.STREAM_START?.();
    h.startShare();
    await h.tick();
    assert.equal(h.modals.size, 1);
    const source = h.calls.filter(call => call[0] === "original").at(-1)[1];
    assert.equal(source.desktopDescription.soundshareId, 0);
    h.plugin.stop();
});

test("ending and restarting a share does not carry previous application consent", async () => {
    const h = rendererHarness();
    h.plugin.start();
    h.startShare();
    await h.tick();
    await h.choose("0");
    h.setActive(false);
    h.setActive(true);
    h.startShare();
    await h.tick();
    assert.equal(h.modals.size, 1);
    const source = h.calls.filter(call => call[0] === "original").at(-1)[1];
    assert.equal(source.desktopDescription.soundshareId, 0);
    h.plugin.stop();
});

test("verified automatic selection skips picker and uses process capture without loopback", async () => {
    const source = listSources([input(42)])[0];
    const h = rendererHarness({ verifiedAutomatic: source });
    h.plugin.start();
    h.startShare();
    await h.tick();
    assert.equal(h.modals.size, 0);
    assert.ok(h.calls.some(call => call[0] === "audio" && call[1] === 42 && call[2] === false));
    h.plugin.stop();
});

test("pending ownership stays silent briefly, then falls back to manual selection", async () => {
    const h = rendererHarness({ pendingAutomatic: true });
    h.plugin.start();
    h.startShare();
    await h.tick();
    assert.equal(h.modals.size, 0);
    assert.ok(!h.calls.some(call => call[0] === "audio" && call[1] !== 0));
    h.advanceTime(3001);
    await h.tick();
    assert.equal(h.modals.size, 1);
    h.plugin.stop();
});

test("optional automatic detection failures open the picker instead of blocking audio selection", async () => {
    const h = rendererHarness();
    h.setAutomaticResolver(async () => { throw new Error("pw-dump unavailable"); });
    h.plugin.start();
    h.startShare();
    await h.tick();
    assert.equal(h.modals.size, 1);
    assert.equal(h.calls.filter(call => call[0] === "toast").length, 0);
    await h.choose("0");
    assert.ok(h.calls.some(call => call[0] === "audio" && call[1] === 42));
    h.plugin.stop();
});

test("a late automatic match cannot become consent for a different share", async () => {
    const h = rendererHarness();
    let finish;
    h.setAutomaticResolver(() => new Promise(resolve => { finish = resolve; }));
    h.plugin.start();
    h.startShare();
    const pending = h.tick();
    await settle();
    h.plugin.flux.STREAM_START();
    h.startShare();
    finish({ status: "matched", source: listSources([input(42)])[0] });
    await pending;
    await settle();
    h.setAutomaticResolver(async () => ({ status: "manual" }));
    await h.tick();
    assert.equal(h.modals.size, 1);
    assert.ok(!h.calls.some(call => call[0] === "audio" && call[1] === 42));
    h.plugin.stop();
});
