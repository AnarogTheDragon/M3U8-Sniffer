/**
 * Background Service Worker for M3U8 Sniffer (Manifest V3)
 * Enforces zero-overhead off mode, dynamic content-script registration,
 * per-site exclusions, and complete teardown when switched off.
 */

import {
    inspectM3U8,
    inspectDirectMedia,
    isDirectMediaUrl,
    isSegmentUrl,
    parseContentRangeTotal,
    extractFilenameFromDisposition,
    canonicalUrl,
    generateMediaId,
    getYouTubeVideoInfo,
    formatDuration,
    formatFileSize,
    formatBitrate,
    getStandardBitrate
} from './hls-parser.js';

const CONTENT_SCRIPT_ID = 'm3u8-sniffer-content';

const STORAGE_KEYS = {
    GLOBAL_ENABLED: 'sniffer_global_enabled',
    DISABLED_SITES: 'sniffer_disabled_sites',
    AUTO_SHOW_PANEL: 'sniffer_auto_show_panel',
    AVD_ENABLED: 'sniffer_avd_enabled',
    AVD_SEND_COOKIES: 'sniffer_avd_send_cookies'
};

const SESSION_KEYS = {
    TEARDOWN_EPOCH: 'sniffer_teardown_epoch'
};

const ICON_ON = {
    16: 'icons/icon-16.png',
    48: 'icons/icon-48.png',
    128: 'icons/icon-128.png'
};

const ICON_OFF = {
    16: 'icons/icon-off-16.png',
    48: 'icons/icon-off-48.png',
    128: 'icons/icon-off-128.png'
};

// Strictly in-flight deduplication guard for the current service worker turn
const pendingUrls = new Set();
// Serializes per-tab read-modify-write updates to session storage
const tabUpdateLocks = new Map();
// Serializes dynamic content script register/unregister operations
let registrationLock = null;

async function enqueueTabUpdate(tabId, task) {
    if (!tabId || tabId < 0) return task();
    const prev = tabUpdateLocks.get(tabId) || Promise.resolve();
    const run = prev.then(task, task);
    tabUpdateLocks.set(tabId, run);
    try {
        return await run;
    } finally {
        if (tabUpdateLocks.get(tabId) === run) {
            tabUpdateLocks.delete(tabId);
        }
    }
}

async function enqueueRegistration(task) {
    while (registrationLock) {
        await registrationLock;
    }
    let release;
    registrationLock = new Promise((resolve) => {
        release = resolve;
    });
    try {
        return await task();
    } finally {
        registrationLock = null;
        release();
    }
}

export function extractHostname(url) {
    if (!url || typeof url !== 'string') return '';
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return '';
        }
        return parsed.hostname.toLowerCase();
    } catch (e) {
        return '';
    }
}

export function isInspectableUrl(url) {
    if (!url || typeof url !== 'string') return false;
    try {
        const parsed = new URL(url);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            if (parsed.hostname === 'chromewebstore.google.com') return false;
            if (parsed.hostname === 'chrome.google.com' && parsed.pathname.startsWith('/webstore')) return false;
            if (parsed.hostname === 'addons.mozilla.org') return false;
            return true;
        }
        if (parsed.protocol === 'file:') {
            return true;
        }
        return false;
    } catch (e) {
        return false;
    }
}

async function getSettings() {
    const result = await chrome.storage.local.get({
        [STORAGE_KEYS.GLOBAL_ENABLED]: true,
        [STORAGE_KEYS.DISABLED_SITES]: [],
        [STORAGE_KEYS.AUTO_SHOW_PANEL]: true,
        [STORAGE_KEYS.AVD_ENABLED]: false,
        [STORAGE_KEYS.AVD_SEND_COOKIES]: false
    });

    const disabledSites = Array.isArray(result[STORAGE_KEYS.DISABLED_SITES])
        ? [...new Set(result[STORAGE_KEYS.DISABLED_SITES].map(s => String(s).trim().toLowerCase()).filter(Boolean))]
        : [];

    return {
        globalEnabled: result[STORAGE_KEYS.GLOBAL_ENABLED] !== false,
        disabledSites,
        autoShowPanel: result[STORAGE_KEYS.AUTO_SHOW_PANEL] !== false,
        avdEnabled: result[STORAGE_KEYS.AVD_ENABLED] === true,
        avdSendCookies: result[STORAGE_KEYS.AVD_SEND_COOKIES] === true
    };
}

async function getTeardownEpoch() {
    const res = await chrome.storage.session.get({ [SESSION_KEYS.TEARDOWN_EPOCH]: 0 });
    return Number(res[SESSION_KEYS.TEARDOWN_EPOCH]) || 0;
}

async function bumpTeardownEpoch() {
    const next = (await getTeardownEpoch()) + 1;
    await chrome.storage.session.set({ [SESSION_KEYS.TEARDOWN_EPOCH]: next });
    return next;
}

function evaluateUrlStatus(url, settings) {
    const inspectable = isInspectableUrl(url);
    const hostname = extractHostname(url);
    const siteEnabled = !hostname || !settings.disabledSites.includes(hostname);
    const active = settings.globalEnabled && inspectable && siteEnabled;
    return { inspectable, hostname, siteEnabled, active };
}

async function isSnifferEnabledForTab(tabId, knownUrl = '') {
    const settings = await getSettings();
    if (!settings.globalEnabled) {
        return { active: false, settings, url: knownUrl };
    }

    let url = knownUrl;
    if (!url && tabId > 0) {
        try {
            const tab = await chrome.tabs.get(tabId);
            url = tab?.url || '';
        } catch (e) {
            return { active: false, settings, url: '' };
        }
    }

    if (!url) {
        return { active: false, settings, url: '' };
    }

    const status = evaluateUrlStatus(url, settings);
    return { ...status, settings, url };
}

// Sync dynamic content script registration with globalEnabled & disabledSites
async function syncContentScriptRegistration() {
    return enqueueRegistration(async () => {
        const settings = await getSettings();
        let existing = [];
        try {
            existing = await chrome.scripting.getRegisteredContentScripts({ ids: [CONTENT_SCRIPT_ID] });
        } catch (e) {
            existing = [];
        }

        if (existing.length > 0) {
            try {
                await chrome.scripting.unregisterContentScripts({ ids: [CONTENT_SCRIPT_ID] });
            } catch (e) {}
        }

        if (!settings.globalEnabled) {
            return;
        }

        const excludeMatches = settings.disabledSites
            .filter(host => /^[a-z0-9.-]+$/i.test(host))
            .map(host => `*://${host}/*`);

        const scriptDef = {
            id: CONTENT_SCRIPT_ID,
            matches: ['<all_urls>'],
            js: ['content/content.js'],
            runAt: 'document_idle',
            allFrames: true,
            matchOriginAsFallback: true,
            persistAcrossSessions: true
        };

        if (excludeMatches.length > 0) {
            scriptDef.excludeMatches = excludeMatches;
        }

        try {
            await chrome.scripting.registerContentScripts([scriptDef]);
        } catch (err) {
            // Fallback without excludeMatches / matchOriginAsFallback if unsupported or invalid;
            // content.js still validates state with the service worker on startup.
            delete scriptDef.excludeMatches;
            try {
                await chrome.scripting.registerContentScripts([scriptDef]);
            } catch (fallbackErr) {
                delete scriptDef.matchOriginAsFallback;
                try {
                    await chrome.scripting.registerContentScripts([scriptDef]);
                } catch (finalErr) {
                    console.warn('M3U8 Sniffer: Failed to register dynamic content script:', finalErr);
                }
            }
        }
    });
}

async function clearTabDnrRule(tabId) {
    if (!chrome.declarativeNetRequest || !tabId || tabId < 0) return;
    try {
        const ruleId = 1000 + (tabId % 1000);
        await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] });
    } catch (e) {}
}

async function clearAllSessionDnrRules() {
    if (!chrome.declarativeNetRequest) return;
    try {
        const rules = await chrome.declarativeNetRequest.getSessionRules();
        if (rules && rules.length > 0) {
            await chrome.declarativeNetRequest.updateSessionRules({
                removeRuleIds: rules.map(r => r.id)
            });
        }
    } catch (e) {}
}

function getExtensionInitiatorDomain() {
    try {
        if (typeof chrome.runtime?.getURL === 'function') {
            const host = new URL(chrome.runtime.getURL('')).hostname;
            if (host) return host;
        }
    } catch (e) {}
    return chrome.runtime?.id || '';
}

async function hasHostPermissionForUrl(url) {
    if (!url || !chrome.permissions?.contains) return true;
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return true;
        }
        return await chrome.permissions.contains({ origins: [`${parsed.origin}/*`] });
    } catch (e) {
        return true;
    }
}

// Dynamic DNR rule helper to ensure extension fetches carry proper Referer & Origin for protected CDNs
// Never applies to loopback (127.0.0.1 / localhost) so local AVD calls keep their extension Origin
async function configureRefererRule(tabId, pageUrl) {
    if (!chrome.declarativeNetRequest || !pageUrl) return;
    try {
        const initiatorDomain = getExtensionInitiatorDomain();
        if (!initiatorDomain) return;
        const pageOrigin = new URL(pageUrl).origin;
        const ruleId = 1000 + (tabId % 1000);
        await chrome.declarativeNetRequest.updateSessionRules({
            removeRuleIds: [ruleId],
            addRules: [{
                id: ruleId,
                priority: 1,
                action: {
                    type: 'modifyHeaders',
                    requestHeaders: [
                        { header: 'Referer', operation: 'set', value: pageUrl },
                        { header: 'Origin', operation: 'set', value: pageOrigin }
                    ]
                },
                condition: {
                    initiatorDomains: [initiatorDomain],
                    excludedRequestDomains: ['127.0.0.1', 'localhost'],
                    resourceTypes: ['xmlhttprequest', 'other']
                }
            }]
        });
    } catch (e) {}
}

const AVD_BASE_URL = 'http://127.0.0.1:45890';
const AVD_ALLOWED_FORMATS = new Set(['auto', 'mp4', 'mp3', 'audio']);

async function ensureLoopbackDnrClear() {
    if (!chrome.declarativeNetRequest) return;
    try {
        const rules = await chrome.declarativeNetRequest.getSessionRules();
        const unsafeIds = (rules || [])
            .filter(r => !r?.condition?.excludedRequestDomains?.includes('127.0.0.1'))
            .map(r => r.id);
        if (unsafeIds.length > 0) {
            await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: unsafeIds });
        }
    } catch (e) {}
}

