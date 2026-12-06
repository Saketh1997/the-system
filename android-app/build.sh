#!/usr/bin/env bash
# Native The System app (Kotlin + Compose). Builds the signed, shrunk release APK -> build/the-system.apk.
#   ./build.sh           release APK (same package + keystore as Cut Log / the WebView app: installs over it)
#   ./build.sh shots     re-render screenshots/*.png from test fixtures (Robolectric)
#   ./build.sh live      data-layer test against the real server (needs SYSTEM_TOKEN)
set -euo pipefail
cd "$(dirname "$0")"
case "${1:-release}" in
  release)
    ./gradlew --no-daemon -q assembleRelease; mkdir -p build; cp -f app/build/outputs/apk/release/app-release.apk build/the-system.apk
    # dist/: what the server offers for auto-update (deploy.sh copies it to the node; phones and tablets update from it)
    mkdir -p ../dist; cp -f build/the-system.apk ../dist/the-system.apk
    code=$(sed -n 's/.*versionCode = \([0-9]*\).*/\1/p' app/build.gradle.kts | head -1)
    name=$(sed -n 's/.*versionName = "\([^"]*\)".*/\1/p' app/build.gradle.kts | head -1)
    printf '{"versionCode":%s,"versionName":"%s","sha256":"%s","size":%s}\n' "$code" "$name" \
      "$(sha256sum ../dist/the-system.apk | cut -d' ' -f1)" "$(stat -c %s ../dist/the-system.apk)" > ../dist/app.json
    ls -la build/the-system.apk; cat ../dist/app.json ;;
  shots)   ./gradlew --no-daemon -q testDebugUnitTest --tests '*ScreenshotTest*'; ls screenshots ;;
  live)    ./gradlew --no-daemon -q testDebugUnitTest --tests '*LiveApiTest*' -i | grep LIVE ;;
esac
