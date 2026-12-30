(() => {
  if (window.__igDmNotifierLoaded) return;
  window.__igDmNotifierLoaded = true;

  const INITIAL_WARMUP_MS = 4000;
  const BASELINE_SETTLE_MS = 1200;
  const ROUTE_WARMUP_MS = 1800;
  const CONFIRM_DELAY_MS = 600;
  const DROP_SETTLE_MS = 1500;
  const MIN_NOTIFY_COOLDOWN_MS = 2000;
  const CHECK_THROTTLE_MS = 250;
  const MAX_FRESH_AGE_MINUTES = 2;
  const MAX_TOP_ROWS_FOR_NOTIFY = 5;
  const SEEN_STORAGE_KEY = "__igDmNotifierSeenKeys";
  const MAX_SEEN_KEYS = 200;

  let loadedAt = Date.now();
  let lastPath = location.pathname;
  let routeChangedAt = 0;

  let baselineInitialized = false;
  let firstDirectLinkSeenAt = 0;
  let baselineBadgeCount = 0;
  let baselineTitleCount = 0;

  let inboxBaselined = false;
  let inboxEnteredAt = location.pathname.startsWith("/direct/") ? Date.now() : 0;

  let pendingIncrease = null; // { count, since }
  let dropCandidate = null; // { count, since }
  let seenUnreadKeys = loadSeenKeys();
  let lastNotifyTime = 0;

  let throttleTimer = null;
  let lastCheckAt = 0;
  let confirmTimer = null;
  let dropTimer = null;

  function loadSeenKeys() {
    try {
      const raw = sessionStorage.getItem(SEEN_STORAGE_KEY);
      if (!raw) return new Set();
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return new Set(parsed.slice(-MAX_SEEN_KEYS));
      }
    } catch {
      // Ignore storage errors.
    }
    return new Set();
  }

  function saveSeenKeys() {
    try {
      const arr = Array.from(seenUnreadKeys).slice(-MAX_SEEN_KEYS);
      sessionStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(arr));
    } catch {
      // Ignore storage errors.
    }
  }

  function addSeenKey(key) {
    if (seenUnreadKeys.has(key)) return;
    seenUnreadKeys.add(key);
    if (seenUnreadKeys.size > MAX_SEEN_KEYS) {
      const trimmed = Array.from(seenUnreadKeys).slice(-MAX_SEEN_KEYS);
      seenUnreadKeys = new Set(trimmed);
    }
    saveSeenKeys();
  }

  function clearSeenKeys() {
    if (seenUnreadKeys.size === 0) return;
    seenUnreadKeys.clear();
    saveSeenKeys();
  }

  function scheduleThrottledCheck() {
    const now = Date.now();
    const elapsed = now - lastCheckAt;
    if (elapsed >= CHECK_THROTTLE_MS) {
      if (throttleTimer) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      runCheck();
      return;
    }
    if (!throttleTimer) {
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        runCheck();
      }, CHECK_THROTTLE_MS - elapsed);
    }
  }

  function scheduleConfirmCheck(delay) {
    if (confirmTimer) clearTimeout(confirmTimer);
    confirmTimer = setTimeout(() => {
      confirmTimer = null;
      runCheck();
    }, delay);
  }

  function scheduleDropCheck(delay) {
    if (dropTimer) clearTimeout(dropTimer);
    dropTimer = setTimeout(() => {
      dropTimer = null;
      runCheck();
    }, delay);
  }

  function inWarmup(now) {
    if (now - loadedAt < INITIAL_WARMUP_MS) return true;
    if (routeChangedAt > 0 && now - routeChangedAt < ROUTE_WARMUP_MS) return true;
    return false;
  }

  function parseTitleCount() {
    const match = document.title.match(/^\((\d+)\)\s*/);
    return match ? parseInt(match[1], 10) : 0;
  }

  function parseDirectBadgeState() {
    const directLinks = document.querySelectorAll(
      'a[href^="/direct/inbox"], a[href="/direct/"]'
    );

    let foundVisibleLink = false;
    let maxCount = 0;

    for (const link of directLinks) {
      const linkRect = link.getBoundingClientRect();
      const isVisible = linkRect.width > 0 && linkRect.height > 0;
      if (!isVisible) continue;
      foundVisibleLink = true;

      // Check aria-label on the link itself and its labeled descendants.
      const ariaNodes = [link, ...link.querySelectorAll("[aria-label]")];
      let matchedAria = false;
      for (const node of ariaNodes) {
        const aria = node.getAttribute("aria-label") || "";
        const ariaMatch =
          aria.match(/(\d+)\s+(?:new|unread)/i) ||
          aria.match(/(?:direct|messages?|messenger)[^0-9]*\((\d+)\)/i);
        if (ariaMatch) {
          maxCount = Math.max(maxCount, parseInt(ariaMatch[1], 10));
          matchedAria = true;
        }
      }
      if (matchedAria) continue;

      // Check small standalone numeric badge leaves (Instagram red pill).
      const leaves = link.querySelectorAll("span, div");
      for (const el of leaves) {
        if (el.children.length !== 0) continue;
        const text = (el.textContent || "").trim();
        const numMatch = text.match(/^(\d{1,2})\+?$/);
        if (!numMatch) continue;
        const val = parseInt(numMatch[1], 10);
        if (val <= 0 || val > 99) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.width <= 44 && rect.height > 0 && rect.height <= 36) {
          maxCount = Math.max(maxCount, val);
        }
      }
    }

    return {
      found: foundVisibleLink,
      count: foundVisibleLink ? maxCount : null
    };
  }

  function parseRelativeAgeMinutes(token) {
    if (!token) return null;
    const t = token.trim().toLowerCase();
    if (t === "now" || t === "just now") return 0;

    const m = t.match(
      /^(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks|mo|mos|month|months|y|yr|yrs|year|years)$/i
    );
    if (!m) return null;

    const val = parseInt(m[1], 10);
    const unit = m[2].toLowerCase();
    if (unit.startsWith("s")) return 0;
    if (unit === "m" || unit.startsWith("min")) return val;
    if (unit.startsWith("h")) return val * 60;
    if (unit.startsWith("d")) return val * 1440;
    if (unit.startsWith("w")) return val * 10080;
    if (unit.startsWith("mo")) return val * 43200;
    if (unit.startsWith("y")) return val * 525600;
    return null;
  }

  function extractAgeAndCleanText(text) {
    const trimmed = text.trim();
    const standaloneAge = parseRelativeAgeMinutes(trimmed);
    if (standaloneAge !== null) {
      return { clean: "", ageMinutes: standaloneAge };
    }

    const suffixRegex =
      /(?:\s*[·•]\s*|\s+)(just\s+now|now|\d+\s*(?:s|sec|secs|m|min|mins|h|hr|hrs|d|w|wk|mo|y|yr))$/i;
    const match = trimmed.match(suffixRegex);
    if (match) {
      const ageMinutes = parseRelativeAgeMinutes(match[1]);
      const clean = trimmed.slice(0, match.index).replace(/[·•\s]+$/, "").trim();
      return { clean, ageMinutes };
    }

    return { clean: trimmed, ageMinutes: null };
  }

  function hasBlueUnreadDot(row) {
    const candidates = row.querySelectorAll("span, div, svg");
    for (const el of candidates) {
      const isSvg = el.tagName.toLowerCase() === "svg";
      if (!isSvg && (el.children.length !== 0 || (el.textContent || "").trim() !== "")) {
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width < 5 || rect.width > 14 || rect.height < 5 || rect.height > 14) continue;
      if (Math.abs(rect.width - rect.height) > 2) continue;

      const style = window.getComputedStyle(el);
      const colorStr = isSvg
        ? style.fill && style.fill !== "none"
          ? style.fill
          : style.color || ""
        : style.backgroundColor || "";
      const rgb = colorStr.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (!rgb) continue;
      const r = parseInt(rgb[1], 10);
      const g = parseInt(rgb[2], 10);
      const b = parseInt(rgb[3], 10);
      // Instagram unread dot is bright blue/indigo (e.g. rgb(0, 149, 246), rgb(74, 93, 249)).
      if (b >= 190 && b - r >= 70 && g <= 185) {
        if (isSvg) return true;
        const radius = parseFloat(style.borderRadius) || 0;
        if (radius >= 3 || style.borderRadius.includes("%")) {
          return true;
        }
      }
    }
    return false;
  }

  function rowHasUnreadIndicator(row) {
    if (
      row.querySelector('[aria-label*="Unread" i]') ||
      /unread/i.test(row.getAttribute("aria-label") || "")
    ) {
      return true;
    }

    const leaves = row.querySelectorAll("span, div");
    for (const el of leaves) {
      if (el.children.length === 0 && /^unread$/i.test((el.textContent || "").trim())) {
        return true;
      }
    }

    return hasBlueUnreadDot(row);
  }

  function findRowAvatarImg(row) {
    const imgs = row.querySelectorAll("img[src]");
    for (const img of imgs) {
      const rect = img.getBoundingClientRect();
      if (
        rect.width >= 32 &&
        rect.width <= 76 &&
        rect.height >= 32 &&
        rect.height <= 76 &&
        Math.abs(rect.width - rect.height) <= 6
      ) {
        return img;
      }
    }
    return null;
  }

  function extractAvatarDataUrl(img) {
    if (!img || !img.complete || img.naturalWidth === 0) return null;
    try {
      const size = 128;
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0, size, size);
      return canvas.toDataURL("image/png");
    } catch {
      // Canvas may be tainted if CDN image lacks CORS headers; background.js will use avatarUrl.
      return null;
    }
  }

  function collectThreadRows() {
    const rawCandidates = Array.from(
      document.querySelectorAll(
        '[role="listitem"], [role="row"], [role="button"], a[href^="/direct/t/"]'
      )
    );

    const wideLayout = window.innerWidth > 900;
    const valid = [];

    for (const el of rawCandidates) {
      if (el.closest("header, nav")) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 140 || rect.height < 44 || rect.height > 130) continue;
      // On desktop split view, thread list is in the left inbox pane (not the right chat pane).
      if (wideLayout && rect.left > 480) continue;

      const avatarImg = findRowAvatarImg(el);
      if (!avatarImg) continue;

      valid.push({ el, rect, avatarImg });
    }

    // Deduplicate nested candidates: keep the innermost row element that still has the avatar & text.
    const deduped = valid.filter(
      ({ el }) => !valid.some((other) => other.el !== el && el.contains(other.el))
    );

    // Sort visually top-to-bottom (virtualized lists use translateY).
    return deduped.sort((a, b) => a.rect.top - b.rect.top);
  }

  function getInboxThreads() {
    const results = [];
    if (!location.pathname.startsWith("/direct/")) {
      return results;
    }

    const rows = collectThreadRows();
    for (let i = 0; i < rows.length; i++) {
      const { el: row, avatarImg } = rows[i];

      const raw = (row.innerText || "").trim();
      if (!raw || raw.length > 350) continue;

      const rawLines = raw
        .split("\n")
        .map((l) => l.trim())
        .filter(
          (l) =>
            l &&
            !/^[·•\-]+$/.test(l) &&
            !/^(unread|verified|muted)$/i.test(l) &&
            !/^active\b/i.test(l)
        );

      if (rawLines.length < 2) continue;

      const sender = rawLines[0].slice(0, 80);
      if (
        /^(requests|general|primary|messages|search|new message|notes|channels|hidden requests|message requests)$/i.test(
          sender
        )
      ) {
        continue;
      }

      let preview = "";
      let ageMinutes = null;

      for (let j = 1; j < rawLines.length; j++) {
        const { clean, ageMinutes: parsedAge } = extractAgeAndCleanText(rawLines[j]);
        if (parsedAge !== null && ageMinutes === null) {
          ageMinutes = parsedAge;
        }
        if (clean && !preview) {
          preview = clean.slice(0, 140);
        }
      }

      if (!preview) continue;
      // Ignore outgoing messages sent by the user themselves.
      if (/^(?:you:|you sent\b|you reacted\b|you replied\b|seen\b)/i.test(preview)) {
        continue;
      }

      const isUnread = rowHasUnreadIndicator(row);
      const avatarUrl = avatarImg?.currentSrc || avatarImg?.src || "";
      const normalizedKey = `${sender.toLowerCase()}::${preview.toLowerCase()}`;

      results.push({
        key: normalizedKey,
        sender,
        preview,
        avatarImg,
        avatarUrl,
        ageMinutes,
        rowIndex: i,
        isUnread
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

  function notifyForThread(thread) {
    const avatarDataUrl = extractAvatarDataUrl(thread.avatarImg);
    sendNotification({
      sender: thread.sender,
      text: thread.preview,
      avatarDataUrl,
      avatarUrl: thread.avatarUrl || ""
    });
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
    const wasDirect = lastPath.startsWith("/direct/");
    const isDirect = location.pathname.startsWith("/direct/");
    lastPath = location.pathname;
    pendingIncrease = null;

    // Only apply route warmup when crossing into or out of /direct/, not when
    // switching between two chats inside /direct/t/*.
    if (wasDirect !== isDirect) {
      routeChangedAt = now;
      if (isDirect) {
        inboxEnteredAt = now;
        inboxBaselined = false;
      }
    }
  }

  function runCheck() {
    const now = Date.now();
    lastCheckAt = now;
    handleRouteChange(now);

    const isDirectPage = location.pathname.startsWith("/direct/");
    const badgeState = parseDirectBadgeState();
    const titleCount = parseTitleCount();
    const inboxThreads = getInboxThreads();
    const unreadThreads = inboxThreads.filter((t) => t.isUnread);

    // Authoritative DM count: prefer the Direct sidebar badge whenever the Direct link is mounted.
    // Only fall back to document.title when on /direct/* and the sidebar link isn't visible.
    const effectiveCount = badgeState.found
      ? badgeState.count
      : isDirectPage
        ? titleCount
        : null;

    if (effectiveCount !== null) {
      updateBadgeCount(effectiveCount);
    }

    // 1. Initial warm-up / waiting for first Direct link render: silently absorb existing unreads.
    if (badgeState.found && firstDirectLinkSeenAt === 0) {
      firstDirectLinkSeenAt = now;
    }

    const stillSettlingBaseline =
      !baselineInitialized &&
      (inWarmup(now) ||
        (badgeState.found && now - firstDirectLinkSeenAt < BASELINE_SETTLE_MS) ||
        (!badgeState.found && !isDirectPage));

    if (inWarmup(now) || stillSettlingBaseline) {
      if (badgeState.found) {
        baselineBadgeCount = Math.max(baselineBadgeCount, badgeState.count);
      }
      if (isDirectPage) {
        baselineTitleCount = Math.max(baselineTitleCount, titleCount);
        for (const t of unreadThreads) addSeenKey(t.key);
        if (inboxEnteredAt === 0) inboxEnteredAt = now;
        if (now - inboxEnteredAt >= ROUTE_WARMUP_MS) {
          inboxBaselined = true;
        }
      }
      pendingIncrease = null;
      dropCandidate = null;
      return;
    }

    if (!baselineInitialized) {
      baselineInitialized = true;
      if (badgeState.found) {
        baselineBadgeCount = Math.max(baselineBadgeCount, badgeState.count);
      }
      if (isDirectPage) {
        baselineTitleCount = Math.max(baselineTitleCount, titleCount);
        for (const t of unreadThreads) addSeenKey(t.key);
      }
    }

    // 2. First time landing in /direct/*: silently snapshot existing unread threads.
    if (isDirectPage && !inboxBaselined) {
      for (const t of unreadThreads) addSeenKey(t.key);
      if (inboxEnteredAt === 0) inboxEnteredAt = now;
      if (now - inboxEnteredAt >= ROUTE_WARMUP_MS) {
        inboxBaselined = true;
      } else {
        pendingIncrease = null;
        return;
      }
    }

    // 3. Lower baseline quickly (1.5s) ONLY when the Direct badge is actually mounted
    //    (prevents Stories/modals unmounting the sidebar from resetting baseline to 0).
    const activeBaseline = badgeState.found ? baselineBadgeCount : baselineTitleCount;
    if (effectiveCount !== null && effectiveCount < activeBaseline) {
      if (!dropCandidate || dropCandidate.count !== effectiveCount) {
        dropCandidate = { count: effectiveCount, since: now };
        scheduleDropCheck(DROP_SETTLE_MS + 50);
      } else if (now - dropCandidate.since >= DROP_SETTLE_MS) {
        if (badgeState.found) {
          baselineBadgeCount = effectiveCount;
        } else {
          baselineTitleCount = effectiveCount;
        }
        if (effectiveCount === 0) {
          // All messages read; allow future identical short messages (e.g. "hi") to notify again.
          clearSeenKeys();
        }
        dropCandidate = null;
      }
    } else {
      dropCandidate = null;
    }

    // 4. Detect genuinely NEW unread thread rows on /direct/* (fresh & near top of inbox).
    let notifiedFromThread = false;
    if (isDirectPage && inboxBaselined) {
      for (const t of unreadThreads) {
        if (seenUnreadKeys.has(t.key)) continue;

        // Always record the key so it won't re-trigger later.
        addSeenKey(t.key);

        // Never notify for old unread threads (e.g. revealed by scrolling or slow load).
        const isOldByTime = t.ageMinutes !== null && t.ageMinutes > MAX_FRESH_AGE_MINUTES;
        const isTooFarDown = t.rowIndex >= MAX_TOP_ROWS_FOR_NOTIFY;
        if (isOldByTime || isTooFarDown) {
          continue;
        }

        if (!notifiedFromThread) {
          notifyForThread(t);
          if (badgeState.found) {
            baselineBadgeCount = Math.max(baselineBadgeCount, badgeState.count);
          }
          baselineTitleCount = Math.max(baselineTitleCount, titleCount);
          pendingIncrease = null;
          notifiedFromThread = true;
        }
      }
    }

    if (notifiedFromThread) return;

    // 5. Count-based detection: confirm a real DM unread increase that persists >= CONFIRM_DELAY_MS.
    const currentBaseline = badgeState.found ? baselineBadgeCount : baselineTitleCount;
    if (effectiveCount !== null && effectiveCount > currentBaseline) {
      if (!pendingIncrease || pendingIncrease.count !== effectiveCount) {
        pendingIncrease = { count: effectiveCount, since: now };
        scheduleConfirmCheck(CONFIRM_DELAY_MS + 50);
        return;
      }
      if (now - pendingIncrease.since >= CONFIRM_DELAY_MS) {
        if (badgeState.found) {
          baselineBadgeCount = effectiveCount;
        } else {
          baselineTitleCount = effectiveCount;
        }
        pendingIncrease = null;

        // Try to grab sender, preview, and avatar from the freshest inbox thread.
        const freshThread = isDirectPage
          ? unreadThreads.find(
              (t) =>
                t.rowIndex < MAX_TOP_ROWS_FOR_NOTIFY &&
                (t.ageMinutes === null || t.ageMinutes <= MAX_FRESH_AGE_MINUTES)
            ) ||
            inboxThreads.find(
              (t) =>
                t.rowIndex < 3 &&
                t.ageMinutes !== null &&
                t.ageMinutes <= MAX_FRESH_AGE_MINUTES
            )
          : null;

        if (freshThread) {
          addSeenKey(freshThread.key);
          notifyForThread(freshThread);
        } else {
          sendNotification({
            sender: "Instagram",
            text: "You received a new message."
          });
        }
      }
    } else {
      pendingIncrease = null;
    }
  }

  const observer = new MutationObserver(() => scheduleThrottledCheck());
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    characterData: true
  });

  // Periodic fallback check
  setInterval(runCheck, 4000);

  // Initial silent baseline
  setTimeout(runCheck, 800);
})();
