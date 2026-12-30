(() => {
  if (window.__igDmNotifierLoaded) return;
  window.__igDmNotifierLoaded = true;

  const INITIAL_WARMUP_MS = 4000;
  const BASELINE_SETTLE_MS = 1200;
  const ROUTE_WARMUP_MS = 1800;
  const CONFIRM_DELAY_MS = 800;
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
  let hasSeenInboxRows = false;

  let pendingIncrease = null; // { count, since }
  let dropCandidate = null; // { count, since }
  let seenUnreadKeys = loadSeenKeys();
  // senderLower -> { previewLower, isUnread, ageMinutes }
  const knownThreadSnapshots = new Map();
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

  function isOutgoingPreview(preview) {
    return /^(?:you:|you\s+(?:sent|replied|reacted|shared|liked|unsent|removed|called|missed|named|added|created|started)\b|seen\b)/i.test(
      preview.trim()
    );
  }

  function hasBlueUnreadDot(root) {
    const candidates = root.querySelectorAll("span, div, svg");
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
    const roots = [row];
    if (row.parentElement?.getAttribute("role") === "listitem") {
      roots.push(row.parentElement);
    }

    for (const root of roots) {
      if (
        root.querySelector('[aria-label*="Unread" i]') ||
        /unread/i.test(root.getAttribute("aria-label") || "")
      ) {
        return true;
      }

      const leaves = root.querySelectorAll("span, div");
      for (const el of leaves) {
        if (el.children.length === 0 && /^unread$/i.test((el.textContent || "").trim())) {
          return true;
        }
      }

      if (hasBlueUnreadDot(root)) {
        return true;
      }
    }

    return false;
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

      const sw = img.naturalWidth;
      const sh = img.naturalHeight;
      const side = Math.min(sw, sh);
      const sx = (sw - side) / 2;
      const sy = (sh - side) / 2;
      ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
      return canvas.toDataURL("image/png");
    } catch {
      return null;
    }
  }

  function loadAvatarDataUrl(img, avatarUrl) {
    const immediate = extractAvatarDataUrl(img);
    if (immediate) return Promise.resolve(immediate);
    if (!avatarUrl) return Promise.resolve(null);

    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      const timer = setTimeout(() => done(null), 900);

      const probe = new Image();
      probe.crossOrigin = "anonymous";
      probe.onload = () => {
        clearTimeout(timer);
        done(extractAvatarDataUrl(probe));
      };
      probe.onerror = () => {
        clearTimeout(timer);
        done(null);
      };
      probe.src = avatarUrl;
    });
  }

  function collectThreadRows() {
    const wideLayout = window.innerWidth > 900;
    const rowMap = new Map();

    const imgs = document.querySelectorAll("img[src]");
    for (const img of imgs) {
      if (img.closest("header, nav")) continue;
      const imgRect = img.getBoundingClientRect();
      if (
        imgRect.width < 32 ||
        imgRect.width > 76 ||
        imgRect.height < 32 ||
        imgRect.height > 76 ||
        Math.abs(imgRect.width - imgRect.height) > 8
      ) {
        continue;
      }
      if (wideLayout && imgRect.left > 480) continue;

      let cur = img.parentElement;
      let bestRow = null;
      for (let depth = 0; depth < 10 && cur && cur !== document.body; depth++) {
        if (cur.tagName === "HEADER" || cur.tagName === "NAV") break;
        const rect = cur.getBoundingClientRect();
        if (rect.height > 140) break;
        if (cur.scrollWidth > cur.clientWidth + 24) break;

        if (rect.width >= 150 && rect.height >= 44 && rect.height <= 135) {
          const text = (cur.innerText || "").trim();
          if (text.includes("\n") && text.length <= 350) {
            bestRow = { el: cur, rect, avatarImg: img };
            const role = cur.getAttribute("role");
            if (
              cur.tagName === "A" ||
              role === "listitem" ||
              role === "button" ||
              role === "row"
            ) {
              break;
            }
          }
        }
        cur = cur.parentElement;
      }

      if (bestRow && !rowMap.has(bestRow.el)) {
        rowMap.set(bestRow.el, bestRow);
      }
    }

    const candidates = Array.from(rowMap.values());
    const deduped = candidates.filter(
      ({ el }) => !candidates.some((other) => other.el !== el && el.contains(other.el))
    );

    return deduped.sort((a, b) => a.rect.top - b.rect.top);
  }

  function extractEmojiFallback(row) {
    const imgs = row.querySelectorAll("img[alt]");
    for (const img of imgs) {
      const rect = img.getBoundingClientRect();
      if (rect.width >= 12 && rect.width <= 26 && rect.height >= 12 && rect.height <= 26) {
        const alt = (img.getAttribute("alt") || "").trim();
        if (alt) return alt;
      }
    }
    return "";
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

      if (!preview) {
        preview = extractEmojiFallback(row) || "Sent a message";
      }

      const outgoing = isOutgoingPreview(preview);
      const isUnread = rowHasUnreadIndicator(row);
      const avatarUrl = avatarImg?.currentSrc || avatarImg?.src || "";
      const senderLower = sender.toLowerCase();
      const previewLower = preview.toLowerCase();
      const normalizedKey = `${senderLower}::${previewLower}`;

      results.push({
        key: normalizedKey,
        sender,
        senderLower,
        preview,
        previewLower,
        outgoing,
        avatarImg,
        avatarUrl,
        ageMinutes,
        rowIndex: i,
        isUnread
      });
    }

    return results;
  }

  function snapshotThreads(threads) {
    for (const t of threads) {
      knownThreadSnapshots.set(t.senderLower, {
        previewLower: t.previewLower,
        isUnread: t.isUnread,
        ageMinutes: t.ageMinutes
      });
      if (t.isUnread) {
        addSeenKey(t.key);
      }
    }
  }

  function findNewlyChangedIncomingThreads(threads) {
    const changed = [];

    for (const t of threads) {
      const prev = knownThreadSnapshots.get(t.senderLower);

      // Always update the snapshot with the latest observed state.
      knownThreadSnapshots.set(t.senderLower, {
        previewLower: t.previewLower,
        isUnread: t.isUnread,
        ageMinutes: t.ageMinutes
      });

      // Never notify for outgoing messages sent by the user themselves.
      if (t.outgoing) continue;

      // Never notify for old threads or threads far down the list (revealed by scrolling).
      const isOldByTime = t.ageMinutes !== null && t.ageMinutes > MAX_FRESH_AGE_MINUTES;
      const isTooFarDown = t.rowIndex >= MAX_TOP_ROWS_FOR_NOTIFY;
      if (isOldByTime || isTooFarDown) {
        if (t.isUnread) addSeenKey(t.key);
        continue;
      }

      if (!prev) {
        // Brand-new thread appearing near the top of the inbox (e.g. an older chat just got a new DM).
        // Require a fresh timestamp (now / 1m) or explicit unread indicator not previously seen.
        const isVeryFresh = t.ageMinutes !== null && t.ageMinutes <= 1;
        if (isVeryFresh || (t.isUnread && !seenUnreadKeys.has(t.key))) {
          changed.push(t);
        }
        continue;
      }

      const previewChanged = prev.previewLower !== t.previewLower;
      const becameUnread = !prev.isUnread && t.isUnread;
      const timestampReset =
        prev.ageMinutes !== null &&
        t.ageMinutes !== null &&
        t.ageMinutes < prev.ageMinutes;

      if (previewChanged || becameUnread || timestampReset) {
        changed.push(t);
      }
    }

    return changed;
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

  function isPwaWindow() {
    try {
      return (
        window.matchMedia("(display-mode: standalone)").matches ||
        window.matchMedia("(display-mode: minimal-ui)").matches ||
        window.matchMedia("(display-mode: window-controls-overlay)").matches
      );
    } catch {
      return false;
    }
  }

  function canUseWebNotification() {
    return (
      isPwaWindow() &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted"
    );
  }

  function showWebNotification(title, body, icon) {
    try {
      const opts = { body, silent: true };
      if (icon) opts.icon = icon;
      const n = new Notification(title, opts);
      n.onclick = () => {
        try {
          window.focus();
        } catch {
          // Ignore focus errors.
        }
        try {
          chrome.runtime.sendMessage({ type: "OPEN_INSTAGRAM" }, () => {
            void chrome.runtime.lastError;
          });
        } catch {
          // Ignore context errors.
        }
        n.close();
      };
      return true;
    } catch {
      return false;
    }
  }

  // In the installed Instagram Chrome App (PWA), request site notification permission once
  // on the first user click so macOS shows the Instagram app logo on notifications.
  if (
    isPwaWindow() &&
    typeof Notification !== "undefined" &&
    Notification.permission === "default"
  ) {
    const requestOnGesture = () => {
      try {
        Notification.requestPermission().catch(() => {});
      } catch {
        // Ignore permission request errors.
      }
    };
    window.addEventListener("pointerdown", requestOnGesture, { once: true, passive: true });
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "SHOW_TEST_WEB_NOTIFICATION") {
      if (!canUseWebNotification()) {
        sendResponse({
          ok: false,
          permission: typeof Notification !== "undefined" ? Notification.permission : "unsupported",
          isPwa: isPwaWindow()
        });
        return;
      }
      const shown = showWebNotification(
        "Instagram DM Notifier",
        "Notifications are working via the Instagram app!",
        null
      );
      sendResponse({ ok: shown, permission: Notification.permission, isPwa: true });
    }
  });

  function sendNotification(payload) {
    const now = Date.now();
    if (now - lastNotifyTime < MIN_NOTIFY_COOLDOWN_MS) return;
    lastNotifyTime = now;

    const pwaWebNotif = canUseWebNotification();

    try {
      chrome.runtime.sendMessage(
        {
          type: "NEW_DM",
          ...payload,
          isVisible: document.visibilityState === "visible",
          canUseWebNotification: pwaWebNotif
        },
        (res) => {
          if (chrome.runtime.lastError) return;
          if (res?.useWebNotification && res.notif) {
            const shown = showWebNotification(
              res.notif.title,
              res.notif.body,
              res.notif.icon || null
            );
            if (!shown) {
              // Fallback to Chrome extension notification if web Notification failed.
              chrome.runtime.sendMessage(
                {
                  type: "NEW_DM",
                  ...payload,
                  isVisible: document.visibilityState === "visible",
                  canUseWebNotification: false,
                  skipDedup: true
                },
                () => {
                  void chrome.runtime.lastError;
                }
              );
            }
          }
          if (res?.playSound) {
            playChime();
          }
        }
      );
    } catch {
      // Extension context may be invalidated after reload.
    }
  }

  async function notifyForThread(thread) {
    const avatarDataUrl = await loadAvatarDataUrl(thread.avatarImg, thread.avatarUrl);
    sendNotification({
      sender: thread.sender,
      text: thread.preview,
      avatarDataUrl,
      avatarUrl: thread.avatarUrl || "",
      isGeneric: false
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

    if (wasDirect !== isDirect) {
      routeChangedAt = now;
      if (isDirect) {
        inboxEnteredAt = now;
        inboxBaselined = false;
        hasSeenInboxRows = false;
        knownThreadSnapshots.clear();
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
        if (inboxThreads.length > 0) {
          hasSeenInboxRows = true;
          snapshotThreads(inboxThreads);
        }
        if (inboxEnteredAt === 0) inboxEnteredAt = now;
        if (now - inboxEnteredAt >= ROUTE_WARMUP_MS && hasSeenInboxRows) {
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
        if (inboxThreads.length > 0) {
          hasSeenInboxRows = true;
          snapshotThreads(inboxThreads);
        }
      }
    }

    // 2. First time inbox rows appear on /direct/*: silently snapshot them before diffing.
    if (isDirectPage && (!inboxBaselined || !hasSeenInboxRows)) {
      if (inboxThreads.length > 0) {
        hasSeenInboxRows = true;
        snapshotThreads(inboxThreads);
      }
      if (inboxEnteredAt === 0) inboxEnteredAt = now;
      if (hasSeenInboxRows && now - inboxEnteredAt >= ROUTE_WARMUP_MS) {
        inboxBaselined = true;
      }
      pendingIncrease = null;
      return;
    }

    // 3. Lower baseline quickly (1.5s) ONLY when the Direct badge is actually mounted.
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
          clearSeenKeys();
        }
        dropCandidate = null;
      }
    } else {
      dropCandidate = null;
    }

    // 4. Diff inbox threads against known snapshots to find genuinely new incoming messages.
    if (isDirectPage && inboxBaselined && inboxThreads.length > 0) {
      const changedIncoming = findNewlyChangedIncomingThreads(inboxThreads);
      if (changedIncoming.length > 0) {
        const newest = changedIncoming[0];
        addSeenKey(newest.key);
        void notifyForThread(newest);
        if (badgeState.found) {
          baselineBadgeCount = Math.max(baselineBadgeCount, badgeState.count);
        }
        baselineTitleCount = Math.max(baselineTitleCount, titleCount);
        pendingIncrease = null;
        return;
      }
    }

    // 5. Fallback count-based detection (primarily for non-/direct/ pages where no inbox DOM exists).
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

        // Only attach a thread if it is genuinely unread and not previously seen — NEVER blindly
        // grab inboxThreads[0] (which could be an unrelated pinned or outgoing thread).
        const unseenUnread = isDirectPage
          ? inboxThreads.find(
              (t) =>
                !t.outgoing &&
                t.isUnread &&
                !seenUnreadKeys.has(t.key) &&
                t.rowIndex < MAX_TOP_ROWS_FOR_NOTIFY &&
                (t.ageMinutes === null || t.ageMinutes <= MAX_FRESH_AGE_MINUTES)
            )
          : null;

        if (unseenUnread) {
          addSeenKey(unseenUnread.key);
          void notifyForThread(unseenUnread);
        } else {
          sendNotification({
            sender: "Instagram",
            text: "You received a new message.",
            isGeneric: true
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

  setInterval(runCheck, 4000);
  setTimeout(runCheck, 800);
})();