async function pingAVD() {
    await ensureLoopbackDnrClear();

    const doPing = async () => {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 800);
        try {
            return await fetch(`${AVD_BASE_URL}/ping`, {
                method: 'GET',
                signal: controller.signal
            });
        } finally {
            clearTimeout(timeoutId);
        }
    };

    try {
        let res = await doPing();
        if (res.status === 403 && chrome.declarativeNetRequest) {
            await clearAllSessionDnrRules();
            res = await doPing();
        }

        let data = {};
        try {
            if (typeof res.text === 'function') {
                const rawText = await res.text();
                if (rawText) data = JSON.parse(rawText);
            } else if (typeof res.json === 'function') {
                data = (await res.json()) || {};
            }
        } catch (e) {}

        return {
            ...data,
            online: !!res.ok,
            httpStatus: res.status,
            cookiesSupported: data?.cookiesSupported === true
        };
    } catch (e) {
        return {
            online: false,
            networkError: true,
            cookiesSupported: false
        };
    }
}

function isXOrTwitterHost(hostname = '') {
    const host = String(hostname || '').toLowerCase();
    return (
        host === 'x.com' ||
        host.endsWith('.x.com') ||
        host === 'twitter.com' ||
        host.endsWith('.twitter.com')
    );
}

function getCookieQueryUrls(pageUrl) {
    try {
        const parsed = new URL(pageUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return [];
        }
        const urls = [parsed.href];
        if (isXOrTwitterHost(parsed.hostname)) {
            urls.push('https://x.com/', 'https://twitter.com/');
        }
        return [...new Set(urls)];
    } catch (e) {
        return [];
    }
}

function getCookiesApi() {
    if (typeof globalThis.browser !== 'undefined' && globalThis.browser?.cookies?.getAll) {
        return globalThis.browser.cookies;
    }
    if (typeof chrome !== 'undefined' && chrome?.cookies?.getAll) {
        return chrome.cookies;
    }
    return null;
}

async function resolveCookieStoreId(tab, cookiesApi) {
    if (!tab || !cookiesApi) return null;
    if (typeof tab.cookieStoreId === 'string' && tab.cookieStoreId) {
        return tab.cookieStoreId;
    }
    if (tab.incognito && typeof tab.id === 'number' && typeof cookiesApi.getAllCookieStores === 'function') {
        try {
            const stores = await cookiesApi.getAllCookieStores();
            const match = (stores || []).find(s => Array.isArray(s?.tabIds) && s.tabIds.includes(tab.id));
            if (match?.id) return match.id;
        } catch (e) {}
    }
    return null;
}

async function fetchCookiesForUrl(cookiesApi, targetUrl, storeId = null) {
    const query = storeId ? { url: targetUrl, storeId } : { url: targetUrl };
    try {
        const cookies = await cookiesApi.getAll(query);
        return Array.isArray(cookies) ? cookies : [];
    } catch (e) {
        if (storeId) {
            try {
                const fallback = await cookiesApi.getAll({ url: targetUrl });
                return Array.isArray(fallback) ? fallback : [];
            } catch (fallbackErr) {
                return [];
            }
        }
        return [];
    }
}

async function collectPageCookies(pageUrl, tab = null) {
    const cookiesApi = getCookiesApi();
    if (!cookiesApi) return [];

    const queryUrls = getCookieQueryUrls(pageUrl);
    if (queryUrls.length === 0) return [];

    const storeId = await resolveCookieStoreId(tab, cookiesApi);
    const nowSec = Date.now() / 1000;
    const deduped = new Map();

    for (const queryUrl of queryUrls) {
        const batch = await fetchCookiesForUrl(cookiesApi, queryUrl, storeId);
        for (const cookie of batch) {
            if (!cookie || typeof cookie.name !== 'string' || !cookie.name) continue;
            if (typeof cookie.value !== 'string') continue;
            if (cookie.expirationDate && cookie.expirationDate < nowSec) continue;

            const domain = typeof cookie.domain === 'string' ? cookie.domain : '';
            const path = typeof cookie.path === 'string' && cookie.path ? cookie.path : '/';
            const dedupKey = `${domain}\0${path}\0${cookie.name}`;
            if (deduped.has(dedupKey)) continue;

            const mapped = {
                domain,
                hostOnly: typeof cookie.hostOnly === 'boolean' ? cookie.hostOnly : !domain.startsWith('.'),
                path,
                secure: Boolean(cookie.secure)
            };
            if (!cookie.session && typeof cookie.expirationDate === 'number' && Number.isFinite(cookie.expirationDate) && cookie.expirationDate > 0) {
                mapped.expirationDate = cookie.expirationDate;
            }
            mapped.name = cookie.name;
            mapped.value = cookie.value;

            deduped.set(dedupKey, mapped);
        }
    }

    return Array.from(deduped.values());
}

function isLikelyDirectMediaUrl(url) {
    return isM3U8Url(url) || isDirectMediaUrl(url) || isSegmentUrl(url);
}

function stripUrlHash(url) {
    try {
        const parsed = new URL(url);
        parsed.hash = '';
        return parsed.href;
    } catch (e) {
        return '';
    }
}

function shouldAttachCookiesForAvd({ url, referer = '', isPageDownload }, tabUrl = '') {
    if (!url || isLikelyDirectMediaUrl(url)) return false;
    if (typeof isPageDownload === 'boolean') return isPageDownload;
    const normUrl = stripUrlHash(url);
    if (!normUrl) return false;
    if (tabUrl && normUrl === stripUrlHash(tabUrl)) return true;
    if (referer && normUrl === stripUrlHash(referer)) return true;
    return false;
}

function buildAvdProtocolFallback(url, format, title, referer) {
    // Cold-launch via avd:// protocol only — never include cookies in protocol URLs
    const params = new URLSearchParams({ url, format });
    if (title) params.set('title', title);
    if (referer) params.set('referer', referer);
    return { ok: true, protocolUrl: `avd://download?${params.toString()}` };
}

async function sendToAVD({ url, title = '', format = 'auto', referer = '', includeCookies = false, tab = null }) {
    if (!url || typeof url !== 'string') {
        return { ok: false, error: 'Missing media URL' };
    }
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return { ok: false, error: 'Unsupported URL protocol' };
        }
    } catch (e) {
        return { ok: false, error: 'Invalid media URL' };
    }

    const safeFormat = AVD_ALLOWED_FORMATS.has(format) ? format : 'auto';
    const safeTitle = typeof title === 'string' ? title : '';
    const safeReferer = typeof referer === 'string' ? referer : '';
    const attachCookies = includeCookies === true && !isLikelyDirectMediaUrl(url);

    let pageCookies = [];
    if (attachCookies) {
        const pingRes = await pingAVD();
        if (!pingRes.online && pingRes.networkError) {
            return buildAvdProtocolFallback(url, safeFormat, safeTitle, safeReferer);
        }
        if (pingRes.online && pingRes.cookiesSupported) {
            pageCookies = await collectPageCookies(url, tab);
        }
    } else {
        await ensureLoopbackDnrClear();
    }

    const payload = {
        url,
        title: safeTitle,
        format: safeFormat,
        referer: safeReferer
    };
    if (pageCookies.length > 0) {
        payload.cookies = pageCookies;
    }

    const postOnce = async () => {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 2500);
        try {
            const res = await fetch(`${AVD_BASE_URL}/download`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
                signal: controller.signal
            });

            let data = {};
            let rawText = '';
            try {
                rawText = await res.text();
                if (rawText) {
                    data = JSON.parse(rawText);
                }
            } catch (e) {}

            return { res, data, rawText };
        } finally {
            clearTimeout(timeoutId);
        }
    };

    try {
        let { res, data, rawText } = await postOnce();

        // Retry once if a stale DNR rule forged a non-extension Origin
        if (res.status === 403 && chrome.declarativeNetRequest) {
            await clearAllSessionDnrRules();
            ({ res, data, rawText } = await postOnce());
        }

        if (res.ok) {
            return { ok: true, httpStatus: res.status, ...data };
        }
        return {
            ok: false,
            httpStatus: res.status,
            error: data.error || rawText || `HTTP ${res.status}`,
            ...data
        };
    } catch (e) {
        return buildAvdProtocolFallback(url, safeFormat, safeTitle, safeReferer);
    }
}

async function launchAVDProtocol(protocolUrl) {
    try {
        const helperTab = await chrome.tabs.create({ url: protocolUrl, active: false });
        if (helperTab?.id) {
            const helperId = helperTab.id;
            setTimeout(async () => {
                try {
                    await chrome.tabs.remove(helperId);
                } catch (e) {}
            }, 2500);
        }
        return { ok: true, launched: true, protocolUrl };
    } catch (e) {
        return { ok: false, error: e?.message || 'Failed to launch AVD protocol' };
    }
}

async function getTabStreams(tabId) {
    const key = `streams_tab_${tabId}`;
    const result = await chrome.storage.session.get(key);
    return result[key] || [];
}

async function saveTabStreams(tabId, streams) {
    const key = `streams_tab_${tabId}`;
    await chrome.storage.session.set({ [key]: streams });
}

async function getTabRedirects(tabId) {
    const key = `redirects_tab_${tabId}`;
    const result = await chrome.storage.session.get(key);
    return result[key] || {};
}

async function saveTabRedirects(tabId, redirects) {
    const key = `redirects_tab_${tabId}`;
    await chrome.storage.session.set({ [key]: redirects });
}

function resolveCanonicalThroughRedirects(redirects, cUrl) {
    let cur = cUrl;
    const seen = new Set();
    while (cur && redirects[cur] && !seen.has(cur)) {
        seen.add(cur);
        cur = redirects[cur];
    }
    return cur;
}

function collectStreamKeys(stream, redirects = {}, includeMasterVariants = true) {
    const keys = new Set();
    const addKey = (rawUrl) => {
        if (!rawUrl) return;
        const c = rawUrl.includes('://') ? canonicalUrl(rawUrl) : rawUrl.toLowerCase();
        if (!c) return;
        keys.add(c);
        const resolved = resolveCanonicalThroughRedirects(redirects, c);
        if (resolved) keys.add(resolved);
    };

    addKey(stream.masterUrl);
    if (Array.isArray(stream.aliases)) {
        for (const a of stream.aliases) addKey(a);
    }
    if (Array.isArray(stream.variants) && (!stream.isMaster || includeMasterVariants)) {
        for (const v of stream.variants) {
            if (!stream.isMaster || !v.isAudio || stream.mediaType === 'audio') {
                addKey(v.url);
            }
        }
    }
    return keys;
}

function streamsShareIdentity(a, b, redirects = {}) {
    if (!a || !b) return false;
    if (a.id && b.id && a.id === b.id) return true;
    if (a.mediaGroupId && b.mediaGroupId && a.mediaGroupId === b.mediaGroupId) return true;
    const includeVariants = !(a.isMaster && b.isMaster);
    const keysA = collectStreamKeys(a, redirects, includeVariants);
    const keysB = collectStreamKeys(b, redirects, includeVariants);
    for (const k of keysA) {
        if (keysB.has(k)) return true;
    }
    return false;
}

