/**
 * Popup script for M3U8 Sniffer
 * Controls global on/off state, per-site toggles, floating panel visibility, and settings.
 */

let currentState = null;
let activeTabId = null;

const el = {
  siteTitle: document.getElementById('site-title'),
  headerDot: document.getElementById('header-status-dot'),
  mainView: document.getElementById('main-view'),
  settingsView: document.getElementById('settings-view'),
  globalToggle: document.getElementById('global-toggle'),
  powerStatusText: document.getElementById('power-status-text'),
  powerStatusHint: document.getElementById('power-status-hint'),
  reloadBanner: document.getElementById('reload-banner'),
  btnReloadBanner: document.getElementById('btn-reload-banner'),
  permissionBanner: document.getElementById('permission-banner'),
  btnGrantPermission: document.getElementById('btn-grant-permission'),
  streamsPill: document.getElementById('streams-pill'),
  siteToggleRow: document.getElementById('site-toggle-row'),
  siteToggle: document.getElementById('site-toggle'),
  siteToggleTitle: document.getElementById('site-toggle-title'),
  siteToggleSub: document.getElementById('site-toggle-sub'),
  btnTogglePanel: document.getElementById('btn-toggle-panel'),
  btnTogglePanelLabel: document.getElementById('btn-toggle-panel-label'),
  btnAvdPage: document.getElementById('btn-avd-page'),
  btnAvdPageLabel: document.getElementById('btn-avd-page-label'),
  avdStatusBadge: document.getElementById('avd-status-badge'),
  btnReloadPage: document.getElementById('btn-reload-page'),
  btnClearStreams: document.getElementById('btn-clear-streams'),
  btnClearLabel: document.getElementById('btn-clear-label'),
  footerMeta: document.getElementById('footer-meta'),
  btnSettings: document.getElementById('btn-settings'),
  btnBackMain: document.getElementById('btn-back-main'),
  autoShowToggle: document.getElementById('auto-show-toggle'),
  avdEnabledToggle: document.getElementById('avd-enabled-toggle'),
  avdCookiesRow: document.getElementById('avd-cookies-row'),
  avdCookiesToggle: document.getElementById('avd-cookies-toggle'),
  disabledSitesList: document.getElementById('disabled-sites-list'),
  disabledEmpty: document.getElementById('disabled-empty'),
  btnClearDisabledSites: document.getElementById('btn-clear-disabled-sites')
};

function getHeaderDisplayName(state) {
  if (state.hostname) return state.hostname;
  if (!state.tabUrl) return 'No active tab';
  try {
    const parsed = new URL(state.tabUrl);
    if (parsed.protocol === 'file:') return 'Local file';
    if (parsed.protocol === 'chrome:' || parsed.protocol === 'edge:' || parsed.protocol === 'about:' || parsed.protocol === 'moz-extension:' || parsed.protocol === 'chrome-extension:') {
      return 'Browser page';
    }
    return parsed.hostname || parsed.protocol.replace(':', '');
  } catch (e) {
    return 'Current tab';
  }
}

function renderDisabledSitesList(sites) {
  el.disabledSitesList.innerHTML = '';
  const hasSites = Array.isArray(sites) && sites.length > 0;
  el.disabledEmpty.hidden = hasSites;
  el.btnClearDisabledSites.hidden = !hasSites;

  if (!hasSites) return;

  for (const host of sites) {
    const li = document.createElement('li');
    li.className = 'disabled-site-item';

    const span = document.createElement('span');
    span.className = 'disabled-site-host';
    span.textContent = host;
    span.title = host;

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'btn-remove-site';
    removeBtn.setAttribute('aria-label', `Re-enable ${host}`);
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', async () => {
      const updated = await sendMessageSafe({
        type: 'POPUP_REMOVE_DISABLED_SITE',
        hostname: host,
        tabId: activeTabId
      });
      if (updated) renderState(updated);
    });

    li.appendChild(span);
    li.appendChild(removeBtn);
    el.disabledSitesList.appendChild(li);
  }
}

