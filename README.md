# homey-iiyama-signage (`com.justin.iiyama-signage`)

Een **Homey SDK v3 app** (TypeScript + Homey Compose) voor het rechtstreeks aansturen van **iiyama Android 14 Digital Signage schermen** met ingebouwde **LED-ring** over het lokale netwerk via **ADB over TCP/IP (poort 5555)**.

- Draait op **Homey Pro** en **Self-Hosted Homey Server (Docker)**.
- **Geen** Home Assistant, MQTT-broker of externe `adb` CLI-binary vereist: alle communicatie loopt rechtstreeks via een pure Node.js ADB-client (`@yume-chan/adb`) zonder native C++ dependencies.
- Persistente RSA-sleutelopslag in `homey.settings` (met `/userdata/` fallback), zodat je de Android *"USB-foutopsporing toestaan?"* melding maar één keer op het scherm hoeft te accepteren.

---

## Functionaliteit

### Capabilities (één apparaat met `class: "light"`)
- **LED-ring (standaard kleurenlamp):**
  - `onoff` — LED-ring aan/uit.
  - `dim` — LED-ring helderheid (`0.0` – `1.0`), gedebounced op 200 ms.
  - `light_hue` & `light_saturation` — Kleurtoon en verzadiging, gedebounced op 200 ms via `registerMultipleCapabilityListener`.
- **Scherm & Audio (sub-capabilities — schakelen niet mee met *"alle lampen uit"*):**
  - `onoff.screen` — Scherm aan (`input keyevent 224`) / standby (`input keyevent 223`), status gesynchroniseerd via `dumpsys power`.
  - `dim.screen` — Schermhelderheid (`0.0`–`1.0` → `0`–`255` via `settings put system screen_brightness`).
  - `volume_set` — Mediavolume (`0.0`–`1.0` gemapt naar `STREAM_MUSIC` min/max).
  - `volume_mute` — Mute aan/uit.
- **Diagnostiek, Webcam & Aanwezigheid:**
  - `alarm_motion` — Bewegings- en aanwezigheidssensor (via Pure ADB V4L2 webcam pixel-diff, Pure ADB scherm/touch-activiteit via `dumpsys power`, of optionele Fully Kiosk / WallPanel Companion HTTP API).
  - `measure_temperature` — CPU/SoC-temperatuur (wordt alleen toegevoegd/bijgewerkt als uitlezen slaagt).
  - `measure_luminance` — Omgevingslichtsensor in lux (wordt alleen toegevoegd/bijgewerkt als uitlezen slaagt).
  - **Screenshot (`Homey.Image`):** On-demand schermopname via `screencap -p` (wordt niet continu gepolld).
  - **Webcam (`Homey.Image`):** Live webcam-foto via Pure ADB V4L2 (`/vendor/bin/v4l2-ctl` + `/dev/video*`) of Companion HTTP API (`getCamshot`).

### Flow-kaarten
**Actiekaarten (DAN):**
- `led_set_effect` — Zet LED-ring op `solid`, `blink` of `pulse` met kleur en optionele snelheid (ms).
- `led_stop_effect` — Stop lopend LED-effect (`blink`/`pulse`) en keer terug naar vaste kleur.
- `led_notify` — Laat de LED-ring een opgegeven aantal keer knipperen in een kleur en herstel daarna exact de vorige status.
- `screen_launch_app` — Open een Android-app op basis van package name (bijv. `com.android.chrome`).
- `screen_open_url` — Open een `http://` of `https://` URL op het scherm.
- `screen_restart_app` — Force-stop en herstart een Android-app.
- `screen_send_keyevent` — Stuur een Android keycode via ADB (bijv. `3`=Home, `4`=Terug, `85`=Play/Pauze).
- `screen_reboot` — Herstart het iiyama-scherm (`reboot`).
- `screen_take_screenshot` — Maak direct een nieuwe schermopname en werk de screenshot-afbeelding bij.
- `camera_take_snapshot` — Maak direct een nieuwe webcam-foto en werk de webcam-afbeelding bij.

**Conditiekaarten (EN):**
- `screen_is_on` — Controleer of het scherm (`onoff.screen`) aan of uit staat.
- `motion_is_detected` — Controleer of beweging/aanwezigheid (`alarm_motion`) actief is.
- `app_is_foreground` — Controleer via ADB of een specifieke Android-app (package name) op de voorgrond draait.

---

## 1. Voorbereiding op het iiyama-scherm (ADB over netwerk)

1. **Geef het scherm een vast IP-adres** (DHCP-reservering op je router of statisch IP in Android-netwerkinstellingen).
2. **Schakel Ontwikkelaarsopties in:**
   - Ga op het iiyama-scherm naar **Instellingen → Over de tablet / Over het apparaat**.
   - Tik 7 keer op **Build-nummer** totdat *"Je bent nu een ontwikkelaar"* verschijnt.