function getVariantSortScore(v) {
    if (!v || v.isAudio) return -1;
    const resStr = v.resolution || v.resolutionLabel || '';
    const dimMatch = resStr.match(/(\d+)x(\d+)/i);
    if (dimMatch) {
        return parseInt(dimMatch[1], 10) * parseInt(dimMatch[2], 10) * 1000 + (v.bandwidth || 0);
    }
    const pMatch = resStr.match(/(\d+)p/i);
    if (pMatch) {
        const p = parseInt(pMatch[1], 10);
        return p * p * 1000 + (v.bandwidth || 0);
    }
    return v.bandwidth || 0;
}

function sortVariantsByQuality(variants) {
    if (!Array.isArray(variants)) return [];
    const video = variants.filter(v => !v.isAudio).sort((a, b) => getVariantSortScore(b) - getVariantSortScore(a));
    const audio = variants.filter(v => v.isAudio).sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
    return [...video, ...audio];
}

function mergeStreamEntries(existing, incoming, redirects = {}) {
    const existingKeys = collectStreamKeys(existing, redirects, false);
    const incomingKeys = collectStreamKeys(incoming, redirects, false);
    const mergedAliases = [...new Set([...existingKeys, ...incomingKeys])];

    // Prefer master over non-master; otherwise prefer post-redirect final URL over pre-redirect URL
    const existingC = canonicalUrl(existing.masterUrl);
    const incomingC = canonicalUrl(incoming.masterUrl);
    const existingRedirectsToIncoming = resolveCanonicalThroughRedirects(redirects, existingC) === incomingC && existingC !== incomingC;
    const incomingRedirectsToExisting = resolveCanonicalThroughRedirects(redirects, incomingC) === existingC && existingC !== incomingC;

    let primary = existing;
    let secondary = incoming;

    if (!existing.isMaster && incoming.isMaster) {
        primary = incoming;
        secondary = existing;
    } else if (existingRedirectsToIncoming) {
        primary = incoming;
        secondary = existing;
    } else if (incomingRedirectsToExisting) {
        primary = existing;
        secondary = incoming;
    } else {
        const exBytes = existing.variants?.[0]?.estimatedBytes || 0;
        const inBytes = incoming.variants?.[0]?.estimatedBytes || 0;
        if (exBytes === 0 && inBytes > 0) {
            primary = incoming;
            secondary = existing;
        }
    }

    const merged = structuredClone(primary);
    merged.aliases = mergedAliases;
    merged.discoveredAt = Math.max(existing.discoveredAt || 0, incoming.discoveredAt || 0) || Date.now();
    if (!merged.mediaGroupId && secondary.mediaGroupId) {
        merged.mediaGroupId = secondary.mediaGroupId;
    }

    if ((!merged.duration || merged.duration === 0) && secondary.duration > 0) {
        merged.duration = secondary.duration;
        merged.formattedDuration = secondary.formattedDuration;
    }

    if (merged.isMaster && Array.isArray(secondary.variants)) {
        for (const secV of secondary.variants) {
            const secC = canonicalUrl(secV.url);
            const matchV = merged.variants.find(v => canonicalUrl(v.url) === secC);
            if (matchV) {
                if ((!matchV.estimatedBytes || matchV.estimatedBytes === 0) && secV.estimatedBytes > 0) {
                    matchV.estimatedBytes = secV.estimatedBytes;
                    matchV.formattedSize = secV.formattedSize;
                }
                if ((!matchV.resolution || matchV.resolution.includes('~')) && secV.resolution) {
                    matchV.resolution = secV.resolution;
                    matchV.resolutionLabel = secV.resolutionLabel;
                }
            } else if (secV.url) {
                merged.variants.push(structuredClone(secV));
            }
        }
        merged.variants = sortVariantsByQuality(merged.variants);
    } else if (merged.mediaGroupId && secondary.mediaGroupId && merged.mediaGroupId === secondary.mediaGroupId) {
        // Two non-master renditions belonging to the same video (e.g. 360p & 720p): bundle as chips
        const combined = [...(merged.variants || [])];
        for (const secV of secondary.variants || []) {
            const secC = canonicalUrl(secV.url);
            const matchV = combined.find(v => canonicalUrl(v.url) === secC);
            if (matchV) {
                if ((!matchV.estimatedBytes || matchV.estimatedBytes === 0) && secV.estimatedBytes > 0) {
                    matchV.estimatedBytes = secV.estimatedBytes;
                    matchV.formattedSize = secV.formattedSize;
                }
                if (!matchV.resolution && secV.resolution) {
                    matchV.resolution = secV.resolution;
                    matchV.resolutionLabel = secV.resolutionLabel;
                }
            } else if (secV.url) {
                combined.push(structuredClone(secV));
            }
        }
        merged.variants = sortVariantsByQuality(combined);
        if (merged.variants.some(v => !v.isAudio)) {
            merged.mediaType = 'video';
        }
        const topVideo = merged.variants.find(v => !v.isAudio) || merged.variants[0];
        if (topVideo?.url) {
            merged.masterUrl = topVideo.url;
        }
    } else if (merged.variants?.[0] && secondary.variants?.[0]) {
        const mv = merged.variants[0];
        const sv = secondary.variants[0];

        if ((!mv.estimatedBytes || mv.estimatedBytes === 0) && sv.estimatedBytes > 0) {
            mv.estimatedBytes = sv.estimatedBytes;
            mv.formattedSize = sv.formattedSize;
        }
        if (!mv.resolution && sv.resolution) {
            mv.resolution = sv.resolution;
            mv.resolutionLabel = sv.resolutionLabel;
        }
        if ((!mv.duration || mv.duration === 0) && (sv.duration > 0 || merged.duration > 0)) {
            mv.duration = sv.duration || merged.duration;
            mv.formattedDuration = formatDuration(mv.duration);
        }
        if (mv.estimatedBytes > 0 && (mv.duration || merged.duration) > 0) {
            const dur = mv.duration || merged.duration;
            mv.bandwidth = Math.round((mv.estimatedBytes * 8) / dur);
            mv.formattedBitrate = formatBitrate(mv.bandwidth);
        }
        if (!merged.fileName && secondary.fileName) {
            merged.fileName = secondary.fileName;
            merged.title = secondary.fileName;
        }
    }

    if (merged.masterUrl) {
        try {
            merged.origin = new URL(merged.masterUrl).hostname;
        } catch (e) {}
    }

    return merged;
}

function deduplicateStreams(streams, redirects = {}) {
    const out = [];
    for (const s of streams) {
        const idx = out.findIndex(existing => streamsShareIdentity(existing, s, redirects));
        if (idx >= 0) {
            out[idx] = mergeStreamEntries(out[idx], s, redirects);
        } else {
            out.push(s);
        }
    }
    return out;
}

async function clearTabStreams(tabId, { markYouTubeCleared = false } = {}) {
    if (markYouTubeCleared) {
        try {
            const lastKey = `yt_last_vid_${tabId}`;
            const prev = await chrome.storage.session.get(lastKey);
            if (prev[lastKey]) {
                await chrome.storage.session.set({ [`yt_cleared_vid_${tabId}`]: prev[lastKey] });
            }
        } catch (e) {}
    }
    const keys = [
        `streams_tab_${tabId}`,
        `origin_tab_${tabId}`,
        `midpage_tab_${tabId}`,
        `redirects_tab_${tabId}`,
        `yt_last_vid_${tabId}`
    ];
    if (!markYouTubeCleared) {
        keys.push(`yt_cleared_vid_${tabId}`);
    }
    await chrome.storage.session.remove(keys);
    await clearTabDnrRule(tabId);
    for (const key of pendingUrls) {
        if (key.startsWith(`${tabId}_`)) {
            pendingUrls.delete(key);
        }
    }
    try {
        await chrome.action.setBadgeText({ tabId, text: '' });
    } catch (e) {}
}

async function clearAllSessionData() {
    pendingUrls.clear();
    const allSession = await chrome.storage.session.get(null);
    const keysToRemove = Object.keys(allSession).filter(k =>
        k.startsWith('streams_tab_') ||
        k.startsWith('origin_tab_') ||
        k.startsWith('midpage_tab_') ||
        k.startsWith('redirects_tab_') ||
        k.startsWith('yt_last_vid_') ||
        k.startsWith('yt_cleared_vid_')
    );
    if (keysToRemove.length > 0) {
        await chrome.storage.session.remove(keysToRemove);
    }
    await clearAllSessionDnrRules();
}

function buildYouTubeVideoStream(pageUrl, pageTitle = '') {
    const yt = getYouTubeVideoInfo(pageUrl);
    if (!yt.isVideoPage) return null;

    let origin = 'www.youtube.com';
    try {
        origin = new URL(pageUrl).hostname || origin;
    } catch (e) {}

    const cleanTitle = String(pageTitle || '').replace(/\s*-\s*YouTube\s*$/i, '').trim();
    const mediaGroupId = `yt_${yt.videoId}`;

    return {
        id: generateMediaId(`yt:${yt.videoId}`),
        mediaGroupId,
        masterUrl: pageUrl,
        aliases: [canonicalUrl(pageUrl)],
        isMaster: false,
        isHls: false,
        isPageLink: true,
        mediaFormat: 'VIDEO',
        fileName: '',
        mediaType: 'video',
        title: cleanTitle || 'YouTube Video',
        origin,
        duration: 0,
        formattedDuration: 'Unknown',
        isLive: false,
        variants: [
            {
                url: pageUrl,
                resolution: null,
                resolutionLabel: 'YouTube Video',
                bandwidth: 0,
                duration: 0,
                formattedDuration: 'Unknown',
                estimatedBytes: 0,
                formattedSize: 'Unknown size',
                formattedBitrate: '',
                isAudio: false
            }
        ],
        discoveredAt: Date.now()
    };
}