function renderState(state) {
  if (!state) return;
  currentState = state;

  const siteLabel = getHeaderDisplayName(state);
  el.siteTitle.textContent = siteLabel;
  el.siteTitle.title = state.tabUrl || siteLabel;

  el.globalToggle.checked = !!state.globalEnabled;
  el.autoShowToggle.checked = !!state.autoShowPanel;
  el.avdEnabledToggle.checked = !!state.avdEnabled;
  el.avdCookiesRow.hidden = !state.avdEnabled;
  el.avdCookiesToggle.disabled = !state.avdEnabled;
  el.avdCookiesToggle.checked = !!state.avdSendCookies;

  // Header status dot + hero readout
  el.headerDot.classList.remove('is-active', 'is-paused');
  el.powerStatusText.classList.remove('is-active', 'is-paused', 'is-off');

  const needsPermission = !!state.globalEnabled && !!state.inspectable && state.hostPermissionGranted === false;

  if (!state.globalEnabled) {
    el.powerStatusText.textContent = 'Off';
    el.powerStatusText.classList.add('is-off');
    el.powerStatusHint.textContent = 'Idle — zero scanning or RAM use';
  } else if (needsPermission) {
    el.headerDot.classList.add('is-paused');
    el.powerStatusText.textContent = 'Permission needed';
    el.powerStatusText.classList.add('is-paused');
    el.powerStatusHint.textContent = 'Grant site access above to enable sniffing';
  } else if (state.inspectable && !state.siteEnabled) {
    el.headerDot.classList.add('is-paused');
    el.powerStatusText.textContent = 'Paused on this site';
    el.powerStatusText.classList.add('is-paused');
    el.powerStatusHint.textContent = 'Global sniffer is on for other sites';
  } else if (!state.inspectable) {
    el.powerStatusText.textContent = 'On (standby)';
    el.powerStatusText.classList.add('is-active');
    el.powerStatusHint.textContent = 'Unavailable on restricted browser pages';
  } else {
    el.headerDot.classList.add('is-active');
    el.powerStatusText.textContent = 'Active';
    el.powerStatusText.classList.add('is-active');
    el.powerStatusHint.textContent = 'Sniffing video & .m3u8 streams on this tab';
  }

  // Permission & mid-page reload banners
  el.permissionBanner.hidden = !needsPermission;
  el.reloadBanner.hidden = needsPermission || !state.needsReloadHint;

  // Stream count badge
  if (state.activeForTab) {
    el.streamsPill.hidden = false;
    el.streamsPill.textContent = `${state.streamsCount} found`;
  } else {
    el.streamsPill.hidden = true;
  }

  // Per-site toggle
  const canToggleSite = state.globalEnabled && state.inspectable && !!state.hostname;
  el.siteToggle.disabled = !canToggleSite;
  el.siteToggle.checked = state.globalEnabled && state.siteEnabled && !!state.hostname;
  el.siteToggleRow.classList.toggle('is-disabled', !canToggleSite);

  if (!state.globalEnabled) {
    el.siteToggleTitle.textContent = 'Active on this site';
    el.siteToggleSub.textContent = 'Turn on global sniffer first';
  } else if (!state.inspectable || !state.hostname) {
    el.siteToggleTitle.textContent = 'Active on this site';
    el.siteToggleSub.textContent = 'Not applicable on this page';
  } else if (state.siteEnabled) {
    el.siteToggleTitle.textContent = 'Active on this site';
    el.siteToggleSub.textContent = state.hostname;
  } else {
    el.siteToggleTitle.textContent = 'Paused on this site';
    el.siteToggleSub.textContent = `${state.hostname} is excluded`;
  }

  // Page action buttons
  const canControlTab = !!state.activeForTab && state.hostPermissionGranted !== false;
  const avdEnabled = !!state.avdEnabled;
  const canAvdPage = avdEnabled && canControlTab && /^https?:\/\//i.test(state.tabUrl || '');
  el.btnTogglePanel.disabled = !canControlTab;
  el.btnAvdPage.hidden = !avdEnabled;
  el.btnAvdPage.disabled = !canAvdPage;
  el.btnReloadPage.disabled = !canControlTab;
  el.btnClearStreams.disabled = !canControlTab || state.streamsCount === 0;

  if (!canAvdPage) {
    el.avdStatusBadge.hidden = true;
    el.avdStatusBadge.classList.remove('is-online');
  } else {
    refreshAvdStatus();
  }

  if (canControlTab && state.panelVisible && !state.panelMinimized) {
    el.btnTogglePanelLabel.textContent = 'Hide floating panel';
  } else {
    el.btnTogglePanelLabel.textContent = 'Show floating panel';
  }

  el.btnClearLabel.textContent = state.streamsCount > 0
    ? `Clear detected streams (${state.streamsCount})`
    : 'Clear detected streams';

  // Footer info
  const pausedCount = Array.isArray(state.disabledSites) ? state.disabledSites.length : 0;
  const manifestVersion = chrome.runtime?.getManifest?.()?.version || '2.5.0';
  el.footerMeta.textContent = pausedCount > 0
    ? `${pausedCount} paused ${pausedCount === 1 ? 'site' : 'sites'}`
    : `M3U8 Sniffer v${manifestVersion}`;

  renderDisabledSitesList(state.disabledSites);
}

