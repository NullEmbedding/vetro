# Vetro launcher on .NET Core 2.1.4

This directory ports Vetro's `tvlauncher-dotnet` launcher from `netcoreapp3.1`
to the TV's **.NET Core 2.1.4** runtime. It also includes a small CoreCLR host
because the TV has no `/usr/bin/dotnet` and the Tizen `dotnet-launcher` is a
launchpad that needs a registered app.

## Files

| File | Purpose |
| --- | --- |
| `dotnet21host.c` | Minimal CoreCLR host: builds the TPA list, initializes CoreCLR 2.1.4, executes the launcher DLL |
| `dotnet21host-tv` | ARM soft-float host built against the TV's glibc 2.24 |
| `tvlauncher-dotnet.dll` | Launcher rebuilt for `netcoreapp2.1` |
| `tvlauncher-dotnet.runtimeconfig.json` | 2.1.4 runtime config |
| `dock.js` | Patched `dock.js`; `/usr/bin/dotnet` replaced by `/opt/vetro-direct/dotnet21host-tv` |
| `dock.js.patch` | Exact patch against `app/service/dock.js` |
| `launcher-source.patch` | C# source changes: target 2.1.4, `dlopen`/`dlsym` via `libdl.so.2`, no `NativeLibrary` |
| `build-launcher-wgt.cjs` | Builds and signs the launcher-enabled WGT |

## C# changes

- `Launcher.csproj`: `TargetFramework=netcoreapp2.1`, `RuntimeFrameworkVersion=2.1.4`.
- `Native/Libc.cs`: import `dlopen`/`dlsym` from `libdl.so.2` (glibc 2.24 keeps them out of libc).
- `Program.cs`: replace `NativeLibrary.Load`/`GetExport` with `Libc.dlopen`/`Libc.dlsym`.
- `dock.js`: use `/opt/vetro-direct/dotnet21host-tv` instead of `/usr/bin/dotnet`.

No other C# source changes were needed for this TV.

## Host build

The host is linked against the TV's glibc 2.24, not the Pi's newer glibc. The
ARM soft-float cross compiler is `arm-linux-gnueabi-gcc`.

```sh
CRT=$(dirname "$(arm-linux-gnueabi-gcc -print-file-name=crt1.o)")
arm-linux-gnueabi-gcc -O2 -nostdlib -o dotnet21host-tv \
  "$CRT/crt1.o" "$CRT/crti.o" dotnet21host.c \
  -L/path/to/tv-libs -Wl,-rpath-link,/path/to/tv-libs \
  -Wl,--dynamic-linker=/lib/ld-linux.so.3 \
  -lc -ldl -lpthread -lm -lgcc "$CRT/crtn.o"
```

`/path/to/tv-libs` must contain the TV's `libc-2.24.so`, `libdl-2.24.so`,
`libpthread-2.24.so`, `libm-2.24.so` and `ld-2.24.so`, with `libc.so`,
`libdl.so`, `libpthread.so` and `libm.so` symlinks. The resulting binary needs
only `GLIBC_2.4`.

The host sets `TRUSTED_PLATFORM_ASSEMBLIES`, `APP_PATHS`,
`APP_NI_PATHS`, `NATIVE_DLL_SEARCH_DIRECTORIES`, and
`APP_CONTEXT_BASE_DIRECTORY` to the launcher directory. That last property is
what makes `AppContext.BaseDirectory/res` resolve the launcher's images.

## Build the WGT

```sh
. ~/.config/vetro-signing/env
node build-launcher-wgt.cjs
```

The script replaces `service/platform.js`, `service/dock.js`,
`native/dock/tvlauncher-dotnet.dll`, and its runtimeconfig in the app-only
content, then signs the WGT.

## Run

```sh
# host and helper must be on the TV
/opt/vetro-direct/dotnet21host-tv /opt/usr/apps/vetrotvapp/res/wgt/native/dock/tvlauncher-dotnet.dll \
  --apps /opt/usr/home/owner/share/vetro-dock-apps.tsv \
  --inputs /opt/usr/home/owner/share/vetro-dock-inputs.tsv \
  --all-apps /opt/usr/home/owner/share/vetro-dock-allapps.tsv \
  --hidden --claim-home --service-port 8099 --home-code 63 \
  --kill-on-home com.samsung.tv.csfs,com.samsung.tv.home.sidebar,com.samsung.tv.home.media \
  --volume-edge left --no-tasks
```

Normally Vetro's launcher page starts it. The FIFO `/home/owner/tvlauncher.fifo`
accepts `show`, `hide`, `toggle` and `reload`.

## Result on this TV

- Launcher process: `dotnet21host-tv tvlauncher-dotnet.dll ...` running as root.
- Log: `start pid=… uid=0 engine=wayland_egl`; `screen reported 1920x1080`;
  `window 1888x270 at 16,810`; `engine in use: wayland_egl, 17 apps, 5 inputs,
  32 on All apps`; `input: watching /dev/input/...`; `home key code 63`.
- Assets resolve after `APP_CONTEXT_BASE_DIRECTORY`; no `asset missing` lines on
  the second start.
- FIFO `show`: `command Show`, `frames=41`, first frame 60.5 ms, last 706.2 ms.
- Vetro `/dock`: `enabled=true`, `mode=vetro`, `error=null`, `failures=0`.
- Screenshots: `evidence/vetro-launcher-dock-hd.png` (launcher),
  `evidence/vetro-ui-hd.png` (Vetro app UI), and
  `evidence/vetro-diagnostics-hd.png`. The TV's D-Bus
  `samsung.tizen.dcapture.RequestCaptureToFileSync` writes 720×540; the HD
  files are 2× Lanczos upscales/crops. A larger UI capture plane was not
  available.

## Remaining checks

- Cold-boot launcher auto-start with the host and helper persisted.
- Home-key claim (the first press may still show Samsung Home briefly).
- Launcher navigation and app launching on this TV.
- The host is an unsigned native binary; it relies on the USB root's UEP patch.
  The launcher runs as root.
