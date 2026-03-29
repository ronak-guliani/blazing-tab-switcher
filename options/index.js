const errorEl = document.getElementById("error-message");
const layoutSelect = document.getElementById("layout-select");
const thumbnailsToggle = document.getElementById("thumbnails-toggle");
const textSizeSelect = document.getElementById("text-size-select");
const thumbnailSizeSelect = document.getElementById("thumbnail-size-select");
const maxTabsInput = document.getElementById("max-tabs-input");
const SIZE_OPTIONS = ["small", "medium", "large"];

init();

async function init() {
  setBusy(true);
  try {
    wireEvents();
    await refreshPreferences();
  } catch (error) {
    renderError(error.message || "Failed to load settings.");
  } finally {
    setBusy(false);
  }
}

function wireEvents() {
  if (wireEvents.bound) {
    return;
  }
  wireEvents.bound = true;
  layoutSelect?.addEventListener("change", handlePreferencesChange);
  thumbnailsToggle?.addEventListener("change", handlePreferencesChange);
  textSizeSelect?.addEventListener("change", handlePreferencesChange);
  thumbnailSizeSelect?.addEventListener("change", handlePreferencesChange);
  maxTabsInput?.addEventListener("change", handlePreferencesChange);
}

async function refreshPreferences() {
  const response = await chrome.runtime.sendMessage({ type: "SETTINGS_GET" });
  if (!response?.ok) {
    throw new Error(response?.error || "Unable to load appearance settings.");
  }
  renderPreferences(response.preferences);
}

async function handlePreferencesChange() {
  if (
    !layoutSelect ||
    !thumbnailsToggle ||
    !textSizeSelect ||
    !thumbnailSizeSelect ||
    !maxTabsInput
  ) {
    return;
  }

  const rawMaxTabs = maxTabsInput.value.trim();
  const parsedMaxTabs = Number.parseInt(rawMaxTabs, 10);
  const maxTabs =
    rawMaxTabs && Number.isInteger(parsedMaxTabs) && parsedMaxTabs > 0
      ? parsedMaxTabs
      : null;

  if (rawMaxTabs && maxTabs === null) {
    renderError("Max tabs must be a whole number greater than 0.");
    renderPreferences({
      layout: layoutSelect.value,
      thumbnails: thumbnailsToggle.checked,
      textSize: textSizeSelect.value,
      thumbnailSize: thumbnailSizeSelect.value,
      maxTabs: null,
    });
    return;
  }

  setBusy(true);
  renderError("");
  try {
    const response = await chrome.runtime.sendMessage({
      type: "SETTINGS_SET",
      preferences: {
        layout: layoutSelect.value,
        thumbnails: thumbnailsToggle.checked,
        textSize: textSizeSelect.value,
        thumbnailSize: thumbnailSizeSelect.value,
        maxTabs,
      },
    });
    if (!response?.ok) {
      throw new Error(response?.error || "Failed to update appearance.");
    }
    renderPreferences(response.preferences);
  } catch (error) {
    renderError(error.message || "Unable to update appearance settings.");
    await refreshPreferences().catch(() => {
      /* ignore */
    });
  } finally {
    setBusy(false);
  }
}

function renderPreferences(preferences = {}) {
  if (layoutSelect) {
    layoutSelect.value = preferences.layout === "horizontal" ? "horizontal" : "vertical";
  }
  if (thumbnailsToggle) {
    thumbnailsToggle.checked = Boolean(preferences.thumbnails);
  }
  if (textSizeSelect) {
    const next = SIZE_OPTIONS.includes(preferences.textSize) ? preferences.textSize : "medium";
    textSizeSelect.value = next;
  }
  if (thumbnailSizeSelect) {
    const next = SIZE_OPTIONS.includes(preferences.thumbnailSize)
      ? preferences.thumbnailSize
      : "medium";
    thumbnailSizeSelect.value = next;
  }
  if (maxTabsInput) {
    maxTabsInput.value =
      Number.isInteger(preferences.maxTabs) && preferences.maxTabs > 0
        ? String(preferences.maxTabs)
        : "";
  }
}

function renderError(message) {
  if (!message) {
    errorEl.hidden = true;
    errorEl.textContent = "";
    return;
  }
  errorEl.hidden = false;
  errorEl.textContent = message;
}

function setBusy(isBusy) {
  if (layoutSelect) {
    layoutSelect.disabled = isBusy;
  }
  if (thumbnailsToggle) {
    thumbnailsToggle.disabled = isBusy;
  }
  if (textSizeSelect) {
    textSizeSelect.disabled = isBusy;
  }
  if (thumbnailSizeSelect) {
    thumbnailSizeSelect.disabled = isBusy;
  }
  if (maxTabsInput) {
    maxTabsInput.disabled = isBusy;
  }
}
