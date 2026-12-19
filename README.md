# iiyama Digital Signage for Homey (`com.justin.iiyama-signage`)

> **Language:** **English** | [Nederlands](README.nl.md)

A **Homey Apps SDK v3** community app (TypeScript + Homey Compose) for controlling **iiyama Android 14 Digital Signage displays** and their built-in **RGB LED ring** directly over your local network via **ADB over TCP/IP (port 5555)**.

- Runs on **Homey Pro** and **Self-Hosted Homey Server (Docker)**.
- **Zero middleware:** no Home Assistant, MQTT broker, or external `adb` CLI binary required. All communication uses a pure Node.js ADB TCP/IP client (`@yume-chan/adb`) with zero native C++ build dependencies.
- **Persistent RSA key storage:** generates a 2048-bit RSA keypair stored in `homey.settings` (with `/userdata/` fallback), so you only need to tap *"Always allow"* on the display's USB debugging prompt once.
- **Verified hardware support:** tested live on **iiyama ProLite TW1625LASC-B3PNR** (Android 14 / Rockchip RK3576 / ELC `/dev/ledjni`).

---

## Features

### Capabilities (Single Device, `class: "light"`)
- **RGB LED Ring (standard Homey color light):**
  - `onoff` — LED ring power on/off.
  - `dim` — LED ring brightness (`0.0` – `1.0`), debounced at 200 ms.
  - `light_hue` & `light_saturation` — Color hue and saturation, debounced at 200 ms via `registerMultipleCapabilityListener`.
- **Display & Audio (sub-capabilities — excluded from *"Turn off all lights"*):**
  - `onoff.screen` — Display wake (`input keyevent 224`) / standby (`input keyevent 223`), synced via `dumpsys power`.
  - `dim.screen` — Screen brightness (`0.0`–`1.0` mapped to `0`–`255` via `settings put system screen_brightness`).
  - `volume_set` — Media volume (`0.0`–`1.0` mapped to Android `STREAM_MUSIC` min/max).
  - `volume_up` & `volume_down` — Step media volume up/down by one hardware increment directly from the device buttons or Flows.
  - `volume_mute` — Mute on/off.
- **Webcam, Presence & Diagnostics:**
  - `alarm_motion` — Motion / presence sensor (via pure ADB V4L2 webcam pixel-diff, pure ADB screen/touch activity from `dumpsys power`, or optional Fully Kiosk Browser / WallPanel Companion HTTP API).
  - `measure_temperature` — CPU/SoC temperature (dynamically added and updated only when readable).
  - `measure_luminance` — Ambient light sensor in lux (dynamically added and updated only when supported).
  - **Display Screenshot (`Homey.Image`):** On-demand PNG capture via `screencap -p` (never polled continuously).
  - **Webcam Snapshot (`Homey.Image`):** Live JPEG photo via ADB V4L2 (`/vendor/bin/v4l2-ctl` + `/dev/video*`) or Companion HTTP API (`getCamshot`).

### Flow Cards
**Trigger cards (WHEN):**
- `foreground_app_changed` — Fires whenever the active foreground Android app changes on the display (provides `package_name` and `previous_package_name` tokens).

**Action cards (THEN):**
- `led_set_effect` — Set the LED ring to `solid`, `blink`, or `pulse` in a chosen color with optional speed (ms).
- `led_stop_effect` — Stop an active `blink` or `pulse` effect and return to solid color.
- `led_notify` — Flash the LED ring in a chosen color a specified number of times and restore the exact previous power, color, brightness, and effect state.
- `screen_launch_app` — Launch an Android app by package name (e.g. `com.android.chrome`).
- `screen_open_url` — Open an `http://` or `https://` URL on the display (loads directly inside Fully Kiosk / WallPanel when Companion API is configured, with automatic Android `VIEW` intent fallback).
- `screen_restart_app` — Force-stop and relaunch an Android app.
- `screen_send_keyevent` — Send an Android keycode via ADB (e.g. `3`=Home, `4`=Back, `24`=Vol+, `25`=Vol-, `85`=Play/Pause).
- `screen_set_orientation` — Lock display rotation (`0°`, `90°`, `180°`, `270°`) or enable automatic rotation.
- `screen_set_timeout` — Set the Android screen standby timeout (`0` = never sleep, or `15`–`86400` seconds).
- `kiosk_screensaver` — Start or stop the kiosk screensaver via Fully Kiosk Browser / WallPanel Companion API.
- `screen_speak` — Speak a text announcement on the display via Fully Kiosk Browser / WallPanel Text-to-Speech (optional locale, e.g. `en_US` or `nl_NL`).
- `screen_reboot` — Reboot the display via ADB.
- `screen_take_screenshot` — Capture a fresh display screenshot and update the Homey screenshot image.
- `camera_take_snapshot` — Capture a fresh webcam snapshot and update the Homey webcam image.

