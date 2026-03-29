const TAB_CACHE = new Map();
// windowId =&gt; [{ id, title, url, favIconUrl, lastAccessed }]
const WINDOW_MRU = new Map();
const INJECTED_TABS = new Set();
const INJECTING_TABS = new Set();
const OVERLAY_READY_WAITERS = new Map();
const OVERLAY_READY_TIMEOUT_MS = 750;
const SHORTCUT_STORAGE_KEY = "shortcutOverride";
const SWITCHER_COMMAND = "invoke-switcher";
const PREFERENCES_STORAGE_KEY = "preferences";
const SHORTCUT_ALIAS_MAP = new Map([
  ["cmd", "Command"],
  ["command", "Command"],
  ["meta", "Command"],
  ["⌘", "Command"],
  ["ctrl", "Ctrl"],
  ["control", "Ctrl"],
  ["⌃", "Ctrl"],
  ["alt", "Alt"],
  ["option", "Alt"],
  ["⌥", "Alt"],
  ["shift", "Shift"],
  ["⇧", "Shift"],
  ["space", "Space"],
  ["spacebar", "Space"],
]);
const SHORTCUT_MODIFIERS = new Set(["Command", "Ctrl", "Alt", "Shift"]);
const DEFAULT_PREFERENCES = Object.freeze({
  layout: "horizontal",
  thumbnails: true,
  textSize: "medium",
  thumbnailSize: "medium",
  maxTabs: null,
});
const THUMBNAIL_CACHE = new Map();
const THUMBNAIL_CACHE_STORAGE_KEY = "thumbnailCache";
const THUMBNAIL_STALE_MS = 86400000;
const THUMBNAIL_CACHE_MAX_ENTRIES = 80;
const THUMBNAIL_CAPTURE_MIN_INTERVAL_MS = 8000;
const THUMBNAIL_CAPTURE_DELAY_MS = 120;
const THUMBNAIL_CAPTURE_QUALITY = 30;
const THUMBNAIL_OUTPUT_QUALITY = 0.35;
const THUMBNAIL_MAX_WIDTH = 200;
const THUMBNAIL_MAX_HEIGHT = 140;
const THUMBNAIL_PERSIST_DEBOUNCE_MS = 800;
const TEXT_SIZE_OPTIONS = new Set(["small", "medium", "large"]);
const THUMBNAIL_SIZE_OPTIONS = new Set(["small", "medium", "large"]);

let activeOverlay = null; // { tabId, windowId }
let cachedPreferences = { ...DEFAULT_PREFERENCES };
let cachedShortcutModifiers = null;
let thumbnailCacheLoadPromise = null;
let thumbnailPersistTimer = null;

/**
 * Initializes caches on install or restart.
 */
async function warmCache() {
  const tabs = await chrome.tabs.query({});
  const windows = new Map();

  for (const tab of tabs) {
    upsertTab(tab, { preserveLastAccessed: true, skipMRU: true });
    const bucket = windows.get(tab.windowId) || [];
    bucket.push(tab);
    windows.set(tab.windowId, bucket);
  }

  for (const [windowId, list] of windows) {
    list.sort((a, b) => {
      const aAccessed = a.lastAccessed ?? 0;
      const bAccessed = b.lastAccessed ?? 0;
      return bAccessed - aAccessed;
    });

    const activeId = list.find((item) => item.active)?.id ?? null;
    if (activeId != null) {
      touchMRU(windowId, activeId, { forceFront: true });
    }
    for (const tab of list) {
      if (tab.id === activeId) {
        continue;
      }
      touchMRU(windowId, tab.id);
    }
  }
}

chrome.runtime.onInstalled.addListener(() => {
  Promise.all([
    warmCache(),
    initializeShortcutOverride(),
    initializePreferences(),
    initializeThumbnailCache(),
  ]).catch(console.error);
});

chrome.runtime.onStartup.addListener(() => {
  Promise.all([
    warmCache(),
    initializeShortcutOverride(),
    initializePreferences(),
    initializeThumbnailCache(),
  ]).catch(console.error);
});

