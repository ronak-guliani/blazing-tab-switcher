const STATE = {
  visible: false,
  tabs: [],
  selectedIndex: 0,
  overlay: null,
  list: null,
  rows: [],
  ctrlHeld: false,
  modifierPressedAt: 0,
  lastRenderTs: 0,
  spaceHandledInKeydown: false,
  layout: "horizontal",
  thumbnailsEnabled: true,
  textSize: "medium",
  thumbnailSize: "medium",
  activeTabId: null,
  zoom: 1,
  requiredModifiers: [],
};

// Modifier release detected via events (keyup, mousemove, blur) - no timeout

const ROW_CACHE = new Map();

const OVERLAY_ID = "mru-switcher-overlay";
const ROW_CLASS = "mru-switcher-row";
const ROW_ACTIVE_CLASS = "mru-switcher-row--active";
const ROW_CURRENT_CLASS = "mru-switcher-row--current";
const OVERLAY_VISIBLE_CLASS = "mru-switcher--visible";
const OVERLAY_HORIZONTAL_CLASS = "mru-switcher--horizontal";
const OVERLAY_THUMBNAILS_CLASS = "mru-switcher--thumbnails";
const THUMBNAIL_CLASS = "mru-switcher-row__thumbnail";
const THUMBNAIL_PLACEHOLDER_CLASS = "mru-switcher-row__thumbnail--placeholder";
const CURRENT_BADGE_CLASS = "mru-switcher-row__badge";
const RENDER_THROTTLE_MS = 32;
const TEXT_SIZE_MAP = {
  small: "12px",
  medium: "13px",
  large: "15px",
};
const THUMBNAIL_SIZE_MAP = {
  small: { width: 44, height: 28, horizontalHeight: 96 },
  medium: { width: 56, height: 36, horizontalHeight: 120 },
  large: { width: 72, height: 46, horizontalHeight: 140 },
};

bootstrap();

function bootstrap() {
  ensureOverlay();
  window.addEventListener("keydown", handleKeyDown, true);
  window.addEventListener("keyup", handleKeyUp, true);
  window.addEventListener("blur", handleWindowBlur, true);
  window.addEventListener("mousemove", handleMouseMove, true);
  window.visualViewport?.addEventListener("resize", syncViewport);
  window.visualViewport?.addEventListener("scroll", syncViewport);

  // Note: We rely on keyup, mousemove, and blur events to detect modifier release
  // No periodic timeout check - the popover stays open as long as modifier is held

  STATE.list.addEventListener("click", (event) => {
    const row = event.target.closest(`.${ROW_CLASS}`);
    if (row && row.dataset.tabId) {
      const tabId = parseInt(row.dataset.tabId, 10);
      hideOverlay({ commit: true, tabId });
    }
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message?.type) {
      sendResponse?.({ ok: false });
      return true;
    }
    switch (message.type) {
      case "SWITCHER_SHOW":
        showSwitcher(message.payload);
        break;
      case "SWITCHER_CYCLE":
        showSwitcher({ ...(message.payload || {}), cycle: true });
        break;
      case "SWITCHER_UPDATE":
        scheduleRender(
          message.payload.tabs,
          message.payload.preferences,
          message.payload.activeTabId,
          message.payload.zoom,
        );
        break;
      default:
        break;
    }
    sendResponse?.({ ok: true });
    return true;
  });

  chrome.runtime.sendMessage({ type: "SWITCHER_READY" });
}

