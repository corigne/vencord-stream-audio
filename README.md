# StreamAudioSelector

Choose which application's audio goes into a native Discord screenshare.
Change sources without restarting the video. This is an **unofficial,
experimental** Vencord plugin for Linux with PipeWire and PulseAudio compatibility.

Choose **one** installation:

| Install | Best for | Updates |
| --- | --- | --- |
| [Companion](#companion-with-stock-vencord) | Keep stock Vencord; no Vencord source checkout | Stock updater stays enabled |
| [Bundled plugin](#bundled-vencord-plugin) | Get a normal Vencord plugin card and toggle | Rebuild Vencord with `make update` |

Both use the same [plugin source](plugin/). The [companion](companion/) supplies
its own Electron loader and native bridge, not a general-purpose plugin loader.

## Using it

1. Start playback in the application you want to share, then start a new
   screenshare in Discord. Enable stream audio if Discord offers that option.
2. Choose the application in the picker. On Niri, a verified window and audio
   process match can select it automatically. Ambiguous matches use the picker.
3. To change it, focus Discord and press **Ctrl+Alt+Shift+A**. The old source
   goes silent immediately. Cancel to leave audio off, or select another source.
   The bundled plugin also has **Choose stream audio** in its settings.

Selection covers a process, not a browser tab. **Entire system** includes
unrelated applications. If routing fails, restart the share. If the companion
fails to load, Discord's normal audio behavior may apply. The Linux audit
checks routes *after* capture starts; it cannot guarantee zero leakage.
Test with a listener and non-sensitive audio before relying on it.

## Prerequisites

- Native Linux Discord with [Vencord](https://vencord.dev/download) already
  installed and working. These instructions assume a user-writable stable
  Discord installation, not a browser, Vesktop or a sandboxed package.
- PipeWire with `pipewire-pulse`, `pactl` with JSON support, and `pw-dump`.
  Niri is optional. Check with `pactl --format=json list sink-inputs`.
- Git, Make, Node.js 22+ and `ps`. Shell examples use Bash.

```bash
git clone https://github.com/corigne/vencord-stream-audio.git
cd vencord-stream-audio
export VENCORD_CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}/Vencord"
```

Set `VENCORD_CONFIG` to the directory containing `dist/patcher.js` if yours
differs. **Quit Discord completely, including the tray, before installing,
updating or removing either integration.** Reopen it after the change.

## Companion with stock Vencord

Install the `esbuild` and `asar` CLI tools (`@electron/asar` provides `asar`).
Check `esbuild --version` and `asar --version`. No Vencord build or OpenAsar
installation is required. The loader is built locally because it references
your own Vencord path.

### Existing managed loader

If your launcher already copies `$VENCORD_CONFIG/loader.asar` to Discord's
`resources/app.asar` at startup, use:

```bash
make companion-install
```

Start Discord via that launcher. The installer checks for stock bundles, backs
up the original managed loader by SHA-256 and replaces it atomically. It does
not edit stock bundles, Discord settings or `resources/_app.asar`.

### Standard Vencord loader

If you don't have a managed launcher, locate the **active** Discord `resources`
directory. The following example is for a per-user Discord install. Adjust
`resources` if needed. Run these commands from this repository in one Bash
session. Only proceed if `app.asar` is the small Vencord loader pointing to
your `dist/patcher.js` and `_app.asar` is the existing Discord bootstrap.

```bash
resources="$(find "${XDG_CONFIG_HOME:-$HOME/.config}/discord" -maxdepth 1 \
    -type d -name 'app-*' | sort -V | tail -1)/resources"
loader="$VENCORD_CONFIG/loader.asar"

test -f "$resources/_app.asar" &&
test -w "$resources/app.asar" &&
grep -aFq "require(\"$VENCORD_CONFIG/dist/patcher.js\")" "$resources/app.asar" &&
test ! -e "$loader" &&
cp -n "$resources/app.asar" "$loader" &&
make companion-install &&
cp "$loader" "$resources/app.asar"
```

If any check fails, stop and check your layout. Do not replace the original
Discord bootstrap or use `sudo`. If `loader.asar` already exists, identify
its owner before changing it. Reopen Discord normally.

### Verify, update and remove

The companion runs when installed. **No plugin card appears** because stock
Vencord generates its settings metadata at build time. Look for
`[StreamAudioSelector] Ready` in the renderer console or try the shortcut
during a new share. A bundled copy takes precedence.

```bash
# Update the companion
git pull --ff-only && make companion-install

# Or uninstall it and restore the original loader
make companion-remove
```

For the standard loader, after **either** operation copy the resulting
`"$VENCORD_CONFIG/loader.asar"` back to `"$resources/app.asar"` before
reopening Discord. Recheck `resources` after host updates. A Discord or
Vencord reinstall can replace the host loader. Stock bundle updates do not
rebuild the companion; changes to internal APIs may require a new version.

`make companion` builds `dist/stream-audio.asar` without installing it.
With system Electron installed, run the offline smoke test against a trusted
stock build:

```bash
make companion-smoke STOCK_DIST="$VENCORD_CONFIG/dist"
```

It uses temporary copies of real Vencord bundles and a mock Discord media
engine. It checks install, reinstall, startup, repicking, teardown, origin
restriction and rollback, not remote audio reception.

## Bundled Vencord plugin

Use this route **instead of** the companion. Install pnpm and follow
[Vencord's source setup](https://docs.vencord.dev/installing/). You need an
existing Vencord loader pointing at `$VENCORD_CONFIG/dist/patcher.js`.

```bash
export VENCORD_CHECKOUT="$HOME/.local/src/Vencord"
# Skip cloning if you already have a checkout.
git clone https://github.com/Vendicated/Vencord.git "$VENCORD_CHECKOUT"
pnpm --dir "$VENCORD_CHECKOUT" install --frozen-lockfile
make install
```

`make install` links `plugin/` into `src/userplugins/streamAudioSelector.desktop`,
checks the plugin, builds Vencord with the binary updater disabled and retains
the old `dist` directory. Keep this repository in place for the link.
Reopen Discord and enable **Settings > Vencord > Plugins > StreamAudioSelector**.

```bash
make check    # mocks, lint and TypeScript
make build    # build without deploying
make status   # inspect paths, provenance and backups
make update   # fast-forward a clean Vencord checkout, build and deploy
```

Pull this repository separately with `git pull --ff-only` for plugin changes.
To undo a deployment, quit Discord and use the exact backup printed by
`make status`:

```bash
node tools/manage.mjs rollback --confirm --backup "/path/to/dist.pre-stream-audio-..."
```

## License

[GPL-3.0-or-later](LICENSE). Not affiliated with Discord or the Vencord team.