/**
 * Handles keyboard command invocation.
 */
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== SWITCHER_COMMAND) {
    return;
  }
  const [activeTab] = await chrome.tabs.query({
    active: true,
    lastFocusedWindow: true,
  });

  if (!activeTab || activeTab.status === "unloaded") {
    return;
  }

  // Fast path: if overlay is already active for this tab, send a lightweight
  // cycle message without re-fetching caches, modifiers, or zoom.
  if (activeOverlay?.tabId === activeTab.id) {
    try {
      await chrome.tabs.sendMessage(activeTab.id, {
        type: "SWITCHER_CYCLE",
        payload: { cycle: true },
      });
      return;
    } catch {
      activeOverlay = null;
      // Fall through to full dispatch
    }
  }

  try {
    await ensureInjection(activeTab.id);
    await dispatchSwitcher(activeTab);
  } catch (error) {
    console.warn("Failed to initialize switcher overlay", error);
  }
});

/**
 * Message channel from content scripts.
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const { type } = message;
  if (!type) {
    return;
  }

  switch (type) {
    case "SWITCHER_READY":
      if (sender.tab?.id != null) {
        INJECTED_TABS.add(sender.tab.id);
        resolveOverlayReady(sender.tab.id);
      }
      sendResponse({ ok: true });
      break;

    case "SWITCHER_REQUEST_DATA":
      if (sender.tab?.id != null) {
        const { id, windowId } = sender.tab;
        Promise.all([
          ensureWindowCache(windowId),
          ensureThumbnailCacheLoaded(),
          chrome.tabs.getZoom(id).catch(() => 1),
        ])
          .then(([_, __, zoom]) => {
            sendResponse({
              tabs: serializeMRU(windowId, id, {
                includeThumbnails: cachedPreferences.thumbnails,
                maxTabs: cachedPreferences.maxTabs,
              }),
              activeTabId: id,
              preferences: cachedPreferences,
              zoom,
            });
          })
          .catch((error) => {
            console.warn("Failed to hydrate window cache", error);
            sendResponse({
              tabs: serializeMRU(windowId, id, {
                includeThumbnails: cachedPreferences.thumbnails,
                maxTabs: cachedPreferences.maxTabs,
              }),
              activeTabId: id,
              preferences: cachedPreferences,
              zoom: 1,
            });
          });
        return true;
      }
      break;

    case "SWITCHER_ACTIVATE_TAB":
      if (typeof message.tabId === "number") {
        activateTab(message.tabId).catch(console.error);
      }
      break;

    case "SWITCHER_HIDE":
      if (activeOverlay && sender.tab?.id === activeOverlay.tabId) {
        activeOverlay = null;
      }
      break;

    case "SHORTCUT_GET": {
      handleShortcutGet()
        .then((payload) => sendResponse({ ok: true, ...payload }))
        .catch((error) => sendResponse({ ok: false, error: error.message }));
      return true;
    }

    case "SHORTCUT_SET": {
      handleShortcutSet(message.shortcut)
        .then((payload) => sendResponse({ ok: true, ...payload }))
        .catch((error) => sendResponse({ ok: false, error: error.message }));
      return true;
    }

    case "SETTINGS_GET": {
      handleSettingsGet()
        .then((payload) => sendResponse({ ok: true, ...payload }))
        .catch((error) => sendResponse({ ok: false, error: error.message }));
      return true;
    }

    case "SETTINGS_SET": {
      handleSettingsSet(message.preferences)
        .then((payload) => sendResponse({ ok: true, ...payload }))
        .catch((error) => sendResponse({ ok: false, error: error.message }));
      return true;
    }

    default:
      break;
  }
  return true;
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "sync") {
    return;
  }
  if (Object.prototype.hasOwnProperty.call(changes, SHORTCUT_STORAGE_KEY)) {
    const next = changes[SHORTCUT_STORAGE_KEY].newValue;
    cachedShortcutModifiers = null;
    const promise =
      typeof next === "string" && next.trim().length > 0
        ? updateCommandShortcut(next.trim())
        : resetCommandShortcut();
    promise.catch((error) => {
      console.warn("Failed to apply shortcut change", error);
    });
  }

  if (Object.prototype.hasOwnProperty.call(changes, PREFERENCES_STORAGE_KEY)) {
    const next = sanitizePreferences(changes[PREFERENCES_STORAGE_KEY].newValue);
    cachedPreferences = next;
    if (activeOverlay) {
      broadcastOverlayUpdate(activeOverlay.windowId, activeOverlay.tabId);
    }
  }
});

/**
 * Tab lifecycle listeners keep caches hot.
 */
