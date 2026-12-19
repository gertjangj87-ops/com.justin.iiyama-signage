# iiyama Digital Signage voor Homey (`com.justin.iiyama-signage`)

> **Taal:** [English](README.md) | **Nederlands**

Een **Homey SDK v3** community-app (TypeScript + Homey Compose) voor het rechtstreeks aansturen van **iiyama Android 14 Digital Signage schermen** met ingebouwde **RGB LED-ring** over het lokale netwerk via **ADB over TCP/IP (poort 5555)**.

- Draait op **Homey Pro** en **Self-Hosted Homey Server (Docker)**.
- **Geen tussenlaag:** geen Home Assistant, MQTT-broker of externe `adb` CLI-binary vereist. Alle communicatie loopt rechtstreeks via een pure Node.js ADB-client (`@yume-chan/adb`) zonder native C++ build-dependencies.
- **Persistente RSA-sleutel:** genereert een 2048-bit RSA-keypair opgeslagen in `homey.settings` (met `/userdata/` fallback), zodat je de Android *"USB-foutopsporing toestaan?"* melding maar één keer op het scherm hoeft te accepteren.
- **Geverifieerde hardware:** live getest op **iiyama ProLite TW1625LASC-B3PNR** (Android 14 / Rockchip RK3576 / ELC `/dev/ledjni`).

---

## Functionaliteit

### Capabilities (één apparaat met `class: "light"`)
- **LED-ring (standaard Homey kleurenlamp):**
  - `onoff` — LED-ring aan/uit.
  - `dim` — LED-ring helderheid (`0.0` – `1.0`), gedebounced op 200 ms.
  - `light_hue` & `light_saturation` — Kleurtoon en verzadiging, gedebounced op 200 ms via `registerMultipleCapabilityListener`.
- **Scherm & Audio (sub-capabilities — schakelen niet mee met *"alle lampen uit"*):**
  - `onoff.screen` — Scherm aan (`input keyevent 224`) / standby (`input keyevent 223`), gesynchroniseerd via `dumpsys power`.
  - `dim.screen` — Schermhelderheid (`0.0`–`1.0` → `0`–`255` via `settings put system screen_brightness`).
  - `volume_set` — Mediavolume (`0.0`–`1.0` gemapt naar Android `STREAM_MUSIC` min/max).
  - `volume_up` & `volume_down` — Mediavolume stapsgewijs harder/zachter zetten via directe knoppen of Flows.
  - `volume_mute` — Dempen aan/uit.
- **Webcam, Aanwezigheid & Diagnostiek:**
  - `alarm_motion` — Bewegings- en aanwezigheidssensor (via Pure ADB V4L2 webcam pixel-diff, Pure ADB scherm/touch-activiteit via `dumpsys power`, of optionele Fully Kiosk / WallPanel Companion HTTP API).
  - `measure_temperature` — CPU/SoC-temperatuur (wordt dynamisch toegevoegd en alleen bijgewerkt als uitlezen slaagt).
  - `measure_luminance` — Omgevingslichtsensor in lux (wordt dynamisch toegevoegd en alleen bijgewerkt als ondersteund).
  - **Schermopname (`Homey.Image`):** On-demand PNG-screenshot via `screencap -p` (wordt niet continu gepolld).
  - **Webcam-foto (`Homey.Image`):** Live JPEG-snapshot via Pure ADB V4L2 (`/vendor/bin/v4l2-ctl` + `/dev/video*`) of Companion HTTP API (`getCamshot`).

### Flow-kaarten
**Triggerkaarten (ALS):**
- `foreground_app_changed` — Wordt geactiveerd zodra de voorgrond-app op het scherm wijzigt (levert de tags `package_name` en `previous_package_name`).

