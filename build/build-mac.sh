#!/bin/bash
# Builds the macOS download: dist/lever-tag-mac/ holding LEVER_TAG.app and
# README.txt, and lever-tag-mac.zip beside this repository's package.json.
# Run on a Mac, from the repository's top folder:  bash build/build-mac.sh
# Needs Node.js 22 and Apple's command line tools.
set -euo pipefail

npm ci

# No certificate is used, on purpose. The app is signed "ad hoc", which
# Apple-silicon Macs require and which carries no name.
export CSC_IDENTITY_AUTO_DISCOVERY=false
npx electron-builder --mac --publish never

APP="dist/mac-universal/LEVER_TAG.app"
codesign --force --deep -s - "$APP"
codesign -dv "$APP" 2>&1 | tee dist/signature.txt
grep -q "Signature=adhoc" dist/signature.txt
if grep -q "TeamIdentifier=" dist/signature.txt && ! grep -q "TeamIdentifier=not set" dist/signature.txt; then
  echo "The app carries a team identifier. It must not." >&2
  exit 1
fi

# Prove that it starts.
"$APP/Contents/MacOS/LEVER_TAG" --self-test

rm -rf dist/lever-tag-mac lever-tag-mac.zip
mkdir -p dist/lever-tag-mac
mv "$APP" dist/lever-tag-mac/
cp build/README-mac.txt dist/lever-tag-mac/README.txt
(cd dist/lever-tag-mac && zip -r -y -X -q ../../lever-tag-mac.zip LEVER_TAG.app README.txt -x '*.DS_Store')
echo "Made lever-tag-mac.zip"