chrome.tabs.onActivated.addListener(async (activeInfo) => {
  const { tabId, windowId } = activeInfo;
  touchMRU(windowId, tabId, { forceFront: true });

  const tab = await safeGetTab(tabId);
  if (tab) {
    upsertTab(tab, { skipMRU: true });
  }

  maybeCaptureActiveThumbnail(windowId, tabId).catch((error) => {
    console.debug("Thumbnail capture skipped", error?.message || error);
  });

  if (activeOverlay) {
    broadcastOverlayUpdate(activeOverlay.windowId, activeOverlay.tabId);
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "loading") {
    INJECTED_TABS.delete(tabId);
    rejectOverlayReady(tabId, new Error("Tab navigated"));
  }

  if (!tab) {
    return;
  }

  const previous = TAB_CACHE.get(tabId);
  if (
    typeof changeInfo.url === "string" &&
    changeInfo.url &&
    previous?.url &&
    previous.url !== changeInfo.url
  ) {
    deleteTabThumbnail(tabId);
  }

  const diff = upsertTab(tab, { skipMRU: true });
  if (diff.titleChanged && activeOverlay) {
    broadcastOverlayUpdate(tab.windowId, activeOverlay.tabId);
  }

  if (tab.active && changeInfo.status === "complete") {
    maybeCaptureActiveThumbnail(tab.windowId, tabId).catch((error) => {
      console.debug("Thumbnail capture skipped", error?.message || error);
    });
  }
});

chrome.tabs.onCreated.addListener((tab) => {
  upsertTab(tab, { forceFront: true });
  if (activeOverlay?.windowId === tab.windowId) {
    broadcastOverlayUpdate(tab.windowId, activeOverlay.tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
  TAB_CACHE.delete(tabId);
  INJECTED_TABS.delete(tabId);
  rejectOverlayReady(tabId, new Error("Tab removed"));
  deleteTabThumbnail(tabId);
  const list = WINDOW_MRU.get(removeInfo.windowId);
  if (list) {
    const nextList = list.filter((id) => id !== tabId);
    if (nextList.length === 0) {
      WINDOW_MRU.delete(removeInfo.windowId);
    } else {
      WINDOW_MRU.set(removeInfo.windowId, nextList);
    }
  }
  if (activeOverlay?.tabId === tabId) {
    activeOverlay = null;
  } else if (activeOverlay?.windowId === removeInfo.windowId) {
    broadcastOverlayUpdate(removeInfo.windowId, activeOverlay.tabId);
  }
});

chrome.windows.onRemoved.addListener((windowId) => {
  WINDOW_MRU.delete(windowId);
});

/**
 * Ensures content script &amp; styles are injected exactly once per tab.
 */
async function ensureInjection(tabId) {
  if (INJECTED_TABS.has(tabId)) {
    return;
  }

  if (INJECTING_TABS.has(tabId)) {
    return waitForOverlayReady(tabId);
  }

  INJECTING_TABS.add(tabId);
  const readyPromise = waitForOverlayReady(tabId);

  try {
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ["content/switcher.css"],
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content/switcher.js"],
    });

    await readyPromise;
  } finally {
    INJECTING_TABS.delete(tabId);
  }
}

/**
 * Returns the modifier keys used by the active switcher command shortcut.
 * e.g. ["Meta"] for "Command+P" or ["Control"] for "Ctrl+P"
 */
async function getShortcutModifiers() {
  if (cachedShortcutModifiers) return cachedShortcutModifiers;
  try {
    const commands = await chrome.commands.getAll();
    const entry = commands.find((c) => c.name === SWITCHER_COMMAND);
    const shortcut = entry?.shortcut || "";
    if (!shortcut) return [];
    const parts = shortcut.split("+").map((s) => s.trim());
    const modifiers = [];
    for (const part of parts) {
      const normalized = SHORTCUT_ALIAS_MAP.get(part.toLowerCase()) || part;
      if (SHORTCUT_MODIFIERS.has(normalized)) {
        // Map Chrome's canonical names to DOM KeyboardEvent.key values
        if (normalized === "Command") modifiers.push("Meta");
        else if (normalized === "Ctrl") modifiers.push("Control");
        else modifiers.push(normalized);
      }
    }
    cachedShortcutModifiers = modifiers;
    return modifiers;
  } catch {
    return [];
  }
}