async function syncYouTubeTabState(tabId, pageUrl, pageTitle = '', options = {}) {
    const yt = getYouTubeVideoInfo(pageUrl);
    if (!yt.isYouTube || !tabId || tabId < 0) {
        return { handled: false };
    }

    const startEpoch = await getTeardownEpoch();
    const check = await isSnifferEnabledForTab(tabId, pageUrl);
    if (!check.active) {
        return { handled: true, active: false, changed: false, streams: [] };
    }

    const result = await enqueueTabUpdate(tabId, async () => {
        const currentEpoch = await getTeardownEpoch();
        const postCheck = await isSnifferEnabledForTab(tabId, pageUrl);
        if (!postCheck.active || currentEpoch !== startEpoch) {
            return { handled: true, active: false, changed: false, streams: [] };
        }

        const lastKey = `yt_last_vid_${tabId}`;
        const clearedKey = `yt_cleared_vid_${tabId}`;
        const sessionMeta = await chrome.storage.session.get([lastKey, clearedKey]);
        const currentStreams = await getTabStreams(tabId);

        if (!yt.isVideoPage) {
            await chrome.storage.session.remove([
                `streams_tab_${tabId}`,
                `redirects_tab_${tabId}`,
                `midpage_tab_${tabId}`,
                lastKey,
                clearedKey
            ]);
            const hadStreams = currentStreams.length > 0;
            return {
                handled: true,
                active: true,
                changed: hadStreams,
                streams: [],
                newStream: null,
                hideIfEmpty: hadStreams,
                settings: postCheck.settings
            };
        }

        const expectedGroup = `yt_${yt.videoId}`;
        const prevCleared = options.resetCleared ? '' : (sessionMeta[clearedKey] || '');
        if (options.resetCleared) {
            await chrome.storage.session.remove(clearedKey);
        } else if (prevCleared && prevCleared === yt.videoId) {
            return {
                handled: true,
                active: true,
                changed: false,
                streams: currentStreams,
                newStream: null,
                settings: postCheck.settings
            };
        }

        const existing = currentStreams.find(s => s.isPageLink && s.mediaGroupId === expectedGroup);
        if (existing && currentStreams.length === 1) {
            let updated = false;
            const cleanTitle = String(pageTitle || '').replace(/\s*-\s*YouTube\s*$/i, '').trim();
            if (cleanTitle && (!existing.title || existing.title === 'YouTube Video') && existing.title !== cleanTitle) {
                existing.title = cleanTitle;
                updated = true;
            }
            if (existing.masterUrl !== pageUrl) {
                existing.masterUrl = pageUrl;
                existing.aliases = [...new Set([...(existing.aliases || []), canonicalUrl(pageUrl)].filter(Boolean))];
                if (existing.variants?.[0]) {
                    existing.variants[0].url = pageUrl;
                }
                updated = true;
            }
            if (prevCleared && prevCleared !== yt.videoId) {
                await chrome.storage.session.remove(clearedKey);
            }
            await chrome.storage.session.set({ [lastKey]: yt.videoId });
            if (updated) {
                await saveTabStreams(tabId, currentStreams);
            }
            return {
                handled: true,
                active: true,
                changed: updated,
                streams: currentStreams,
                newStream: null,
                settings: postCheck.settings
            };
        }

        const ytStream = buildYouTubeVideoStream(pageUrl, pageTitle);
        const nextStreams = ytStream ? [ytStream] : [];
        await saveTabStreams(tabId, nextStreams);
        await chrome.storage.session.set({ [lastKey]: yt.videoId });
        await chrome.storage.session.remove([clearedKey, `midpage_tab_${tabId}`]);

        return {
            handled: true,
            active: true,
            changed: true,
            streams: nextStreams,
            newStream: ytStream,
            settings: postCheck.settings
        };
    });

    if (result.handled && result.active && result.changed) {
        await updateTabActionAppearance(tabId, pageUrl, result.settings, result.streams.length);
        if (!options.skipBroadcast) {
            await broadcastStreamsToTab(
                tabId,
                result.streams,
                result.newStream || null,
                result.settings.autoShowPanel,
                result.settings.avdEnabled,
                { hideIfEmpty: !!result.hideIfEmpty }
            );
        }
    }

    return result;
}

async function updateTabActionAppearance(tabId, url, settings, streamCount = 0) {
    try {
        if (!settings.globalEnabled) {
            await chrome.action.setIcon({ tabId, path: ICON_OFF });
            await chrome.action.setBadgeText({ tabId, text: '' });
            await chrome.action.setTitle({ tabId, title: 'M3U8 Sniffer — Off' });
            return;
        }

        const { inspectable, hostname, siteEnabled } = evaluateUrlStatus(url, settings);
        if (!inspectable) {
            await chrome.action.setIcon({ tabId, path: ICON_OFF });
            await chrome.action.setBadgeText({ tabId, text: '' });
            await chrome.action.setTitle({ tabId, title: 'M3U8 Sniffer — Unavailable on this page' });
            return;
        }

        if (!siteEnabled) {
            await chrome.action.setIcon({ tabId, path: ICON_OFF });
            await chrome.action.setBadgeText({ tabId, text: '' });
            await chrome.action.setTitle({ tabId, title: `M3U8 Sniffer — Paused on ${hostname}` });
            return;
        }

        await chrome.action.setIcon({ tabId, path: ICON_ON });
        await chrome.action.setTitle({ tabId, title: 'M3U8 Sniffer — Active' });
        if (streamCount > 0) {
            await chrome.action.setBadgeText({ tabId, text: String(streamCount) });
            await chrome.action.setBadgeBackgroundColor({ tabId, color: '#6366f1' });
            if (typeof chrome.action.setBadgeTextColor === 'function') {
                await chrome.action.setBadgeTextColor({ tabId, color: '#ffffff' });
            }
        } else {
            await chrome.action.setBadgeText({ tabId, text: '' });
        }
    } catch (e) {}
}

async function syncGlobalActionDefaults(globalEnabled) {
    try {
        await chrome.action.setIcon({ path: globalEnabled ? ICON_ON : ICON_OFF });
        await chrome.action.setTitle({ title: globalEnabled ? 'M3U8 Sniffer — Active' : 'M3U8 Sniffer — Off' });
        if (!globalEnabled) {
            await chrome.action.setBadgeText({ text: '' });
        }
    } catch (e) {}
}

async function teardownTab(tabId) {
    try {
        await chrome.tabs.sendMessage(tabId, { type: 'TEARDOWN_SNIFFER' });
    } catch (e) {}
    await clearTabStreams(tabId);
}

async function ensureContentScriptInjected(tabId) {
    if (!tabId || tabId < 0) return false;
    try {
        const tab = await chrome.tabs.get(tabId);
        if (!tab || !isInspectableUrl(tab.url)) return false;

        // If already running, ping responds cleanly without needing re-injection
        try {
            const ping = await chrome.tabs.sendMessage(tabId, { type: 'PING_SNIFFER' }, { frameId: 0 });
            if (ping && ping.alive) {
                return true;
            }
        } catch (e) {}

        await chrome.scripting.executeScript({
            target: { tabId, allFrames: true },
            files: ['content/content.js']
        });
        return true;
    } catch (e) {
        return false;
    }
}

async function setGlobalEnabledState(enabled, activeTabId = null) {
    await chrome.storage.local.set({ [STORAGE_KEYS.GLOBAL_ENABLED]: !!enabled });
    await bumpTeardownEpoch();

    if (!enabled) {
        await syncContentScriptRegistration();
        await clearAllSessionData();
        await syncGlobalActionDefaults(false);

        const tabs = await chrome.tabs.query({});
        await Promise.all(tabs.map(async (tab) => {
            if (!tab.id) return;
            try {
                await chrome.tabs.sendMessage(tab.id, { type: 'TEARDOWN_SNIFFER' });
            } catch (e) {}
            try {
                await chrome.action.setIcon({ tabId: tab.id, path: ICON_OFF });
                await chrome.action.setBadgeText({ tabId: tab.id, text: '' });
                await chrome.action.setTitle({ tabId: tab.id, title: 'M3U8 Sniffer — Off' });
            } catch (e) {}
        }));
    } else {
        const settings = await getSettings();
        await syncContentScriptRegistration();
        await syncGlobalActionDefaults(true);

        const tabs = await chrome.tabs.query({});
        await Promise.all(tabs.map(async (tab) => {
            if (!tab.id) return;
            const streams = await getTabStreams(tab.id);
            await updateTabActionAppearance(tab.id, tab.url || '', settings, streams.length);
        }));

        if (activeTabId) {
            const check = await isSnifferEnabledForTab(activeTabId);
            if (check.active) {
                const injected = await ensureContentScriptInjected(activeTabId);
                if (getYouTubeVideoInfo(check.url).isYouTube) {
                    await syncYouTubeTabState(activeTabId, check.url, '', { resetCleared: true });
                } else if (injected) {
                    const streams = await getTabStreams(activeTabId);
                    if (streams.length === 0) {
                        await chrome.storage.session.set({ [`midpage_tab_${activeTabId}`]: true });
                    }
                    try {
                        await chrome.tabs.sendMessage(activeTabId, { type: 'RESCAN_MEDIA' });
                    } catch (e) {}
                }
            }
        }
    }
}

async function setSiteEnabledState(hostname, enabled, activeTabId = null) {
    const cleanHost = String(hostname || '').trim().toLowerCase();
    if (!cleanHost) return;

    const settings = await getSettings();
    const disabledSet = new Set(settings.disabledSites);

    if (enabled) {
        disabledSet.delete(cleanHost);
    } else {
        disabledSet.add(cleanHost);
    }

    const nextDisabled = [...disabledSet];
    await chrome.storage.local.set({ [STORAGE_KEYS.DISABLED_SITES]: nextDisabled });
    await bumpTeardownEpoch();
    await syncContentScriptRegistration();

    const nextSettings = { ...settings, disabledSites: nextDisabled };
    const tabs = await chrome.tabs.query({});

    await Promise.all(tabs.map(async (tab) => {
        if (!tab.id) return;
        const tabHost = extractHostname(tab.url || '');
        if (tabHost !== cleanHost) return;

        if (!enabled) {
            await teardownTab(tab.id);
            await updateTabActionAppearance(tab.id, tab.url || '', nextSettings, 0);
        } else if (nextSettings.globalEnabled) {
            if (tab.id === activeTabId && getYouTubeVideoInfo(tab.url || '').isYouTube) {
                const injected = await ensureContentScriptInjected(tab.id);
                await syncYouTubeTabState(tab.id, tab.url || '', tab.title || '', { resetCleared: true, skipBroadcast: !injected });
                const streams = await getTabStreams(tab.id);
                await updateTabActionAppearance(tab.id, tab.url || '', nextSettings, streams.length);
                return;
            }
            const streams = await getTabStreams(tab.id);
            await updateTabActionAppearance(tab.id, tab.url || '', nextSettings, streams.length);
            if (tab.id === activeTabId) {
                const injected = await ensureContentScriptInjected(tab.id);
                if (injected) {
                    if (streams.length === 0) {
                        await chrome.storage.session.set({ [`midpage_tab_${tab.id}`]: true });
                    }
                    try {
                        await chrome.tabs.sendMessage(tab.id, { type: 'RESCAN_MEDIA' });
                    } catch (e) {}
                }
            }
        }
    }));
}

