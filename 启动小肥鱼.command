#!/bin/bash
set -eu
cd -- "$(dirname -- "$0")"
version=$(/usr/bin/plutil -extract version raw -o - package.json)
if [[ ! "$version" =~ ^[0-9]+[.][0-9]+[.][0-9]+$ ]]; then
  echo "工作区版本格式不正确。" >&2
  exit 1
fi
app="../dev/macos-acceptance/main-dev/$version/build/小肥鱼.app"
if [[ ! -x "$app/Contents/MacOS/FishCompanion" ]]; then
  echo "未找到工作区开发版，请按 README.md 构建。不会启动旧服务或迁移正式库。" >&2
  exit 1
fi
identifier=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Contents/Info.plist")
release=$(/usr/libexec/PlistBuddy -c 'Print :FishRelease' "$app/Contents/Info.plist")
if [[ "$identifier" != local.fish.companion.macos.workspace.dev || "$release" != "$version" ]]; then
  echo "拒绝启动其他版本，请用 --development 构建工作区开发版。" >&2
  exit 1
fi
/usr/bin/codesign --verify --deep --strict "$app"
exec /usr/bin/open "$app"