/**
 * Sends the latest MRU data to the active overlay.
 */
async function dispatchSwitcher(tab) {
  await ensureWindowCache(tab.windowId);
  await ensureThumbnailCacheLoaded();
  const [zoom, modifiers] = await Promise.all([
    chrome.tabs.getZoom(tab.id).catch(() => 1),
    getShortcutModifiers(),
  ]);
  const payload = {
    tabs: serializeMRU(tab.windowId, tab.id, {
      includeThumbnails: cachedPreferences.thumbnails,
      maxTabs: cachedPreferences.maxTabs,
    }),
    activeTabId: tab.id,
    preferences: cachedPreferences,
    zoom,
    modifiers,
  };
  if (activeOverlay?.tabId === tab.id) {
    try {
      await chrome.tabs.sendMessage(tab.id, {
        type: "SWITCHER_CYCLE",
        payload,
      });
      return;
    } catch (error) {
      activeOverlay = null;
    }
  }

  activeOverlay = { tabId: tab.id, windowId: tab.windowId };
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "SWITCHER_SHOW", payload });
  } catch (error) {
    activeOverlay = null;
    INJECTED_TABS.delete(tab.id);
    rejectOverlayReady(tab.id, error);
    throw error;
  }
}

/**
 * Sends updated tab list to overlay when necessary.
 */
function broadcastOverlayUpdate(windowId, recipientTabId) {
  if (!activeOverlay || activeOverlay.tabId !== recipientTabId) {
    return;
  }
  ensureWindowCache(windowId)
    .then(() => ensureThumbnailCacheLoaded())
    .catch((error) => {
      console.debug("Window cache sync skipped", error?.message || error);
    })
    .finally(async () => {
      const zoom = await chrome.tabs.getZoom(recipientTabId).catch(() => 1);
      chrome.tabs
        .sendMessage(recipientTabId, {
          type: "SWITCHER_UPDATE",
          payload: {
            tabs: serializeMRU(windowId, recipientTabId, {
              includeThumbnails: cachedPreferences.thumbnails,
              maxTabs: cachedPreferences.maxTabs,
            }),
            activeTabId: recipientTabId,
            preferences: cachedPreferences,
            zoom,
          },
        })
        .catch(() => {
          // Most likely tab navigation; reset overlay state.
          activeOverlay = null;
        });
    });
}

/**
 * Activates selected tab and updates MRU ordering.
 */
async function activateTab(tabId) {
  const tab = await safeGetTab(tabId);
  if (!tab) {
    return;
  }
  await Promise.all([
    chrome.tabs.update(tabId, { active: true }),
    chrome.windows.update(tab.windowId, { focused: true }),
  ]);
  touchMRU(tab.windowId, tabId, { forceFront: true });
  activeOverlay = null;
}

/**
 * Adds or updates tab metadata in cache.
 */
function upsertTab(tab, options = {}) {
  const {
    preserveLastAccessed = false,
    skipMRU = false,
    forceFront = false,
  } = options;
  const previous = TAB_CACHE.get(tab.id);
  const nextMeta = {
    id: tab.id,
    windowId: tab.windowId,
    title: tab.title || "Untitled",
    url: tab.url || "",
    favIconUrl: tab.favIconUrl || "",
    lastAccessed:
      preserveLastAccessed && previous
        ? previous.lastAccessed
        : (tab.lastAccessed ?? Date.now()),
    pinned: Boolean(tab.pinned),
  };
  TAB_CACHE.set(tab.id, nextMeta);

  const diff = {
    titleChanged: previous?.title !== nextMeta.title,
  };

  if (!skipMRU) {
    touchMRU(tab.windowId, tab.id, { forceFront });
  }

  return diff;
}

async function initializeShortcutOverride() {
  try {
    const stored = await getStoredShortcut();
    if (stored) {
      await updateCommandShortcut(stored);
    } else {
      await resetCommandShortcut();
    }
  } catch (error) {
    console.warn("Failed to initialize shortcut override", error);
  }
}