async function getPopupState(tabId) {
    const settings = await getSettings();
    let tab = null;
    if (tabId) {
        try {
            tab = await chrome.tabs.get(tabId);
        } catch (e) {}
    }

    const tabUrl = tab?.url || '';
    const { inspectable, hostname, siteEnabled, active } = evaluateUrlStatus(tabUrl, settings);
    const hostPermissionGranted = settings.globalEnabled && inspectable
        ? await hasHostPermissionForUrl(tabUrl)
        : true;
    let streams = [];
    let midpage = false;
    let panelVisible = false;
    let panelMinimized = false;

    if (active && tab?.id && hostPermissionGranted) {
        if (getYouTubeVideoInfo(tabUrl).isYouTube) {
            await syncYouTubeTabState(tab.id, tabUrl, tab?.title || '');
        }
        streams = await getTabStreams(tab.id);
        const sessionInfo = await chrome.storage.session.get(`midpage_tab_${tab.id}`);
        midpage = !!sessionInfo[`midpage_tab_${tab.id}`];

        try {
            const panelStatus = await chrome.tabs.sendMessage(tab.id, { type: 'GET_PANEL_STATUS' }, { frameId: 0 });
            if (panelStatus) {
                panelVisible = !!panelStatus.visible;
                panelMinimized = !!panelStatus.minimized;
            }
        } catch (e) {}
    }

    await updateTabActionAppearance(tab?.id || tabId, tabUrl, settings, streams.length);

    return {
        globalEnabled: settings.globalEnabled,
        autoShowPanel: settings.autoShowPanel,
        avdEnabled: settings.avdEnabled,
        avdSendCookies: settings.avdSendCookies,
        disabledSites: settings.disabledSites,
        tabId: tab?.id || tabId || null,
        tabUrl,
        tabTitle: tab?.title || '',
        hostname,
        inspectable,
        siteEnabled,
        hostPermissionGranted,
        activeForTab: active,
        streamsCount: streams.length,
        panelVisible,
        panelMinimized,
        needsReloadHint: hostPermissionGranted && active && streams.length === 0 && midpage
    };
}

function isM3U8Url(url) {
    if (!url || typeof url !== 'string') return false;
    try {
        const parsed = new URL(url);
        if (parsed.protocol === 'chrome-extension:' || parsed.protocol === 'moz-extension:' || parsed.protocol === 'chrome:' || parsed.protocol === 'about:') {
            return false;
        }

        const pathLower = parsed.pathname.toLowerCase();
        if (pathLower.includes('.m3u8')) {
            if (pathLower.endsWith('.ts') || pathLower.endsWith('.m4s') || pathLower.endsWith('.aac')) {
                return false;
            }
            return true;
        }

        if (parsed.search.toLowerCase().includes('.m3u8') || parsed.search.toLowerCase().includes('format=m3u8')) {
            return true;
        }

        return false;
    } catch (e) {
        return false;
    }
}

function isHlsContentType(contentType = '') {
    const ct = contentType.split(';')[0].trim().toLowerCase();
    return (
        ct === 'application/vnd.apple.mpegurl' ||
        ct === 'application/x-mpegurl' ||
        ct === 'application/mpegurl' ||
        ct === 'audio/mpegurl' ||
        ct === 'audio/x-mpegurl'
    );
}

function isRejectedNonMediaContentType(contentType = '') {
    const ct = contentType.split(';')[0].trim().toLowerCase();
    if (!ct) return false;
    return (
        ct.startsWith('text/') ||
        ct.startsWith('image/') ||
        ct.startsWith('font/') ||
        ct === 'video/mp2t' ||
        ct === 'video/vnd.dlna.mpeg-tts' ||
        ct === 'application/json' ||
        ct === 'application/javascript' ||
        ct === 'application/xml' ||
        ct === 'application/xhtml+xml' ||
        ct === 'application/pdf'
    );
}

function extractHeaderMeta(details) {
    const headers = details.responseHeaders || [];
    let contentType = '';
    let contentRange = '';
    let contentLength = 0;
    let contentDisposition = '';

    for (const h of headers) {
        const name = (h.name || '').toLowerCase();
        const val = h.value || '';
        if (name === 'content-type') contentType = val;
        else if (name === 'content-range') contentRange = val;
        else if (name === 'content-length') contentLength = parseInt(val, 10) || 0;
        else if (name === 'content-disposition') contentDisposition = val;
    }

    const rangeTotal = parseContentRangeTotal(contentRange);
    const totalBytes = rangeTotal || (details.statusCode === 200 ? contentLength : 0);
    const fileName = extractFilenameFromDisposition(contentDisposition);

    return { contentType, totalBytes, fileName };
}

async function broadcastStreamsToTab(tabId, streams, newStream, autoShowPanel, avdEnabled = undefined, extraOptions = {}) {
    const resolvedAvd = typeof avdEnabled === 'boolean' ? avdEnabled : (await getSettings()).avdEnabled;
    const payload = {
        type: 'STREAMS_UPDATED',
        streams,
        newStream,
        totalCount: streams.length,
        autoShowPanel,
        avdEnabled: resolvedAvd,
        hideIfEmpty: !!extraOptions.hideIfEmpty
    };

    try {
        await chrome.tabs.sendMessage(tabId, payload, { frameId: 0 });
    } catch (e) {
        const injected = await ensureContentScriptInjected(tabId);
        if (injected) {
            try {
                await chrome.tabs.sendMessage(tabId, payload, { frameId: 0 });
            } catch (err) {}
        }
    }
}

// Process an intercepted or inspected M3U8 URL
async function processStreamUrl(tabId, url, pageTitle = '', pageUrl = '', forceHls = false) {
    if (!tabId || tabId < 0 || (!forceHls && !isM3U8Url(url))) return;
    if (getYouTubeVideoInfo(url).isYouTube || getYouTubeVideoInfo(pageUrl).isYouTube) return;

    const status = await isSnifferEnabledForTab(tabId, pageUrl);
    if (!status.active || getYouTubeVideoInfo(status.url).isYouTube) return;

    const effectivePageUrl = pageUrl || status.url;
    const startEpoch = await getTeardownEpoch();

    const redirects = await getTabRedirects(tabId);
    const rawCanonical = canonicalUrl(url);
    const resolvedCanonical = resolveCanonicalThroughRedirects(redirects, rawCanonical);
    const cacheKey = `${tabId}_${resolvedCanonical}`;
    if (pendingUrls.has(cacheKey)) return;

    // Check if this exact URL (or its redirect target / parent Master variant) is already known
    const existingStreams = await getTabStreams(tabId);
    const isAlreadyKnown = existingStreams.some(s => {
        const keys = collectStreamKeys(s, redirects, true);
        return keys.has(rawCanonical) || keys.has(resolvedCanonical);
    });

    if (isAlreadyKnown) return;

    pendingUrls.add(cacheKey);

    try {
        await configureRefererRule(tabId, effectivePageUrl);
        const streamData = await inspectM3U8(url, { title: pageTitle, url: effectivePageUrl });
        if (!streamData) return;

        // Abort if sniffer was turned off or torn down while network inspection was in flight
        const currentEpoch = await getTeardownEpoch();
        const postCheck = await isSnifferEnabledForTab(tabId, effectivePageUrl);
        if (!postCheck.active || currentEpoch !== startEpoch) {
            await clearTabDnrRule(tabId);
            return;
        }

        const updateResult = await enqueueTabUpdate(tabId, async () => {
            const currentRedirects = await getTabRedirects(tabId);
            const list = await getTabStreams(tabId);
            let changed = true;

            // 1. Group by platform mediaGroupId (e.g. Twitter/Bluesky ID or video filename)
            const groupIdx = streamData.mediaGroupId
                ? list.findIndex(s => s.mediaGroupId && s.mediaGroupId === streamData.mediaGroupId)
                : -1;

            if (groupIdx >= 0) {
                const existing = list[groupIdx];

                if (streamData.isMaster) {
                    list[groupIdx] = mergeStreamEntries(existing, streamData, currentRedirects);
                } else if (existing.isMaster) {
                    let addedOrUpdated = false;
                    streamData.variants.forEach(newV => {
                        const newC = canonicalUrl(newV.url);
                        const matchOld = existing.variants.find(v => canonicalUrl(v.url) === newC);
                        if (!matchOld) {
                            existing.variants.push(newV);
                            addedOrUpdated = true;
                        } else if ((!matchOld.estimatedBytes || matchOld.estimatedBytes === 0) && newV.estimatedBytes > 0) {
                            matchOld.estimatedBytes = newV.estimatedBytes;
                            matchOld.formattedSize = newV.formattedSize;
                            addedOrUpdated = true;
                        }
                    });
                    if (addedOrUpdated) {
                        existing.variants = sortVariantsByQuality(existing.variants);
                    }
                    changed = addedOrUpdated;
                } else {
                    const isExistingAudio = existing.mediaType === 'audio';
                    const isIncomingAudio = streamData.mediaType === 'audio';

                    if (isExistingAudio && !isIncomingAudio) {
                        const audioVariant = existing.variants[0];
                        list[groupIdx] = streamData;
                        if (audioVariant && !streamData.variants.some(v => canonicalUrl(v.url) === canonicalUrl(audioVariant.url))) {
                            list[groupIdx].variants.push(audioVariant);
                        }
                    } else if (!isExistingAudio && isIncomingAudio) {
                        let addedAudio = false;
                        streamData.variants.forEach(newV => {
                            if (!existing.variants.some(v => canonicalUrl(v.url) === canonicalUrl(newV.url))) {
                                existing.variants.push(newV);
                                addedAudio = true;
                            }
                        });
                        changed = addedAudio;
                    } else {
                        list[groupIdx] = mergeStreamEntries(existing, streamData, currentRedirects);
                    }
                }

                if (list[groupIdx] && list[groupIdx].variants.some(v => !v.isAudio)) {
                    list[groupIdx].mediaType = 'video';
                }
            } else {
                // 2. Generic deduplication by canonical masterUrl, variants, and redirect aliases
                const duplicateIndex = list.findIndex(s => streamsShareIdentity(s, streamData, currentRedirects));
                if (duplicateIndex >= 0) {
                    list[duplicateIndex] = mergeStreamEntries(list[duplicateIndex], streamData, currentRedirects);
                } else {
                    const matchingSingleIdx = streamData.isMaster
                        ? list.findIndex(s => !s.isMaster && streamData.variants.some(v => canonicalUrl(v.url) === canonicalUrl(s.masterUrl)))
                        : -1;

                    if (matchingSingleIdx >= 0) {
                        list[matchingSingleIdx] = mergeStreamEntries(list[matchingSingleIdx], streamData, currentRedirects);
                    } else {
                        list.push(streamData);
                    }
                }
            }

            if (!changed) {
                return { changed: false, streams: list };
            }

            const deduped = deduplicateStreams(list, currentRedirects);
            await saveTabStreams(tabId, deduped);
            return { changed: true, streams: deduped };
        });

        if (!updateResult.changed) return;

        await chrome.storage.session.remove(`midpage_tab_${tabId}`);
        await updateTabActionAppearance(tabId, effectivePageUrl, postCheck.settings, updateResult.streams.length);
        await broadcastStreamsToTab(tabId, updateResult.streams, streamData, postCheck.settings.autoShowPanel);
    } catch (err) {
        console.warn('M3U8 Sniffer: Stream processing notice:', err?.message || err);
    } finally {
        pendingUrls.delete(cacheKey);
    }
}