let avdFeedbackTimer = null;

async function refreshAvdStatus() {
  if (!currentState?.avdEnabled || !currentState?.activeForTab || !/^https?:\/\//i.test(currentState.tabUrl || '')) {
    el.avdStatusBadge.hidden = true;
    return;
  }
  const res = await sendMessageSafe({ type: 'AVD_PING', tabId: activeTabId });
  if (!currentState?.avdEnabled || !currentState?.activeForTab) {
    el.avdStatusBadge.hidden = true;
    return;
  }
  el.avdStatusBadge.hidden = false;
  if (res?.online) {
    el.avdStatusBadge.textContent = 'Online';
    el.avdStatusBadge.classList.add('is-online');
  } else {
    el.avdStatusBadge.textContent = 'Offline';
    el.avdStatusBadge.classList.remove('is-online');
  }
}

async function sendMessageSafe(payload) {
  try {
    return await chrome.runtime.sendMessage(payload);
  } catch (e) {
    return null;
  }
}

async function reloadCurrentTab() {
  if (!activeTabId) return;
  try {
    await chrome.tabs.reload(activeTabId);
    window.close();
  } catch (e) {}
}

function setSettingsViewOpen(open) {
  el.mainView.hidden = open;
  el.settingsView.hidden = !open;
  el.btnSettings.setAttribute('aria-expanded', String(open));
}