async function handleShortcutGet() {
  const [commands, stored] = await Promise.all([
    chrome.commands.getAll(),
    chrome.storage.sync.get(SHORTCUT_STORAGE_KEY),
  ]);
  const entry = commands.find((command) => command.name === SWITCHER_COMMAND);
  return {
    stored: stored[SHORTCUT_STORAGE_KEY] || null,
    effective: entry?.shortcut || null,
  };
}

async function handleShortcutSet(rawShortcut) {
  const value = typeof rawShortcut === "string" ? rawShortcut.trim() : "";
  if (!value) {
    await chrome.storage.sync.remove(SHORTCUT_STORAGE_KEY);
    await resetCommandShortcut();
    return handleShortcutGet();
  }

  const normalized = normalizeShortcut(value);
  if (!normalized) {
    throw new Error(
      "Shortcut must include at least one modifier and one non-modifier key.",
    );
  }

  await chrome.storage.sync.set({ [SHORTCUT_STORAGE_KEY]: normalized });
  await updateCommandShortcut(normalized);
  return handleShortcutGet();
}

async function getStoredShortcut() {
  const record = await chrome.storage.sync.get(SHORTCUT_STORAGE_KEY);
  return record[SHORTCUT_STORAGE_KEY] || null;
}

async function updateCommandShortcut(shortcut) {
  if (!shortcut) {
    return resetCommandShortcut();
  }
  try {
    await chrome.commands.update({
      name: SWITCHER_COMMAND,
      shortcut,
    });
  } catch (error) {
    throw new Error(error?.message || "Failed to update command shortcut.");
  }
}

async function resetCommandShortcut() {
  if (typeof chrome.commands.reset !== "function") {
    return;
  }
  try {
    await chrome.commands.reset(SWITCHER_COMMAND);
  } catch (error) {
    console.warn("Failed to reset shortcut", error);
  }
}

function normalizeShortcut(rawShortcut) {
  if (typeof rawShortcut !== "string") {
    return "";
  }

  const segments = rawShortcut
    .split("+")
    .map((segment) => segment.trim())
    .filter(Boolean)
    .map((segment) => {
      const alias = SHORTCUT_ALIAS_MAP.get(segment.toLowerCase());
      if (alias) {
        return alias;
      }
      if (segment.length === 1) {
        return segment.toUpperCase();
      }
      return segment.charAt(0).toUpperCase() + segment.slice(1).toLowerCase();
    });

  if (!segments.length) {
    return "";
  }

  const hasModifier = segments.some((segment) =>
    SHORTCUT_MODIFIERS.has(segment),
  );
  const hasNonModifier = segments.some(
    (segment) => !SHORTCUT_MODIFIERS.has(segment),
  );

  if (!hasModifier || !hasNonModifier) {
    return "";
  }

  return segments.join("+");
}

/**
 * Maintains MRU ordering for a window.
 */
function touchMRU(windowId, tabId, options = {}) {
  const list = WINDOW_MRU.get(windowId) || [];
  const filtered = list.filter((id) => id !== tabId);
  if (options.forceFront) {
    filtered.unshift(tabId);
  } else {
    filtered.push(tabId);
  }
  WINDOW_MRU.set(windowId, filtered);
}

/**
 * Serializes MRU data for the UI layer.
 */
function serializeMRU(windowId, activeTabId, options = {}) {
  const { includeThumbnails = false, includeActive = true, maxTabs = null } = options;
  const windowList = WINDOW_MRU.get(windowId) || [];
  const orderedIds = [];
  const seen = new Set();
  const normalizedMaxTabs =
    Number.isInteger(maxTabs) && maxTabs > 0 ? maxTabs : null;

  if (includeActive && typeof activeTabId === "number") {
    orderedIds.push(activeTabId);
    seen.add(activeTabId);
  }

  for (const id of windowList) {
    if (seen.has(id)) {
      continue;
    }
    orderedIds.push(id);
    seen.add(id);
  }

  for (const [tabId, meta] of TAB_CACHE) {
    if (meta.windowId !== windowId || seen.has(tabId)) {
      continue;
    }
    orderedIds.push(tabId);
    seen.add(tabId);
  }

  const result = [];
  for (const id of orderedIds) {
    const meta = TAB_CACHE.get(id);
    if (!meta) {
      continue;
    }
    const thumbnail = includeThumbnails ? getTabThumbnail(id, meta.url) : null;
    result.push({
      id: meta.id,
      title: meta.title,
      url: meta.url,
      favIconUrl: meta.favIconUrl,
      pinned: meta.pinned,
      thumbnail,
      active: meta.id === activeTabId,
    });
    if (normalizedMaxTabs && result.length >= normalizedMaxTabs) {
      break;
    }
  }
  return result;
}