// Process a direct or script-proxied progressive media URL (e.g. MP4, WebM, remote_control.php?file=...mp4)
async function processDirectMediaUrl(tabId, url, pageTitle = '', pageUrl = '', headerMeta = {}, pageHints = {}) {
    if (!tabId || tabId < 0 || !url || isSegmentUrl(url)) return;
    if (getYouTubeVideoInfo(url).isYouTube || getYouTubeVideoInfo(pageUrl).isYouTube) return;

    const status = await isSnifferEnabledForTab(tabId, pageUrl);
    if (!status.active || getYouTubeVideoInfo(status.url).isYouTube) return;

    const effectivePageUrl = pageUrl || status.url;
    const startEpoch = await getTeardownEpoch();

    const redirects = await getTabRedirects(tabId);
    const rawCanonical = canonicalUrl(url);
    const resolvedCanonical = resolveCanonicalThroughRedirects(redirects, rawCanonical);
    const cacheKey = `${tabId}_direct_${resolvedCanonical}`;

    // Fast path: if already known in storage, enrich under lock without spawning another fetch
    const earlyCheck = await enqueueTabUpdate(tabId, async () => {
        const currentRedirects = await getTabRedirects(tabId);
        const list = await getTabStreams(tabId);
        const existingIdx = list.findIndex(s => {
            const keys = collectStreamKeys(s, currentRedirects);
            return keys.has(rawCanonical) || keys.has(resolvedCanonical);
        });

        if (existingIdx < 0) return { found: false };

        const existing = list[existingIdx];
        const variant = existing.variants?.[0];
        let changed = false;

        const mergedAliases = new Set([...(existing.aliases || []), rawCanonical, resolvedCanonical]);
        if (!existing.aliases || mergedAliases.size !== existing.aliases.length) {
            existing.aliases = [...mergedAliases];
            changed = true;
        }

        if (headerMeta.totalBytes > 0 && variant && (!variant.estimatedBytes || variant.estimatedBytes === 0)) {
            variant.estimatedBytes = headerMeta.totalBytes;
            variant.formattedSize = formatFileSize(headerMeta.totalBytes);
            if (existing.duration > 0) {
                variant.bandwidth = Math.round((headerMeta.totalBytes * 8) / existing.duration);
                variant.formattedBitrate = formatBitrate(variant.bandwidth);
            }
            changed = true;
        }
        if (pageHints.duration > 0 && (!existing.duration || existing.duration === 0)) {
            existing.duration = pageHints.duration;
            existing.formattedDuration = formatDuration(pageHints.duration);
            if (variant) {
                variant.duration = pageHints.duration;
                variant.formattedDuration = existing.formattedDuration;
                if (variant.estimatedBytes > 0) {
                    variant.bandwidth = Math.round((variant.estimatedBytes * 8) / pageHints.duration);
                    variant.formattedBitrate = formatBitrate(variant.bandwidth);
                }
            }
            changed = true;
        }
        if (pageHints.resolution && variant && !variant.resolution) {
            variant.resolution = pageHints.resolution;
            variant.resolutionLabel = pageHints.resolution;
            changed = true;
        }

        // Only replace masterUrl if incoming URL is the resolved CDN target (not a pre-redirect URL)
        const existingC = canonicalUrl(existing.masterUrl);
        const isIncomingFinalTarget = resolvedCanonical === rawCanonical && resolveCanonicalThroughRedirects(currentRedirects, existingC) === rawCanonical;
        if (url && existing.masterUrl !== url && (isIncomingFinalTarget || existingC === rawCanonical)) {
            existing.masterUrl = url;
            if (variant) variant.url = url;
            try {
                existing.origin = new URL(url).hostname;
            } catch (e) {}
            changed = true;
        }

        if (changed) {
            const deduped = deduplicateStreams(list, currentRedirects);
            await saveTabStreams(tabId, deduped);
            return { found: true, changed: true, streams: deduped, stream: existing };
        }
        return { found: true, changed: false };
    });

    if (earlyCheck.found) {
        if (earlyCheck.changed) {
            await broadcastStreamsToTab(tabId, earlyCheck.streams, earlyCheck.stream, status.settings.autoShowPanel);
        }
        return;
    }

    if (pendingUrls.has(cacheKey)) return;
    pendingUrls.add(cacheKey);

    try {
        await configureRefererRule(tabId, effectivePageUrl);
        const streamData = await inspectDirectMedia(
            url,
            {
                title: pageTitle,
                url: effectivePageUrl,
                duration: pageHints.duration,
                resolution: pageHints.resolution,
                mediaHint: pageHints.mediaHint
            },
            headerMeta
        );
        if (!streamData) return;

        const currentEpoch = await getTeardownEpoch();
        const postCheck = await isSnifferEnabledForTab(tabId, effectivePageUrl);
        if (!postCheck.active || currentEpoch !== startEpoch) {
            await clearTabDnrRule(tabId);
            return;
        }

        const streams = await enqueueTabUpdate(tabId, async () => {
            const currentRedirects = await getTabRedirects(tabId);
            const list = await getTabStreams(tabId);
            const dupIdx = list.findIndex(s => streamsShareIdentity(s, streamData, currentRedirects));

            if (dupIdx >= 0) {
                list[dupIdx] = mergeStreamEntries(list[dupIdx], streamData, currentRedirects);
            } else {
                list.push(streamData);
            }

            const deduped = deduplicateStreams(list, currentRedirects);
            await saveTabStreams(tabId, deduped);
            return deduped;
        });

        await chrome.storage.session.remove(`midpage_tab_${tabId}`);
        await updateTabActionAppearance(tabId, effectivePageUrl, postCheck.settings, streams.length);
        await broadcastStreamsToTab(tabId, streams, streamData, postCheck.settings.autoShowPanel);
    } catch (err) {
        console.warn('M3U8 Sniffer: Direct media notice:', err?.message || err);
    } finally {
        pendingUrls.delete(cacheKey);
    }
}

// Initialize registration and icons on install / update / browser startup
async function initializeExtensionState() {
    const settings = await getSettings();
    await clearAllSessionDnrRules();
    await syncContentScriptRegistration();
    await syncGlobalActionDefaults(settings.globalEnabled);

    if (!settings.globalEnabled) {
        await clearAllSessionData();
    }

    const tabs = await chrome.tabs.query({});
    await Promise.all(tabs.map(async (tab) => {
        if (!tab.id) return;
        const streams = settings.globalEnabled ? await getTabStreams(tab.id) : [];
        await updateTabActionAppearance(tab.id, tab.url || '', settings, streams.length);
    }));
}

chrome.runtime.onInstalled.addListener(() => {
    initializeExtensionState();
});

chrome.runtime.onStartup.addListener(() => {
    initializeExtensionState();
});

// Intercept network requests (exits immediately when off or non-m3u8)
chrome.webRequest.onBeforeRequest.addListener(
    (details) => {
        const { tabId, url } = details;
        if (tabId < 0 || !isM3U8Url(url)) return;
        if (getYouTubeVideoInfo(url).isYouTube || getYouTubeVideoInfo(details.documentUrl || details.initiator || '').isYouTube) return;

        (async () => {
            let pageTitle = '';
            let pageUrl = '';
            try {
                const tab = await chrome.tabs.get(tabId);
                pageTitle = tab.title || '';
                pageUrl = tab.url || '';
            } catch (e) {
                return;
            }
            if (getYouTubeVideoInfo(pageUrl).isYouTube) return;
            await processStreamUrl(tabId, url, pageTitle, pageUrl);
        })();
    },
    { urls: ['<all_urls>'] }
);