3. **Schakel ADB over netwerk (poort 5555) in:**
   - Ga naar **Instellingen → Systeem → Opties voor ontwikkelaars**.
   - Zet **USB-foutopsporing** aan.
   - Veel iiyama signage-modellen hebben daarnaast een optie **Netwerk-ADB / ADB over netwerk (TCP/IP 5555)** in het ontwikkelaars- of signage-menu.
   - Heeft jouw model die schakelaar niet? Verbind het scherm eenmalig via USB met een computer en voer uit:
     ```bash
     adb tcpip 5555
     ```
     *(Let op: op sommige modellen moet `adb tcpip 5555` na een koude herstart opnieuw geactiveerd worden als netwerk-ADB niet in de firmware staat ingeschakeld.)*
4. **Koppelen in Homey:**
   - Voeg een nieuw apparaat toe → kies **iiyama Digital Signage → iiyama Signage Scherm**.
   - De pairing-wizard **scant automatisch je lokale netwerk** op apparaten met ADB over TCP/IP (poort 5555). Gevonden schermen verschijnen direct met model, `iiyama`-badge en autorisatiestatus — je kunt optioneel ook een eigen subnet opgeven (bijv. `192.168.1.0/24`) of het IP-adres handmatig invullen.
   - Tik op **Toevoegen** bij het gevonden scherm (of vul IP-adres, poort `5555` en optioneel een naam in).
   - Kijk tijdens het verbinden op het iiyama-scherm en tik op **Altijd toestaan vanaf deze computer** bij de melding voor USB-foutopsporing.

---

## 2. LED-interface ontdekken met `scripts/probe-device.sh`

Omdat de exacte LED-interface per iiyama-model verschilt, wordt een apparaat standaard toegevoegd met backend **`dryrun`** (alleen loggen). Gebruik het meegeleverde discovery-script op je eigen computer (waar `adb` CLI op staat) om het scherm uit te lezen:

```bash
chmod +x scripts/probe-device.sh
./scripts/probe-device.sh 192.168.1.50
```

Optioneel met afwijkende poort:
```bash
./scripts/probe-device.sh 192.168.1.50 5555
```

Het script toont overzichtelijk:
1. Model (`ro.product.model`), Android-versie (`ro.build.version.release`) en serienummer (`ro.serialno` / `android_id`).
2. Alle nodes en permissies onder `/sys/class/leds/` (inclusief `brightness`, `max_brightness` en `trigger`).
3. Geïnstalleerde iiyama-, ELC-, LED- en signage-packages (`pm list packages`).
4. Beschikbare fysieke sensoren (`dumpsys sensorservice`) en thermal zones.
5. Huidige schermstatus, helderheid en `STREAM_MUSIC` volume.
6. Diepere LED-interface zoektocht voor Rockchip / ELC / iiyama modellen (`/dev/ttyS*`, `/dev/*led*`, `/sys/devices`, properties, Android services en vendor libs/binaries).

---

## 3. LED-backend configureren in Homey

Open in Homey de **Apparaatinstellingen** van het iiyama-scherm en kies onder **LED-ring backend** de juiste modus op basis van de output van `probe-device.sh`:

### Optie A: `elc_ledjni` — iiyama / ELC Native (`/dev/ledjni`) *(automatisch geselecteerd op o.a. TW1625LASC-B3PNR)*
Geschikt voor iiyama / ELC Rockchip signage-schermen met de `/dev/ledjni` kernel-driver (`leds_wa_pwm`, o.a. **iiyama ProLite TW1625LASC-B3PNR**).
- Wordt tijdens het koppelen automatisch herkend als `/dev/ledjni` aanwezig is.
- Stuurt RGB (`0`–`15` per kanaal via `ioctl` `0xa1`/`0xa2`/`0xa3` en `0x99` voor uit) aan via een ingebedde statische ARM64-helper (`/data/local/tmp/iiyama-ledjni`, 1120 bytes) die automatisch wordt gedeployed en geen root of extra APK vereist (met automatische `su 0` fallback indien nodig).

### Optie B: `dryrun` (standaard fallback)
Logt alle kleur-, helderheids- en effectcommando's zonder naar hardware te schrijven. Ideaal voor eerste test van scherm, audio en flows op nog onbekende modellen.

### Optie C: `sysfs` (`/sys/class/leds/...`)
Kies **Linux Sysfs** als jouw model schrijfbaar toegang biedt tot RGB-nodes onder `/sys/class/leds/`. Vul de ontdekte paden in:
- `sysfs_path_r`: bijv. `/sys/class/leds/red/brightness`
- `sysfs_path_g`: bijv. `/sys/class/leds/green/brightness`
- `sysfs_path_b`: bijv. `/sys/class/leds/blue/brightness`

*(Paden worden streng gevalideerd op `/sys/...` zonder path-traversal of shell-metatekens.)*

