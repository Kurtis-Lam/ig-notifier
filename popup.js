const SETTING_KEYS = ["enabled", "showPreview", "sound", "notifyWhenFocused"];

const statusText = document.getElementById("statusText");
const testBtn = document.getElementById("testBtn");
const openBtn = document.getElementById("openBtn");
const toast = document.getElementById("toast");

let toastTimer = null;

function showToast(msg) {
  toast.textContent = msg;
  toast.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add("hidden"), 2500);
}

function playTestChime() {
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
    // Ignore audio errors.
  }
}

async function init() {
  const stored = await chrome.storage.sync.get({
    enabled: true,
    showPreview: true,
    sound: true,
    notifyWhenFocused: false
  });

  for (const key of SETTING_KEYS) {
    const el = document.getElementById(key);
    el.checked = Boolean(stored[key]);
    el.addEventListener("change", async () => {
      await chrome.storage.sync.set({ [key]: el.checked });
      showToast("Saved");
    });
  }

  chrome.runtime.sendMessage({ type: "GET_STATUS" }, (res) => {
    if (chrome.runtime.lastError) {
      statusText.textContent = "Reload extension in chrome://extensions";
      statusText.className = "status warn";
      return;
    }
    if (res?.permissionLevel === "denied") {
      statusText.textContent = "Notifications blocked in macOS / Chrome settings";
      statusText.className = "status warn";
    } else if (res?.open) {
      statusText.textContent = `Connected (${res.count} Instagram tab${res.count > 1 ? "s" : ""} open)`;
      statusText.className = "status ok";
    } else {
      statusText.textContent = "Open Instagram or the Chrome app to start";
      statusText.className = "status warn";
    }
  });
}

testBtn.addEventListener("click", () => {
  playTestChime();
  chrome.runtime.sendMessage({ type: "TEST_NOTIFICATION" }, (res) => {
    if (chrome.runtime.lastError) {
      showToast(`Error: ${chrome.runtime.lastError.message}`);
      return;
    }
    if (res?.ok) {
      if (res.viaPwa) {
        showToast("Sent via Instagram app!");
      } else if (res.pwaNeedsPermission) {
        showToast("Sent via Chrome. Allow notifications in the Instagram app for the IG logo.");
      } else {
        showToast("Sent! If no banner appears, check macOS Notification Center.");
      }
    } else {
      showToast(res?.error || "Failed: check Chrome notification permissions");
    }
  });
});

openBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "OPEN_INSTAGRAM" }, () => {
    window.close();
  });
});

init();
