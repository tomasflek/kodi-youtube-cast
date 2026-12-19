# YouTube Cast for Kodi

A Kodi add-on that makes Kodi a **"Watch on TV" target for the YouTube app**.
Tap the cast button on your phone, pick Kodi, and the video plays in Kodi's
[YouTube add-on](https://github.com/anxdpanic/plugin.video.youtube): without
YouTube's ads, signed in if the add-on is. The phone stays the remote:
play, pause, seek, volume and a queue that everyone can add to.

Everything runs inside Kodi. No server, no Home Assistant, no Docker.

## How it works

| Part | What it does |
|---|---|
| `service.py` | Kodi service: starts the receiver when Kodi starts, restarts it if it stops or the settings change, and writes its log into `kodi.log` |
| `resources/receiver` | The cast receiver, built on [yt-cast-receiver](https://github.com/patrickkfkan/yt-cast-receiver). It speaks YouTube's cast ("lounge") protocol and announces Kodi on the local network (DIAL) |
| `resources/bin/node` | A Node.js runtime, because the receiver is JavaScript and Kodi only runs Python. It is the official build from nodejs.org, checksum-verified when the zip is built |

The receiver controls Kodi through JSON-RPC on `127.0.0.1:9090`, so no Kodi
user name or password is needed:

| Phone | Kodi |
|---|---|
| play a video | `Player.Open` `plugin://plugin.video.youtube/play/?video_id=…`, then `Player.Seek` if the phone asked for a start position |
| pause, resume, seek, stop | `Player.PlayPause`, `Player.Seek`, `Player.Stop` |
| volume | `Application.SetVolume`, `Application.SetMute` (can be turned off) |

Kodi's notifications go back to the phone: pausing or seeking with the TV
remote shows on the phone, the end of a video plays the next one in the
queue, and playing something else in Kodi ends the cast. If the phone goes to
sleep or leaves the YouTube app, Kodi keeps playing; it stops when the phone
disconnects from the TV.

## Requirements

- Kodi 21 (Omega) or newer on Linux, for example LibreELEC, on **x86-64** or **ARM64**
- The YouTube add-on (installed automatically as a dependency). Playing a cast
  video does not need your own YouTube API key
- Settings → Services → Control → **Allow remote control from applications on
  this system** (on by default)

## Install

1. Download the zip for your device from
   [Releases](https://github.com/tomasflek/kodi-youtube-cast/releases):
   `linux-x64` for PCs and Intel/AMD boxes, `linux-arm64` for a Raspberry Pi 4/5
   and most ARM boxes.
2. Kodi: Settings → System → Add-ons → allow **Unknown sources**.
3. Add-ons → **Install from zip file** → pick the zip.

## Use

- **Phone on the same network as Kodi:** open a video in the YouTube app, tap
  the cast button and pick Kodi.
- **Phone on another network or VLAN** (DIAL discovery does not cross networks):
  run **Programs → YouTube Cast** (or the button in the add-on settings).
  Kodi shows a code. Enter it in the YouTube app under Settings → Watch on TV →
  Enter TV code. You only need to do this once per phone; afterwards Kodi is
  in the cast menu.

### Settings

| Setting | Default | |
|---|---|---|
| Name shown on the phone | Kodi's device name | |
| Control Kodi volume from the phone | on | Turn off if an amplifier is controlled separately |
| Show a notification when a phone connects | on | |
| DIAL port | 8098 | Advanced |
| Kodi JSON-RPC port | 9090 | Advanced |
| Debug logging | off | Advanced. Writes every cast message to `kodi.log`, marked `(debug)`; Kodi's own debug logging is not needed |

## Limitations

- **YouTube's cast protocol is unofficial.** YouTube can change it at any time;
  in December 2026 it started to require a screen ID secret, which this add-on
  already sends (see `src/patches.mjs`).
- The video plays in the YouTube add-on, so if that add-on cannot play a video,
  casting it does not work either.
- In-video sponsor segments are part of the video and are not skipped.
- The mute button in the YouTube app on iPhone has no effect: the app sends
  nothing to the TV for it.

Tested on LibreELEC 12.2 (Kodi 21.3, x86-64) with the YouTube app on iPhone:
play, stop, pause, resume, next, previous and playing the next video in the
queue when one ends. The ARM64 build is not tested on a device yet.

## Build

Needs Node.js 22 or newer.

```
npm ci
npm run build        # build/service.youtube.cast-<version>-linux-{x64,arm64}.zip
```

`build.mjs` bundles the receiver with esbuild, applies `src/patches.mjs` to
yt-cast-receiver, downloads the Node.js runtime from nodejs.org (verified
against `SHASUMS256.txt`) and writes one zip per architecture. The licenses of
the bundled packages end up in `resources/receiver/THIRD_PARTY_NOTICES.txt`
and Node's in `resources/bin/NODE_LICENSE.txt`.

## License

MIT. Not affiliated with YouTube or Google.
