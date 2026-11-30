#!/usr/bin/env bash
# Native The System app (Kotlin + Compose). Builds the signed, shrunk release APK -> build/the-system.apk.
#   ./build.sh           release APK (same package + keystore as Cut Log / the WebView app: installs over it)
#   ./build.sh shots     re-render screenshots/*.png from test fixtures (Robolectric)
#   ./build.sh live      data-layer test against the real server (needs SYSTEM_TOKEN)
set -euo pipefail
cd "$(dirname "$0")"
case "${1:-release}" in
  release) ./gradlew --no-daemon -q assembleRelease; mkdir -p build; cp -f app/build/outputs/apk/release/app-release.apk build/the-system.apk; ls -la build/the-system.apk ;;
  shots)   ./gradlew --no-daemon -q testDebugUnitTest --tests '*ScreenshotTest*'; ls screenshots ;;
  live)    ./gradlew --no-daemon -q testDebugUnitTest --tests '*LiveApiTest*' -i | grep LIVE ;;
esac