// Intercept HTTP response headers for media elements, direct video/audio files, and disguised streams
chrome.webRequest.onHeadersReceived.addListener(
    (details) => {
        const { tabId, url, statusCode, type } = details;
        if (tabId < 0 || !url || url.startsWith('blob:') || url.startsWith('data:')) return;
        if (statusCode < 200 || statusCode >= 300 || statusCode === 204) return;
        if (isSegmentUrl(url)) return;
        if (getYouTubeVideoInfo(url).isYouTube || getYouTubeVideoInfo(details.documentUrl || details.initiator || '').isYouTube) return;

        const headerMeta = extractHeaderMeta(details);
        if (isRejectedNonMediaContentType(headerMeta.contentType)) return;
        if (statusCode === 200 && headerMeta.totalBytes > 0 && headerMeta.totalBytes < 512) return;

        const isHls = isM3U8Url(url) || isHlsContentType(headerMeta.contentType);
        const ctLower = (headerMeta.contentType || '').split(';')[0].trim().toLowerCase();
        const isDirect = !isHls && (
            type === 'media' ||
            ctLower.startsWith('video/') ||
            ctLower.startsWith('audio/') ||
            isDirectMediaUrl(url, type) ||
            isDirectMediaUrl(headerMeta.fileName ? `https://local/${headerMeta.fileName}` : '', type)
        );

        if (!isHls && !isDirect) return;

        (async () => {
            let pageTitle = '';
            let pageUrl = '';
            try {
                const tab = await chrome.tabs.get(tabId);
                pageTitle = tab.title || '';
                pageUrl = tab.url || '';
            } catch (e) {
                return;
            }
            if (getYouTubeVideoInfo(pageUrl).isYouTube) return;

            if (isHls) {
                await processStreamUrl(tabId, url, pageTitle, pageUrl, true);
            } else {
                await processDirectMediaUrl(tabId, url, pageTitle, pageUrl, headerMeta);
            }
        })();
    },
    { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other'] },
    ['responseHeaders']
);

// Intercept HTTP redirects for media/streams so redirect chains collapse cleanly without duplicate cards
chrome.webRequest.onBeforeRedirect.addListener(
    (details) => {
        const { tabId, url, redirectUrl, type } = details;
        if (tabId < 0 || !url || !redirectUrl || isSegmentUrl(url)) return;
        if (
            getYouTubeVideoInfo(url).isYouTube ||
            getYouTubeVideoInfo(redirectUrl).isYouTube ||
            getYouTubeVideoInfo(details.documentUrl || details.initiator || '').isYouTube
        ) {
            return;
        }

        const isCandidate =
            type === 'media' ||
            isM3U8Url(url) ||
            isDirectMediaUrl(url, type) ||
            isM3U8Url(redirectUrl) ||
            isDirectMediaUrl(redirectUrl, type);
        if (!isCandidate) return;

        (async () => {
            const check = await isSnifferEnabledForTab(tabId);
            if (!check.active || getYouTubeVideoInfo(check.url).isYouTube) return;

            const result = await enqueueTabUpdate(tabId, async () => {
                const redirects = await getTabRedirects(tabId);
                const fromC = canonicalUrl(url);
                const toC = canonicalUrl(redirectUrl);
                let redirectsChanged = false;
                if (fromC && toC && fromC !== toC && redirects[fromC] !== toC) {
                    redirects[fromC] = toC;
                    redirectsChanged = true;
                }
                if (redirectsChanged) {
                    await saveTabRedirects(tabId, redirects);
                }

                const streams = await getTabStreams(tabId);
                let updated = false;
                for (const s of streams) {
                    const keys = collectStreamKeys(s, redirects);
                    if (keys.has(fromC) || canonicalUrl(s.masterUrl) === fromC) {
                        s.aliases = [...new Set([...(s.aliases || []), fromC, toC].filter(Boolean))];
                        s.masterUrl = redirectUrl;
                        try {
                            s.origin = new URL(redirectUrl).hostname;
                        } catch (e) {}
                        updated = true;
                    }
                    if (s.variants) {
                        s.variants.forEach(v => {
                            if (canonicalUrl(v.url) === fromC) {
                                v.url = redirectUrl;
                                updated = true;
                            }
                        });
                    }
                }

                if (updated) {
                    const deduped = deduplicateStreams(streams, redirects);
                    await saveTabStreams(tabId, deduped);
                    return { updated: true, streams: deduped };
                }
                return { updated: false };
            });

            if (result.updated) {
                await updateTabActionAppearance(tabId, check.url, check.settings, result.streams.length);
                await broadcastStreamsToTab(tabId, result.streams, null, check.settings.autoShowPanel);
            }
        })();
    },
    { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other'] }
);

// Handle messages from popup and content scripts
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const senderTabId = sender?.tab?.id;

    // --- Popup Messages ---
    if (message.type === 'POPUP_GET_STATE') {
        (async () => {
            const state = await getPopupState(message.tabId);
            sendResponse(state);
        })();
        return true;
    }

    if (message.type === 'POPUP_SET_GLOBAL_ENABLED') {
        (async () => {
            await setGlobalEnabledState(!!message.enabled, message.tabId);
            const state = await getPopupState(message.tabId);
            sendResponse(state);
        })();
        return true;
    }

    if (message.type === 'POPUP_SET_SITE_ENABLED') {
        (async () => {
            await setSiteEnabledState(message.hostname, !!message.enabled, message.tabId);
            const state = await getPopupState(message.tabId);
            sendResponse(state);
        })();
        return true;
    }

    if (message.type === 'POPUP_TOGGLE_PANEL') {
        (async () => {
            const tabId = message.tabId;
            const check = await isSnifferEnabledForTab(tabId);
            if (!check.active) {
                sendResponse({ success: false, panelVisible: false, panelMinimized: false });
                return;
            }

            const injected = await ensureContentScriptInjected(tabId);
            if (!injected) {
                sendResponse({ success: false, panelVisible: false, panelMinimized: false });
                return;
            }

            try {
                const res = await chrome.tabs.sendMessage(
                    tabId,
                    { type: 'SET_PANEL_VISIBILITY', visible: message.visible },
                    { frameId: 0 }
                );
                sendResponse({
                    success: true,
                    panelVisible: !!res?.visible,
                    panelMinimized: !!res?.minimized
                });
            } catch (e) {
                sendResponse({ success: false, panelVisible: false, panelMinimized: false });
            }
        })();
        return true;
    }

    if (message.type === 'POPUP_CLEAR_TAB_STREAMS') {
        (async () => {
            const tabId = message.tabId;
            if (tabId) {
                await clearTabStreams(tabId, { markYouTubeCleared: true });
                try {
                    await chrome.tabs.sendMessage(tabId, { type: 'STREAMS_UPDATED', streams: [] }, { frameId: 0 });
                } catch (e) {}
            }
            const state = await getPopupState(tabId);
            sendResponse(state);
        })();
        return true;
    }

    if (message.type === 'POPUP_RESCAN_TAB') {
        (async () => {
            const tabId = message.tabId;
            await syncContentScriptRegistration();
            const check = await isSnifferEnabledForTab(tabId);
            if (check.active) {
                if (getYouTubeVideoInfo(check.url).isYouTube) {
                    await syncYouTubeTabState(tabId, check.url, '', { resetCleared: true });
                }
                const injected = await ensureContentScriptInjected(tabId);
                if (injected) {
                    try {
                        await chrome.tabs.sendMessage(tabId, { type: 'RESCAN_MEDIA' });
                    } catch (e) {}
                }
            }
            const state = await getPopupState(tabId);
            sendResponse(state);
        })();
        return true;
    }

    if (message.type === 'POPUP_SET_AUTO_SHOW') {
        (async () => {
            await chrome.storage.local.set({ [STORAGE_KEYS.AUTO_SHOW_PANEL]: !!message.enabled });
            const state = await getPopupState(message.tabId);
            sendResponse(state);
        })();
        return true;
    }

    if (message.type === 'POPUP_SET_AVD_ENABLED') {
        (async () => {
            const avdEnabled = !!message.enabled;
            await chrome.storage.local.set({ [STORAGE_KEYS.AVD_ENABLED]: avdEnabled });
            const settings = await getSettings();
            if (settings.globalEnabled) {
                const tabs = await chrome.tabs.query({});
                await Promise.all(tabs.map(async (tab) => {
                    if (!tab.id) return;
                    try {
                        await chrome.tabs.sendMessage(tab.id, {
                            type: 'SETTINGS_UPDATED',
                            avdEnabled: settings.avdEnabled,
                            autoShowPanel: settings.autoShowPanel
                        }, { frameId: 0 });
                    } catch (e) {}
                }));
            }
            const state = await getPopupState(message.tabId);
            sendResponse(state);
        })();
        return true;
    }

    if (message.type === 'POPUP_SET_AVD_SEND_COOKIES') {
        (async () => {
            await chrome.storage.local.set({ [STORAGE_KEYS.AVD_SEND_COOKIES]: !!message.enabled });
            const state = await getPopupState(message.tabId);
            sendResponse(state);
        })();
        return true;
    }

    if (message.type === 'POPUP_REMOVE_DISABLED_SITE') {
        (async () => {
            await setSiteEnabledState(message.hostname, true, message.tabId);
            const state = await getPopupState(message.tabId);
            sendResponse(state);
        })();
        return true;
    }

    if (message.type === 'POPUP_CLEAR_DISABLED_SITES') {
        (async () => {
            await chrome.storage.local.set({ [STORAGE_KEYS.DISABLED_SITES]: [] });
            await syncContentScriptRegistration();
            const settings = await getSettings();
            const tabs = await chrome.tabs.query({});
            await Promise.all(tabs.map(async (tab) => {
                if (!tab.id) return;
                const streams = settings.globalEnabled ? await getTabStreams(tab.id) : [];
                await updateTabActionAppearance(tab.id, tab.url || '', settings, streams.length);
            }));
            if (settings.globalEnabled && message.tabId) {
                const check = await isSnifferEnabledForTab(message.tabId);
                if (check.active) {
                    if (getYouTubeVideoInfo(check.url).isYouTube) {
                        await syncYouTubeTabState(message.tabId, check.url, '', { resetCleared: true });
                    }
                    const injected = await ensureContentScriptInjected(message.tabId);
                    if (injected) {
                        const streams = await getTabStreams(message.tabId);
                        if (streams.length === 0 && !getYouTubeVideoInfo(check.url).isYouTube) {
                            await chrome.storage.session.set({ [`midpage_tab_${message.tabId}`]: true });
                        }
                        try {
                            await chrome.tabs.sendMessage(message.tabId, { type: 'RESCAN_MEDIA' });
                        } catch (e) {}
                    }
                }
            }
            const state = await getPopupState(message.tabId);
            sendResponse(state);
        })();
        return true;
    }

    // --- Content Script & AVD Messages ---
    if (message.type === 'AVD_PING') {
        (async () => {
            const targetTabId = senderTabId || message.tabId;
            if (targetTabId) {
                const check = await isSnifferEnabledForTab(targetTabId, sender?.tab?.url || '');
                if (!check.active || !check.settings.avdEnabled) {
                    sendResponse({ online: false, ignored: true, disabled: !check.settings.avdEnabled });
                    return;
                }
            } else {
                const settings = await getSettings();
                if (!settings.globalEnabled || !settings.avdEnabled) {
                    sendResponse({ online: false, ignored: true, disabled: !settings.avdEnabled });
                    return;
                }
            }
            const pingRes = await pingAVD();
            sendResponse(pingRes);
        })();
        return true;
    }

    if (message.type === 'AVD_DOWNLOAD') {
        (async () => {
            const targetTabId = senderTabId || message.tabId;
            if (!targetTabId) {
                sendResponse({ ok: false, error: 'No active tab' });
                return;
            }
            const check = await isSnifferEnabledForTab(targetTabId, sender?.tab?.url || '');
            if (!check.active) {
                sendResponse({ ok: false, error: 'Sniffer is paused on this site' });
                return;
            }
            if (!check.settings.avdEnabled) {
                sendResponse({ ok: false, disabled: true, error: 'AVD integration is disabled in Settings' });
                return;
            }

            const targetReferer = message.referer || check.url || '';
            const includeCookies =
                check.settings.avdEnabled &&
                check.settings.avdSendCookies &&
                shouldAttachCookiesForAvd(
                    {
                        url: message.url,
                        referer: targetReferer,
                        isPageDownload: message.isPageDownload
                    },
                    check.url || ''
                );

            let sourceTab = sender?.tab || null;
            if (includeCookies && !sourceTab && targetTabId > 0) {
                try {
                    sourceTab = await chrome.tabs.get(targetTabId);
                } catch (e) {}
            }

            const result = await sendToAVD({
                url: message.url,
                title: message.title || '',
                format: message.format || 'auto',
                referer: targetReferer,
                includeCookies,
                tab: sourceTab
            });

            if (result.protocolUrl) {
                const launchRes = await launchAVDProtocol(result.protocolUrl);
                sendResponse(launchRes);
                return;
            }

            sendResponse(result);
        })();
        return true;
    }

    if (message.type === 'GET_SNIFFER_STATE') {
        if (!senderTabId) {
            sendResponse({ active: false, autoShowPanel: false, avdEnabled: false });
            return;
        }
        (async () => {
            const check = await isSnifferEnabledForTab(senderTabId, sender?.tab?.url || '');
            sendResponse({
                active: check.active,
                autoShowPanel: check.settings.autoShowPanel,
                avdEnabled: check.settings.avdEnabled
            });
        })();
        return true;
    }

    if (message.type === 'GET_TAB_STREAMS') {
        if (!senderTabId) {
            sendResponse({ active: false, streams: [], autoShowPanel: false, avdEnabled: false });
            return;
        }
        (async () => {
            const tabUrl = sender?.tab?.url || '';
            const check = await isSnifferEnabledForTab(senderTabId, tabUrl);
            if (!check.active) {
                sendResponse({ active: false, streams: [], autoShowPanel: false, avdEnabled: false });
                return;
            }
            const effectiveUrl = check.url || tabUrl;
            if (getYouTubeVideoInfo(effectiveUrl).isYouTube) {
                await syncYouTubeTabState(senderTabId, effectiveUrl, sender?.tab?.title || '', { skipBroadcast: true });
            }
            const streams = await getTabStreams(senderTabId);
            sendResponse({
                active: true,
                streams,
                autoShowPanel: check.settings.autoShowPanel,
                avdEnabled: check.settings.avdEnabled
            });
        })();
        return true;
    }

    if (message.type === 'PAGE_URL_CHANGED') {
        if (!senderTabId || (sender?.frameId !== undefined && sender.frameId !== 0)) {
            sendResponse({ success: false });
            return;
        }
        (async () => {
            const nextUrl = message.url || sender?.tab?.url || '';
            const nextTitle = message.title || sender?.tab?.title || '';
            if (getYouTubeVideoInfo(nextUrl).isYouTube) {
                await syncYouTubeTabState(senderTabId, nextUrl, nextTitle);
            }
            sendResponse({ success: true });
        })();
        return true;
    }

    if (message.type === 'CLEAR_TAB_STREAMS') {
        if (!senderTabId) {
            sendResponse({ success: false });
            return;
        }
        (async () => {
            await clearTabStreams(senderTabId, { markYouTubeCleared: true });
            sendResponse({ success: true });
        })();
        return true;
    }

    if (message.type === 'INSPECT_URL') {
        const { url, mediaHint, duration, resolution } = message;
        if (!url || !senderTabId) {
            sendResponse({ success: false });
            return;
        }
        (async () => {
            const pageTitle = sender?.tab?.title || '';
            const pageUrl = sender?.tab?.url || '';
            if (getYouTubeVideoInfo(url).isYouTube || getYouTubeVideoInfo(pageUrl).isYouTube) {
                sendResponse({ success: false, ignored: true });
                return;
            }
            const check = await isSnifferEnabledForTab(senderTabId, pageUrl);
            if (!check.active || getYouTubeVideoInfo(check.url).isYouTube) {
                sendResponse({ success: false, ignored: true });
                return;
            }
            if (isM3U8Url(url)) {
                await processStreamUrl(senderTabId, url, pageTitle, pageUrl);
            } else if (!isSegmentUrl(url)) {
                await processDirectMediaUrl(
                    senderTabId,
                    url,
                    pageTitle,
                    pageUrl,
                    {},
                    { mediaHint, duration, resolution }
                );
            }
            sendResponse({ success: true });
        })();
        return true;
    }

    if (message.type === 'VIDEO_RESOLUTION_DETECTED') {
        const { resolution, duration, src } = message;
        if (!resolution || !senderTabId) {
            sendResponse({ success: false });
            return;
        }

        (async () => {
            const tabUrl = sender?.tab?.url || '';
            const ytPage = getYouTubeVideoInfo(tabUrl);
            if (ytPage.isYouTube && !ytPage.isVideoPage) {
                sendResponse({ success: false, ignored: true });
                return;
            }
            const check = await isSnifferEnabledForTab(senderTabId, tabUrl);
            if (!check.active) {
                sendResponse({ success: false, ignored: true });
                return;
            }

            const result = await enqueueTabUpdate(senderTabId, async () => {
                const redirects = await getTabRedirects(senderTabId);
                const streams = await getTabStreams(senderTabId);
                const hasExplicitHttpSrc = typeof src === 'string' && /^https?:\/\//i.test(src);
                const srcC = hasExplicitHttpSrc ? resolveCanonicalThroughRedirects(redirects, canonicalUrl(src)) : '';
                const hlsStreams = streams.filter(item => item.isHls !== false);
                const hasOtherHlsDurationMatch = !hasExplicitHttpSrc && duration > 0 && hlsStreams.some(
                    item => item.duration > 0 && Math.abs(item.duration - duration) <= 3
                );
                const unassignedHlsCount = !hasExplicitHttpSrc
                    ? hlsStreams.filter(item => (!item.duration || item.duration === 0) || item.variants.some(v => !v.resolution || v.resolution === 'Direct Stream' || v.resolution.includes('~'))).length
                    : 0;
                let updated = false;

                for (const s of streams) {
                    const keys = collectStreamKeys(s, redirects, true);
                    const srcMatch = hasExplicitHttpSrc && (
                        s.masterUrl === src ||
                        (srcC && keys.has(srcC))
                    );

                    let shouldUpdate = false;
                    if (s.isPageLink) {
                        shouldUpdate = true;
                    } else if (hasExplicitHttpSrc) {
                        shouldUpdate = srcMatch;
                    } else if (s.isHls !== false) {
                        const hasKnownMismatch = duration > 0 && s.duration > 0 && Math.abs(s.duration - duration) > 3;
                        if (!hasKnownMismatch) {
                            const durationMatch = duration > 0 && s.duration > 0 && Math.abs(s.duration - duration) <= 3;
                            const singleHlsStream = hlsStreams.length === 1 && !s.isMaster;
                            const isUnassigned = (!s.duration || s.duration === 0) || s.variants.some(v => !v.resolution || v.resolution === 'Direct Stream' || v.resolution.includes('~'));
                            shouldUpdate = durationMatch || singleHlsStream || (!hasOtherHlsDurationMatch && unassignedHlsCount === 1 && isUnassigned);
                        }
                    }

                    if (shouldUpdate) {
                        if (duration > 0 && ((!s.duration || s.duration === 0) || (s.isPageLink && Math.abs(s.duration - duration) > 1))) {
                            s.duration = duration;
                            s.formattedDuration = formatDuration(duration);
                            updated = true;
                        }

                        s.variants.forEach(v => {
                            if (!v.isAudio && (
                                (!v.resolution || v.resolution.includes('~') || v.resolution === 'Direct Stream') ||
                                (s.isPageLink && v.resolution !== resolution)
                            )) {
                                v.resolution = resolution;
                                v.resolutionLabel = resolution;
                                if (duration > 0 && ((!v.duration || v.duration === 0) || (s.isPageLink && Math.abs(v.duration - duration) > 1))) {
                                    v.duration = duration;
                                    v.formattedDuration = formatDuration(duration);
                                }
                                const activeDur = v.duration || duration || s.duration;
                                if (!s.isPageLink && activeDur > 0) {
                                    if (s.isHls === false && v.estimatedBytes > 0) {
                                        v.bandwidth = Math.round((v.estimatedBytes * 8) / activeDur);
                                        v.formattedBitrate = formatBitrate(v.bandwidth);
                                    } else {
                                        const standardBps = getStandardBitrate(resolution);
                                        if (!v.bandwidth || v.bandwidth < standardBps * 0.45) {
                                            v.bandwidth = standardBps;
                                            v.formattedBitrate = formatBitrate(standardBps);
                                        }
                                        v.estimatedBytes = Math.round((v.bandwidth / 8) * activeDur);
                                        v.formattedSize = formatFileSize(v.estimatedBytes);
                                    }
                                }
                                updated = true;
                            }
                        });
                    }
                }

                if (updated) {
                    const deduped = deduplicateStreams(streams, redirects);
                    await saveTabStreams(senderTabId, deduped);
                    return { updated: true, streams: deduped };
                }
                return { updated: false };
            });

            if (result.updated) {
                try {
                    await chrome.tabs.sendMessage(
                        senderTabId,
                        {
                            type: 'STREAMS_UPDATED',
                            streams: result.streams,
                            autoShowPanel: check.settings.autoShowPanel,
                            avdEnabled: check.settings.avdEnabled
                        },
                        { frameId: 0 }
                    );
                } catch (e) {}
            }
            sendResponse({ success: true, updated: result.updated });
        })();
        return true;
    }
});

