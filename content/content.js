/**
 * Content Script for M3U8 Sniffer (Manifest V3)
 * Handles in-page UI injection, communication with service-worker, and DOM media inspection.
 */

(function () {
    'use strict';

    if (window.__M3U8_SNIFFER_INITIALIZED__) return;
    window.__M3U8_SNIFFER_INITIALIZED__ = true;

    const EPHEMERAL_QUERY_PARAMS = new Set([
        'acctoken', 'token', 'auth', 'sig', 'signature', 'hash', 'mac', 'hmac',
        'exp', 'expires', 'expire', 'hdnts', 'policy', 'key-pair-id',
        'range', 'bytestart', 'byteend', 'start', 'end', 'offset',
        'cb', 'cachebuster', 'rand', '_', 'ts', 't'
    ]);

    const IDENTIFYING_QUERY_PARAMS = new Set([
        'file', 'id', 'v', 'video', 'video_id', 'vid', 'stream', 'media',
        'src', 'url', 'key', 'path', 'item', 'clip', 'name', 'quality', 'res', 'format'
    ]);

    function canonicalUrl(url) {
        try {
            const parsed = new URL(url);
            const pathLower = parsed.pathname.toLowerCase();
            const isStaticMediaPath = /\.(m3u8|mp4|m4v|webm|mov|mkv|ogv|flv|mp3|m4a|ogg|opus|wav|flac|aac)$/i.test(pathLower);

            if (!parsed.search) {
                return `${parsed.origin}${parsed.pathname}`.toLowerCase();
            }

            const kept = [];
            for (const [k, v] of parsed.searchParams.entries()) {
                const keyLower = k.toLowerCase();
                if (isStaticMediaPath) {
                    if (IDENTIFYING_QUERY_PARAMS.has(keyLower)) {
                        kept.push([keyLower, v.toLowerCase()]);
                    }
                } else if (!EPHEMERAL_QUERY_PARAMS.has(keyLower)) {
                    kept.push([keyLower, v.toLowerCase()]);
                }
            }

            if (kept.length === 0) {
                return `${parsed.origin}${parsed.pathname}`.toLowerCase();
            }

            kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
            const query = kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
            return `${parsed.origin}${parsed.pathname}?${query}`.toLowerCase();
        } catch (e) {
            return (url || '').split('?')[0].toLowerCase();
        }
    }

    function isYouTubeHostname(hostname = '') {
        const host = String(hostname || '').toLowerCase();
        return host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com';
    }

    function getYouTubePageInfo(rawUrl = window.location.href) {
        try {
            const parsed = new URL(rawUrl, window.location.href);
            if (!isYouTubeHostname(parsed.hostname)) {
                return { isYouTube: false, isVideoPage: false, videoId: '' };
            }
            const path = parsed.pathname || '/';
            let videoId = '';
            if (path === '/watch' || path === '/watch/') {
                videoId = (parsed.searchParams.get('v') || '').trim();
            } else {
                const match = path.match(/^\/(shorts|live)\/([A-Za-z0-9_-]{6,})/);
                if (match) videoId = match[2];
            }
            return {
                isYouTube: true,
                isVideoPage: Boolean(videoId),
                videoId
            };
        } catch (e) {
            return { isYouTube: false, isVideoPage: false, videoId: '' };
        }
    }

    function escapeHtml(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    class M3U8Panel {
        constructor() {
            this.host = null;
            this.shadow = null;
            this.container = null;
            this.pill = null;
            this.streams = [];
            this.selectedVariants = new Map();
            this.isMinimized = false;
            this.isVisible = false;
            this.userManuallyHid = false;
            this.destroyed = false;
            this.avdOnline = null;
            this.avdEnabled = false;

            this.sortBy = 'newest';
            this.typeFilter = 'all';
            this.minWidth = 0;
            this.minHeight = 0;
            this.minDuration = 0;

            this.isDragging = false;
            this.wasDragging = false;
            this.dragStartX = 0;
            this.dragStartY = 0;
            this.initialLeft = 0;
            this.initialTop = 0;

            this._resizeRaf = null;
            this._onWindowResize = null;
            this._activePointerMove = null;
            this._activePointerUp = null;
            this._onDomMount = null;
            this._avdPageResetTimer = null;
            this._avdCardResetTimers = new Set();
            this._hostPos = { left: 'auto', top: 'auto', right: '24px', bottom: '24px' };
            this._syncingHost = false;
            this._hostGuardObserver = null;
            this._hostRecoveryRaf = null;
            this._hostRecoveryTimer = null;
            this._remountTimestamps = [];
            this._onLoadEnsure = null;
            this._onReadyStateEnsure = null;
        }

        setHostStyle(prop, val) {
            if (!this.host || !this.host.style) return;
            if (typeof this.host.style.setProperty === 'function') {
                this.host.style.setProperty(prop, val, 'important');
            } else {
                const camel = prop.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
                this.host.style[camel] = val;
            }
        }

        applyHostBaseStyles() {
            if (this.destroyed || !this.host) return;
            this._syncingHost = true;
            try {
                if (typeof this.host.hasAttribute === 'function' && this.host.hasAttribute('hidden')) {
                    this.host.removeAttribute('hidden');
                }
                this.setHostStyle('all', 'initial');
                this.setHostStyle('position', 'fixed');
                this.setHostStyle('z-index', '2147483647');
                this.setHostStyle('width', 'auto');
                this.setHostStyle('height', 'auto');
                this.setHostStyle('margin', '0');
                this.setHostStyle('padding', '0');
                this.setHostStyle('border', 'none');
                this.setHostStyle('background', 'transparent');
                this.setHostStyle('overflow', 'visible');
                this.setHostStyle('visibility', 'visible');
                this.setHostStyle('opacity', '1');
                this.setHostStyle('transform', 'none');
                this.setHostStyle('clip-path', 'none');
                this.setHostStyle('filter', 'none');
                this.setHostStyle('pointer-events', 'none');
                this.setHostStyle('contain', 'none');
                this.setHostStyle('left', this._hostPos.left);
                this.setHostStyle('top', this._hostPos.top);
                this.setHostStyle('right', this._hostPos.right);
                this.setHostStyle('bottom', this._hostPos.bottom);
                this.setHostStyle('display', this.isVisible ? 'block' : 'none');
            } finally {
                this._syncingHost = false;
            }
        }

        syncTopLayerState() {
            if (this.destroyed || !this.host || this.host.isConnected === false) return;
            if (typeof this.host.showPopover !== 'function') return;
            this._syncingHost = true;
            try {
                if (this.isVisible) {
                    if (typeof this.host.setAttribute === 'function' && this.host.getAttribute?.('popover') !== 'manual') {
                        this.host.setAttribute('popover', 'manual');
                    }
                    const isOpen = typeof this.host.matches === 'function' ? this.host.matches(':popover-open') : false;
                    if (!isOpen) {
                        this.host.showPopover();
                    }
                } else if (typeof this.host.hidePopover === 'function') {
                    const isOpen = typeof this.host.matches === 'function' ? this.host.matches(':popover-open') : false;
                    if (isOpen) {
                        this.host.hidePopover();
                    }
                }
            } catch (e) {
            } finally {
                this._syncingHost = false;
            }
        }

        setHostVisibility(visible) {
            this.isVisible = !!visible;
            if (this.isVisible) {
                this.ensureHostConnected();
            }
            this.applyHostBaseStyles();
            this.syncTopLayerState();
        }

        ensureHostConnected() {
            if (this.destroyed || !this.host) return false;
            const mountRoot = document.documentElement || document.body;
            if (!mountRoot) return false;

            const isInRoot = mountRoot.contains(this.host) && this.host.isConnected !== false;
            const expectedDisplay = this.isVisible ? 'block' : 'none';
            const styleTampered = typeof this.host.style?.getPropertyValue === 'function' && (
                this.host.style.getPropertyValue('display') !== expectedDisplay ||
                this.host.style.getPropertyValue('position') !== 'fixed' ||
                (typeof this.host.hasAttribute === 'function' && this.host.hasAttribute('hidden'))
            );
            const popoverLost = this.isVisible &&
                isInRoot &&
                typeof this.host.showPopover === 'function' &&
                typeof this.host.matches === 'function' &&
                !this.host.matches(':popover-open');

            if (!isInRoot) {
                const now = Date.now();
                this._remountTimestamps = this._remountTimestamps.filter(t => now - t < 1000);
                if (this._remountTimestamps.length >= 25) {
                    return false;
                }
                this._remountTimestamps.push(now);

                const existingDup = document.getElementById('m3u8-sniffer-host');
                if (existingDup && existingDup !== this.host && typeof existingDup.remove === 'function') {
                    existingDup.remove();
                }

                this._syncingHost = true;
                try {
                    mountRoot.appendChild(this.host);
                } finally {
                    this._syncingHost = false;
                }
                this.applyHostBaseStyles();
                this.syncTopLayerState();
                if (this.isVisible) {
                    requestAnimationFrame(() => this.clampToViewport());
                }
                return true;
            }

            if (styleTampered || popoverLost) {
                this.applyHostBaseStyles();
                this.syncTopLayerState();
                return true;
            }

            return false;
        }

        scheduleHostRecovery() {
            if (this.destroyed || !this.host || this._syncingHost) return;
            if (!this._hostRecoveryRaf) {
                this._hostRecoveryRaf = requestAnimationFrame(() => {
                    this._hostRecoveryRaf = null;
                    this.ensureHostConnected();
                });
            }
            if (!this._hostRecoveryTimer) {
                this._hostRecoveryTimer = setTimeout(() => {
                    this._hostRecoveryTimer = null;
                    this.ensureHostConnected();
                }, 80);
            }
        }

        startHostGuard() {
            if (this.destroyed || !this.host || this._hostGuardObserver) return;

            const observeTarget = (typeof Node !== 'undefined' && document instanceof Node)
                ? document
                : (document.documentElement || document.body);
            const mountRoot = document.documentElement || document.body;

            this._hostGuardObserver = new MutationObserver(() => {
                if (this.destroyed || this._syncingHost || !this.host) return;
                const activeRoot = document.documentElement || document.body;
                const disconnected = this.host.isConnected === false || !activeRoot || !activeRoot.contains(this.host);
                const expectedDisplay = this.isVisible ? 'block' : 'none';
                const styleTampered = typeof this.host.style?.getPropertyValue === 'function' && (
                    this.host.style.getPropertyValue('display') !== expectedDisplay ||
                    this.host.style.getPropertyValue('position') !== 'fixed'
                );
                if (disconnected || styleTampered) {
                    this.scheduleHostRecovery();
                }
            });

            if (observeTarget) {
                try {
                    this._hostGuardObserver.observe(observeTarget, { childList: true, subtree: true });
                } catch (e) {}
            } else if (mountRoot) {
                try {
                    this._hostGuardObserver.observe(mountRoot, { childList: true, subtree: true });
                } catch (e) {}
            }

            if (typeof Node !== 'undefined' && this.host instanceof Node) {
                try {
                    this._hostGuardObserver.observe(this.host, {
                        attributes: true,
                        attributeFilter: ['style', 'hidden', 'class', 'popover']
                    });
                } catch (e) {}
            }

            this._onLoadEnsure = () => {
                if (!this.destroyed) {
                    this.ensureHostConnected();
                    inspectVideoResolutions();
                }
            };
            this._onReadyStateEnsure = () => {
                if (!this.destroyed) {
                    this.ensureHostConnected();
                }
            };
            window.addEventListener('load', this._onLoadEnsure, { once: true });
            if (typeof document.addEventListener === 'function') {
                document.addEventListener('readystatechange', this._onReadyStateEnsure);
            }
        }

        async init() {
            if (this.destroyed) return;

            const staleHost = document.getElementById('m3u8-sniffer-host');
            if (staleHost) {
                staleHost.remove();
            }

            this.host = document.createElement('div');
            this.host.id = 'm3u8-sniffer-host';
            this.applyHostBaseStyles();

            this.shadow = this.host.attachShadow({ mode: 'open' });

            try {
                const saved = await chrome.storage.local.get(['m3u8_panel_pos', 'm3u8_panel_minimized', 'm3u8_panel_filters']);
                if (this.destroyed) return;

                if (saved.m3u8_panel_minimized !== undefined) {
                    this.isMinimized = !!saved.m3u8_panel_minimized;
                }
                if (saved.m3u8_panel_filters) {
                    this.sortBy = saved.m3u8_panel_filters.sortBy || this.sortBy;
                    this.typeFilter = saved.m3u8_panel_filters.typeFilter || 'all';
                    this.minWidth = saved.m3u8_panel_filters.minWidth || 0;
                    this.minHeight = saved.m3u8_panel_filters.minHeight || 0;
                    this.minDuration = saved.m3u8_panel_filters.minDuration || 0;
                }
                this.renderShell();
                this.attachDragEvents();
                this.attachResizeObserver();

                if (saved.m3u8_panel_pos) {
                    this.applySavedPosition(saved.m3u8_panel_pos);
                } else {
                    this.applySavedPosition(null);
                }
            } catch (e) {
                if (this.destroyed) return;
                this.renderShell();
                this.attachDragEvents();
                this.attachResizeObserver();
                this.applySavedPosition(null);
            }

            if (this.destroyed) return;

            const mount = () => {
                if (this.destroyed || !this.host) return;
                this.ensureHostConnected();
                this.startHostGuard();
            };

            if (document.documentElement || document.body) {
                mount();
            } else {
                this._onDomMount = mount;
                window.addEventListener('DOMContentLoaded', mount, { once: true });
            }
        }

        renderShell() {
            this.shadow.innerHTML = `
                <style>
                    * {
                        box-sizing: border-box;
                        margin: 0;
                        padding: 0;
                        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
                        -webkit-font-smoothing: antialiased;
                    }

                    .widget-root {
                        pointer-events: auto;
                        width: 400px;
                        max-width: calc(100vw - 32px);
                        background: #131418;
                        color: #e2e8f0;
                        border: 1px solid #2d3139;
                        border-radius: 12px;
                        box-shadow: 0 12px 35px rgba(0, 0, 0, 0.65), 0 0 0 1px rgba(255, 255, 255, 0.05);
                        overflow: hidden;
                        display: flex;
                        flex-direction: column;
                        font-size: 13px;
                        user-select: none;
                        transition: transform 0.15s ease, opacity 0.15s ease;
                    }

                    .widget-header {
                        background: #1a1c23;
                        border-bottom: 1px solid #2d3139;
                        padding: 8px 12px;
                        display: flex;
                        align-items: center;
                        justify-content: space-between;
                        gap: 8px;
                        cursor: grab;
                    }
                    .widget-header:active {
                        cursor: grabbing;
                    }
                    .header-title-group {
                        display: flex;
                        align-items: center;
                        gap: 7px;
                        min-width: 0;
                        flex: 1;
                    }
                    .drag-handle {
                        color: #64748b;
                        font-size: 14px;
                        display: flex;
                        align-items: center;
                        flex-shrink: 0;
                    }
                    .header-title {
                        font-weight: 700;
                        font-size: 13px;
                        white-space: nowrap;
                        flex-shrink: 0;
                        background: linear-gradient(135deg, #a5b4fc 0%, #c084fc 100%);
                        -webkit-background-clip: text;
                        -webkit-text-fill-color: transparent;
                    }
                    .stream-count-badge {
                        background: #312e81;
                        color: #c7d2fe;
                        font-size: 11px;
                        font-weight: 600;
                        padding: 2px 7px;
                        border-radius: 10px;
                        border: 1px solid #4338ca;
                        flex-shrink: 0;
                    }
                    .header-actions {
                        display: flex;
                        align-items: center;
                        gap: 4px;
                        flex-shrink: 0;
                    }
                    .hdr-btn {
                        background: transparent;
                        border: none;
                        color: #94a3b8;
                        cursor: pointer;
                        width: 24px;
                        height: 24px;
                        border-radius: 6px;
                        display: flex;
                        align-items: center;
                        justify-content: center;
                        font-size: 13px;
                        transition: background 0.15s, color 0.15s;
                    }
                    .hdr-btn:hover {
                        background: #2a2e39;
                        color: #f1f5f9;
                    }

                    .widget-toolbar {
                        padding: 7px 10px;
                        background: #16181f;
                        border-bottom: 1px solid #262932;
                        display: flex;
                        flex-direction: column;
                        gap: 5px;
                    }
                    .toolbar-row {
                        display: flex;
                        align-items: center;
                        gap: 6px;
                        width: 100%;
                    }
                    .control-group {
                        display: flex;
                        align-items: center;
                        gap: 4px;
                        flex: 1;
                    }
                    .control-label {
                        font-size: 11px;
                        color: #94a3b8;
                        white-space: nowrap;
                    }
                    .select-input {
                        background: #20232c;
                        color: #f8fafc;
                        border: 1px solid #333846;
                        border-radius: 6px;
                        padding: 4px 6px;
                        font-size: 11px;
                        outline: none;
                        cursor: pointer;
                        width: 100%;
                    }
                    .select-input:focus {
                        border-color: #6366f1;
                    }

                    .num-input {
                        background: #20232c;
                        color: #f8fafc;
                        border: 1px solid #333846;
                        border-radius: 6px;
                        padding: 4px 6px;
                        font-size: 11px;
                        outline: none;
                        width: 100%;
                        min-width: 0;
                        transition: border-color 0.15s;
                    }
                    .num-input::placeholder {
                        color: #64748b;
                        font-size: 10px;
                    }
                    .num-input:focus {
                        border-color: #6366f1;
                    }
                    .num-input.active {
                        border-color: #818cf8;
                        background: #1e1b4b;
                    }

                    .btn-reset-filters {
                        background: #20232c;
                        color: #94a3b8;
                        border: 1px solid #333846;
                        border-radius: 6px;
                        padding: 4px 8px;
                        font-size: 11px;
                        cursor: pointer;
                        white-space: nowrap;
                        transition: all 0.15s;
                    }
                    .btn-reset-filters:hover {
                        background: #2d313f;
                        color: #f8fafc;
                        border-color: #4b5563;
                    }

                    .stream-list {
                        padding: 8px 10px;
                        max-height: 440px;
                        overflow-y: auto;
                        scrollbar-width: thin;
                        scrollbar-color: #2d3139 #131418;
                        display: flex;
                        flex-direction: column;
                        gap: 7px;
                    }
                    .stream-list::-webkit-scrollbar {
                        width: 5px;
                    }
                    .stream-list::-webkit-scrollbar-track {
                        background: #131418;
                    }
                    .stream-list::-webkit-scrollbar-thumb {
                        background: #2d3139;
                        border-radius: 4px;
                    }

                    .empty-state {
                        padding: 24px 12px;
                        text-align: center;
                        color: #64748b;
                        font-size: 12px;
                    }

                    .media-card {
                        background: #1c1e26;
                        border: 1px solid #2d313d;
                        border-radius: 8px;
                        padding: 8px 10px;
                        display: flex;
                        flex-direction: column;
                        gap: 6px;
                        transition: border-color 0.15s;
                    }
                    .media-card:hover {
                        border-color: #4338ca;
                    }

                    .card-header {
                        display: flex;
                        align-items: flex-start;
                        justify-content: space-between;
                        gap: 7px;
                    }
                    .media-type-icon {
                        font-size: 14px;
                        line-height: 1.25;
                        flex-shrink: 0;
                    }
                    .media-info {
                        flex: 1;
                        min-width: 0;
                        display: flex;
                        flex-direction: column;
                        gap: 3px;
                    }
                    .media-title-row {
                        display: flex;
                        align-items: baseline;
                        gap: 6px;
                        min-width: 0;
                    }
                    .media-title {
                        font-weight: 700;
                        color: #f8fafc;
                        font-size: 12px;
                        flex-shrink: 0;
                        white-space: nowrap;
                    }
                    .media-subtext {
                        font-size: 11px;
                        color: #94a3b8;
                        flex: 1;
                        min-width: 0;
                        white-space: nowrap;
                        overflow: hidden;
                        text-overflow: ellipsis;
                    }
                    .media-badges {
                        display: flex;
                        align-items: center;
                        gap: 5px;
                        flex-wrap: wrap;
                        margin-top: 1px;
                    }
                    .badge {
                        font-size: 10.5px;
                        padding: 1px 5px;
                        border-radius: 4px;
                        font-weight: 600;
                    }
                    .badge-duration {
                        background: #1e293b;
                        color: #38bdf8;
                        border: 1px solid #0284c7;
                    }
                    .badge-size {
                        background: #142820;
                        color: #4ade80;
                        border: 1px solid #166534;
                    }
                    .badge-live {
                        background: #3f1212;
                        color: #f87171;
                        border: 1px solid #991b1b;
                    }
                    .badge-format {
                        background: #231c36;
                        color: #c084fc;
                        border: 1px solid #6b21a8;
                    }

                    .variant-chips {
                        display: flex;
                        flex-wrap: wrap;
                        gap: 5px;
                    }
                    .variant-chip {
                        background: #252834;
                        color: #cbd5e1;
                        border: 1px solid #383e50;
                        border-radius: 5px;
                        padding: 3px 7px;
                        font-size: 11px;
                        cursor: pointer;
                        display: flex;
                        align-items: center;
                        gap: 4px;
                        transition: all 0.15s;
                    }
                    .variant-chip:hover {
                        background: #313647;
                        color: #ffffff;
                    }
                    .variant-chip.active {
                        background: #4f46e5;
                        color: #ffffff;
                        border-color: #6366f1;
                        font-weight: 600;
                    }
                    .variant-chip.chip-audio {
                        border-color: #7c3aed;
                    }
                    .variant-chip.chip-audio.active {
                        background: #7c3aed;
                        border-color: #a855f7;
                    }

                    .card-actions {
                        display: flex;
                        align-items: center;
                        flex-wrap: nowrap;
                        gap: 6px;
                        margin-top: 1px;
                    }
                    .btn-copy-primary {
                        flex: 1;
                        min-width: 0;
                        background: #4f46e5;
                        color: #ffffff;
                        border: none;
                        border-radius: 6px;
                        padding: 6px 10px;
                        font-size: 12px;
                        font-weight: 600;
                        white-space: nowrap;
                        overflow: hidden;
                        text-overflow: ellipsis;
                        cursor: pointer;
                        display: flex;
                        align-items: center;
                        justify-content: center;
                        gap: 6px;
                        transition: background 0.15s, transform 0.05s;
                    }
                    .btn-copy-primary > span {
                        white-space: nowrap;
                        overflow: hidden;
                        text-overflow: ellipsis;
                    }
                    .btn-copy-primary:hover {
                        background: #4338ca;
                    }
                    .btn-copy-primary:active {
                        transform: scale(0.98);
                    }
                    .btn-copy-primary.copied {
                        background: #16a34a !important;
                    }

                    .btn-copy-secondary {
                        flex: 0 0 auto;
                        background: #262935;
                        color: #94a3b8;
                        border: 1px solid #373c4d;
                        border-radius: 6px;
                        padding: 6px 9px;
                        font-size: 11px;
                        cursor: pointer;
                        white-space: nowrap;
                        transition: background 0.15s, color 0.15s;
                    }
                    .btn-copy-secondary:hover {
                        background: #323746;
                        color: #e2e8f0;
                    }

                    .btn-avd-action {
                        flex: 0 0 auto;
                        background: #0f766e;
                        color: #f0fdfa;
                        border: 1px solid #14b8a6;
                        border-radius: 6px;
                        padding: 6px 10px;
                        font-size: 11px;
                        font-weight: 600;
                        white-space: nowrap;
                        cursor: pointer;
                        display: inline-flex;
                        align-items: center;
                        justify-content: center;
                        gap: 5px;
                        transition: background 0.15s, border-color 0.15s, transform 0.05s;
                    }
                    .btn-avd-header-page {
                        flex: 0 1 auto;
                        min-width: 0;
                        max-width: 145px;
                        background: #115e59;
                        color: #f0fdfa;
                        border: 1px solid #14b8a6;
                        border-radius: 6px;
                        padding: 3px 8px;
                        font-size: 11px;
                        font-weight: 600;
                        line-height: 1.25;
                        white-space: nowrap;
                        cursor: pointer;
                        display: none;
                        align-items: center;
                        gap: 5px;
                        transition: background 0.15s, border-color 0.15s, transform 0.05s;
                    }
                    :is(.btn-avd-action, .btn-avd-header-page):hover:not(:disabled) {
                        background: #0d9488;
                    }
                    :is(.btn-avd-action, .btn-avd-header-page):active:not(:disabled) {
                        transform: scale(0.98);
                    }
                    :is(.btn-avd-action, .btn-avd-header-page):disabled {
                        opacity: 0.75;
                        cursor: wait;
                    }
                    :is(.btn-avd-action, .btn-avd-header-page).is-queued {
                        background: #16a34a !important;
                        border-color: #22c55e !important;
                    }
                    :is(.btn-avd-action, .btn-avd-header-page).is-duplicate {
                        background: #b45309 !important;
                        border-color: #f59e0b !important;
                    }
                    :is(.btn-avd-action, .btn-avd-header-page).is-launched {
                        background: #0284c7 !important;
                        border-color: #38bdf8 !important;
                    }
                    :is(.btn-avd-action, .btn-avd-header-page).is-error {
                        background: #dc2626 !important;
                        border-color: #f87171 !important;
                    }
                    .panel-avd-page-label {
                        white-space: nowrap;
                        overflow: hidden;
                        text-overflow: ellipsis;
                    }
                    .avd-dot {
                        width: 7px;
                        height: 7px;
                        border-radius: 50%;
                        background: #94a3b8;
                        flex-shrink: 0;
                    }
                    .avd-dot.online {
                        background: #4ade80;
                        box-shadow: 0 0 6px rgba(74, 222, 128, 0.75);
                    }

                    .minimized-pill {
                        pointer-events: auto;
                        background: #1e1b4b;
                        color: #e0e7ff;
                        border: 1px solid #4f46e5;
                        border-radius: 20px;
                        padding: 6px 14px;
                        font-weight: 600;
                        font-size: 12px;
                        display: none;
                        align-items: center;
                        gap: 8px;
                        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.5);
                        cursor: grab;
                        user-select: none;
                        transition: transform 0.15s, background 0.15s;
                    }
                    .minimized-pill:hover {
                        background: #312e81;
                        transform: scale(1.02);
                    }
                    .minimized-pill:active {
                        cursor: grabbing;
                    }
                    .pill-count {
                        background: #6366f1;
                        color: #ffffff;
                        font-size: 10px;
                        padding: 1px 6px;
                        border-radius: 10px;
                    }
                </style>

                <div class="widget-root" id="widget-main" style="display: ${this.isMinimized ? 'none' : 'flex'};">
                    <div class="widget-header" id="drag-header">
                        <div class="header-title-group">
                            <span class="drag-handle">⠿</span>
                            <span class="header-title">M3U8 Sniffer</span>
                            <span class="stream-count-badge" id="stream-count-badge">0</span>
                            <button
                                type="button"
                                class="btn-avd-header-page"
                                id="btn-panel-avd-page"
                                title="Send current page URL to AVD downloader"
                                style="display: ${this.canShowPanelPageAvd() ? 'inline-flex' : 'none'};"
                            >
                                <span class="avd-dot ${this.avdOnline === true ? 'online' : ''}" data-avd-dot></span>
                                <span class="panel-avd-page-label" id="panel-avd-page-label">Download page</span>
                            </button>
                        </div>
                        <div class="header-actions">
                            <button class="hdr-btn" id="btn-minimize" title="Minimize to pill">−</button>
                            <button class="hdr-btn" id="btn-clear" title="Clear list">🗑</button>
                            <button class="hdr-btn" id="btn-close" title="Hide widget">✕</button>
                        </div>
                    </div>

                    <div class="widget-toolbar">
                        <div class="toolbar-row">
                            <div class="control-group" style="flex: 1.2;">
                                <label class="control-label">Sort:</label>
                                <select class="select-input" id="select-sort">
                                    <option value="newest" ${this.sortBy === 'newest' ? 'selected' : ''}>Newest</option>
                                    <option value="duration_desc" ${this.sortBy === 'duration_desc' ? 'selected' : ''}>Duration (Long → Short)</option>
                                    <option value="duration_asc" ${this.sortBy === 'duration_asc' ? 'selected' : ''}>Duration (Short → Long)</option>
                                    <option value="size_desc" ${this.sortBy === 'size_desc' ? 'selected' : ''}>Size (High → Low)</option>
                                    <option value="res_desc" ${this.sortBy === 'res_desc' ? 'selected' : ''}>Resolution (High → Low)</option>
                                </select>
                            </div>
                            <div class="control-group" style="flex: 0.9;">
                                <label class="control-label">Type:</label>
                                <select class="select-input" id="select-type">
                                    <option value="all" ${this.typeFilter === 'all' ? 'selected' : ''}>All</option>
                                    <option value="video" ${this.typeFilter === 'video' ? 'selected' : ''}>Video</option>
                                    <option value="audio" ${this.typeFilter === 'audio' ? 'selected' : ''}>Audio</option>
                                </select>
                            </div>
                            <button class="btn-reset-filters" id="btn-reset-filters" title="Reset all resolution & duration filters">↺ Reset</button>
                        </div>

                        <div class="toolbar-row">
                            <div class="control-group" title="Filter by minimum width in pixels (e.g. 1280 or 1920)">
                                <label class="control-label">W≥</label>
                                <input type="number" class="num-input ${this.minWidth > 0 ? 'active' : ''}" id="input-min-w" placeholder="Min W (px)" min="0" step="10" value="${this.minWidth > 0 ? this.minWidth : ''}">
                            </div>
                            <div class="control-group" title="Filter by minimum height in pixels (e.g. 720 or 1080)">
                                <label class="control-label">H≥</label>
                                <input type="number" class="num-input ${this.minHeight > 0 ? 'active' : ''}" id="input-min-h" placeholder="Min H (px)" min="0" step="10" value="${this.minHeight > 0 ? this.minHeight : ''}">
                            </div>
                            <div class="control-group" title="Filter by minimum duration in seconds (e.g. 10s)">
                                <label class="control-label">Dur≥</label>
                                <input type="number" class="num-input ${this.minDuration > 0 ? 'active' : ''}" id="input-min-dur" placeholder="Min Sec (s)" min="0" step="1" value="${this.minDuration > 0 ? this.minDuration : ''}">
                            </div>
                        </div>
                    </div>

                    <div class="stream-list" id="stream-list-container">
                        <div class="empty-state">No video or .m3u8 media detected on this page yet.</div>
                    </div>
                </div>

                <div class="minimized-pill" id="widget-pill" style="display: ${this.isMinimized ? 'flex' : 'none'};">
                    <span>🎬</span>
                    <span>M3U8 Sniffer</span>
                    <span class="pill-count" id="pill-count">0</span>
                </div>
            `;

            this.container = this.shadow.getElementById('widget-main');
            this.pill = this.shadow.getElementById('widget-pill');

            this.attachControlListeners();
            this.updateAvdUiVisibility();
        }

        attachControlListeners() {
            const btnMinimize = this.shadow.getElementById('btn-minimize');
            const btnClose = this.shadow.getElementById('btn-close');
            const btnClear = this.shadow.getElementById('btn-clear');
            const btnResetFilters = this.shadow.getElementById('btn-reset-filters');
            const selectSort = this.shadow.getElementById('select-sort');
            const selectType = this.shadow.getElementById('select-type');
            const inputMinW = this.shadow.getElementById('input-min-w');
            const inputMinH = this.shadow.getElementById('input-min-h');
            const inputMinDur = this.shadow.getElementById('input-min-dur');

            btnMinimize.addEventListener('click', (e) => {
                e.stopPropagation();
                this.setMinimized(true);
            });

            this.pill.addEventListener('click', (e) => {
                if (this.wasDragging) return;
                this.setMinimized(false);
            });

            btnClose.addEventListener('click', (e) => {
                e.stopPropagation();
                this.setHostVisibility(false);
                this.userManuallyHid = true;
            });

            btnClear.addEventListener('click', async (e) => {
                e.stopPropagation();
                this.streams = [];
                this.selectedVariants.clear();
                sentMediaUrls.clear();
                try {
                    await chrome.runtime.sendMessage({ type: 'CLEAR_TAB_STREAMS' });
                } catch (err) {}
                this.renderStreams();
            });

            btnResetFilters.addEventListener('click', (e) => {
                e.stopPropagation();
                this.minWidth = 0;
                this.minHeight = 0;
                this.minDuration = 0;
                this.typeFilter = 'all';

                inputMinW.value = '';
                inputMinH.value = '';
                inputMinDur.value = '';
                selectType.value = 'all';

                inputMinW.classList.remove('active');
                inputMinH.classList.remove('active');
                inputMinDur.classList.remove('active');

                this.saveFilters();
                this.renderStreams();
            });

            selectSort.addEventListener('change', (e) => {
                this.sortBy = e.target.value;
                this.saveFilters();
                this.renderStreams();
            });

            selectType.addEventListener('change', (e) => {
                this.typeFilter = e.target.value;
                this.saveFilters();
                this.renderStreams();
            });

            inputMinW.addEventListener('input', (e) => {
                const val = parseInt(e.target.value, 10);
                this.minWidth = isNaN(val) || val < 0 ? 0 : val;
                inputMinW.classList.toggle('active', this.minWidth > 0);
                this.saveFilters();
                this.renderStreams();
            });

            inputMinH.addEventListener('input', (e) => {
                const val = parseInt(e.target.value, 10);
                this.minHeight = isNaN(val) || val < 0 ? 0 : val;
                inputMinH.classList.toggle('active', this.minHeight > 0);
                this.saveFilters();
                this.renderStreams();
            });

            inputMinDur.addEventListener('input', (e) => {
                const val = parseFloat(e.target.value);
                this.minDuration = isNaN(val) || val < 0 ? 0 : val;
                inputMinDur.classList.toggle('active', this.minDuration > 0);
                this.saveFilters();
                this.renderStreams();
            });

            const btnPanelAvdPage = this.shadow.getElementById('btn-panel-avd-page');
            const panelAvdPageLabel = this.shadow.getElementById('panel-avd-page-label');
            if (btnPanelAvdPage) {
                btnPanelAvdPage.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    if (!this.canShowPanelPageAvd()) return;
                    await this.sendAvdDownloadWithFeedback(
                        btnPanelAvdPage,
                        panelAvdPageLabel,
                        {
                            url: window.location.href,
                            title: document.title || '',
                            format: 'auto',
                            defaultLabel: 'Download page',
                            defaultTitle: 'Send current page URL to AVD downloader',
                            isPageButton: true,
                            isPageDownload: true
                        }
                    );
                });
            }
        }

        async saveFilters() {
            try {
                await chrome.storage.local.set({
                    m3u8_panel_filters: {
                        sortBy: this.sortBy,
                        typeFilter: this.typeFilter,
                        minWidth: this.minWidth,
                        minHeight: this.minHeight,
                        minDuration: this.minDuration
                    }
                });
            } catch (e) {}
        }

        setMinimized(minimized) {
            if (this.destroyed || !this.container || !this.pill) return;
            this.isMinimized = minimized;
            if (minimized) {
                this.container.style.display = 'none';
                this.pill.style.display = 'flex';
            } else {
                this.pill.style.display = 'none';
                this.container.style.display = 'flex';
            }
            try {
                chrome.storage.local.set({ m3u8_panel_minimized: this.isMinimized });
            } catch (e) {}
            requestAnimationFrame(() => this.clampToViewport());
        }

        canShowPanelPageAvd() {
            return this.avdEnabled === true && /^https?:\/\//i.test(window.location?.href || '');
        }

        syncAvdStatusIndicators() {
            if (this.destroyed || !this.shadow) return;
            const dots = this.shadow.querySelectorAll ? this.shadow.querySelectorAll('.avd-dot') : [];
            dots.forEach(dot => {
                dot.classList.toggle('online', this.avdOnline === true);
            });
            const pageBtn = this.shadow.getElementById('btn-panel-avd-page');
            if (pageBtn && !pageBtn.classList?.contains?.('is-error')) {
                const statusText = this.avdOnline === true ? 'Online' : (this.avdOnline === false ? 'Offline' : 'Ready');
                pageBtn.title = `Send current page URL to AVD downloader (AVD: ${statusText})`;
            }
        }

        updateAvdUiVisibility() {
            if (this.destroyed || !this.shadow) return;
            const pageBtn = this.shadow.getElementById('btn-panel-avd-page');
            if (pageBtn && pageBtn.style) {
                pageBtn.style.display = this.canShowPanelPageAvd() ? 'inline-flex' : 'none';
            }
            this.syncAvdStatusIndicators();
            if (this.isVisible) {
                requestAnimationFrame(() => this.clampToViewport());
            }
        }

        async sendAvdDownloadWithFeedback(btnEl, labelEl, { url, title = '', format = 'auto', defaultLabel = 'AVD', defaultTitle = 'Send to AVD downloader', isPageButton = false, isPageDownload = false }) {
            if (!btnEl || btnEl.disabled || !url || !this.avdEnabled) return;

            const feedbackClasses = ['is-queued', 'is-duplicate', 'is-launched', 'is-error'];
            const resetClasses = () => btnEl.classList.remove(...feedbackClasses);

            resetClasses();
            btnEl.disabled = true;
            if (labelEl) labelEl.textContent = isPageButton ? 'Sending…' : '…';

            let res = null;
            try {
                res = await chrome.runtime.sendMessage({
                    type: 'AVD_DOWNLOAD',
                    url,
                    title,
                    format,
                    referer: window.location.href,
                    isPageDownload: Boolean(isPageDownload || isPageButton)
                });
            } catch (err) {
                res = { ok: false, error: err?.message || 'Extension unreachable' };
            }

            if (this.destroyed || !btnEl.isConnected) return;

            btnEl.disabled = false;
            resetClasses();

            if (res?.ok) {
                if (res.launched) {
                    btnEl.classList.add('is-launched');
                    if (labelEl) labelEl.textContent = isPageButton ? '✔ Launching…' : '✔ Launch';
                } else if (res.duplicates > 0 && !(res.queued > 0)) {
                    this.avdOnline = true;
                    btnEl.classList.add('is-duplicate');
                    if (labelEl) labelEl.textContent = 'Duplicate';
                } else if (res.queued > 0) {
                    this.avdOnline = true;
                    btnEl.classList.add('is-queued');
                    if (labelEl) labelEl.textContent = res.paused ? '✔ Paused' : '✔ Queued';
                } else if (res.status === 'pending') {
                    this.avdOnline = true;
                    btnEl.classList.add('is-launched');
                    if (labelEl) labelEl.textContent = '✔ Pending';
                } else if (res.invalid > 0) {
                    btnEl.classList.add('is-error');
                    if (labelEl) labelEl.textContent = '✕ Invalid';
                } else {
                    this.avdOnline = true;
                    btnEl.classList.add('is-queued');
                    if (labelEl) labelEl.textContent = '✔ Queued';
                }
            } else {
                btnEl.classList.add('is-error');
                btnEl.title = res?.error || 'Failed to send to AVD';
                if (labelEl) labelEl.textContent = '✕ Failed';
            }

            this.syncAvdStatusIndicators();

            if (isPageButton && this._avdPageResetTimer) {
                clearTimeout(this._avdPageResetTimer);
                this._avdPageResetTimer = null;
            }

            const timerId = setTimeout(() => {
                this._avdCardResetTimers.delete(timerId);
                if (isPageButton && this._avdPageResetTimer === timerId) {
                    this._avdPageResetTimer = null;
                }
                if (this.destroyed || !btnEl.isConnected) return;
                resetClasses();
                btnEl.title = defaultTitle;
                if (labelEl) labelEl.textContent = defaultLabel;
                this.syncAvdStatusIndicators();
            }, 2200);

            if (isPageButton) {
                this._avdPageResetTimer = timerId;
            } else {
                this._avdCardResetTimers.add(timerId);
            }
        }

        setAvdEnabled(enabled) {
            const nextEnabled = enabled === true;
            const changed = this.avdEnabled !== nextEnabled;
            this.avdEnabled = nextEnabled;
            if (!nextEnabled) {
                this.avdOnline = null;
            }
            if (this.destroyed || !this.host || !changed) return;
            this.updateAvdUiVisibility();
            this.renderStreams();
            if (nextEnabled && this.isVisible) {
                this.refreshAvdStatus();
            }
        }

        async refreshAvdStatus() {
            if (!this.avdEnabled || this.destroyed || !this.host || !this.isVisible) return;
            try {
                const res = await chrome.runtime.sendMessage({ type: 'AVD_PING' });
                if (!this.avdEnabled || this.destroyed || !this.shadow) return;
                this.avdOnline = !!res?.online;
                this.syncAvdStatusIndicators();
            } catch (e) {}
        }

        setPanelVisibility(visible) {
            if (this.destroyed || !this.host) {
                return { visible: false, minimized: false };
            }

            const targetVisible = typeof visible === 'boolean' ? visible : !this.isVisible;
            if (targetVisible) {
                this.setHostVisibility(true);
                this.userManuallyHid = false;
                this.setMinimized(false);
                if (this.avdEnabled) {
                    this.refreshAvdStatus();
                }
                requestAnimationFrame(() => this.clampToViewport());
            } else {
                this.setHostVisibility(false);
                this.userManuallyHid = true;
            }

            return { visible: this.isVisible, minimized: this.isMinimized };
        }

        toggleVisibility() {
            if (this.destroyed || !this.host) return;
            const mountRoot = document.documentElement || document.body;
            const detached = this.host.isConnected === false || (mountRoot && !mountRoot.contains(this.host));
            if (!this.isVisible || this.host.style.display === 'none' || detached) {
                this.setPanelVisibility(true);
            } else if (this.isMinimized) {
                this.setMinimized(false);
            } else {
                this.setMinimized(true);
            }
            requestAnimationFrame(() => this.clampToViewport());
        }

        attachResizeObserver() {
            this._onWindowResize = () => {
                if (this.destroyed) return;
                if (this._resizeRaf) cancelAnimationFrame(this._resizeRaf);
                this._resizeRaf = requestAnimationFrame(() => {
                    this.ensureHostConnected();
                    this.clampToViewport();
                });
            };
            window.addEventListener('resize', this._onWindowResize, { passive: true });
        }

        destroy() {
            this.destroyed = true;
            this.isVisible = false;
            this.isDragging = false;

            if (this._resizeRaf) {
                cancelAnimationFrame(this._resizeRaf);
                this._resizeRaf = null;
            }
            if (this._hostRecoveryRaf) {
                cancelAnimationFrame(this._hostRecoveryRaf);
                this._hostRecoveryRaf = null;
            }
            if (this._hostRecoveryTimer) {
                clearTimeout(this._hostRecoveryTimer);
                this._hostRecoveryTimer = null;
            }
            if (this._hostGuardObserver) {
                this._hostGuardObserver.disconnect();
                this._hostGuardObserver = null;
            }
            if (this._onLoadEnsure) {
                window.removeEventListener('load', this._onLoadEnsure);
                this._onLoadEnsure = null;
            }
            if (this._onReadyStateEnsure && typeof document.removeEventListener === 'function') {
                document.removeEventListener('readystatechange', this._onReadyStateEnsure);
                this._onReadyStateEnsure = null;
            }
            if (this._onWindowResize) {
                window.removeEventListener('resize', this._onWindowResize);
                this._onWindowResize = null;
            }
            if (this._activePointerMove) {
                window.removeEventListener('pointermove', this._activePointerMove);
                this._activePointerMove = null;
            }
            if (this._activePointerUp) {
                window.removeEventListener('pointerup', this._activePointerUp);
                this._activePointerUp = null;
            }
            if (this._onDomMount) {
                window.removeEventListener('DOMContentLoaded', this._onDomMount);
                this._onDomMount = null;
            }
            if (this._avdPageResetTimer) {
                clearTimeout(this._avdPageResetTimer);
                this._avdPageResetTimer = null;
            }
            for (const timerId of this._avdCardResetTimers) {
                clearTimeout(timerId);
            }
            this._avdCardResetTimers.clear();

            this.streams = [];
            this.selectedVariants.clear();

            if (this.host) {
                try {
                    if (typeof this.host.hidePopover === 'function' && this.host.matches?.(':popover-open')) {
                        this.host.hidePopover();
                    }
                } catch (e) {}
                if (this.host.parentNode) {
                    this.host.parentNode.removeChild(this.host);
                }
            }
            this.host = null;
            this.shadow = null;
            this.container = null;
            this.pill = null;
        }

        clampToViewport() {
            if (!this.host || !this.isVisible || this.host.style.display === 'none') return;
            this.ensureHostConnected();
            const currentRect = this.host.getBoundingClientRect();
            if (currentRect.width === 0 || currentRect.height === 0) return;

            const margin = 12;
            const maxLeft = Math.max(margin, window.innerWidth - currentRect.width - margin);
            const maxTop = Math.max(margin, window.innerHeight - currentRect.height - margin);

            const clampedLeft = Math.max(margin, Math.min(currentRect.left, maxLeft));
            const clampedTop = Math.max(margin, Math.min(currentRect.top, maxTop));

            if (Math.abs(clampedLeft - currentRect.left) > 1 || Math.abs(clampedTop - currentRect.top) > 1) {
                this.applyPosition(clampedLeft, clampedTop);
            }
        }

        applySavedPosition(savedPos) {
            if (!savedPos) {
                this._hostPos = { left: 'auto', top: 'auto', right: '24px', bottom: '24px' };
                this._syncingHost = true;
                try {
                    this.setHostStyle('left', 'auto');
                    this.setHostStyle('top', 'auto');
                    this.setHostStyle('right', '24px');
                    this.setHostStyle('bottom', '24px');
                } finally {
                    this._syncingHost = false;
                }
                return;
            }

            const currentWidth = this.host.offsetWidth || (this.isMinimized ? 150 : 400);
            const currentHeight = this.host.offsetHeight || 200;
            const margin = 12;

            let left = 0;
            let top = 0;

            if (savedPos.isRightAnchored) {
                const rightOffset = savedPos.rightOffset !== undefined ? savedPos.rightOffset : 24;
                left = window.innerWidth - currentWidth - rightOffset;
            } else if (savedPos.leftOffset !== undefined) {
                left = savedPos.leftOffset;
            } else {
                left = savedPos.left !== undefined ? savedPos.left : margin;
            }

            if (savedPos.isBottomAnchored) {
                const bottomOffset = savedPos.bottomOffset !== undefined ? savedPos.bottomOffset : 24;
                top = window.innerHeight - currentHeight - bottomOffset;
            } else if (savedPos.topOffset !== undefined) {
                top = savedPos.topOffset;
            } else {
                top = savedPos.top !== undefined ? savedPos.top : margin;
            }

            const maxLeft = Math.max(margin, window.innerWidth - currentWidth - margin);
            const maxTop = Math.max(margin, window.innerHeight - currentHeight - margin);

            left = Math.max(margin, Math.min(left, maxLeft));
            top = Math.max(margin, Math.min(top, maxTop));

            this.applyPosition(left, top);
        }

        attachDragEvents() {
            const dragTargets = [
                this.shadow.getElementById('drag-header'),
                this.shadow.getElementById('widget-pill')
            ];

            const header = this.shadow.getElementById('drag-header');
            if (header) {
                // Double-click header resets widget to default bottom-right position
                header.addEventListener('dblclick', (e) => {
                    if (e.target?.closest && e.target.closest('button, select, option, input')) return;
                    e.preventDefault();
                    e.stopPropagation();
                    this.applySavedPosition(null);
                    try {
                        chrome.storage.local.remove('m3u8_panel_pos');
                    } catch (err) {}
                });
            }

            dragTargets.forEach(target => {
                if (!target) return;

                target.addEventListener('pointerdown', (e) => {
                    if ((e.target?.closest && e.target.closest('button, select, option, input')) || ['BUTTON', 'SELECT', 'OPTION', 'INPUT'].includes(e.target?.tagName)) return;

                    this.isDragging = true;
                    this.wasDragging = false;
                    target.setPointerCapture(e.pointerId);

                    const rect = this.host.getBoundingClientRect();
                    this.dragStartX = e.clientX;
                    this.dragStartY = e.clientY;
                    this.initialLeft = rect.left;
                    this.initialTop = rect.top;

                    const onPointerMove = (moveEvt) => {
                        if (!this.isDragging) return;
                        const deltaX = moveEvt.clientX - this.dragStartX;
                        const deltaY = moveEvt.clientY - this.dragStartY;

                        if (Math.abs(deltaX) > 3 || Math.abs(deltaY) > 3) {
                            this.wasDragging = true;
                        }

                        let newLeft = this.initialLeft + deltaX;
                        let newTop = this.initialTop + deltaY;

                        const currentWidth = this.host.offsetWidth || (this.isMinimized ? 150 : 400);
                        const currentHeight = this.host.offsetHeight || 200;
                        const margin = 12;

                        const maxLeft = Math.max(margin, window.innerWidth - currentWidth - margin);
                        const maxTop = Math.max(margin, window.innerHeight - currentHeight - margin);

                        newLeft = Math.max(margin, Math.min(newLeft, maxLeft));
                        newTop = Math.max(margin, Math.min(newTop, maxTop));

                        this.applyPosition(newLeft, newTop);
                    };

                    const onPointerUp = (upEvt) => {
                        if (!this.isDragging) return;
                        this.isDragging = false;
                        try {
                            target.releasePointerCapture(upEvt.pointerId);
                        } catch (err) {}
                        window.removeEventListener('pointermove', onPointerMove);
                        window.removeEventListener('pointerup', onPointerUp);
                        this._activePointerMove = null;
                        this._activePointerUp = null;

                        const currentRect = this.host.getBoundingClientRect();
                        const isRightAnchored = (currentRect.left + currentRect.width / 2) > (window.innerWidth / 2);
                        const isBottomAnchored = (currentRect.top + currentRect.height / 2) > (window.innerHeight / 2);

                        const pos = {
                            isRightAnchored,
                            isBottomAnchored,
                            rightOffset: Math.max(0, window.innerWidth - currentRect.right),
                            leftOffset: Math.max(0, currentRect.left),
                            bottomOffset: Math.max(0, window.innerHeight - currentRect.bottom),
                            topOffset: Math.max(0, currentRect.top),
                            left: currentRect.left,
                            top: currentRect.top
                        };

                        try {
                            chrome.storage.local.set({ m3u8_panel_pos: pos });
                        } catch (err) {}

                        setTimeout(() => { this.wasDragging = false; }, 50);
                    };

                    this._activePointerMove = onPointerMove;
                    this._activePointerUp = onPointerUp;
                    window.addEventListener('pointermove', onPointerMove);
                    window.addEventListener('pointerup', onPointerUp);
                });
            });
        }

        applyPosition(left, top) {
            const leftVal = `${Math.round(left)}px`;
            const topVal = `${Math.round(top)}px`;
            this._hostPos = { left: leftVal, top: topVal, right: 'auto', bottom: 'auto' };
            this._syncingHost = true;
            try {
                this.setHostStyle('right', 'auto');
                this.setHostStyle('bottom', 'auto');
                this.setHostStyle('left', leftVal);
                this.setHostStyle('top', topVal);
            } finally {
                this._syncingHost = false;
            }
        }

        getStreamIdentityKeys(stream, includeMasterVariants = true) {
            const keys = new Set();
            if (!stream) return keys;
            if (stream.masterUrl) keys.add(canonicalUrl(stream.masterUrl));
            if (Array.isArray(stream.aliases)) {
                for (const a of stream.aliases) {
                    if (a) keys.add(a.includes('://') ? canonicalUrl(a) : a.toLowerCase());
                }
            }
            if (Array.isArray(stream.variants) && (!stream.isMaster || includeMasterVariants)) {
                for (const v of stream.variants) {
                    if (v?.url && (!stream.isMaster || !v.isAudio || stream.mediaType === 'audio')) {
                        keys.add(canonicalUrl(v.url));
                    }
                }
            }
            return keys;
        }

        deduplicateStreamList(streams) {
            const out = [];
            for (const item of streams || []) {
                if (!item) continue;
                const matchIdx = out.findIndex(existing => {
                    if (existing.id && item.id && existing.id === item.id) return true;
                    if (existing.mediaGroupId && item.mediaGroupId && existing.mediaGroupId === item.mediaGroupId) return true;
                    const includeVariants = !(existing.isMaster && item.isMaster);
                    const exKeys = this.getStreamIdentityKeys(existing, includeVariants);
                    const itemKeys = this.getStreamIdentityKeys(item, includeVariants);
                    for (const k of itemKeys) {
                        if (exKeys.has(k)) return true;
                    }
                    return false;
                });
                if (matchIdx < 0) {
                    out.push(item);
                } else {
                    const existing = out[matchIdx];
                    const exBytes = existing.variants?.[0]?.estimatedBytes || 0;
                    const inBytes = item.variants?.[0]?.estimatedBytes || 0;
                    if ((!existing.isMaster && item.isMaster) || (exBytes === 0 && inBytes > 0)) {
                        out[matchIdx] = item;
                    }
                }
            }
            return out;
        }

        setStreams(streams, options = {}) {
            if (this.destroyed || !this.host) return;
            if (typeof options.avdEnabled === 'boolean') {
                const avdChanged = this.avdEnabled !== options.avdEnabled;
                this.avdEnabled = options.avdEnabled;
                if (!this.avdEnabled) {
                    this.avdOnline = null;
                }
                if (avdChanged) {
                    this.updateAvdUiVisibility();
                }
            }
            const prevCount = this.streams.length;
            this.streams = this.deduplicateStreamList(streams);
            this.renderStreams();

            if (this.streams.length === 0) {
                this.selectedVariants.clear();
                if (options.hideIfEmpty && this.isVisible) {
                    this.setHostVisibility(false);
                }
                return;
            }

            const shouldAutoShow = options.autoShowPanel !== false;
            const hasNewStream = this.streams.length > prevCount;
            if (shouldAutoShow && (hasNewStream || (!this.userManuallyHid && !this.isVisible))) {
                const wasVisible = this.isVisible;
                this.setHostVisibility(true);
                if (this.avdEnabled && !wasVisible) {
                    this.refreshAvdStatus();
                }
                requestAnimationFrame(() => this.clampToViewport());
            } else if (this.isVisible) {
                this.ensureHostConnected();
            }
        }

        addStream(stream) {
            if (this.destroyed || !this.host || !stream || !stream.id) return;

            const incomingKeys = this.getStreamIdentityKeys(stream);
            const existingIdx = this.streams.findIndex(s => {
                if (s.id === stream.id) return true;
                if (s.mediaGroupId && s.mediaGroupId === stream.mediaGroupId) return true;
                const sKeys = this.getStreamIdentityKeys(s);
                for (const k of incomingKeys) {
                    if (sKeys.has(k)) return true;
                }
                return false;
            });

            if (existingIdx >= 0) {
                const existing = this.streams[existingIdx];
                if (existing.duration > 0 && (!stream.duration || stream.duration === 0)) {
                    existing.masterUrl = stream.masterUrl;
                    if (existing.variants[0] && stream.variants[0]) {
                        existing.variants[0].url = stream.variants[0].url;
                    }
                } else if (stream.isMaster || !existing.isMaster || (stream.duration > 0 && (!existing.duration || existing.duration === 0))) {
                    this.streams[existingIdx] = stream;
                }
            } else {
                this.streams.push(stream);
            }

            this.streams = this.deduplicateStreamList(this.streams);
            this.renderStreams();

            const wasVisible = this.isVisible;
            this.setHostVisibility(true);
            if (this.avdEnabled && !wasVisible) {
                this.refreshAvdStatus();
            }
        }

        formatDuration(seconds) {
            if (typeof seconds !== 'number' || isNaN(seconds) || seconds < 0) return 'Unknown';
            const totalSecs = Math.round(seconds);
            const hrs = Math.floor(totalSecs / 3600);
            const mins = Math.floor((totalSecs % 3600) / 60);
            const secs = totalSecs % 60;
            const pad = (n) => String(n).padStart(2, '0');
            if (hrs > 0) return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
            return `${pad(mins)}:${pad(secs)}`;
        }

        formatFileSize(bytes) {
            if (typeof bytes !== 'number' || isNaN(bytes) || bytes <= 0) return 'Unknown size';
            if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
            if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
            return `${Math.round(bytes / 1024)} KB`;
        }

        updateVideoResolution(resolution, duration, src) {
            if (this.destroyed || !this.host) return;
            const hasExplicitHttpSrc = typeof src === 'string' && /^https?:\/\//i.test(src);
            const srcC = hasExplicitHttpSrc ? canonicalUrl(src) : '';
            const hlsStreams = this.streams.filter(item => item.isHls !== false);
            const hasOtherHlsDurationMatch = !hasExplicitHttpSrc && duration > 0 && hlsStreams.some(
                item => item.duration > 0 && Math.abs(item.duration - duration) <= 3
            );
            const unassignedHlsCount = !hasExplicitHttpSrc
                ? hlsStreams.filter(item => (!item.duration || item.duration === 0) || item.variants.some(v => !v.resolution || v.resolution === 'Direct Stream' || v.resolution.includes('~'))).length
                : 0;
            let updated = false;

            for (const s of this.streams) {
                const keys = this.getStreamIdentityKeys(s, true);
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
                        s.formattedDuration = this.formatDuration(duration);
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
                                v.formattedDuration = this.formatDuration(duration);
                            }
                            const activeDur = v.duration || duration || s.duration;
                            if (!s.isPageLink && activeDur > 0) {
                                if (s.isHls === false && v.estimatedBytes > 0) {
                                    v.bandwidth = Math.round((v.estimatedBytes * 8) / activeDur);
                                } else {
                                    let standardBps = 1_600_000;
                                    if (resolution.includes('2160')) standardBps = 12_000_000;
                                    else if (resolution.includes('1440')) standardBps = 6_000_000;
                                    else if (resolution.includes('1080')) standardBps = 3_200_000;
                                    else if (resolution.includes('720')) standardBps = 1_800_000;
                                    else if (resolution.includes('480')) standardBps = 800_000;
                                    else if (resolution.includes('360')) standardBps = 450_000;

                                    if (!v.bandwidth || v.bandwidth < standardBps * 0.45) {
                                        v.bandwidth = standardBps;
                                    }
                                    v.estimatedBytes = Math.round((v.bandwidth / 8) * activeDur);
                                    v.formattedSize = this.formatFileSize(v.estimatedBytes);
                                }
                            }
                            updated = true;
                        }
                    });
                }
            }
            if (updated) {
                this.renderStreams();
            }
        }

        getVariantDimensions(variant) {
            if (!variant) return null;
            if (variant.resolution) {
                const match = variant.resolution.match(/^(\d+)x(\d+)$/i);
                if (match) {
                    return { w: parseInt(match[1], 10), h: parseInt(match[2], 10) };
                }
            }
            if (variant.resolutionLabel) {
                const dimMatch = variant.resolutionLabel.match(/^(\d+)x(\d+)$/i);
                if (dimMatch) {
                    return { w: parseInt(dimMatch[1], 10), h: parseInt(dimMatch[2], 10) };
                }
                const pMatch = variant.resolutionLabel.match(/(\d+)p/i);
                if (pMatch) {
                    const h = parseInt(pMatch[1], 10);
                    const w = Math.round((h * 16) / 9);
                    return { w, h };
                }
            }
            return null;
        }

        matchesResolution(variant) {
            if (!this.minWidth && !this.minHeight) return true;
            if (variant.isAudio) return true;

            const dims = this.getVariantDimensions(variant);
            if (!dims) {
                return !(this.minWidth > 0 && this.minHeight > 0);
            }

            const { w, h } = dims;
            const minW = this.minWidth || 0;
            const minH = this.minHeight || 0;

            const direct = (!minW || w >= minW) && (!minH || h >= minH);
            const rotated = (!minW || h >= minW) && (!minH || w >= minH);

            return direct || rotated;
        }

        getProcessedStreams() {
            let list = [...this.streams];

            if (this.typeFilter === 'video') {
                list = list.filter(s => s.mediaType !== 'audio');
            } else if (this.typeFilter === 'audio') {
                list = list.filter(s => s.mediaType === 'audio');
            }

            if (this.minDuration > 0) {
                list = list.filter(s => s.isLive || (s.duration || 0) >= this.minDuration);
            }

            if (this.minWidth > 0 || this.minHeight > 0) {
                list = list.filter(s => {
                    if (s.mediaType === 'audio') return true;
                    return s.variants.some(v => this.matchesResolution(v));
                });
            }

            list.sort((a, b) => {
                if (this.sortBy === 'duration_desc') {
                    return (b.duration || 0) - (a.duration || 0);
                }
                if (this.sortBy === 'duration_asc') {
                    return (a.duration || 0) - (b.duration || 0);
                }
                if (this.sortBy === 'size_desc') {
                    const maxBytesA = Math.max(...a.variants.map(v => v.estimatedBytes || 0), 0);
                    const maxBytesB = Math.max(...b.variants.map(v => v.estimatedBytes || 0), 0);
                    return maxBytesB - maxBytesA;
                }
                if (this.sortBy === 'res_desc') {
                    const getResScore = (s) => Math.max(...s.variants.map(v => {
                        const dims = this.getVariantDimensions(v);
                        return dims ? Math.max(dims.w, dims.h) : 0;
                    }), 0);
                    return getResScore(b) - getResScore(a);
                }
                return (b.discoveredAt || 0) - (a.discoveredAt || 0);
            });

            return list;
        }

        renderStreams() {
            const streamCountBadge = this.shadow.getElementById('stream-count-badge');
            const pillCount = this.shadow.getElementById('pill-count');
            const listContainer = this.shadow.getElementById('stream-list-container');

            if (streamCountBadge) streamCountBadge.textContent = String(this.streams.length);
            if (pillCount) pillCount.textContent = String(this.streams.length);

            if (!listContainer) return;

            const processed = this.getProcessedStreams();

            if (processed.length === 0) {
                if (this.streams.length === 0) {
                    listContainer.innerHTML = `<div class="empty-state">No video or .m3u8 media detected on this page yet.</div>`;
                } else {
                    listContainer.innerHTML = `<div class="empty-state">No media matches current filters (${this.streams.length} detected). Try clearing or adjusting Min W / H / Dur.</div>`;
                }
                return;
            }

            listContainer.innerHTML = '';

            processed.forEach((stream, index) => {
                const card = this.createMediaCard(stream, index);
                listContainer.appendChild(card);
            });
        }

        createMediaCard(stream, index) {
            const card = document.createElement('div');
            card.className = 'media-card';
            card.dataset.id = stream.id;

            let selectedIdx;
            const savedKey = this.selectedVariants.get(stream.id);
            if (typeof savedKey === 'string') {
                const byUrlIdx = stream.variants.findIndex(v => v?.url && canonicalUrl(v.url) === savedKey);
                if (byUrlIdx >= 0) selectedIdx = byUrlIdx;
            }
            if (selectedIdx === undefined) {
                const firstVideoIdx = stream.variants.findIndex(v => !v.isAudio);
                selectedIdx = firstVideoIdx >= 0 ? firstVideoIdx : 0;

                if (this.minWidth > 0 || this.minHeight > 0) {
                    const matchIdx = stream.variants.findIndex(v => !v.isAudio && this.matchesResolution(v));
                    if (matchIdx >= 0) selectedIdx = matchIdx;
                }
            }

            const activeVariant = stream.variants[selectedIdx] || stream.variants[0];
            const hasVideoVariants = stream.variants.some(v => !v.isAudio);
            const isAudioCard = !hasVideoVariants;
            const icon = isAudioCard ? '🎵' : '🎬';
            const itemNumber = index + 1;
            const mediaLabel = isAudioCard ? `Audio #${itemNumber}` : `Video #${itemNumber}`;

            const videoVariants = stream.variants.map((v, i) => ({ v, i })).filter(item => !item.v.isAudio);
            const audioVariants = stream.variants.map((v, i) => ({ v, i })).filter(item => item.v.isAudio);
            const orderedVariants = [...videoVariants, ...audioVariants];

            const activeRes = activeVariant?.resolution || activeVariant?.resolutionLabel;
            const showResBadge = activeRes && !activeRes.startsWith('Audio') && activeRes !== 'YouTube Video' && activeRes !== 'Video Link';
            const resBadgeText = showResBadge ? activeRes : (stream.isMaster ? 'Multi-res' : '');
            const formatBadge = stream.mediaFormat || (stream.isHls === false ? (isAudioCard ? 'AUDIO' : 'VIDEO') : 'M3U8');
            const isPageLink = !!stream.isPageLink;
            const kindLabel = isPageLink
                ? 'YouTube Video'
                : (stream.isMaster
                    ? 'Master (Multi-quality)'
                    : (stream.isHls === false
                        ? (isAudioCard ? `${formatBadge} Audio` : `${formatBadge} Video`)
                        : (isAudioCard ? 'Audio Stream' : 'Direct Stream')));
            const copyButtonText = isPageLink ? '📋 Copy Video Link' : `📋 Copy ${formatBadge}`;

            const hasSizeBadge = Boolean(activeVariant?.formattedSize && activeVariant.formattedSize !== 'Unknown size');
            const badgesHtml = [
                stream.isLive ? '<span class="badge badge-live">LIVE</span>' : '',
                stream.duration > 0 ? `<span class="badge badge-duration">⏱ ${escapeHtml(stream.formattedDuration)}</span>` : '',
                hasSizeBadge ? `<span class="badge badge-size" id="size-badge-${escapeHtml(stream.id)}">💾 ${escapeHtml(activeVariant.formattedSize)}</span>` : '',
                resBadgeText ? `<span class="badge badge-format" id="res-badge-${escapeHtml(stream.id)}">${escapeHtml(resBadgeText)}</span>` : ''
            ].filter(Boolean).join('');

            card.innerHTML = `
                <div class="card-header">
                    <span class="media-type-icon">${icon}</span>
                    <div class="media-info">
                        <div class="media-title-row" title="${escapeHtml(stream.masterUrl)}">
                            <span class="media-title">${escapeHtml(mediaLabel)}</span>
                            <span class="media-subtext">${escapeHtml(stream.origin)} • ${escapeHtml(kindLabel)}</span>
                        </div>
                        ${badgesHtml ? `<div class="media-badges">${badgesHtml}</div>` : ''}
                    </div>
                </div>

                <div class="variant-chips" id="chips-${escapeHtml(stream.id)}">
                    ${orderedVariants.map(({ v, i }) => {
                        const isAudioChip = v.isAudio;
                        const label = isAudioChip
                            ? `🎵 ${v.resolutionLabel || 'Audio'}`
                            : (v.resolution || v.resolutionLabel || `Quality ${i + 1}`);
                        const sizePart = v.formattedSize && v.formattedSize !== 'Unknown size' ? ` · ${v.formattedSize}` : '';
                        return `
                            <button class="variant-chip ${isAudioChip ? 'chip-audio' : ''} ${i === selectedIdx ? 'active' : ''}" data-idx="${i}" title="${escapeHtml(v.url)}">
                                ${escapeHtml(label)}${escapeHtml(sizePart)}
                            </button>
                        `;
                    }).join('')}
                </div>

                <div class="card-actions">
                    <button class="btn-copy-primary" id="btn-copy-${escapeHtml(stream.id)}">
                        <span>${escapeHtml(copyButtonText)}</span>
                    </button>
                    ${stream.isMaster ? `
                        <button class="btn-copy-secondary" id="btn-copy-master-${escapeHtml(stream.id)}" title="Copy master adaptive playlist URL (synced audio & video)">
                            Copy Master
                        </button>
                    ` : (!isPageLink && stream.isHls === false ? `
                        <button class="btn-copy-secondary" id="btn-open-${escapeHtml(stream.id)}" title="Open direct media URL in a new tab">
                            ↗ Open
                        </button>
                    ` : '')}
                    ${this.avdEnabled ? `
                    <button class="btn-avd-action" id="btn-avd-${escapeHtml(stream.id)}" title="Send selected stream to AVD downloader">
                        <span class="avd-dot ${this.avdOnline === true ? 'online' : ''}" data-avd-dot></span>
                        <span class="avd-btn-label">AVD</span>
                    </button>
                    ` : ''}
                </div>
            `;

            const chipsContainer = card.querySelector(`#chips-${stream.id}`);
            chipsContainer.querySelectorAll('.variant-chip').forEach(chip => {
                chip.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const idx = parseInt(chip.dataset.idx, 10);
                    const newVariant = stream.variants[idx];
                    if (newVariant?.url) {
                        this.selectedVariants.set(stream.id, canonicalUrl(newVariant.url));
                    }

                    chipsContainer.querySelectorAll('.variant-chip').forEach(c => c.classList.remove('active'));
                    chip.classList.add('active');

                    const sizeBadge = card.querySelector(`#size-badge-${stream.id}`);
                    if (sizeBadge && newVariant?.formattedSize && newVariant.formattedSize !== 'Unknown size') {
                        sizeBadge.textContent = `💾 ${newVariant.formattedSize}`;
                    }

                    const resBadge = card.querySelector(`#res-badge-${stream.id}`);
                    if (resBadge) {
                        const newRes = newVariant?.resolution || newVariant?.resolutionLabel;
                        if (newRes && !newRes.startsWith('Audio')) {
                            resBadge.textContent = newRes;
                        }
                    }
                });
            });

            const getActiveVariant = () => {
                const activeChip = chipsContainer.querySelector('.variant-chip.active');
                const chipIdx = activeChip ? parseInt(activeChip.dataset.idx, 10) : NaN;
                const activeIdx = !Number.isNaN(chipIdx) ? chipIdx : selectedIdx;
                return stream.variants[activeIdx] || stream.variants[0] || null;
            };

            const getActiveVariantUrl = () => {
                if (stream.isPageLink) {
                    const pageYt = getYouTubePageInfo(window.location.href);
                    const cardYt = getYouTubePageInfo(stream.masterUrl);
                    if (pageYt.isVideoPage && pageYt.videoId === cardYt.videoId) {
                        return window.location.href;
                    }
                }
                return getActiveVariant()?.url || stream.masterUrl;
            };

            const btnCopy = card.querySelector(`#btn-copy-${stream.id}`);
            btnCopy.addEventListener('click', async (e) => {
                e.stopPropagation();
                const targetUrl = getActiveVariantUrl();

                try {
                    await navigator.clipboard.writeText(targetUrl);
                } catch (err) {
                    const ta = document.createElement('textarea');
                    ta.value = targetUrl;
                    document.body.appendChild(ta);
                    ta.select();
                    document.execCommand('copy');
                    document.body.removeChild(ta);
                }

                btnCopy.classList.add('copied');
                btnCopy.innerHTML = `<span>✓ Copied!</span>`;

                setTimeout(() => {
                    if (this.destroyed || !btnCopy.isConnected) return;
                    btnCopy.classList.remove('copied');
                    btnCopy.innerHTML = `<span>${escapeHtml(copyButtonText)}</span>`;
                }, 2000);
            });

            const btnOpen = card.querySelector(`#btn-open-${stream.id}`);
            if (btnOpen) {
                btnOpen.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const targetUrl = getActiveVariantUrl();
                    if (targetUrl) {
                        window.open(targetUrl, '_blank', 'noopener');
                    }
                });
            }

            const btnAvd = card.querySelector(`#btn-avd-${stream.id}`);
            if (btnAvd) {
                btnAvd.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const activeVar = getActiveVariant();
                    const targetUrl = getActiveVariantUrl();
                    if (!targetUrl) return;
                    const format = activeVar?.isAudio ? 'audio' : 'auto';
                    const labelEl = btnAvd.querySelector('.avd-btn-label');
                    await this.sendAvdDownloadWithFeedback(btnAvd, labelEl, {
                        url: targetUrl,
                        title: isPageLink ? (document.title || '') : '',
                        format,
                        defaultLabel: 'AVD',
                        defaultTitle: 'Send selected stream to AVD downloader',
                        isPageButton: false,
                        isPageDownload: isPageLink
                    });
                });
            }

            const btnCopyMaster = card.querySelector(`#btn-copy-master-${stream.id}`);
            if (btnCopyMaster) {
                btnCopyMaster.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    try {
                        await navigator.clipboard.writeText(stream.masterUrl);
                    } catch (err) {
                        const ta = document.createElement('textarea');
                        ta.value = stream.masterUrl;
                        document.body.appendChild(ta);
                        ta.select();
                        document.execCommand('copy');
                        document.body.removeChild(ta);
                    }
                    btnCopyMaster.textContent = 'Copied!';
                    setTimeout(() => {
                        btnCopyMaster.textContent = 'Copy Master';
                    }, 2000);
                });
            }

            return card;
        }
    }

    const isTopFrame = window === window.top;
    let panel = null;
    let domObserver = null;
    let mutationRaf = null;
    let isDestroyed = false;
    let lastKnownHref = window.location.href;
    const sentMediaUrls = new Set();

    function handleYouTubeSpaNavigation() {
        if (isDestroyed || !isTopFrame) return;
        const currentHref = window.location.href;
        if (!currentHref || currentHref === lastKnownHref) return;
        lastKnownHref = currentHref;
        sentMediaUrls.clear();
        try {
            chrome.runtime.sendMessage({
                type: 'PAGE_URL_CHANGED',
                url: currentHref,
                title: document.title || ''
            });
        } catch (e) {}
    }

    function isIgnoredSrc(src) {
        if (!src || typeof src !== 'string') return true;
        const trimmed = src.trim();
        if (!trimmed) return true;
        if (/^(blob:|data:|mediastream:|about:|javascript:)/i.test(trimmed)) return true;
        try {
            const parsed = new URL(trimmed, window.location.href);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
            if (/\.(ts|m4s|m4f|vtt|srt|webvtt|key|png|jpe?g|gif|webp|svg|ico)$/i.test(parsed.pathname)) {
                return true;
            }
            return false;
        } catch (e) {
            return true;
        }
    }

    function inspectMediaElements() {
        if (isDestroyed) return;
        if (getYouTubePageInfo(window.location.href).isYouTube) return;
        const mediaNodes = document.querySelectorAll('video, audio, source');
        mediaNodes.forEach(node => {
            const parentMedia = node.tagName === 'SOURCE' ? node.closest('video, audio') : node;
            const mediaHint = parentMedia && parentMedia.tagName === 'AUDIO' ? 'audio' : 'video';
            const candidates = [node.currentSrc, node.src, node.getAttribute('src')];

            for (const rawSrc of candidates) {
                if (isIgnoredSrc(rawSrc)) continue;
                try {
                    const absoluteUrl = new URL(rawSrc, window.location.href).href;
                    const key = canonicalUrl(absoluteUrl);
                    if (sentMediaUrls.has(key)) continue;
                    sentMediaUrls.add(key);

                    const duration = parentMedia && Number.isFinite(parentMedia.duration) && parentMedia.duration > 0
                        ? parentMedia.duration
                        : 0;
                    const resolution = parentMedia && parentMedia.videoWidth > 0 && parentMedia.videoHeight > 0
                        ? `${parentMedia.videoWidth}x${parentMedia.videoHeight}`
                        : '';

                    chrome.runtime.sendMessage({
                        type: 'INSPECT_URL',
                        url: absoluteUrl,
                        mediaHint,
                        duration,
                        resolution
                    });
                } catch (e) {}
            }
        });
    }

    // Inspect live playing <video> elements to capture exact decoded pixel dimensions
    function inspectVideoResolutions() {
        if (isDestroyed) return;
        const yt = getYouTubePageInfo(window.location.href);
        if (yt.isYouTube && (!isTopFrame || !yt.isVideoPage)) return;
        inspectMediaElements();
        let videoNodes = [...document.querySelectorAll('video')];
        if (yt.isYouTube) {
            const activeShortVideo = document.querySelector && document.querySelector('ytd-reel-video-renderer[is-active] video');
            const mainPlayerVideo = document.querySelector && document.querySelector('#movie_player:not(.ad-showing) video.html5-main-video');
            if (activeShortVideo) {
                videoNodes = [activeShortVideo];
            } else if (mainPlayerVideo) {
                videoNodes = [mainPlayerVideo];
            } else {
                videoNodes = videoNodes.filter(v => !(typeof v.closest === 'function' && v.closest('.ad-showing')));
            }
        }
        videoNodes.forEach(v => {
            if (v.videoWidth > 0 && v.videoHeight > 0) {
                const resolution = `${v.videoWidth}x${v.videoHeight}`;
                const duration = v.duration || 0;
                const src = v.currentSrc || v.src || '';

                if (panel) {
                    panel.updateVideoResolution(resolution, duration, src);
                }

                try {
                    chrome.runtime.sendMessage({
                        type: 'VIDEO_RESOLUTION_DETECTED',
                        resolution,
                        duration,
                        src
                    });
                } catch (e) {}
            }
        });
    }

    function onDomContentLoaded() {
        if (isDestroyed || !domObserver) return;
        const target = (typeof Node !== 'undefined' && document instanceof Node)
            ? document
            : (document.documentElement || document.body);
        if (target) {
            domObserver.observe(target, { childList: true, subtree: true });
        }
        inspectMediaElements();
        inspectVideoResolutions();
    }

    function teardownSniffer() {
        if (isDestroyed) return;
        isDestroyed = true;

        if (mutationRaf) {
            cancelAnimationFrame(mutationRaf);
            mutationRaf = null;
        }
        if (domObserver) {
            domObserver.disconnect();
            domObserver = null;
        }

        document.removeEventListener('loadedmetadata', inspectVideoResolutions, true);
        document.removeEventListener('playing', inspectVideoResolutions, true);
        document.removeEventListener('resize', inspectVideoResolutions, true);
        document.removeEventListener('yt-navigate-finish', handleYouTubeSpaNavigation);
        window.removeEventListener('popstate', handleYouTubeSpaNavigation);
        window.removeEventListener('DOMContentLoaded', onDomContentLoaded);
        chrome.runtime.onMessage.removeListener(onRuntimeMessage);

        if (panel) {
            panel.destroy();
            panel = null;
        }
        sentMediaUrls.clear();

        const strayHost = document.getElementById('m3u8-sniffer-host');
        if (strayHost) {
            strayHost.remove();
        }

        window.__M3U8_SNIFFER_INITIALIZED__ = false;
    }

    function onRuntimeMessage(message, sender, sendResponse) {
        if (message.type === 'TEARDOWN_SNIFFER') {
            teardownSniffer();
            return;
        }

        if (isDestroyed) return;

        if (message.type === 'PING_SNIFFER') {
            sendResponse({ alive: true });
            return;
        }

        if (message.type === 'RESCAN_MEDIA') {
            sentMediaUrls.clear();
            inspectMediaElements();
            inspectVideoResolutions();
            sendResponse({ success: true });
            return;
        }

        if (panel) {
            if (message.type === 'STREAMS_UPDATED' && Array.isArray(message.streams)) {
                panel.setStreams(message.streams, {
                    autoShowPanel: message.autoShowPanel,
                    avdEnabled: message.avdEnabled,
                    hideIfEmpty: !!message.hideIfEmpty
                });
            } else if (message.type === 'SETTINGS_UPDATED') {
                if (typeof message.avdEnabled === 'boolean') {
                    panel.setAvdEnabled(message.avdEnabled);
                }
            } else if (message.type === 'STREAM_DETECTED' && message.stream) {
                panel.addStream(message.stream);
            } else if (message.type === 'TOGGLE_PANEL') {
                panel.toggleVisibility();
            } else if (message.type === 'SET_PANEL_VISIBILITY') {
                const status = panel.setPanelVisibility(message.visible);
                sendResponse(status);
            } else if (message.type === 'GET_PANEL_STATUS') {
                sendResponse({
                    visible: !!panel.isVisible,
                    minimized: !!panel.isMinimized
                });
            }
        }
    }

    async function bootstrap() {
        chrome.runtime.onMessage.addListener(onRuntimeMessage);

        let state = null;
        try {
            state = await chrome.runtime.sendMessage({
                type: isTopFrame ? 'GET_TAB_STREAMS' : 'GET_SNIFFER_STATE'
            });
        } catch (e) {
            chrome.runtime.onMessage.removeListener(onRuntimeMessage);
            window.__M3U8_SNIFFER_INITIALIZED__ = false;
            return;
        }

        // Check "am I on?" first — if off (or destroyed while awaiting), do absolutely nothing
        if (isDestroyed || !state || !state.active) {
            chrome.runtime.onMessage.removeListener(onRuntimeMessage);
            window.__M3U8_SNIFFER_INITIALIZED__ = false;
            return;
        }

        if (isTopFrame) {
            panel = new M3U8Panel();
            panel.setAvdEnabled(!!state.avdEnabled);
            await panel.init();
            if (isDestroyed) return;

            if (Array.isArray(state.streams) && state.streams.length > 0) {
                panel.setStreams(state.streams, {
                    autoShowPanel: state.autoShowPanel,
                    avdEnabled: state.avdEnabled
                });
            }
        }

        document.addEventListener('loadedmetadata', inspectVideoResolutions, true);
        document.addEventListener('playing', inspectVideoResolutions, true);
        document.addEventListener('resize', inspectVideoResolutions, true);
        if (isTopFrame && getYouTubePageInfo(window.location.href).isYouTube) {
            document.addEventListener('yt-navigate-finish', handleYouTubeSpaNavigation);
            window.addEventListener('popstate', handleYouTubeSpaNavigation);
        }

        domObserver = new MutationObserver(() => {
            if (isDestroyed || mutationRaf) return;
            mutationRaf = requestAnimationFrame(() => {
                mutationRaf = null;
                inspectVideoResolutions();
            });
        });

        const mediaObserveTarget = (typeof Node !== 'undefined' && document instanceof Node)
            ? document
            : (document.body || document.documentElement);

        if (mediaObserveTarget) {
            domObserver.observe(mediaObserveTarget, { childList: true, subtree: true });
            inspectMediaElements();
            inspectVideoResolutions();
        } else {
            window.addEventListener('DOMContentLoaded', onDomContentLoaded, { once: true });
        }
    }

    bootstrap();

})();