### Optie D: `command` (Aangepast ADB Shell-commando)
Kies **Aangepast ADB Shell-commando** als de LED-ring via een vendor-CLI, `am broadcast` of Android-service wordt aangestuurd. Gebruik deze placeholders in `cmd_led_on`, `cmd_led_off` en `cmd_led_rgb`:

| Placeholder | Waarde |
|---|---|
| `{r}` | Rood (`0` – `255`) |
| `{g}` | Groen (`0` – `255`) |
| `{b}` | Blauw (`0` – `255`) |
| `{hex}` | 6-cijferige hoofdletter HEX (`RRGGBB`, zonder `#`) |
| `{brightness}` | Helderheid (`0` – `100`) |

Voorbeeld `cmd_led_rgb`:
```text
am broadcast -a com.iiyama.signage.SET_LED --ei r {r} --ei g {g} --ei b {b} --es hex {hex} --ei brightness {brightness}
```

---

## 4. Lokaal ontwikkelen, testen en draaien

### Vereisten
- Node.js 18+ (aanbevolen: Node 20 of 22)
- Homey CLI (`npm install -g homey`, of gebruik `npx homey`)

### Installeren & Bouwen
```bash
npm install
npx tsc --noEmit
npm run build
```

### Unit tests draaien
```bash
npm test
```

### Homey Compose & Validatie
```bash
# Genereer app.json vanuit .homeycompose + driver.compose.json en bouw .homeybuild
homey app build

# Valideer het app-manifest, flow-kaarten en assets
homey app validate
```

### Lokaal draaien op Homey Pro of Self-Hosted Homey Server
```bash
homey login
homey select

# Remote op Homey zelf draaien (zonder lokale Docker op je computer):
homey app run --remote

# Of blijvend installeren op Homey:
homey app install
```
*(Zonder `--remote` probeert Homey CLI v4 de app op Homey Pro 2023 / Self-Hosted Server standaard in een lokale Docker-container op je eigen computer te starten.)*

---

## 5. Webcam & Aanwezigheid (Beweging) configureren

In de apparaatinstellingen onder **Webcam & Aanwezigheid (Beweging)** kun je kiezen uit:
- **`auto` (standaard):** Gebruikt de Companion HTTP API (Fully Kiosk Browser) zodra een wachtwoord is ingevuld; valt anders terug op Pure ADB V4L2 (`/dev/video*`) en bij een bezette camera (`EBUSY`) automatisch op Pure ADB touch-/activiteitsdetectie (`dumpsys power`).
- **`adb_v4l2`:** Pure ADB webcam via `/vendor/bin/v4l2-ctl` (detecteert automatisch USB-camera's zoals `/dev/video25` op de TW1625LASC-B3PNR) met pure-JS pixel-diff bewegingsdetectie (belichtingsgecompenseerd, instelbare gevoeligheid `1–100` en cooldown).
- **`adb_activity`:** Pure ADB aanwezigheid op basis van scherm-/touch-activiteit (`mLastUserActivityTime` uit `dumpsys power`), zonder de camera te claimen.
- **`companion_fully` / `companion_wallpanel`:** Gebruikt de lokale HTTP API van **Fully Kiosk Browser** (poort `2323`, `getCamshot` + `deviceInfo`) of **WallPanel** (poort `2971`). Ideaal wanneer Fully Kiosk Browser de Android-camera zelf al openhoudt voor ingebouwde bewegingsdetectie.

Zet **Continue bewegings-/aanwezigheidsdetectie inschakelen** (`presence_enabled`) aan om `alarm_motion` automatisch te laten updaten; staat deze uit, dan worden webcam-foto's uitsluitend on-demand gemaakt.

## 6. Architectuur

```text
lib/
├── adb/
│   ├── AdbClient.ts            # Pure-JS ADB TCP/IP client + FIFO queue + backoff reconnect
│   ├── KeyStore.ts             # Persistente RSA-2048 PKCS#8 sleutel in homey.settings
│   └── NetworkScanner.ts       # Pure-JS LAN scanner + passieve ADB-daemon verificatie
├── camera/
│   ├── AdbCameraController.ts  # Pure ADB V4L2 webcam capture + dumpsys power presence + foreground app
│   └── MotionDetector.ts       # Pure-JS JPEG/YUYV luma-diff bewegingsdetectie met cooldown
├── companion/
│   └── CompanionApiClient.ts   # Optionele HTTP API client voor Fully Kiosk Browser & WallPanel
├── led/
│   ├── LedController.ts        # Interface + software-effecten (solid/blink/pulse/notify)
│   ├── ElcLedJniController.ts  # Native iiyama/ELC /dev/ledjni ioctl backend
│   ├── DryRunLedController.ts
│   ├── SysfsLedController.ts
│   └── CommandLedController.ts
├── display/
│   └── DisplayController.ts    # Scherm, helderheid, volume, apps, keyevents, screenshot, sensoren
└── utils/
    └── color.ts                # HSV <-> RGB (0-255) & HEX conversie + clamping
```
