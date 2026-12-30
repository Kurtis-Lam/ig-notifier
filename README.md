# Instagram DM Notifier

WhatsApp-style desktop notifications, unread count badge, and optional sound alerts for Instagram Direct Messages in Chrome and the **Instagram Chrome App (PWA)**.

## Features

- **Native desktop notifications** with click-to-focus straight to your Instagram DMs.
- **Sender name, message preview, and profile picture** when viewing `/direct/inbox/`.
- **Unread badge counter** on the extension toolbar icon.
- **Optional chime sound** via the Web Audio API (no external audio files).
- **Popup diagnostics** showing Instagram tab connection state, Chrome/macOS notification permission status, and a **Send test notification** button.
- **Privacy-first** — runs locally using DOM/title observation inside your Instagram tab. No passwords, tokens, or private Instagram APIs.

## Install in Chrome

### Option A: From GitHub Releases

1. Download the latest `ig-notifier-v*.zip` from [Releases](https://github.com/Kurtis-Lam/ig-notifier/releases).
2. Unzip it to a permanent folder.
3. Open Chrome and go to `chrome://extensions/`.
4. Enable **Developer mode** (top-right toggle).
5. Click **Load unpacked** and select the unzipped folder.

### Option B: From source

```bash
git clone https://github.com/Kurtis-Lam/ig-notifier.git
```

Then load the cloned folder via **Load unpacked** in `chrome://extensions/`.

### First-time check

1. Reload your Instagram tab or Instagram Chrome app window.
2. Click the extension icon in Chrome's toolbar.
3. Press **Send test notification** to verify banners appear.

## macOS Notification Checklist

> **Note on the Chrome logo:** On macOS, Notification Center always displays the Google Chrome icon on the left side of notifications sent by Chrome and Chrome PWAs; the sender's profile picture (or Instagram logo fallback) is displayed on the right.

If the test banner doesn't appear:
- Open **System Settings → Notifications → Google Chrome** (and **Google Chrome Helper (Alerts)** or **Instagram**, if listed) and enable **Allow Notifications**.
- Set alert style to **Banners** or **Alerts**, and turn off **Focus / Do Not Disturb**.
- In Chrome, open `chrome://settings/content/notifications` and make sure notifications are allowed.

## How It Works

| File | Purpose |
|---|---|
| `manifest.json` | Manifest V3 extension configuration (`notifications`, `storage`, `tabs`, `https://www.instagram.com/*`). |
| `content.js` | Observes the Instagram Direct unread badge, document title count, and inbox thread list previews; plays optional chime. |
| `background.js` | Service worker that creates native notifications, updates the unread badge, checks permission level, and focuses Instagram on click. |
| `popup.html` / `popup.css` / `popup.js` | Toolbar popup UI for settings, status, and testing notifications. |
| `icons/` | Extension icons (16×16, 48×48, 128×128). |

## Versioning & Releases

- The current version is stored in [`VERSION.txt`](VERSION.txt) (and mirrored in [`manifest.json`](manifest.json)).
- User-facing changes are listed under matching headings in [`CHANGELOG.md`](CHANGELOG.md).
- Pushing version or extension changes to `main` triggers [`.github/workflows/release.yml`](.github/workflows/release.yml), which validates `manifest.json`, zips the extension, and publishes a new GitHub Release with notes extracted from `CHANGELOG.md`.

## License

Licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE).

> Required Notice: Copyright Kurtis Lam, 2026 (Contact: kurtislam100@gmail.com)
