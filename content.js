(() => {
  if (window.__igDmNotifierLoaded) return;
  window.__igDmNotifierLoaded = true;

  const WARMUP_MS = 4500;
  const ROUTE_WARMUP_MS = 3500;
  const CONFIRM_DELAY_MS = 1200;
  const MIN_NOTIFY_COOLDOWN_MS = 2500;
  const DROP_SETTLE_MS = 12000;

  let loadedAt = Date.now();
  let lastPath = location.pathname;
  let routeChangedAt = Date.now();
  let inboxBaselined = location.pathname.startsWith("/direct/") ? false : false;
  let inboxEnteredAt = location.pathname.startsWith("/direct/") ? Date.now() : 0;

  let baselineBadgeCount = 0;
  let baselineTitleCount = 0;
  let pendingIncrease = null; // { count, since }
  let dropCandidate = null; // { badge, title, since }
  let seenUnreadKeys = new Set();
  let lastNotifyTime = 0;
  let checkTimer = null;

  function scheduleCheck(delay = 500) {
    if (checkTimer) clearTimeout(checkTimer);
    checkTimer = setTimeout(runCheck, delay);
  }

  function inWarmup(now) {
    if (now - loadedAt < WARMUP_MS) return true;
    if (now - routeChangedAt < ROUTE_WARMUP_MS) return true;
    return false;
  }

  function parseTitleCount() {
    const match = document.title.match(/^\((\d+)\)\s*/);
    return match ? parseInt(match[1], 10) : 0;
  }

  function parseDirectBadgeCount() {
    // Only trust explicit Direct messaging links / aria-labels (less flicker/false positives).
    const directLinks = document.querySelectorAll('a[href^="/direct/inbox"], a[href="/direct/"]');
    let maxCount = 0;

    for (const link of directLinks) {
      const aria = link.getAttribute("aria-label") || "";
      const ariaMatch = aria.match(/(\d+)\s+(?:new|unread)/i);
      if (ariaMatch) {
        maxCount = Math.max(maxCount, parseInt(ariaMatch[1], 10));
        continue;
      }

      // Check only small, standalone numeric badge leaves (typical Instagram red pill).
      const leaves = link.querySelectorAll("span");
      for (const el of leaves) {
        if (el.children.length !== 0) continue;
        const text = (el.textContent || "").trim();
        if (!/^\d{1,2}$/.test(text)) continue;
        const val = parseInt(text, 10);
        if (val <= 0 || val > 99) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.width <= 36 && rect.height > 0 && rect.height <= 30) {
          maxCount = Math.max(maxCount, val);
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

    // Strict check: only real unread indicators inside direct thread rows/links.
    const candidates = document.querySelectorAll(
      '[role="listitem"], a[href^="/direct/t/"]'
    );

    for (const row of candidates) {
      const hasUnreadIndicator = Boolean(
        row.querySelector('[aria-label*="Unread" i]') ||
          /unread/i.test(row.getAttribute("aria-label") || "")
      );
      if (!hasUnreadIndicator) continue;

      const raw = (row.innerText || "").trim();
      if (!raw || raw.length > 300) continue;

      const lines = raw
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !/^unread$/i.test(l));

      if (lines.length < 2) continue;

      const sender = lines[0].slice(0, 80);
      const preview = lines[1].slice(0, 140);

      // Skip UI chrome text or empty placeholders.
      if (/^(requests|general|primary|messages|search|new message)$/i.test(sender)) {
        continue;
      }

      results.push({
        key: `${sender}::${preview}`,
        sender,
        preview
      });
    }

    return results;
  }

  function playChime() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const now = ctx.currentTime;

      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(587.33, now);
      osc.frequency.setValueAtTime(880, now + 0.08);

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.12, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.35);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.36);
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

  function handleRouteChange(now) {
    if (location.pathname === lastPath) return;
    lastPath = location.pathname;
    routeChangedAt = now;
    pendingIncrease = null;

    if (location.pathname.startsWith("/direct/")) {
      inboxEnteredAt = now;
      inboxBaselined = false;
    }
  }

  function runCheck() {
    const now = Date.now();
    handleRouteChange(now);

    const badgeCount = parseDirectBadgeCount();
    const titleCount = parseTitleCount();
    const unreadCount = Math.max(badgeCount, titleCount);
    const unreadThreads = getUnreadThreads();

    updateBadgeCount(unreadCount);

    // 1. Warm-up / baseline phase: silently absorb existing unreads & never notify.
    if (inWarmup(now)) {
      baselineBadgeCount = Math.max(baselineBadgeCount, badgeCount);
      baselineTitleCount = Math.max(baselineTitleCount, titleCount);
      for (const t of unreadThreads) seenUnreadKeys.add(t.key);
      if (location.pathname.startsWith("/direct/") && now - inboxEnteredAt >= ROUTE_WARMUP_MS) {
        inboxBaselined = true;
      }
      pendingIncrease = null;
      dropCandidate = null;
      return;
    }

    // 2. First time landing in /direct/*: silently snapshot existing unread threads.
    if (location.pathname.startsWith("/direct/") && !inboxBaselined) {
      for (const t of unreadThreads) seenUnreadKeys.add(t.key);
      if (inboxEnteredAt === 0) inboxEnteredAt = now;
      if (now - inboxEnteredAt >= ROUTE_WARMUP_MS) {
        inboxBaselined = true;
      }
      baselineBadgeCount = Math.max(baselineBadgeCount, badgeCount);
      baselineTitleCount = Math.max(baselineTitleCount, titleCount);
      pendingIncrease = null;
      return;
    }

    // 3. Lower baseline only after a sustained drop (prevents DOM unmount/remount flicker alerts).
    const currentBaseline = Math.max(baselineBadgeCount, baselineTitleCount);
    if (badgeCount < baselineBadgeCount || titleCount < baselineTitleCount) {
      if (
        !dropCandidate ||
        dropCandidate.badge !== badgeCount ||
        dropCandidate.title !== titleCount
      ) {
        dropCandidate = { badge: badgeCount, title: titleCount, since: now };
      } else if (now - dropCandidate.since >= DROP_SETTLE_MS) {
        baselineBadgeCount = badgeCount;
        baselineTitleCount = titleCount;
        dropCandidate = null;
      }
    } else {
      dropCandidate = null;
    }

    // 4. Detect genuinely NEW unread thread rows (with explicit Unread indicator).
    let notifiedFromThread = false;
    if (location.pathname.startsWith("/direct/") && inboxBaselined) {
      for (const t of unreadThreads) {
        if (!seenUnreadKeys.has(t.key)) {
          seenUnreadKeys.add(t.key);
          // Only notify if the unread count did not stay strictly below baseline or it's a brand-new thread preview.
          sendNotification({
            sender: t.sender,
            text: t.preview,
            count: Math.max(unreadCount, 1)
          });
          baselineBadgeCount = Math.max(baselineBadgeCount, badgeCount);
          baselineTitleCount = Math.max(baselineTitleCount, titleCount);
          pendingIncrease = null;
          notifiedFromThread = true;
          break;
        }
      }
    }

    if (notifiedFromThread) return;

    // 5. Fallback: confirm a real unread count increase that persists >= CONFIRM_DELAY_MS.
    const increased = badgeCount > baselineBadgeCount || titleCount > baselineTitleCount;
    if (increased && unreadCount > currentBaseline) {
      if (!pendingIncrease || pendingIncrease.count !== unreadCount) {
        pendingIncrease = { count: unreadCount, since: now };
        scheduleCheck(CONFIRM_DELAY_MS + 100);
        return;
      }
      if (now - pendingIncrease.since >= CONFIRM_DELAY_MS) {
        const diff = unreadCount - currentBaseline;
        baselineBadgeCount = Math.max(baselineBadgeCount, badgeCount);
        baselineTitleCount = Math.max(baselineTitleCount, titleCount);
        pendingIncrease = null;

        sendNotification({
          sender: "Instagram",
          text: diff > 1 ? `You have ${diff} new messages.` : "You received a new message.",
          count: unreadCount
        });
      }
    } else {
      pendingIncrease = null;
    }
  }

  const observer = new MutationObserver(() => scheduleCheck(500));
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    characterData: true
  });

  // Periodic fallback check
  setInterval(runCheck, 5000);

  // Initial silent baseline
  scheduleCheck(1000);
})();
