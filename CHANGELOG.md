## 1.0.1
- Fixes glitchy notifications popping up for old or existing unread messages on page load and tab switches.
- Adds a silent warm-up baseline when opening Instagram or navigating to `/direct/inbox/` so existing unreads are ignored.
- Requires unread count increases to persist briefly before notifying, preventing false alerts from page flicker or re-renders.
- Tightens unread thread detection to explicit unread indicators (removes false positives from bold UI text and scrolling).

## 1.0.0
- Initial release of Instagram DM Notifier (Chrome Extension, Manifest V3).
- Native desktop notifications with click-to-focus straight to Instagram Direct Messages.
- Unread count badge on the extension toolbar icon and optional Web Audio chime.
- Message preview (sender name and snippet when viewing `/direct/inbox/`).
- Popup UI with notification toggles, connection status, permission check, and test notification button.
- Classic Instagram gradient camera icons (16×16, 48×48, 128×128).
- Automatic GitHub Actions workflow to package and publish extension releases.