/**
 * Safe wrapper for chrome.tabs.get to avoid hard crashes.
 */
async function safeGetTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

function waitForOverlayReady(tabId) {
  if (INJECTED_TABS.has(tabId)) {
    return Promise.resolve();
  }

  const existing = OVERLAY_READY_WAITERS.get(tabId);
  if (existing) {
    return existing.promise;
  }

  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });

  const timeout = setTimeout(() => {
    OVERLAY_READY_WAITERS.delete(tabId);
    reject(new Error("Timed out waiting for overlay bootstrap"));
  }, OVERLAY_READY_TIMEOUT_MS);

  OVERLAY_READY_WAITERS.set(tabId, { promise, resolve, reject, timeout });
  return promise;
}

function resolveOverlayReady(tabId) {
  const waiter = OVERLAY_READY_WAITERS.get(tabId);
  if (!waiter) {
    return;
  }
  clearTimeout(waiter.timeout);
  waiter.resolve();
  OVERLAY_READY_WAITERS.delete(tabId);
}

function rejectOverlayReady(tabId, reason) {
  const waiter = OVERLAY_READY_WAITERS.get(tabId);
  if (!waiter) {
    return;
  }
  clearTimeout(waiter.timeout);
  waiter.reject(reason);
  OVERLAY_READY_WAITERS.delete(tabId);
}

async function initializePreferences() {
  try {
    const stored = await chrome.storage.sync.get(PREFERENCES_STORAGE_KEY);
    const next = sanitizePreferences(stored[PREFERENCES_STORAGE_KEY]);
    cachedPreferences = next;
  } catch (error) {
    console.warn("Failed to initialize preferences", error);
    cachedPreferences = { ...DEFAULT_PREFERENCES };
  }
}

async function initializeThumbnailCache() {
  await ensureThumbnailCacheLoaded();
}

async function handleSettingsGet() {
  return { preferences: cachedPreferences };
}

async function handleSettingsSet(rawPreferences) {
  const next = sanitizePreferences(rawPreferences);
  cachedPreferences = next;
  await chrome.storage.sync.set({ [PREFERENCES_STORAGE_KEY]: next });

  if (next.thumbnails) {
    primeActiveWindowThumbnail().catch((error) => {
      console.debug("Thumbnail prime skipped", error?.message || error);
    });
  }

  if (activeOverlay) {
    broadcastOverlayUpdate(activeOverlay.windowId, activeOverlay.tabId);
  }

  return { preferences: cachedPreferences };
}

function sanitizePreferences(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const layout =
    source.layout === "vertical" ? "vertical" : DEFAULT_PREFERENCES.layout;
  const thumbnails =
    typeof source.thumbnails === "boolean"
      ? source.thumbnails
      : DEFAULT_PREFERENCES.thumbnails;
  const textSize = TEXT_SIZE_OPTIONS.has(source.textSize)
    ? source.textSize
    : DEFAULT_PREFERENCES.textSize;
  const thumbnailSize = THUMBNAIL_SIZE_OPTIONS.has(source.thumbnailSize)
    ? source.thumbnailSize
    : DEFAULT_PREFERENCES.thumbnailSize;
  const parsedMaxTabs = Number.parseInt(source.maxTabs, 10);
  const maxTabs =
    Number.isInteger(parsedMaxTabs) && parsedMaxTabs > 0 ? parsedMaxTabs : null;
  return { layout, thumbnails, textSize, thumbnailSize, maxTabs };
}

function getTabThumbnail(tabId, currentUrl = "") {
  const entry = THUMBNAIL_CACHE.get(tabId);
  if (!entry) {
    return null;
  }

  const now = Date.now();
  if (now - entry.capturedAt > THUMBNAIL_STALE_MS) {
    deleteTabThumbnail(tabId);
    return null;
  }

  if (currentUrl && entry.url && entry.url !== currentUrl) {
    deleteTabThumbnail(tabId);
    return null;
  }

  if (now - (entry.lastUsedAt || 0) > THUMBNAIL_PERSIST_DEBOUNCE_MS) {
    entry.lastUsedAt = now;
    scheduleThumbnailCachePersist();
  }

  return entry.dataUrl;
}