**Actiekaarten (DAN):**
- `led_set_effect` — Zet de LED-ring op `solid`, `blink` of `pulse` met kleur en optionele snelheid (ms).
- `led_stop_effect` — Stop een lopend `blink`- of `pulse`-effect en keer terug naar vaste kleur.
- `led_notify` — Laat de LED-ring een opgegeven aantal keer knipperen in een kleur en herstel exact de vorige status.
- `screen_launch_app` — Open een Android-app op basis van package name (bijv. `com.android.chrome`).
- `screen_open_url` — Open een `http://` of `https://` URL op het scherm (laadt direct in Fully Kiosk / WallPanel indien Companion API is geconfigureerd, met automatische ADB `VIEW`-intent fallback).
- `screen_restart_app` — Force-stop en herstart een Android-app.
- `screen_send_keyevent` — Stuur een Android keycode via ADB (bijv. `3`=Home, `4`=Terug, `24`=Vol+, `25`=Vol-, `85`=Play/Pauze).
- `screen_set_orientation` — Vergrendel de schermoriëntatie (`0°`, `90°`, `180°`, `270°`) of schakel automatische rotatie in.
- `screen_set_timeout` — Stel de scherm-standby time-out in (`0` = nooit uitschakelen, of `15`–`86400` seconden).
- `kiosk_screensaver` — Start of stop de kiosk-screensaver via Fully Kiosk Browser / WallPanel Companion API.
- `screen_speak` — Spreek een melding uit op het scherm via Fully Kiosk Browser / WallPanel Text-to-Speech (optionele taalcode, bijv. `nl_NL` of `en_US`).
- `screen_reboot` — Herstart het iiyama-scherm via ADB.
- `screen_take_screenshot` — Maak direct een nieuwe schermopname en werk de screenshot-afbeelding bij.
- `camera_take_snapshot` — Maak direct een nieuwe webcam-foto en werk de webcam-afbeelding bij.

**Conditiekaarten (EN):**
- `screen_is_on` — Controleer of het scherm (`onoff.screen`) aan of uit staat.
- `motion_is_detected` — Controleer of beweging/aanwezigheid (`alarm_motion`) actief is.
- `app_is_foreground` — Controleer via ADB of een specifieke Android-app op de voorgrond draait.

### Apparaat herstellen (`Probeer te repareren`)
Als het IP-adres van het scherm verandert of USB-foutopsporing opnieuw geautoriseerd moet worden, gebruik je in Homey **Onderhoud → Probeer te repareren** om het netwerk opnieuw te scannen en te verbinden zonder je apparaat of Flows te verliezen.

---

## 1. Voorbereiding op het iiyama-scherm

1. **Geef het scherm een vast IP-adres** (DHCP-reservering op je router of statisch IP in Android).
2. **Schakel Ontwikkelaarsopties in:** ga naar **Instellingen → Over het apparaat** en tik 7× op **Build-nummer**.
3. **Schakel ADB over netwerk (poort 5555) in:** zet **USB-foutopsporing** en (indien aanwezig) **Netwerk-ADB** aan. Heeft jouw model geen netwerk-ADB schakelaar, voer dan eenmalig via USB `adb tcpip 5555` uit.
4. **Koppelen in Homey:** voeg een nieuw apparaat toe onder **iiyama Digital Signage → iiyama Signage Scherm**. De wizard scant automatisch je lokale netwerk op ADB-schermen; tik op **Toevoegen** en accepteer eenmalig **Altijd toestaan** op het scherm.

---

## 2. Hardware verkennen met `scripts/probe-device.sh`

```bash
chmod +x scripts/probe-device.sh
./scripts/probe-device.sh 192.168.1.50
```

Het script toont model, Android-versie, `/sys/class/leds/`, ELC/iiyama-packages, sensoren, thermal zones, scherm-/volumestatus, `/dev/ledjni` / serial nodes en V4L2 webcam- en Companion-poorten.

---

## 3. LED-backend & Webcam/Aanwezigheid instellen

- **LED-ring:** Op modellen met `/dev/ledjni` (zoals de **TW1625LASC-B3PNR**) kiest de app tijdens het koppelen automatisch de native backend **`elc_ledjni`**. Voor andere modellen zijn **`sysfs`**, **`command`** (met `{r}`, `{g}`, `{b}`, `{hex}`, `{brightness}`) en **`dryrun`** beschikbaar.
- **Webcam & Aanwezigheid:** Kies onder **Webcam & Aanwezigheid (Beweging)** voor **`auto`** (aanbevolen), **`adb_v4l2`**, **`adb_activity`**, **`companion_fully`** (poort `2323`) of **`companion_wallpanel`** (poort `2971`). Als Fully Kiosk Browser de camera zelf al openhoudt, vul dan het Remote Admin wachtwoord in onder **Companion HTTP API** om `EBUSY`-conflicten te voorkomen.

---

## 4. Lokaal draaien & testen

```bash
npm install
npm run typecheck
npm run build
npm test
npm run validate
npm run validate:verified

# Remote op Homey Pro / Self-Hosted Homey Server draaien:
homey app run --remote

# Of blijvend installeren:
homey app install
```

---

## Licentie

MIT — zie [LICENSE](LICENSE).
