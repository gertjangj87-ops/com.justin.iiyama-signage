#!/usr/bin/env bash
#
# probe-device.sh — Inspect an iiyama Android Digital Signage display over ADB TCP/IP.
#
# Usage:
#   ./scripts/probe-device.sh <IP> [PORT]
#
# Example:
#   ./scripts/probe-device.sh 192.168.1.50
#   ./scripts/probe-device.sh 192.168.1.50 5555

set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <IP> [PORT]" >&2
  echo "Example: $0 192.168.1.50 5555" >&2
  exit 1
fi

HOST="$1"
PORT="${2:-5555}"
TARGET="${HOST}:${PORT}"

if ! command -v adb >/dev/null 2>&1; then
  echo "ERROR: 'adb' CLI was not found on this machine." >&2
  echo "Install Android Platform-Tools:" >&2
  echo "  macOS:   brew install android-platform-tools" >&2
  echo "  Ubuntu:  sudo apt-get install android-tools-adb" >&2
  exit 1
fi

print_header() {
  echo ""
  echo "======================================================================"
  echo "  $1"
  echo "======================================================================"
}

echo "Connecting to iiyama display at ${TARGET}..."
echo "Tip: Look at the display and tap 'Always allow' if prompted for USB debugging."
adb connect "${TARGET}"

# Wait briefly if the device is currently unauthorized
STATE="$(adb -s "${TARGET}" get-state 2>&1 || true)"
if [ "${STATE}" != "device" ]; then
  echo "Current ADB state: ${STATE}"
  echo "Waiting for USB debugging authorization (max 30s)..."
  for _ in $(seq 1 15); do
    sleep 2
    STATE="$(adb -s "${TARGET}" get-state 2>&1 || true)"
    if [ "${STATE}" = "device" ]; then
      break
    fi
  done
fi

if [ "${STATE}" != "device" ]; then
  echo "ERROR: Could not open an authorized ADB session to ${TARGET} (state: ${STATE})." >&2
  exit 1
fi

print_header "1. Device Information (Model, Android Version, Serial)"
MODEL="$(adb -s "${TARGET}" shell getprop ro.product.model | tr -d '\r')"
MANUFACTURER="$(adb -s "${TARGET}" shell getprop ro.product.manufacturer | tr -d '\r')"
ANDROID_VER="$(adb -s "${TARGET}" shell getprop ro.build.version.release | tr -d '\r')"
SDK_VER="$(adb -s "${TARGET}" shell getprop ro.build.version.sdk | tr -d '\r')"
SERIAL="$(adb -s "${TARGET}" shell getprop ro.serialno | tr -d '\r')"
ANDROID_ID="$(adb -s "${TARGET}" shell settings get secure android_id | tr -d '\r')"

echo "Manufacturer    : ${MANUFACTURER:-unknown}"
echo "Model           : ${MODEL:-unknown}"
echo "Android version : ${ANDROID_VER:-unknown} (API ${SDK_VER:-?})"
echo "ro.serialno     : ${SERIAL:-<empty>}"
echo "android_id      : ${ANDROID_ID:-<empty>}"