async function maybeCaptureActiveThumbnail(windowId, tabId) {
  if (!cachedPreferences.thumbnails) {
    return;
  }
  await ensureThumbnailCacheLoaded();
  const tab = await safeGetTab(tabId);
  if (!tab || !tab.active) {
    return;
  }

  const existing = THUMBNAIL_CACHE.get(tabId);
  if (
    existing &&
    Date.now() - existing.capturedAt < THUMBNAIL_CAPTURE_MIN_INTERVAL_MS
  ) {
    return;
  }

  await delay(THUMBNAIL_CAPTURE_DELAY_MS);

  const dataUrl = await captureVisibleThumbnail(windowId);
  if (!dataUrl) {
    return;
  }
  setTabThumbnail(tabId, tab.url || "", dataUrl);
}

async function captureVisibleThumbnail(windowId) {
  try {
    const raw = await chrome.tabs.captureVisibleTab(windowId, {
      format: "jpeg",
      quality: THUMBNAIL_CAPTURE_QUALITY,
    });
    if (!raw) {
      return null;
    }
    const scaled = await downscaleDataUrl(
      raw,
      THUMBNAIL_MAX_WIDTH,
      THUMBNAIL_MAX_HEIGHT,
    );
    return scaled || raw;
  } catch (error) {
    // Avoid disabling thumbnails globally for per-page capture failures (e.g. restricted chrome:// URLs)
    console.debug("Failed to capture thumbnail:", error?.message || error);
    return null;
  }
}

async function downscaleDataUrl(dataUrl, maxWidth, maxHeight) {
  if (
    typeof OffscreenCanvas === "undefined" ||
    typeof createImageBitmap === "undefined"
  ) {
    return null;
  }
  try {
    const response = await fetch(dataUrl);
    const blob = await response.blob();
    const bitmap = await createImageBitmap(blob);
    const ratio = Math.min(
      maxWidth / bitmap.width,
      maxHeight / bitmap.height,
      1,
    );
    const targetWidth = Math.max(1, Math.round(bitmap.width * ratio));
    const targetHeight = Math.max(1, Math.round(bitmap.height * ratio));
    const canvas = new OffscreenCanvas(targetWidth, targetHeight);
    const context = canvas.getContext("2d", { alpha: false });
    context.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
    bitmap.close();
    const outputBlob = await canvas.convertToBlob({
      type: "image/jpeg",
      quality: THUMBNAIL_OUTPUT_QUALITY,
    });
    return await blobToDataUrl(outputBlob);
  } catch (error) {
    console.debug("Downscale failed", error?.message || error);
    return null;
  }
}

async function blobToDataUrl(blob) {
  const arrayBuffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);
  let binary = "";
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(
      null,
      bytes.subarray(i, i + chunkSize),
    );
  }
  return `data:${blob.type};base64,${btoa(binary)}`;
}

