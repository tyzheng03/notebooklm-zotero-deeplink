# NotebookLM Zotero Deep Link
Notebook reference jump to Zotero

Keep NotebookLM's native inline citations (e.g. `[1]`) intact and add an inline **`Open in Zotero`** deep link next to every citation on `notebooklm.google.com` / `notebook.google.com`. Clicking it opens the mapped PDF in Zotero, jumps directly to the cited page and paragraph, and paints a temporary bright-yellow highlight over the cited passage without writing any permanent Zotero annotation.

## Features

- **All-in-one Zotero `.xpi` plugin (zero manual daemon)**: Runs directly inside Zotero's built-in local HTTP server (`127.0.0.1:23119/notebooklm-deeplink/*`). Launching Zotero with the plugin enabled brings everything online automatically—no terminal or external Python process required.
- **Exact Page + Paragraph Jump & Temporary Yellow Highlight**:
  - Captures NotebookLM's cited quote on hover/click and resolves the PDF page locally.
  - Strips line breaks, extra spaces, hyphenations, and punctuation to match **start and end pure-text anchors** directly against Zotero PDF reader character geometry (`pageData.chars`), working reliably across wrapped multi-line passages and CJK/English line breaks.
  - Scrolls the cited paragraph into view (`navigateToPosition`) and draws a temporary `#ffe100` highlight overlay directly on the PDF page (press `Esc`, jump to another citation, or configure an auto-clear timer in settings).
- **`Alt+Click` (`Option+Click` on macOS)**: Invokes `zotero://select/library/items/<ITEM_KEY>` (or group library equivalent) to select the parent item in Zotero's library view.
- **Persistent Local Mapping Database**: Automatically matches NotebookLM source titles against Zotero PDF attachments and persists bindings in `notebooklm_deeplink.sqlite` inside your Zotero data directory, with search, manual binding, and JSON export/import.

---

## Quick Start (2 Steps)

### 1. Install the Zotero Companion Plugin

1. Open Zotero (`7.0+` / `10.x`).
2. Go to **Tools -> Plugins** -> gear menu -> **Install Plugin From File...**
3. Select [`zotero-plugin/notebooklm-zotero-highlighter.xpi`](zotero-plugin/notebooklm-zotero-highlighter.xpi).
4. Keep the plugin enabled. Every time Zotero starts, the local service starts automatically.

### 2. Load the Chrome Extension

1. Open `chrome://extensions/` in Chrome.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select the [`extension/`](extension/) folder from this repository.

---

## Usage

1. Make sure Zotero is running with the plugin enabled. Opening the Chrome extension popup should show:
   `Zotero Plugin Online · <N> PDFs · Page & Highlight Ready`
2. Open any notebook on `https://notebooklm.google.com/` or `https://notebook.google.com/`.
3. Every inline citation `[1]` gets an **`Open in Zotero`** pill (unmatched sources show **`Link to Zotero`**, allowing one-click search and binding).
4. Hovering or clicking extracts the passage snippet, resolves the page (`Open in Zotero · p.12`), opens the PDF in Zotero, scrolls to the cited paragraph, and highlights it temporarily in bright yellow.
5. Hold `Alt` (`Option`) while clicking to select the parent bibliography entry in Zotero instead of opening the PDF.

---

## Batch-Import Your Zotero Library (via NZBridge)

To quickly import entire Zotero collections or tagged papers into NotebookLM before using **NotebookLM Zotero Deep Link**, we recommend pairing it with the open-source **[NZBridge](https://github.com/Rafael-Silva-Oliveira/NZBridge)** extension:

1. **Install NZBridge** (Zotero plugin + browser extension):
   - Download and install `nz-bridge.xpi` in Zotero (**Tools -> Plugins -> Install Plugin From File...**) from [NZBridge Releases](https://github.com/Rafael-Silva-Oliveira/NZBridge/releases).
   - Install the NZBridge browser extension from the [Edge Add-ons Store](https://microsoftedge.microsoft.com/addons/detail/nzbridge-%E2%80%94-notebooklm-zot/hkmphghembjnkakgpffjkgfgkgccench) or load `browser-extension/` unpacked in Chrome (`chrome://extensions/`).
   - *(Note: NZBridge requires NotebookLM's UI language to be set to **English**, and on Chrome/Edge 142+ requires allowing **Local network access** under extension **Details -> Site settings**.)*
2. **Push a Zotero collection or tag to NotebookLM**:
   - With Zotero running, open a notebook on [NotebookLM](https://notebooklm.google.com/) and click the **NZBridge** toolbar icon.
   - In the **To NotebookLM** tab, choose your Zotero **library** and **collection** (or switch **Search by** to **Tags**, e.g. `/unread`).
   - Review the checked PDFs/attachments (keep NotebookLM's **50-source per-notebook limit** in mind) and click **Sync to NotebookLM**.
3. **Automatic Deep Linking**:
   - Because NZBridge uploads your Zotero PDFs directly by their local filenames, **NotebookLM Zotero Deep Link** automatically recognizes and maps those sources back to your Zotero library—ready for instant **`Open in Zotero`** paragraph jumps and yellow highlights.

---

## Repository Structure

```text
.
├── zotero-plugin/      # Built-in Zotero add-on (manifest, bootstrap.js, packaged .xpi)
├── extension/          # Chrome MV3 extension (content script, popup UI, background worker)
├── bridge/             # Optional standalone Python HTTP bridge + macOS PDFKit helper
└── tests/              # Python + JavaScriptCore automated unit test suite
```

---

## Optional: Standalone Python Bridge

If you want to browse or edit source mappings while Zotero is closed, you can optionally run the standalone Python bridge (`127.0.0.1:23120`):

```bash
./bridge/start_bridge.sh
# Or install as a macOS LaunchAgent:
./bridge/start_bridge.sh --install-agent
```

The Chrome extension always prefers the integrated Zotero `.xpi` plugin first (`127.0.0.1:23119/notebooklm-deeplink/*`) and only falls back to the standalone bridge or Zotero Local API when the plugin is offline.

---

## Development, Diagnostics & Tests

- **Plugin health check**: `http://127.0.0.1:23119/notebooklm-deeplink/health`
- **Last jump/highlight telemetry**: `http://127.0.0.1:23119/notebooklm-deeplink/debug`
- **Run unit tests** (macOS JavaScriptCore + Python HTTP/SQLite suite):

```bash
python3 tests/test_bridge.py -v
```

---

## License

This project is licensed under a **[Non-Commercial Personal Use License](LICENSE)** (Source-Available):

- **Allowed**: Personal, private, and non-commercial academic/research use.
- **Prohibited**: Any commercial use, resale, SaaS hosting, enterprise deployment, or commercial redistribution without prior written permission from the author.

