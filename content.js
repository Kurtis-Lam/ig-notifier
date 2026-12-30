(() => {
  if (window.__igDmNotifierLoaded) return;
  window.__igDmNotifierLoaded = true;

  let initialized = false;
  let lastUnreadCount = 0;
  let lastTitleCount = 0;
  let seenThreadSnapshots = new Map();
  let lastNotifyTime = 0;
  const MIN_NOTIFY_COOLDOWN_MS = 1500;

  let checkTimer = null;

  function scheduleCheck(delay = 400) {
    if (checkTimer) clearTimeout(checkTimer);
    checkTimer = setTimeout(runCheck, delay);
  }

  function parseTitleCount() {
    const match = document.title.match(/^\((\d+)\)\s*/);
    return match ? parseInt(match[1], 10) : 0;
  }

  function parseDirectBadgeCount() {
    const directLinks = document.querySelectorAll('a[href*="/direct/inbox"], a[href*="/direct/"]');
    let maxCount = 0;

    for (const link of directLinks) {
      // Check aria-label like "Direct messaging - 2 new notifications link"
      const aria = link.getAttribute("aria-label") || "";
      const ariaMatch = aria.match(/(\d+)\s+new/i);
      if (ariaMatch) {
        maxCount = Math.max(maxCount, parseInt(ariaMatch[1], 10));
      }

      // Check numeric badge inside the link
      const spans = link.querySelectorAll("span, div");
      for (const el of spans) {
        if (el.children.length === 0) {
          const text = (el.textContent || "").trim();
          if (/^\d{1,3}$/.test(text)) {
            const val = parseInt(text, 10);
            if (val > 0 && val < 999) {
              maxCount = Math.max(maxCount, val);
            }
          }
        }
      }
    }

    return maxCount;
  }

  function getUnreadThreads() {
    const results = [];
    if (!location.pathname.startsWith("/direct/")) {
      return results;
    }

    // Instagram DM thread rows are buttons/links/listitems inside the inbox panel
    const rows = document.querySelectorAll('[role="listitem"], [role="button"]');
    for (const row of rows) {
      // Heuristic: look for an unread dot indicator or bold text paired with a timestamp
      const hasUnreadLabel = row.querySelector('[aria-label*="Unread"], [aria-label*="unread"]');
      const fullText = (row.innerText || "").trim();
      if (!fullText || fullText.length > 300) continue;

      const lines = fullText
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);

      if (lines.length < 2) continue;

      const sender = lines[0];
      const preview = lines[1];

      // Check if row has a bold unread style or explicit unread label
      const hasBoldText = Array.from(row.querySelectorAll("span")).some((span) => {
        const weight = window.getComputedStyle(span).fontWeight;
        return parseInt(weight, 10) >= 600 && span.textContent?.trim() === preview;
      });

      if (hasUnreadLabel || hasBoldText) {
        results.push({
          key: `${sender}::${preview}`,
          sender,
          preview
        });
      }
    }

    return results;
  }

  function playChime() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const now = ctx.currentTime;

      const osc1 = ctx.createOscillator();
      const gain1 = ctx.createGain();
      osc1.type = "sine";
      osc1.frequency.setValueAtTime(587.33, now); // D5
      osc1.frequency.setValueAtTime(880, now + 0.08); // A5

      gain1.gain.setValueAtTime(0.0001, now);
      gain1.gain.exponentialRampToValueAtTime(0.12, now + 0.02);
      gain1.gain.exponentialRampToValueAtTime(0.0001, now + 0.35);

      osc1.connect(gain1);
      gain1.connect(ctx.destination);
      osc1.start(now);
      osc1.stop(now + 0.36);
    } catch {
      // Autoplay policies may block audio before user gesture.
    }
  }

  function sendNotification(payload) {
    const now = Date.now();
    if (now - lastNotifyTime < MIN_NOTIFY_COOLDOWN_MS) return;
    lastNotifyTime = now;

    try {
      chrome.runtime.sendMessage(
        {
          type: "NEW_DM",
          ...payload,
          isVisible: document.visibilityState === "visible"
        },
        (res) => {
          if (chrome.runtime.lastError) return;
          if (res?.playSound) {
            playChime();
          }
        }
      );
    } catch {
      // Extension context may be invalidated after reload.
    }
  }

  function updateBadgeCount(count) {
    try {
      chrome.runtime.sendMessage({ type: "UNREAD_COUNT", count }, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // Ignore if context invalidated.
    }
  }

  function runCheck() {
    const badgeCount = parseDirectBadgeCount();
    const titleCount = parseTitleCount();
    const unreadCount = Math.max(badgeCount, titleCount);
    const unreadThreads = getUnreadThreads();

    if (!initialized) {
      lastUnreadCount = unreadCount;
      lastTitleCount = titleCount;
      seenThreadSnapshots = new Map(unreadThreads.map((t) => [t.key, true]));
      initialized = true;
      updateBadgeCount(unreadCount);
      return;
    }

    if (unreadCount !== lastUnreadCount) {
      updateBadgeCount(unreadCount);
    }

    // 1. Check for newly unread threads with sender/preview when on /direct/*
    let sentThreadNotif = false;
    for (const thread of unreadThreads) {
      if (!seenThreadSnapshots.has(thread.key)) {
        seenThreadSnapshots.set(thread.key, true);
        sendNotification({
          sender: thread.sender,
          text: thread.preview,
          count: Math.max(unreadCount, unreadThreads.length)
        });
        sentThreadNotif = true;
        break; // Avoid spamming multiple banners in a single tick
      }
    }

    // Clean up read threads from snapshot map
    const currentKeys = new Set(unreadThreads.map((t) => t.key));
    for (const key of seenThreadSnapshots.keys()) {
      if (!currentKeys.has(key)) {
        seenThreadSnapshots.delete(key);
      }
    }

    // 2. Fallback: unread badge or title count increased while not on thread detail
    if (!sentThreadNotif) {
      const badgeIncreased = badgeCount > lastUnreadCount;
      const titleIncreased = titleCount > lastTitleCount;
      if (badgeIncreased || titleIncreased) {
        const diff = Math.max(badgeCount - lastUnreadCount, titleCount - lastTitleCount);
        sendNotification({
          sender: "Instagram",
          text:
            diff > 1
              ? `You have ${diff} new messages.`
              : "You received a new message.",
          count: unreadCount
        });
      }
    }

    lastUnreadCount = unreadCount;
    lastTitleCount = titleCount;
  }

  // Observe DOM mutations on body and title changes
  const observer = new MutationObserver(() => scheduleCheck(350));
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    characterData: true
  });

  // Periodic fallback check every 5 seconds
  setInterval(runCheck, 5000);

  // Run initial baseline snapshot shortly after load
  scheduleCheck(1200);
})();