async function primeActiveWindowThumbnail() {
  if (!cachedPreferences.thumbnails) {
    return;
  }
  const [activeTab] = await chrome.tabs.query({
    active: true,
    lastFocusedWindow: true,
  });
  if (!activeTab) {
    return;
  }
  await maybeCaptureActiveThumbnail(activeTab.windowId, activeTab.id);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureWindowCache(windowId) {
  if (typeof windowId !== "number") {
    return;
  }
  try {
    const tabs = await chrome.tabs.query({ windowId });
    if (!tabs.length) {
      return;
    }

    const sorted = [...tabs].sort((a, b) => {
      const aTime = a.lastAccessed ?? 0;
      const bTime = b.lastAccessed ?? 0;
      return bTime - aTime;
    });

    for (const tab of sorted) {
      upsertTab(tab, { preserveLastAccessed: true, skipMRU: true });
    }

    const activeId = sorted.find((tab) => tab.active)?.id ?? null;
    const ordered = [];
    if (activeId != null) {
      ordered.push(activeId);
    }
    for (const tab of sorted) {
      if (tab.id === activeId) {
        continue;
      }
      ordered.push(tab.id);
    }

    WINDOW_MRU.set(windowId, ordered);
  } catch (error) {
    console.debug("Failed to ensure window cache", error?.message || error);
    throw error;
  }
}

async function ensureThumbnailCacheLoaded() {
  if (thumbnailCacheLoadPromise) {
    return thumbnailCacheLoadPromise;
  }

  const storageArea = chrome.storage?.session;
  if (!storageArea) {
    thumbnailCacheLoadPromise = Promise.resolve();
    return thumbnailCacheLoadPromise;
  }

  thumbnailCacheLoadPromise = storageArea
    .get(THUMBNAIL_CACHE_STORAGE_KEY)
    .then((stored) => {
      restoreThumbnailCache(stored[THUMBNAIL_CACHE_STORAGE_KEY]);
    })
    .catch((error) => {
      console.warn("Failed to restore thumbnail cache", error);
    });

  return thumbnailCacheLoadPromise;
}

function restoreThumbnailCache(rawEntries) {
  THUMBNAIL_CACHE.clear();
  if (!Array.isArray(rawEntries)) {
    return;
  }

  const now = Date.now();
  for (const entry of rawEntries) {
    if (
      !entry ||
      typeof entry.tabId !== "number" ||
      typeof entry.dataUrl !== "string" ||
      !entry.dataUrl ||
      typeof entry.capturedAt !== "number"
    ) {
      continue;
    }

    if (now - entry.capturedAt > THUMBNAIL_STALE_MS) {
      continue;
    }

    THUMBNAIL_CACHE.set(entry.tabId, {
      dataUrl: entry.dataUrl,
      capturedAt: entry.capturedAt,
      lastUsedAt:
        typeof entry.lastUsedAt === "number"
          ? entry.lastUsedAt
          : entry.capturedAt,
      url: typeof entry.url === "string" ? entry.url : "",
    });
  }

  pruneThumbnailCache();
}

function setTabThumbnail(tabId, url, dataUrl) {
  const now = Date.now();
  THUMBNAIL_CACHE.set(tabId, {
    dataUrl,
    capturedAt: now,
    lastUsedAt: now,
    url,
  });
  pruneThumbnailCache();
  scheduleThumbnailCachePersist();
}

function deleteTabThumbnail(tabId) {
  if (!THUMBNAIL_CACHE.delete(tabId)) {
    return;
  }
  scheduleThumbnailCachePersist();
}

function pruneThumbnailCache() {
  if (THUMBNAIL_CACHE.size <= THUMBNAIL_CACHE_MAX_ENTRIES) {
    return;
  }

  const entries = [...THUMBNAIL_CACHE.entries()].sort(([, left], [, right]) => {
    const leftScore = left.lastUsedAt || left.capturedAt || 0;
    const rightScore = right.lastUsedAt || right.capturedAt || 0;
    return rightScore - leftScore;
  });

  THUMBNAIL_CACHE.clear();
  for (const [tabId, entry] of entries.slice(0, THUMBNAIL_CACHE_MAX_ENTRIES)) {
    THUMBNAIL_CACHE.set(tabId, entry);
  }
}

function scheduleThumbnailCachePersist() {
  if (!chrome.storage?.session) {
    return;
  }

  clearTimeout(thumbnailPersistTimer);
  thumbnailPersistTimer = setTimeout(() => {
    persistThumbnailCache().catch((error) => {
      console.warn("Failed to persist thumbnail cache", error);
    });
  }, THUMBNAIL_PERSIST_DEBOUNCE_MS);
}

async function persistThumbnailCache() {
  clearTimeout(thumbnailPersistTimer);
  thumbnailPersistTimer = null;

  if (!chrome.storage?.session) {
    return;
  }

  const entries = [...THUMBNAIL_CACHE.entries()]
    .sort(([, left], [, right]) => {
      const leftScore = left.lastUsedAt || left.capturedAt || 0;
      const rightScore = right.lastUsedAt || right.capturedAt || 0;
      return rightScore - leftScore;
    })
    .slice(0, THUMBNAIL_CACHE_MAX_ENTRIES)
    .map(([tabId, entry]) => ({
      tabId,
      dataUrl: entry.dataUrl,
      capturedAt: entry.capturedAt,
      lastUsedAt: entry.lastUsedAt || entry.capturedAt,
      url: entry.url || "",
    }));

  await chrome.storage.session.set({
    [THUMBNAIL_CACHE_STORAGE_KEY]: entries,
  });
}
