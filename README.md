# M3U8 Sniffer

[![Manifest V3](https://img.shields.io/badge/Manifest-V3-4f46e5)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)
[![Browsers](https://img.shields.io/badge/Chrome%20%26%20Firefox-Desktop-orange)](https://github.com/AnarogTheDragon/M3U8-Sniffer/releases/latest)
[![Release](https://img.shields.io/github/v/release/AnarogTheDragon/M3U8-Sniffer?color=6366f1)](https://github.com/AnarogTheDragon/M3U8-Sniffer/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e.svg)](LICENSE)

A lightweight, zero-overhead **Manifest V3** browser extension for **Google Chrome** and **Mozilla Firefox (Desktop)** that detects `.m3u8` (HLS) streams, direct `.mp4`/`.webm`/audio files, X (Twitter) GIF videos, and script-proxied media links—presented in a clean, draggable Shadow DOM panel with a toolbar ON/OFF popup.

---

## Features

### Toolbar Popup & True Zero-Overhead Off Mode
- **Global ON / OFF Switch**: Turn the extension completely off from the toolbar popup while browsing normally. When switched off:
  - Dynamic content scripts are unregistered (zero scripts, zero DOM observers, zero in-page RAM across tabs).
  - Network sniffing and response header inspection exit immediately without fetching or storing anything.
  - Any active floating panel, DOM observers, DNR rules, and tab session data are immediately deleted without saving progress.
- **Per-Website Toggle (`On this website`)**: Pause or enable detection for specific domains (such as `www.youtube.com`) while keeping sniffing active elsewhere.
- **Quick Controls & Settings**: Show/hide the floating panel, reload and rescan a tab if switched on mid-page, clear detected streams, toggle auto-open behavior, manage paused websites, and optionally enable **AVD downloader integration** (plus **Send session cookies** for login-gated pages). Both AVD settings are **disabled by default**.
- **Visual Toolbar Icon**: Displays the active purple icon when sniffing and a dimmed slate icon when off or paused on the active site.

### Media Detection & Metadata
- **Multi-Format Detection**:
  - **HLS (`.m3u8`)**: Master adaptive playlists and direct media playlists (including X/Twitter, Bluesky `video.bsky.app`, and extensionless `mpegurl` endpoints).
  - **Direct & Script-Proxied Media**: Progressive `.mp4`, `.webm`, `.mov`, `.m4v`, audio files (`.mp3`, `.m4a`, `.ogg`, `.flac`, etc.), X GIF `.mp4`s, and dynamic `type: media` endpoints (e.g. `remote_control.php?...mp4`).
  - **Smart YouTube Handling**: Ignores feed/homepage UI audio clutter on YouTube browse pages, and when watching a YouTube video (`/watch?v=...`, `/shorts/...`, `/live/...`) adds a clean **Video Link** entry with **Copy Video Link** (exact address bar URL) and optional compact **AVD** download action.
- **Smart Deduplication & Grouping**: Collapses HTTP redirects, token refreshes, HTTP `206` range requests, and Master + variant renditions into one card per video, sorting qualities highest resolution first.
- **Rich Metadata**: Displays duration (or `LIVE`), exact or estimated file size (`Content-Range`, `Content-Length`, MP4 headers, or segment probes), and decoded pixel resolution (`1920x1080`, `1280x720`, etc.).

### Floating In-Page Panel
- **Draggable & Minimizable**: Drag anywhere on the viewport (position persists across refreshes; double-click header to reset) or collapse to a compact floating pill.
- **Filtering & Sorting**: Filter by **Type** (`All` / `Video` / `Audio`), **Min W (px)**, **Min H (px)**, and **Min Dur (s)**, and sort by **Newest**, **Duration**, **Size**, or **Resolution**.
- **One-Click Actions**: Select quality chips and click **Copy M3U8** / **Copy MP4** / **Copy Video Link**, **Copy Master**, **↗ Open** (for direct files), or (when **AVD downloader integration** is enabled in Settings) the compact **AVD** card button and the **Download page** button in the panel header to queue downloads directly in your local AVD app (with automatic `avd://` launch fallback when AVD isn't running yet).
- **Isolated Top-Layer & Self-Healing Shadow DOM**: Styles stay completely isolated from the host webpage, while root (`<html>`) + Top-Layer mounting and a rate-limited DOM guard keep the panel visible across React/SPA `document`-level hydrations (such as logged-out X) and modal overlays.

---

### Optional AVD Downloader Integration & Session Cookies
- **Disabled by Default**: Enable **AVD downloader integration** inside the popup **Settings** menu to reveal **Download page** (panel header), **Download page via AVD** (popup), and compact **AVD** card buttons.
- **Opt-In Session Cookie Forwarding**: Enable **Send session cookies** (off by default, revealed when AVD integration is on) to pass current-site browser session cookies on page downloads for account-restricted videos (such as logged-in YouTube, Bluesky, and X/Twitter).
  - Supports **Chrome** (including Incognito when allowed) and **Firefox** (including Multi-Account Containers / Private tabs).
  - On `x.com` / `twitter.com` tabs, merges valid non-expired cookies across both domains cleanly.
  - **Privacy & Safety**: Cookies are only queried and sent over local loopback `POST http://127.0.0.1:45890/download` when AVD confirms `"cookiesSupported": true`. Direct `.m3u8` / `.mp4` CDN links remain cookieless, `avd://` launch URLs never include cookies, and cookie values are never logged or stored.

---

## Installation

### Option 1: Google Chrome (`.zip` Release)
1. Download `M3U8-Sniffer-chrome-v2.5.0.zip` from the [**Latest Release**](https://github.com/AnarogTheDragon/M3U8-Sniffer/releases/latest).
2. Extract the `.zip` archive to a folder on your computer.
3. Open Google Chrome and go to `chrome://extensions`.
4. Enable **Developer mode** (top-right toggle).
5. Click **Load unpacked** and select the extracted folder.
   *(Optional: open the extension's **Details** page and enable **Allow in Incognito** if you want detection in Incognito windows.)*

### Option 2: Mozilla Firefox Desktop (Sideload / Temporary `.zip`, Firefox 140+)
1. Download `M3U8-Sniffer-firefox-v2.5.0.zip` from the [**Latest Release**](https://github.com/AnarogTheDragon/M3U8-Sniffer/releases/latest).
2. Open Firefox and navigate to `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and select `M3U8-Sniffer-firefox-v2.5.0.zip` (or extract it and select its `manifest.json`).
   *(Note: Standard Firefox unloads temporary add-ons on browser restart; **Firefox Developer Edition** or **Nightly** allows persistent unsigned sideloads with `xpinstall.signatures.required` disabled in `about:config`.)*
4. If Firefox prompts or restricts `<all_urls>` site access in MV3, approve the permission prompt or click **Allow site access** inside the extension popup.

### Option 3: Build Both `.zip` Packages from Source
```bash
git clone https://github.com/AnarogTheDragon/M3U8-Sniffer.git
cd M3U8-Sniffer
node scripts/build-releases.mjs
```
Then load the repository root (`manifest.json`) in Chrome via **Load unpacked**, or load `dist/M3U8-Sniffer-firefox-v2.5.0.zip` in Firefox via `about:debugging`.

---

## Permissions

| Permission | Purpose |
|---|---|
| `webRequest` | Observes network stream requests and media response headers (`Content-Type`, `Content-Range`, `Content-Length`, redirects) only while active. |
| `scripting` | Dynamically registers/unregisters the content script when toggled ON/OFF and applies per-site exclusions. |
| `storage` | Saves user preferences (`globalEnabled`, paused sites, panel layout, optional AVD settings) locally and holds temporary per-tab stream metadata in session storage while active. |
| `tabs` | Reads the active tab domain for the popup and updates per-tab icons/badges. |
| `declarativeNetRequest` | Attaches temporary session `Referer` / `Origin` headers for extension metadata probes on protected CDNs (explicitly excluding `127.0.0.1` / `localhost`, cleared on teardown). |
| `cookies` | Reads active-site session cookies on demand (only when both opt-in **AVD integration** and opt-in **Send session cookies** are enabled, downloading a page URL, and AVD reports cookie support); sent solely to `127.0.0.1` and never stored or logged. |
| `<all_urls>` | Allows inspecting streams across any website the user enables. |

---

## Project Structure

```text
M3U8-Sniffer/
├── manifest.json               # Chrome Manifest V3 configuration (service_worker)
├── manifest.firefox.json       # Firefox Manifest V3 configuration (background.scripts + gecko)
├── scripts/
│   └── build-releases.mjs      # Packages Chrome & Firefox .zip archives into dist/
├── background/
│   ├── service-worker.js       # Lifecycle, zero-overhead gating, network listeners, dedup
│   └── hls-parser.js           # HLS & MP4/direct media parser and metadata extractor
├── content/
│   └── content.js              # Isolated Shadow DOM floating panel & DOM media inspector
├── popup/
│   ├── popup.html              # Toolbar popup markup
│   ├── popup.css               # Dark UI styles
│   └── popup.js                # Global/site toggles, panel controls & settings
└── icons/                      # Active & paused/off toolbar icons (16/48/128 px)
```

---

## License

Released under the [MIT License](LICENSE).
