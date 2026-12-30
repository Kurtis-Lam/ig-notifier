## 1.2.2
- Formats notification banners as `Instagram` (title), sender/group chat name (subtitle), and message text (body), with the sender's profile picture on the right.

## 1.2.1
- Fixes non-stop repeated notification spam by deduplicating inbox rows per sender, enforcing a 60-second per-message cooldown, ignoring transient status text (`Typing...`, `Sending...`), and adding a burst rate-limit safety fuse.
- Reverts the experimental PWA Web Notification path back to standard Chrome notifications (macOS Chrome still displays the Chrome icon on the left even for PWA web notifications).

## 1.2.0
- Uses native Web Notifications when running inside the installed **Instagram Chrome App (PWA)** so macOS displays the **Instagram app logo** on the left (with the sender's profile picture on the right).
- Automatically prompts for `instagram.com` notification permission on first click inside the Instagram Chrome App, and falls back seamlessly to Chrome notifications in regular tabs.
- Updates **Send test notification** and [README.md](README.md) with step-by-step Instagram Chrome App (PWA) setup instructions.

## 1.1.2
- Fixes wrong sender/message being shown when a new DM arrives (removes the blind top-thread fallback that could pick an unrelated pinned or outgoing chat).
- Uses inbox snapshot diffing to detect the exact thread whose preview changed, flipped to unread, or jumped to the top with a fresh timestamp.
- Tightens outgoing self-message filtering (`You sent...`, `You replied...`, `You reacted...`, etc.) so your own sent messages are never reported as incoming DMs.

## 1.1.1
- Replaces brittle role-based thread selectors with avatar-based row discovery so sender names, message previews, and profile pictures are reliably extracted even when Instagram omits `role="list"` / `role="listitem"`.
- Converts sender profile pictures to local data URLs via CORS image reload (`crossOrigin="anonymous"`) so Chrome notifications on macOS display the avatar reliably.
- Prefers rich notifications from `/direct/*` tabs over generic fallback alerts from non-inbox tabs when multiple Instagram tabs are open.

## 1.1.0
- Displays the sender's profile picture in notifications when available (falls back to the Instagram logo).
- Removes the total unread count subtitle (e.g. `6 unread`) from notification banners.
- Broadens `/direct/inbox/` thread row detection so sender names and message snippets are reliably extracted across Instagram Web layouts.

## 1.0.2
- Fixes missed notifications when receiving a new DM from another account (including right after reading a message, when a thread already had unread messages, or when non-DM notifications are in the page title).
- Fixes old unread messages popping up when scrolling the inbox, when relative timestamps tick over (e.g. `5m` → `6m`, `1h` → `2h`), when Instagram loads slowly, or after closing fullscreen Stories/modals.
- Improves unread thread detection across Instagram Web layouts (supports blue unread dot indicators, virtualized thread lists, and `div`/`span` badges).
- Adds per-tab unread badge tracking and short cross-tab notification deduplication when multiple Instagram tabs are open.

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
