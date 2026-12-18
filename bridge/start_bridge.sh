#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PLIST_ID="com.notebooklm.zotero-bridge"
PLIST_PATH="$HOME/Library/LaunchAgents/${PLIST_ID}.plist"
LOG_DIR="$PROJECT_DIR/data"

compile_helper() {
  local src="$SCRIPT_DIR/pdf_page_finder.swift"
  local bin_dir="$SCRIPT_DIR/bin"
  local bin="$bin_dir/pdf_page_finder"
  if [[ -f "$src" ]] && command -v swiftc >/dev/null 2>&1; then
    if [[ ! -f "$bin" || "$src" -nt "$bin" ]]; then
      mkdir -p "$bin_dir"
      echo "[Zotero Bridge] Compiling macOS PDFKit helper..."
      swiftc -O "$src" -o "$bin"
    fi
  fi
}

case "${1:-}" in
  --install-agent)
    compile_helper
    mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"
    cat >"$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${PLIST_ID}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/python3</string>
    <string>${SCRIPT_DIR}/server.py</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/bridge.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/bridge.err.log</string>
</dict>
</plist>
EOF
    launchctl unload "$PLIST_PATH" >/dev/null 2>&1 || true
    launchctl load "$PLIST_PATH"
    echo "[Zotero Bridge] Installed and started LaunchAgent: $PLIST_PATH"
    ;;
  --uninstall-agent)
    launchctl unload "$PLIST_PATH" >/dev/null 2>&1 || true
    rm -f "$PLIST_PATH"
    echo "[Zotero Bridge] Removed LaunchAgent: $PLIST_PATH"
    ;;
  --build-only)
    compile_helper
    ;;
  *)
    compile_helper
    exec /usr/bin/python3 "$SCRIPT_DIR/server.py"
    ;;
esac