function ensureOverlay() {
  if (STATE.overlay) {
    return;
  }
  const container = document.createElement("div");
  container.id = OVERLAY_ID;
  container.className = "mru-switcher";
  container.setAttribute("role", "dialog");
  container.setAttribute("aria-modal", "true");
  container.setAttribute("aria-label", "Blazing Tab Switcher");
  container.style.display = "none";
  container.style.setProperty(
    "--mru-row-font-size",
    TEXT_SIZE_MAP[STATE.textSize],
  );
  const thumbDefaults = THUMBNAIL_SIZE_MAP[STATE.thumbnailSize];
  if (thumbDefaults) {
    container.style.setProperty(
      "--mru-thumb-width",
      `${thumbDefaults.width}px`,
    );
    container.style.setProperty(
      "--mru-thumb-height",
      `${thumbDefaults.height}px`,
    );
    container.style.setProperty(
      "--mru-thumb-horizontal-height",
      `${thumbDefaults.horizontalHeight}px`,
    );
  }
  container.classList.toggle(
    OVERLAY_HORIZONTAL_CLASS,
    STATE.layout === "horizontal",
  );
  container.classList.toggle(OVERLAY_THUMBNAILS_CLASS, STATE.thumbnailsEnabled);

  const list = document.createElement("div");
  list.className = "mru-switcher-list";
  container.appendChild(list);

  document.documentElement.appendChild(container);

  STATE.overlay = container;
  STATE.list = list;
}

function showSwitcher(payload) {
  const {
    tabs,
    activeTabId,
    cycle = false,
    direction = "next",
    preferences,
    zoom,
  } = payload || {};

  // Fast path: if cycling while already visible, just move the selection
  if (cycle && STATE.visible && STATE.tabs.length > 0) {
    const step = direction === "prev" ? -1 : 1;
    updateSelectedIndex(STATE.selectedIndex + step);
    STATE.modifierPressedAt = Date.now();
    return;
  }

  applyPreferences(preferences, zoom);

  if (!Array.isArray(tabs)) {
    chrome.runtime.sendMessage(
      { type: "SWITCHER_REQUEST_DATA" },
      (response) => {
        if (response?.tabs) {
          showSwitcher({
            tabs: response.tabs,
            activeTabId: response.activeTabId,
            cycle,
            direction,
            preferences: response.preferences,
            zoom: response.zoom,
          });
        }
      },
    );
    return;
  }

  if (!STATE.overlay) {
    ensureOverlay();
    applyPreferences(preferences);
  }

  STATE.tabs = tabs;
  STATE.activeTabId = typeof activeTabId === "number" ? activeTabId : null;
  if (STATE.tabs.length === 0) {
    hideOverlay({ commit: false });
    return;
  }

  if (Array.isArray(payload?.modifiers) && payload.modifiers.length) {
    STATE.requiredModifiers = payload.modifiers;
  }

  const wasVisible = STATE.visible;
  const previousIndex = STATE.selectedIndex;

  if (!wasVisible) {
    STATE.selectedIndex = getInitialSelectionIndex(STATE.tabs);
    STATE.ctrlHeld = true;
    STATE.modifierPressedAt = Date.now();
  } else {
    // Update the timestamp on every cycle to prevent timeout issues
    STATE.modifierPressedAt = Date.now();
  }

  renderList(STATE.tabs);

  if (!wasVisible) {
    STATE.overlay.style.display = "flex";
    STATE.visible = true;
    syncViewport();
    requestAnimationFrame(() => {
      STATE.overlay.classList.add(OVERLAY_VISIBLE_CLASS);
      focusActiveRow();
    });
  } else {
    STATE.visible = true;
    syncViewport();
  }

  if (cycle) {
    const step = direction === "prev" ? -1 : 1;
    updateSelectedIndex(previousIndex + step);
  }
}

function scheduleRender(tabs, preferences, activeTabId, zoom) {
  applyPreferences(preferences, zoom);
  if (!Array.isArray(tabs)) {
    return;
  }
  STATE.activeTabId =
    typeof activeTabId === "number" ? activeTabId : STATE.activeTabId;
  if (!STATE.visible) {
    STATE.tabs = tabs;
    STATE.selectedIndex = getInitialSelectionIndex(tabs);
    return;
  }

  const now = performance.now();
  if (now - STATE.lastRenderTs < RENDER_THROTTLE_MS) {
    requestAnimationFrame(() => {
      STATE.tabs = tabs;
      renderList(STATE.tabs);
    });
    return;
  }

  STATE.tabs = tabs;
  renderList(STATE.tabs);
}

