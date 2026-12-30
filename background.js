const DEFAULT_SETTINGS = {
  enabled: true,
  sound: true,
  notifyWhenFocused: false,
  showPreview: true
};

const notificationTabMap = new Map();
const tabUnreadCounts = new Map();
let lastNotifDedup = { key: "", time: 0 };
const CROSS_TAB_DEDUP_MS = 3000;

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.sync.get(Object.keys(DEFAULT_SETTINGS));
  const toSet = {};
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    if (existing[key] === undefined) {
      toSet[key] = value;
    }
  }
  if (Object.keys(toSet).length > 0) {
    await chrome.storage.sync.set(toSet);
  }
  updateBadge(0);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then((result) => sendResponse(result))
    .catch((err) => {
      console.error("[IG DM Notifier]", err);
      sendResponse({ ok: false, error: String(err) });
    });
  return true;
});

async function handleMessage(message, sender) {
  switch (message.type) {
    case "UNREAD_COUNT": {
      const count = Math.max(0, Number(message.count) || 0);
      if (sender.tab?.id !== undefined) {
        tabUnreadCounts.set(sender.tab.id, count);
      }
      const maxCount = Math.max(0, ...tabUnreadCounts.values());
      await updateBadge(maxCount);
      return { ok: true };
    }

    case "NEW_DM": {
      const settings = await getSettings();
      if (!settings.enabled) {
        return { ok: true, skipped: "disabled" };
      }

      const tabId = sender.tab?.id;
      const windowId = sender.tab?.windowId;

      // If this is a generic fallback alert from a non-/direct/ tab (e.g. Home feed),
      // skip it when another open Instagram tab is already on /direct/ so the rich
      // notification (sender + message + profile picture) wins.
      if (message.isGeneric) {
        const igTabs = await chrome.tabs.query({ url: "https://www.instagram.com/direct/*" });
        if (igTabs.some((t) => t.id !== tabId)) {
          return { ok: true, skipped: "prefer-direct-tab" };
        }
      }

      if (!settings.notifyWhenFocused && sender.tab?.active && windowId !== undefined) {
        try {
          const win = await chrome.windows.get(windowId);
          if (win.focused && message.isVisible) {
            return { ok: true, skipped: "focused" };
          }
        } catch {
          // Window lookup failed; continue and show notification.
        }
      }

      const senderName = (message.sender || "Instagram").trim();
      const preview = settings.showPreview && message.text
        ? message.text.trim()
        : "New message";

      // Deduplicate identical notifications fired simultaneously by multiple open Instagram tabs.
      if (!message.skipDedup) {
        const dedupKey = `${senderName.toLowerCase()}::${preview.toLowerCase()}`;
        const now = Date.now();
        if (lastNotifDedup.key === dedupKey && now - lastNotifDedup.time < CROSS_TAB_DEDUP_MS) {
          return { ok: true, skipped: "duplicate" };
        }
        lastNotifDedup = { key: dedupKey, time: now };
      }

      await chrome.storage.local.set({
        lastNotification: {
          sender: senderName,
          preview,
          time: Date.now()
        }
      });

      // When running inside the installed Instagram Chrome App (PWA) with site notification
      // permission granted, let the PWA deliver a Web Notification so macOS shows the
      // Instagram app icon on the left instead of Chrome's icon.
      if (message.canUseWebNotification) {
        return {
          ok: true,
          playSound: settings.sound,
          useWebNotification: true,
          notif: {
            title: senderName,
            body: preview,
            icon: message.avatarDataUrl || message.avatarUrl || null
          }
        };
      }

      const notifId = `ig-dm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      if (tabId !== undefined) {
        notificationTabMap.set(notifId, { tabId, windowId });
      }

      await createNotificationWithFallback(
        notifId,
        senderName,
        preview,
        message.avatarDataUrl || null,
        message.avatarUrl || null
      );

      return { ok: true, playSound: settings.sound };
    }

    case "TEST_NOTIFICATION": {
      // If the Instagram Chrome App (PWA) is open and has site notification permission,
      // send the test notification through the PWA so macOS shows the Instagram app logo.
      const pwaResult = await tryTestPwaNotification();
      if (pwaResult.sent) {
        return { ok: true, permissionLevel: "granted", viaPwa: true };
      }

      const level = await getPermissionLevel();
      if (level === "denied") {
        return {
          ok: false,
          permissionLevel: level,
          error: "Notifications are blocked in Chrome/macOS settings."
        };
      }
      const notifId = `ig-dm-test-${Date.now()}`;
      await createNotification(
        notifId,
        "Instagram DM Notifier",
        "Notifications are working! You'll see alerts like this when new messages arrive.",
        chrome.runtime.getURL("icons/icon128.png")
      );
      return {
        ok: true,
        permissionLevel: level,
        notifId,
        viaPwa: false,
        pwaNeedsPermission: pwaResult.needsPermission
      };
    }

    case "GET_STATUS": {
      const [tabs, permissionLevel] = await Promise.all([
        chrome.tabs.query({ url: "https://www.instagram.com/*" }),
        getPermissionLevel()
      ]);
      return {
        ok: true,
        open: tabs.length > 0,
        count: tabs.length,
        permissionLevel
      };
    }

    case "CHECK_IG_TAB": {
      const tabs = await chrome.tabs.query({ url: "https://www.instagram.com/*" });
      return {
        ok: true,
        open: tabs.length > 0,
        count: tabs.length
      };
    }

    case "OPEN_INSTAGRAM": {
      await focusOrOpenInstagram();
      return { ok: true };
    }

    default:
      return { ok: false, error: "Unknown message type" };
  }
}

async function tryTestPwaNotification() {
  let needsPermission = false;
  try {
    const tabs = await chrome.tabs.query({ url: "https://www.instagram.com/*" });
    for (const tab of tabs) {
      if (tab.id === undefined || tab.windowId === undefined) continue;
      let win;
      try {
        win = await chrome.windows.get(tab.windowId);
      } catch {
        continue;
      }
      if (win?.type !== "app") continue;

      const res = await new Promise((resolve) => {
        chrome.tabs.sendMessage(tab.id, { type: "SHOW_TEST_WEB_NOTIFICATION" }, (reply) => {
          if (chrome.runtime.lastError) {
            resolve(null);
          } else {
            resolve(reply);
          }
        });
      });

      if (res?.ok) {
        return { sent: true, needsPermission: false };
      }
      if (res?.isPwa && res?.permission !== "granted") {
        needsPermission = true;
      }
    }
  } catch {
    // Ignore errors and fall back to chrome.notifications.
  }
  return { sent: false, needsPermission };
}

async function getSettings() {
  const stored = await chrome.storage.sync.get(Object.keys(DEFAULT_SETTINGS));
  return { ...DEFAULT_SETTINGS, ...stored };
}

function getPermissionLevel() {
  return new Promise((resolve) => {
    if (!chrome.notifications?.getPermissionLevel) {
      resolve("unknown");
      return;
    }
    chrome.notifications.getPermissionLevel((level) => {
      resolve(level || "unknown");
    });
  });
}

async function updateBadge(count) {
  if (count > 0) {
    const text = count > 99 ? "99+" : String(count);
    await chrome.action.setBadgeText({ text });
    await chrome.action.setBadgeBackgroundColor({ color: "#E1306C" });
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ color: "#FFFFFF" });
    }
  } else {
    await chrome.action.setBadgeText({ text: "" });
  }
}

async function createNotificationWithFallback(notifId, title, message, avatarDataUrl, avatarUrl) {
  const defaultIcon = chrome.runtime.getURL("icons/icon128.png");
  const candidates = [];
  if (avatarDataUrl) candidates.push(avatarDataUrl);
  if (avatarUrl) candidates.push(avatarUrl);
  candidates.push(defaultIcon);

  let lastErr = null;
  for (const iconUrl of candidates) {
    try {
      return await createNotification(notifId, title, message, iconUrl);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("Failed to create notification");
}

function createNotification(notifId, title, message, iconUrl) {
  return new Promise((resolve, reject) => {
    const options = {
      type: "basic",
      iconUrl: iconUrl || chrome.runtime.getURL("icons/icon128.png"),
      title,
      message,
      priority: 2,
      requireInteraction: false
    };

    chrome.notifications.create(notifId, options, (id) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve(id);
      }
    });
  });
}

chrome.notifications.onClicked.addListener(async (notifId) => {
  chrome.notifications.clear(notifId);
  const target = notificationTabMap.get(notifId);
  notificationTabMap.delete(notifId);

  if (target) {
    try {
      await chrome.windows.update(target.windowId, { focused: true });
      await chrome.tabs.update(target.tabId, { active: true });
      return;
    } catch {
      // Tab/window was closed; fall through to open a fresh one.
    }
  }

  await focusOrOpenInstagram();
});

chrome.notifications.onClosed.addListener((notifId) => {
  notificationTabMap.delete(notifId);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (tabUnreadCounts.delete(tabId)) {
    const maxCount = Math.max(0, ...tabUnreadCounts.values());
    await updateBadge(maxCount);
  }
});

async function focusOrOpenInstagram() {
  const tabs = await chrome.tabs.query({ url: "https://www.instagram.com/*" });
  if (tabs.length > 0) {
    const tab = tabs[0];
    await chrome.windows.update(tab.windowId, { focused: true });
    await chrome.tabs.update(tab.id, { active: true });
    if (!tab.url?.includes("/direct/")) {
      await chrome.tabs.update(tab.id, { url: "https://www.instagram.com/direct/inbox/" });
    }
  } else {
    await chrome.tabs.create({ url: "https://www.instagram.com/direct/inbox/" });
  }
}