// Clean up tab data when tab is closed
chrome.tabs.onRemoved.addListener(async (tabId) => {
    const settings = await getSettings();
    if (!settings.globalEnabled) return;
    await clearTabStreams(tabId);
});

// Reset streams when navigating across different domains, and keep icon/script status synced
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    if (changeInfo.status !== 'loading' && !changeInfo.url && changeInfo.status !== 'complete' && !changeInfo.title) {
        return;
    }

    const settings = await getSettings();
    if (!settings.globalEnabled) return;

    const currentUrl = changeInfo.url || tab?.url || '';

    if (changeInfo.status === 'loading') {
        await chrome.storage.session.remove(`midpage_tab_${tabId}`);

        if (changeInfo.url) {
            try {
                const newOrigin = new URL(changeInfo.url).origin;
                const originKey = `origin_tab_${tabId}`;
                const prev = await chrome.storage.session.get(originKey);
                const previousOrigin = prev[originKey];

                if (previousOrigin && previousOrigin !== newOrigin) {
                    await clearTabStreams(tabId);
                }
                await chrome.storage.session.set({ [originKey]: newOrigin });
            } catch (e) {
                await chrome.storage.session.set({ [`origin_tab_${tabId}`]: '' });
            }
        }

        if (currentUrl && getYouTubeVideoInfo(currentUrl).isYouTube) {
            await syncYouTubeTabState(tabId, currentUrl, tab?.title || '', {
                resetCleared: !changeInfo.url
            });
        }

        const streams = await getTabStreams(tabId);
        await updateTabActionAppearance(tabId, currentUrl, settings, streams.length);
    } else if ((changeInfo.url || changeInfo.status === 'complete' || changeInfo.title) && currentUrl) {
        if (getYouTubeVideoInfo(currentUrl).isYouTube) {
            await syncYouTubeTabState(tabId, currentUrl, changeInfo.title || tab?.title || '');
        }
        const status = evaluateUrlStatus(currentUrl, settings);
        const streams = status.active ? await getTabStreams(tabId) : [];
        await updateTabActionAppearance(tabId, currentUrl, settings, streams.length);
    }
});

// Keep toolbar icon accurate and lazily ensure script on already-open tabs when switched to
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
    const settings = await getSettings();
    if (!settings.globalEnabled) return;

    try {
        const tab = await chrome.tabs.get(tabId);
        const status = evaluateUrlStatus(tab.url || '', settings);
        const streams = status.active ? await getTabStreams(tabId) : [];
        await updateTabActionAppearance(tabId, tab.url || '', settings, streams.length);
    } catch (e) {}
});