function renderList(tabs) {
  if (!STATE.list) {
    return;
  }

  if (!Array.isArray(tabs)) {
    STATE.list.replaceChildren();
    STATE.rows = [];
    ROW_CACHE.clear();
    return;
  }

  STATE.lastRenderTs = performance.now();
  const fragment = document.createDocumentFragment();
  const usedIds = new Set();

  STATE.rows = tabs.map((tab, index) => {
    usedIds.add(tab.id);
    let row = ROW_CACHE.get(tab.id);
    if (!row) {
      row = createRow(tab, index);
      ROW_CACHE.set(tab.id, row);
    } else {
      updateRow(row, tab, index);
    }
    fragment.appendChild(row);
    return row;
  });

  // Clean up cache
  for (const id of ROW_CACHE.keys()) {
    if (!usedIds.has(id)) {
      ROW_CACHE.delete(id);
    }
  }

  STATE.list.replaceChildren(fragment);
  updateSelectedIndex(Math.min(STATE.selectedIndex, tabs.length - 1));
}

function updateRow(row, tab, index) {
  row.dataset.index = String(index);
  row.setAttribute("aria-label", tab.title || "Untitled Tab");

  const isCurrent = tab.active;
  row.classList.toggle(ROW_CURRENT_CLASS, isCurrent);
  if (isCurrent) {
    row.setAttribute("aria-current", "true");
  } else {
    row.removeAttribute("aria-current");
  }

  const thumbWrapper = row.querySelector(`.${THUMBNAIL_CLASS}`);
  if (STATE.thumbnailsEnabled) {
    if (thumbWrapper) {
      updateThumbnail(thumbWrapper, tab);
    } else {
      // Should ideally not happen if createRow is consistent
      row.prepend(createThumbnail(tab));
    }
  } else if (thumbWrapper) {
    thumbWrapper.remove();
  }

  const badge = row.querySelector(`.${CURRENT_BADGE_CLASS}`);
  if (isCurrent) {
    if (!badge) {
      const newBadge = document.createElement("span");
      newBadge.className = CURRENT_BADGE_CLASS;
      newBadge.textContent = "Current tab";
      newBadge.setAttribute("aria-hidden", "true");
      // Insert after thumbnail if exists
      const thumb = row.querySelector(`.${THUMBNAIL_CLASS}`);
      if (thumb) {
        thumb.after(newBadge);
      } else {
        row.prepend(newBadge);
      }
    }
  } else if (badge) {
    badge.remove();
  }

  const title = row.querySelector(".mru-switcher-row__title");
  if (title) {
    title.textContent = tab.title || "Untitled";
  }
}

function updateThumbnail(wrapper, tab) {
  const img = wrapper.querySelector("img");
  const placeholder = wrapper.querySelector(`.${THUMBNAIL_PLACEHOLDER_CLASS}`);

  if (tab.thumbnail) {
    if (placeholder) {
      placeholder.remove();
    }
    if (img) {
      if (img.src !== tab.thumbnail) {
        img.src = tab.thumbnail;
      }
    } else {
      const newImg = document.createElement("img");
      newImg.src = tab.thumbnail;
      newImg.alt = "";
      newImg.decoding = "async";
      newImg.loading = "lazy";
      wrapper.appendChild(newImg);
    }
  } else {
    if (img) {
      img.remove();
    }
    const label = getPlaceholderLabel(tab);
    if (placeholder) {
      placeholder.textContent = label;
    } else {
      const newPlaceholder = document.createElement("div");
      newPlaceholder.className = THUMBNAIL_PLACEHOLDER_CLASS;
      newPlaceholder.textContent = label;
      newPlaceholder.setAttribute("aria-hidden", "true");
      wrapper.appendChild(newPlaceholder);
    }
  }
}