**Condition cards (AND):**
- `screen_is_on` — Check whether the display screen (`onoff.screen`) is currently on.
- `motion_is_detected` — Check whether motion / presence (`alarm_motion`) is currently active.
- `app_is_foreground` — Check via ADB whether a specific Android app (package name) is currently in the foreground.

### Device Repair (`Try to Repair`)
If your display's IP address changes or USB debugging needs to be re-authorized, use Homey's **Try to Repair** option in the device's maintenance menu to re-scan the LAN and reconnect without deleting the device or breaking existing Flows.

---

## 1. Preparing Your iiyama Display (ADB over Network)

1. **Assign a static IP address** (DHCP reservation on your router or static IP in Android network settings).
2. **Enable Developer Options:**
   - Open **Settings → About tablet / About device** on the iiyama display.
   - Tap **Build number** 7 times until *"You are now a developer"* appears.
3. **Enable ADB over TCP/IP (port 5555):**
   - Open **Settings → System → Developer options**.
   - Enable **USB debugging**.
   - Enable **Network ADB / ADB over network (TCP/IP 5555)** if available in your iiyama signage or developer menu.
   - If your firmware does not expose a network ADB toggle, connect once via USB from a computer and run:
     ```bash
     adb tcpip 5555
     ```
4. **Pair in Homey:**
   - Add a new device → select **iiyama Digital Signage → iiyama Signage Display**.
   - The pairing wizard **automatically scans your local network** for ADB devices on port `5555`, showing detected models, `iiyama` badges, and authorization status. You can also specify a custom subnet (e.g. `192.168.1.0/24`) or enter the IP address manually.
   - Tap **Add** on the discovered display (or submit the manual form).
   - Look at the iiyama screen and tap **Always allow from this computer** on the USB debugging authorization prompt.

---

## 2. Probing Your Display with `scripts/probe-device.sh`

If you have a different iiyama model and want to inspect its LED, sensor, or webcam interfaces from your computer (requires local `adb` CLI):

```bash
chmod +x scripts/probe-device.sh
./scripts/probe-device.sh 192.168.1.50
```

Optionally specify a custom port:
```bash
./scripts/probe-device.sh 192.168.1.50 5555
```

The script prints:
1. Device info (`ro.product.model`, Android version, `ro.serialno`, `android_id`).
2. `/sys/class/leds/` nodes and permissions.
3. Installed iiyama / ELC / LED / signage packages.
4. Hardware sensors (`dumpsys sensorservice`) and thermal zones.
5. Current screen wakefulness, brightness, and `STREAM_MUSIC` volume.
6. Deep LED discovery (`/dev/ledjni`, `/dev/ttyS*`, `/sys/devices`, system properties, Android services, vendor libs).
7. Webcam V4L2 nodes (`/sys/class/video4linux/`), active camera clients, `v4l2-ctl`, and Fully Kiosk / WallPanel listening ports.

---

## 3. Configuring the LED Ring Backend

Open the device's **Settings** in Homey and select the **LED Control Backend**:

### Option A: `elc_ledjni` — iiyama / ELC Native (`/dev/ledjni`) *(auto-detected on supported models)*
Automatically selected during pairing when `/dev/ledjni` is present (verified on **iiyama ProLite TW1625LASC-B3PNR** with `leds_wa_pwm`).
- Controls RGB (`0`–`15` per channel via `ioctl` `0xa1`/`0xa2`/`0xa3` and `0x99` for off) using an embedded 1,120-byte static ARM64 syscall helper deployed automatically to `/data/local/tmp/iiyama-ledjni` (no APK or root required; automatic `su 0` fallback if needed).

### Option B: `dryrun` *(default fallback)*
Logs all LED commands without writing to hardware. Useful for testing screen, audio, and Flows on unverified models.

### Option C: `sysfs` (`/sys/class/leds/...`)
Select **Linux Sysfs** if your model exposes writable RGB nodes under `/sys/class/leds/` and fill in `sysfs_path_r`, `sysfs_path_g`, and `sysfs_path_b` (e.g. `/sys/class/leds/red/brightness`). All paths are strictly validated under `/sys/`.

### Option D: `command` *(Custom ADB Shell Command)*
Execute custom shell command templates for `cmd_led_on`, `cmd_led_off`, and `cmd_led_rgb` using strictly clamped placeholders:

| Placeholder | Value |
|---|---|
| `{r}` | Red (`0` – `255`) |
| `{g}` | Green (`0` – `255`) |
| `{b}` | Blue (`0` – `255`) |
| `{hex}` | Uppercase 6-char hex (`RRGGBB`, without `#`) |
| `{brightness}` | Brightness percentage (`0` – `100`) |

Example `cmd_led_rgb`:
```text
am broadcast -a com.iiyama.signage.SET_LED --ei r {r} --ei g {g} --ei b {b} --es hex {hex} --ei brightness {brightness}
```

---

## 4. Configuring Webcam & Presence (Motion)

Under **Webcam & Presence (Motion)** in device settings, choose a backend:

- **`auto` (default):** Uses the Companion HTTP API (Fully Kiosk Browser) when a companion password is configured; otherwise uses Pure ADB V4L2 (`/dev/video*`) and automatically falls back to Pure ADB touch/activity presence if another app locks the camera (`EBUSY`).
- **`adb_v4l2`:** Pure ADB webcam capture via `/vendor/bin/v4l2-ctl` (auto-detects USB UVC cameras such as `/dev/video25` on TW1625LASC-B3PNR) with pure-JS illumination-compensated motion detection (`jpeg-js`).
- **`adb_activity`:** Pure ADB presence based on screen/touch interaction (`mLastUserActivityTime` from `dumpsys power`), without opening the camera.
- **`companion_fully` / `companion_wallpanel`:** Uses the local HTTP API of **Fully Kiosk Browser** (default port `2323`, `getCamshot` + `deviceInfo`) or **WallPanel** (default port `2971`). Recommended if Fully Kiosk Browser is already using the Android camera exclusively.

Enable **Continuous motion / presence detection** (`presence_enabled`) to periodically update `alarm_motion`. When disabled, webcam snapshots are captured strictly on-demand.

---

## 5. Local Development, Testing & Community Publishing

### Prerequisites
- Node.js 18+ (recommended: Node 20 or 22)
- Homey CLI (`npm install -g homey`, or use `npx homey`)

### Build & Unit Tests
```bash
npm install
npm run typecheck
npm run build
npm test
```

### Homey Compose & Validation
```bash
# Compile .homeycompose + driver.compose.json into app.json and build .homeybuild
npx homey app build

# Validate for Homey App Store / Community publishing
npm run validate
npm run validate:verified
```

### Run on Homey Pro / Self-Hosted Homey Server
```bash
homey login
homey select

# Run in dev mode remotely on Homey (without local Docker on your computer)
homey app run --remote

# Or install permanently on Homey
homey app install
```

### Publishing as a Homey Community App
This repository includes everything required for submission to the **Homey App Store** or **Homey Community Space**:
- `README.txt` (English) and `README.nl.txt` (Dutch) plain-text store descriptions
- `.homeychangelog.json` localized release notes (`en` & `nl`)
- `LICENSE` (MIT)
- Complete `.homeycompose/app.json` metadata (`description`, `tags`, `brandColor`, `homepage`, `source`, `support`, `bugs`)
- Passes `homey app validate --level publish` and `homey app validate --level verified`

To publish to the official Homey App Store:
```bash
homey app publish
```
*(Optional: once you create a discussion thread on [community.homey.app](https://community.homey.app), add `"homeyCommunityTopicId": <TOPIC_ID>` to `.homeycompose/app.json` and run `homey app build`.)*

---

## 6. Architecture

```text
lib/
├── adb/
│   ├── AdbClient.ts            # Pure-JS ADB TCP/IP client + FIFO queue + backoff reconnect
│   ├── KeyStore.ts             # Persistent RSA-2048 PKCS#8 key in homey.settings
│   └── NetworkScanner.ts       # Pure-JS LAN scanner + passive ADB daemon verification
├── camera/
│   ├── AdbCameraController.ts  # Pure ADB V4L2 webcam capture + dumpsys power presence + foreground app
│   └── MotionDetector.ts       # Pure-JS JPEG/YUYV luma-diff motion detector with cooldown
├── companion/
│   └── CompanionApiClient.ts   # Optional local HTTP API client for Fully Kiosk Browser & WallPanel
├── led/
│   ├── LedController.ts        # Interface + software effects (solid/blink/pulse/notify)
│   ├── ElcLedJniController.ts  # Native iiyama/ELC /dev/ledjni ioctl backend
│   ├── DryRunLedController.ts
│   ├── SysfsLedController.ts
│   └── CommandLedController.ts
├── display/
│   └── DisplayController.ts    # Display power, brightness, audio, apps, keyevents, screenshot, sensors
└── utils/
    └── color.ts                # HSV <-> RGB (0-255) & HEX conversion + strict clamping
```

---

## License

MIT — see [LICENSE](LICENSE).