print_header "2. LED Interfaces under /sys/class/leds/"
adb -s "${TARGET}" shell '
if [ -d /sys/class/leds ]; then
  ls -la /sys/class/leds/
  echo ""
  for d in /sys/class/leds/*; do
    if [ -e "$d" ]; then
      echo "--- $d ---"
      ls -la "$d/" 2>/dev/null || true
      if [ -r "$d/brightness" ]; then
        echo "  brightness     = $(cat "$d/brightness" 2>/dev/null || echo unreadable)"
      fi
      if [ -r "$d/max_brightness" ]; then
        echo "  max_brightness = $(cat "$d/max_brightness" 2>/dev/null || echo unreadable)"
      fi
      if [ -r "$d/trigger" ]; then
        echo "  trigger        = $(cat "$d/trigger" 2>/dev/null || echo unreadable)"
      fi
    fi
  done
else
  echo "/sys/class/leds does not exist or is not accessible."
fi
' || true

print_header "3. Installed iiyama / ELC / LED / Signage Packages"
adb -s "${TARGET}" shell "pm list packages | grep -iE 'iiyama|elc|led|signage|light|rgb|mcu' || echo '(No matching packages found)'"

print_header "4. Available Hardware Sensors & Thermal Zones"
adb -s "${TARGET}" shell 'dumpsys sensorservice | grep -i "Sensor List" -A 30 || echo "(Sensor List not found)"'
echo ""
echo "--- Thermal zones (/sys/class/thermal/thermal_zone*) ---"
adb -s "${TARGET}" shell '
for z in /sys/class/thermal/thermal_zone*; do
  if [ -r "$z/temp" ]; then
    t=$(cat "$z/type" 2>/dev/null || echo unknown)
    v=$(cat "$z/temp" 2>/dev/null || echo ?)
    echo "  $z ($t): $v"
  fi
done
' || true

print_header "5. Current Screen, Brightness & Volume Status"
BRIGHTNESS="$(adb -s "${TARGET}" shell settings get system screen_brightness | tr -d '\r')"
BRIGHTNESS_MODE="$(adb -s "${TARGET}" shell settings get system screen_brightness_mode | tr -d '\r')"
WAKEFULNESS="$(adb -s "${TARGET}" shell "dumpsys power | grep -iE 'mWakefulness|Display Power: state=' | head -n 5" | tr -d '\r')"
VOLUME="$(adb -s "${TARGET}" shell "cmd media_session volume --stream 3 --get 2>&1 || true" | tr -d '\r')"

echo "screen_brightness      : ${BRIGHTNESS:-unknown} (0-255)"
echo "screen_brightness_mode : ${BRIGHTNESS_MODE:-unknown} (0=manual, 1=auto)"
echo "Power state:"
echo "${WAKEFULNESS:-  (not found)}"
echo "STREAM_MUSIC volume:"
echo "${VOLUME:-  (not found)}"

print_header "6. Deep LED Interface Discovery (Rockchip / ELC / Serial / HAL)"
echo "--- /dev serial, LED, ELC & HID nodes ---"
adb -s "${TARGET}" shell 'ls -la /dev/ttyS* /dev/ttyUSB* /dev/*led* /dev/*elc* /dev/hidraw* /dev/i2c-* 2>/dev/null || echo "(none)"'

echo ""
echo "--- /sys & /proc matches (led/rgb/elc/aw20/is31/mcu) ---"
adb -s "${TARGET}" shell 'find /sys/devices /sys/class /proc -maxdepth 4 \( -iname "*led*" -o -iname "*rgb*" -o -iname "*elc*" -o -iname "*lightbar*" -o -iname "*aw20*" -o -iname "*is31*" \) 2>/dev/null | head -n 60 || true'

echo ""
echo "--- System properties (led/rgb/elc/iiyama) ---"
adb -s "${TARGET}" shell 'getprop | grep -iE "led|rgb|elc|iiyama|lightbar" || echo "(none)"'

echo ""
echo "--- Android services & vendor binaries/libs (led/elc/rgb/mcu) ---"
adb -s "${TARGET}" shell 'service list 2>/dev/null | grep -iE "led|elc|iiyama|gpio|light|serial|mcu" || echo "(no services)"'
adb -s "${TARGET}" shell 'ls /vendor/bin /system/bin /vendor/lib64 /system/lib64 /system/framework 2>/dev/null | grep -iE "led|elc|rgb|mcu|iiyama" || echo "(no binaries/libs)"'

print_header "7. Webcam (V4L2), Active Camera Client & Companion Apps"
adb -s "${TARGET}" shell '
for d in /sys/class/video4linux/video*; do
  if [ -d "$d" ]; then
    echo "  /dev/$(basename "$d") [idx=$(cat "$d/index" 2>/dev/null)] : $(cat "$d/name" 2>/dev/null)"
  fi
done
echo "--- Active camera clients ---"
dumpsys media.camera | grep -iE "Number of camera|Client Package Name:|Client package:" | head -n 6 || true
echo "--- v4l2-ctl & Companion ports ---"
echo "v4l2-ctl: $([ -x /vendor/bin/v4l2-ctl ] && echo /vendor/bin/v4l2-ctl || which v4l2-ctl 2>/dev/null || echo not found)"
(su 0 netstat -tlpn 2>/dev/null || netstat -tln 2>/dev/null || ss -tln 2>/dev/null || true) | grep -iE "2323|2971|fully|wallpanel" || echo "(no Fully Kiosk/WallPanel port listening)"
' || true

echo ""
echo "Done! Use the output above to configure your LED, webcam, and companion settings in Homey."