function createRow(tab, index) {
  const row = document.createElement("div");
  row.className = ROW_CLASS;
  row.dataset.tabId = String(tab.id);
  row.dataset.index = String(index);
  row.setAttribute("role", "button");
  row.setAttribute("aria-label", tab.title || "Untitled Tab");

  if (tab.active) {
    row.classList.add(ROW_CURRENT_CLASS);
    row.setAttribute("aria-current", "true");
  }

  if (STATE.thumbnailsEnabled) {
    row.appendChild(createThumbnail(tab));
  }

  if (tab.active) {
    const badge = document.createElement("span");
    badge.className = CURRENT_BADGE_CLASS;
    badge.textContent = "Current tab";
    badge.setAttribute("aria-hidden", "true");
    row.appendChild(badge);
  }

  const title = document.createElement("span");
  title.className = "mru-switcher-row__title";
  title.textContent = tab.title || "Untitled";

  row.appendChild(title);
  return row;
}

function createThumbnail(tab) {
  const wrapper = document.createElement("div");
  wrapper.className = THUMBNAIL_CLASS;
  if (tab.thumbnail) {
    const img = document.createElement("img");
    img.src = tab.thumbnail;
    img.alt = "";
    img.decoding = "async";
    img.loading = "lazy";
    wrapper.appendChild(img);
  } else {
    const placeholder = document.createElement("div");
    placeholder.className = THUMBNAIL_PLACEHOLDER_CLASS;
    placeholder.textContent = getPlaceholderLabel(tab);
    placeholder.setAttribute("aria-hidden", "true");
    wrapper.appendChild(placeholder);
  }
  return wrapper;
}

function getPlaceholderLabel(tab) {
  if (tab?.title) {
    return tab.title.trim().charAt(0).toUpperCase();
  }
  try {
    const url = new URL(tab?.url || "");
    return url.hostname.charAt(0).toUpperCase() || "·";
  } catch (_error) {
    return "·";
  }
}

function updateSelectedIndex(nextIndex) {
  if (!STATE.rows.length) {
    return;
  }

  const bounded = (nextIndex + STATE.rows.length) % STATE.rows.length;
  STATE.rows.forEach((row, idx) => {
    if (idx === bounded) {
      row.classList.add(ROW_ACTIVE_CLASS);
      row.setAttribute("aria-selected", "true");
    } else {
      row.classList.remove(ROW_ACTIVE_CLASS);
      row.removeAttribute("aria-selected");
    }
  });

  STATE.selectedIndex = bounded;
  focusActiveRow();
}

function focusActiveRow() {
  const row = STATE.rows[STATE.selectedIndex];
  if (row) {
    row.scrollIntoView({
      block: "nearest",
      inline: STATE.layout === "horizontal" ? "center" : "nearest",
    });
  }
}

function handleKeyDown(event) {
  if (!STATE.visible) {
    return;
  }

  const key = normalizeKey(event);

  switch (key) {
    case "Tab":
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) {
        updateSelectedIndex(STATE.selectedIndex - 1);
      } else {
        updateSelectedIndex(STATE.selectedIndex + 1);
      }
      break;
    case "Space":
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) {
        STATE.spaceHandledInKeydown = false;
      }
      if (!STATE.spaceHandledInKeydown || event.repeat) {
        updateSelectedIndex(STATE.selectedIndex + (event.shiftKey ? -1 : 1));
      }
      STATE.spaceHandledInKeydown = true;
      break;

    case "ArrowUp":
      event.preventDefault();
      updateSelectedIndex(STATE.selectedIndex - 1);
      break;

    case "ArrowDown":
      event.preventDefault();
      updateSelectedIndex(STATE.selectedIndex + 1);
      break;

    case "Enter":
      event.preventDefault();
      commitSelection();
      break;

    case "Escape":
      event.preventDefault();
      hideOverlay({ commit: false });
      break;

    default:
      break;
  }
}