function attachListeners() {
  el.globalToggle.addEventListener('change', async () => {
    const enabled = el.globalToggle.checked;
    el.globalToggle.disabled = true;
    const updated = await sendMessageSafe({
      type: 'POPUP_SET_GLOBAL_ENABLED',
      enabled,
      tabId: activeTabId
    });
    el.globalToggle.disabled = false;
    if (updated) renderState(updated);
  });

  el.siteToggle.addEventListener('change', async () => {
    if (!currentState?.hostname) return;
    const enabled = el.siteToggle.checked;
    el.siteToggle.disabled = true;
    const updated = await sendMessageSafe({
      type: 'POPUP_SET_SITE_ENABLED',
      hostname: currentState.hostname,
      enabled,
      tabId: activeTabId
    });
    if (updated) {
      renderState(updated);
    } else if (currentState) {
      renderState(currentState);
    }
  });

  el.btnTogglePanel.addEventListener('click', async () => {
    if (!activeTabId) return;
    const nextVisible = !(currentState?.panelVisible && !currentState?.panelMinimized);
    const res = await sendMessageSafe({
      type: 'POPUP_TOGGLE_PANEL',
      tabId: activeTabId,
      visible: nextVisible
    });
    if (res && currentState) {
      currentState.panelVisible = !!res.panelVisible;
      currentState.panelMinimized = !!res.panelMinimized;
      renderState(currentState);
    }
  });

  el.btnAvdPage.addEventListener('click', async () => {
    if (!activeTabId || !currentState?.avdEnabled || !currentState?.activeForTab || !/^https?:\/\//i.test(currentState.tabUrl || '')) {
      return;
    }

    const resetFeedback = () => {
      el.btnAvdPage.classList.remove('is-queued', 'is-duplicate', 'is-launched', 'is-error');
    };

    if (avdFeedbackTimer) {
      clearTimeout(avdFeedbackTimer);
      avdFeedbackTimer = null;
    }

    resetFeedback();
    el.btnAvdPage.disabled = true;
    el.btnAvdPageLabel.textContent = 'Sending to AVD…';

    const res = await sendMessageSafe({
      type: 'AVD_DOWNLOAD',
      tabId: activeTabId,
      url: currentState.tabUrl,
      title: currentState.tabTitle || '',
      format: 'auto',
      referer: currentState.tabUrl,
      isPageDownload: true
    });

    const stillActive = !!currentState?.avdEnabled && !!currentState?.activeForTab && /^https?:\/\//i.test(currentState.tabUrl || '');
    el.btnAvdPage.disabled = !stillActive;
    resetFeedback();

    if (res?.ok) {
      if (res.launched) {
        el.btnAvdPage.classList.add('is-launched');
        el.btnAvdPageLabel.textContent = '✔ Launching AVD…';
      } else if (res.duplicates > 0 && !(res.queued > 0)) {
        el.btnAvdPage.classList.add('is-duplicate');
        el.btnAvdPageLabel.textContent = 'Duplicate';
        el.avdStatusBadge.hidden = false;
        el.avdStatusBadge.textContent = 'Online';
        el.avdStatusBadge.classList.add('is-online');
      } else if (res.queued > 0) {
        el.btnAvdPage.classList.add('is-queued');
        el.btnAvdPageLabel.textContent = res.paused ? '✔ Queued (Paused)' : '✔ Queued';
        el.avdStatusBadge.hidden = false;
        el.avdStatusBadge.textContent = 'Online';
        el.avdStatusBadge.classList.add('is-online');
      } else if (res.status === 'pending') {
        el.btnAvdPage.classList.add('is-launched');
        el.btnAvdPageLabel.textContent = '✔ Pending…';
      } else if (res.invalid > 0) {
        el.btnAvdPage.classList.add('is-error');
        el.btnAvdPageLabel.textContent = '✕ Invalid URL';
      } else {
        el.btnAvdPage.classList.add('is-queued');
        el.btnAvdPageLabel.textContent = '✔ Queued';
      }
    } else {
      el.btnAvdPage.classList.add('is-error');
      el.btnAvdPageLabel.textContent = '✕ Failed';
      el.btnAvdPage.title = res?.error || 'Failed to send to AVD';
    }

    avdFeedbackTimer = setTimeout(() => {
      resetFeedback();
      el.btnAvdPageLabel.textContent = 'Download page via AVD';
      el.btnAvdPage.title = '';
    }, 2200);
  });

  el.btnReloadBanner.addEventListener('click', reloadCurrentTab);
  el.btnReloadPage.addEventListener('click', reloadCurrentTab);

  el.btnGrantPermission.addEventListener('click', async () => {
    if (!chrome.permissions?.request) return;
    let granted = false;
    try {
      granted = await chrome.permissions.request({ origins: ['<all_urls>'] });
    } catch (e) {
      if (currentState?.tabUrl) {
        try {
          const parsed = new URL(currentState.tabUrl);
          if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            granted = await chrome.permissions.request({ origins: [`${parsed.origin}/*`] });
          }
        } catch (err) {}
      }
    }
    if (granted && activeTabId) {
      const updated = await sendMessageSafe({ type: 'POPUP_RESCAN_TAB', tabId: activeTabId });
      if (updated) renderState(updated);
    }
  });

  el.btnClearStreams.addEventListener('click', async () => {
    if (!activeTabId) return;
    const updated = await sendMessageSafe({
      type: 'POPUP_CLEAR_TAB_STREAMS',
      tabId: activeTabId
    });
    if (updated) renderState(updated);
  });

  el.btnSettings.addEventListener('click', () => {
    const isCurrentlyOpen = !el.settingsView.hidden;
    setSettingsViewOpen(!isCurrentlyOpen);
  });

  el.btnBackMain.addEventListener('click', () => {
    setSettingsViewOpen(false);
  });

  el.autoShowToggle.addEventListener('change', async () => {
    const updated = await sendMessageSafe({
      type: 'POPUP_SET_AUTO_SHOW',
      enabled: el.autoShowToggle.checked,
      tabId: activeTabId
    });
    if (updated) renderState(updated);
  });

  el.avdEnabledToggle.addEventListener('change', async () => {
    const updated = await sendMessageSafe({
      type: 'POPUP_SET_AVD_ENABLED',
      enabled: el.avdEnabledToggle.checked,
      tabId: activeTabId
    });
    if (updated) renderState(updated);
  });

  el.avdCookiesToggle.addEventListener('change', async () => {
    const updated = await sendMessageSafe({
      type: 'POPUP_SET_AVD_SEND_COOKIES',
      enabled: el.avdCookiesToggle.checked,
      tabId: activeTabId
    });
    if (updated) renderState(updated);
  });

  el.btnClearDisabledSites.addEventListener('click', async () => {
    const updated = await sendMessageSafe({
      type: 'POPUP_CLEAR_DISABLED_SITES',
      tabId: activeTabId
    });
    if (updated) renderState(updated);
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  attachListeners();

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabId = tab?.id || null;
  } catch (e) {
    activeTabId = null;
  }

  const state = await sendMessageSafe({
    type: 'POPUP_GET_STATE',
    tabId: activeTabId
  });

  if (state) {
    renderState(state);
  } else {
    el.siteTitle.textContent = 'Unavailable';
    el.powerStatusText.textContent = 'Error';
    el.powerStatusHint.textContent = 'Could not connect to background service';
  }

  chrome.storage.onChanged.addListener(async (changes, areaName) => {
    if (areaName !== 'session' || !activeTabId) return;
    const key = `streams_tab_${activeTabId}`;
    if (changes[key]) {
      const freshState = await sendMessageSafe({
        type: 'POPUP_GET_STATE',
        tabId: activeTabId
      });
      if (freshState) renderState(freshState);
    }
  });
});
