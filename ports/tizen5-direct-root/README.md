# Vetro direct-root port for Tizen 5 / Muse.M

This is a local compatibility port, not an upstream Vetro release. It keeps the
TV's signed **Node 4.4.3** web service and adds a root-owned command channel, so
Vetro's dashboard can use root features without the stock SDB/agent path.

## Why

The stock integration stops at:

```text
rooting.failure = { stage: "preparation", code: "platformUnsupported" }
prepareError = "root agent needs Node 10.12+ (this runtime has v4.4.3)"
```

The TV runs Node 4.4.3 and its sdbd plugin filters the package-name injection.
The USB root chain already gives a real `uid=0` shell. This port bridges that
shell to the signed Vetro service.

## Contents

| File | Purpose |
| --- | --- |
| `platform.js` | Drop-in replacement for `service/platform.js`; exposes `start/status/execute/install` and reports `rooting.backend = fifo-root` |
| `root-helper.sh` | Root-owned FIFO command executor; runs `bash -c` and returns base64 stdout/stderr |
| `build-direct-wgt.cjs` | Builds the app-only content with the custom `platform.js` and signs it with the owner's certificate |
| `stage1-vetro.sh` | USB root `stage1.sh` with the helper start appended; the original is `stage1-original.sh` |
| `stage1-original.sh` | Unmodified Luminger `tv` profile stage1 for reference |

## Build and sign

```sh
. ~/.config/vetro-signing/env
node tools/vetro-direct-port/build-direct-wgt.cjs
```

Output: `/tmp/opencode/vetro-direct-signed.wgt` (custom port build; hash changes
with each build). Install as a global WGT:

```sh
pkgcmd -i -t wgt -p /tmp/vetro-direct-signed.wgt --global
```

The WGT is signed; UEP refuses unsigned Node script files loaded from disk, so
the custom adapter cannot be dropped into `/opt` as a loose file.

## Start the helper

UEP also refuses unsigned bash script files. Start the helper as content, not as
a file:

```sh
setsid /bin/bash -c "$(cat /opt/vetro-direct/root-helper.sh)" \
  >/opt/vetro-direct/root-helper.log 2>&1 < /dev/null &
```

`stage1-vetro.sh` does this automatically on each USB-root boot after staging
`root-helper.sh` from p2. It also leaves `/opt/vetro-direct` and the FIFOs under
`/opt/usr/home/owner/share/vetro-root`.

## Result on this TV

- Service: `mode: tv-integration`, `prepared: true`, `agent.connected: true`,
  `agent.uid: 0`, `rooting.backend: fifo-root`.
- Diagnostic sections: 21 requested sections `ok`; `components` not requested.
- `/apps`: `package registry + public probe`, 334 entries,
  `dependenciesAvailable: false` (Tizen 5 has no dependency table).
- `/monitor`: real memory, storage, network and CPU data.
- Vetro repaired `vetrotvapp.svc` boot flags to `onboot=true` /
  `autorestart=true` through this root channel.
- **Cold boot:** root returned, USB `stage1.sh` restarted the helper, and the
  service started automatically at **15.8 seconds**; the post-reboot report
  again had 21/21 requested sections `ok`.
- Launcher remains off: `launcher.enabled=false`, `running=false`; the native
  launcher targets .NET Core 3.1 and the TV ships 2.1.4.

## Security and limits

- The FIFO directory is owned by `owner:users`, FIFOs `0600`; the helper runs as
  root. Any process running as `owner` on this TV can send root commands. Do not
  expose this to other users or networks.
- The helper has no supervisor yet; `stage1` starts it each boot, but a crash
  during a boot is not automatically restarted.
- The USB stick must remain inserted for the p1 trigger to re-arm on a later
  boot.
- Tested on one QN55Q6DRAFXZA / T-MSMAKUC-1510.0. The launcher, remapper and
  other native .NET paths remain separate work.