function normalizeKey(event) {
  if (event.code === "Space") {
    return "Space";
  }
  if (event.key === " " || event.key === "Spacebar") {
    return "Space";
  }
  return event.key;
}

function isRequiredModifier(key) {
  if (!STATE.requiredModifiers.length) {
    return key === "Control" || key === "Meta";
  }
  return STATE.requiredModifiers.includes(key);
}

function areRequiredModifiersHeld(event) {
  const modifiers = STATE.requiredModifiers.length
    ? STATE.requiredModifiers
    : ["Control", "Meta"];
  return modifiers.some((mod) => {
    if (mod === "Meta") return event.metaKey;
    if (mod === "Control") return event.ctrlKey;
    if (mod === "Alt") return event.altKey;
    if (mod === "Shift") return event.shiftKey;
    return false;
  });
}

function handleKeyUp(event) {
  if (!STATE.visible) {
    return;
  }

  const key = normalizeKey(event);

  if (key === "Space") {
    if (!STATE.spaceHandledInKeydown && (event.metaKey || event.ctrlKey)) {
      updateSelectedIndex(STATE.selectedIndex + (event.shiftKey ? -1 : 1));
    }
    STATE.spaceHandledInKeydown = false;
    event.preventDefault();
    event.stopPropagation();
    return;
  }

  // Primary: modifier key itself was released
  if (isRequiredModifier(key)) {
    STATE.ctrlHeld = false;
    commitSelection();
    event.preventDefault();
    event.stopPropagation();
    return;
  }

  // Safety net: on any other keyup, check whether the required modifiers
  // are still physically held.  We skip this check for the first 300ms to
  // avoid the macOS quirk where the initial trigger-key keyup can report
  // metaKey:false even though Command is still held.
  if (STATE.ctrlHeld && Date.now() - STATE.modifierPressedAt > 300) {
    if (!areRequiredModifiersHeld(event)) {
      STATE.ctrlHeld = false;
      commitSelection();
    }
  }
}

function commitSelection() {
  if (!STATE.visible) {
    return;
  }
  const selection = STATE.tabs[STATE.selectedIndex];
  hideOverlay({ commit: true, tabId: selection?.id });
}

function hideOverlay({ commit, tabId }) {
  if (!STATE.overlay || !STATE.visible) {
    return;
  }

  STATE.visible = false;
  STATE.ctrlHeld = false;
  STATE.modifierPressedAt = 0;

  // Immediate visual feedback: hide the overlay instantly to feel "blazing fast"
  STATE.overlay.style.display = "none";
  STATE.overlay.classList.remove(OVERLAY_VISIBLE_CLASS);

  // Clean up state and DOM
  STATE.list?.replaceChildren();
  STATE.rows = [];

  if (commit && typeof tabId === "number") {
    chrome.runtime.sendMessage({ type: "SWITCHER_ACTIVATE_TAB", tabId });
  } else {
    chrome.runtime.sendMessage({ type: "SWITCHER_HIDE" });
  }
}

function getInitialSelectionIndex(tabs) {
  if (!Array.isArray(tabs) || tabs.length === 0) {
    return 0;
  }
  const firstNonActive = tabs.findIndex((tab) => !tab?.active);
  return firstNonActive === -1 ? 0 : firstNonActive;
}

function handleWindowBlur() {
  // When window loses focus, hide the overlay without committing
  hideOverlay({ commit: false });
}

function handleMouseMove(event) {
  // Use mousemove to detect if modifiers were released
  // This provides an additional safety net beyond keyup events
  if (!STATE.visible || !STATE.ctrlHeld) {
    return;
  }

  if (!areRequiredModifiersHeld(event)) {
    STATE.ctrlHeld = false;
    commitSelection();
  }
}

// Modifier release is now detected via keyup, mousemove, and blur events
// No timeout-based detection needed

function syncViewport() {
  if (!STATE.visible || !STATE.overlay) {
    return;
  }
  const vv = window.visualViewport;
  if (!vv) {
    return;
  }

  // Combine browser zoom (Ctrl/Cmd +/-) and pinch-to-zoom (trackpad gesture)
  const browserZoom = STATE.zoom || 1;
  const pinchZoom = vv.scale || 1;
  const totalZoom = browserZoom * pinchZoom;
  const inverseZoom = 1 / totalZoom;

  // Counter the total zoom by scaling the entire overlay inversely
  // and adjusting its position/size to cover the visual viewport
  if (Math.abs(totalZoom - 1) > 0.01) {
    // When zoomed, we need to:
    // 1. Scale the overlay down by 1/totalZoom to appear normal size
    // 2. Expand its dimensions by totalZoom to still cover the viewport
    // 3. Adjust position to account for the scale transform origin
    const scaledWidth = vv.width * totalZoom;
    const scaledHeight = vv.height * totalZoom;
    const offsetX = (scaledWidth - vv.width) / 2;
    const offsetY = (scaledHeight - vv.height) / 2;

    STATE.overlay.style.left = `${vv.offsetLeft - offsetX}px`;
    STATE.overlay.style.top = `${vv.offsetTop - offsetY}px`;
    STATE.overlay.style.width = `${scaledWidth}px`;
    STATE.overlay.style.height = `${scaledHeight}px`;
    STATE.overlay.style.transform = `scale(${inverseZoom})`;
  } else {
    STATE.overlay.style.left = `${vv.offsetLeft}px`;
    STATE.overlay.style.top = `${vv.offsetTop}px`;
    STATE.overlay.style.width = `${vv.width}px`;
    STATE.overlay.style.height = `${vv.height}px`;
    STATE.overlay.style.transform = "";
  }
  STATE.overlay.style.bottom = "auto";
  STATE.overlay.style.right = "auto";

  // Reset any list transform - zoom is now handled at overlay level
  if (STATE.list) {
    STATE.list.style.transform = "";
  }
}

function applyPreferences(preferences, zoom) {
  const layout = preferences?.layout === "vertical" ? "vertical" : "horizontal";
  const thumbnails =
    typeof preferences?.thumbnails === "boolean"
      ? preferences.thumbnails
      : STATE.thumbnailsEnabled;
  const textSize = TEXT_SIZE_MAP[preferences?.textSize]
    ? preferences.textSize
    : STATE.textSize;
  const thumbnailSize = THUMBNAIL_SIZE_MAP[preferences?.thumbnailSize]
    ? preferences.thumbnailSize
    : STATE.thumbnailSize;
  const nextZoom = typeof zoom === "number" ? zoom : STATE.zoom || 1;

  STATE.layout = layout;
  STATE.thumbnailsEnabled = thumbnails;
  STATE.textSize = textSize;
  STATE.thumbnailSize = thumbnailSize;
  STATE.zoom = nextZoom;

  if (STATE.overlay) {
    STATE.overlay.classList.toggle(
      OVERLAY_HORIZONTAL_CLASS,
      layout === "horizontal",
    );
    STATE.overlay.classList.toggle(OVERLAY_THUMBNAILS_CLASS, thumbnails);
    STATE.overlay.style.setProperty(
      "--mru-row-font-size",
      TEXT_SIZE_MAP[textSize],
    );
    const thumbConfig =
      THUMBNAIL_SIZE_MAP[thumbnailSize] || THUMBNAIL_SIZE_MAP.medium;
    STATE.overlay.style.setProperty(
      "--mru-thumb-width",
      `${thumbConfig.width}px`,
    );
    STATE.overlay.style.setProperty(
      "--mru-thumb-height",
      `${thumbConfig.height}px`,
    );
    STATE.overlay.style.setProperty(
      "--mru-thumb-horizontal-height",
      `${thumbConfig.horizontalHeight}px`,
    );

    syncViewport();
  }
}
