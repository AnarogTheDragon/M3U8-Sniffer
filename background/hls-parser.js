/**
 * HLS Manifest Parser & Metadata Extractor
 */

// Helper to extract base registered domain from hostname (e.g. ranger.voidfralom.org -> voidfralom.org)
export function getBaseDomain(hostname) {
    if (!hostname) return '';
    try {
        const parts = hostname.toLowerCase().split('.');
        if (parts.length <= 2) return hostname.toLowerCase();
        const secondToLast = parts[parts.length - 2];
        if (parts.length >= 3 && ['co', 'com', 'org', 'net', 'edu', 'gov'].includes(secondToLast)) {
            return parts.slice(-3).join('.');
        }
        return parts.slice(-2).join('.');
    } catch (e) {
        return hostname.toLowerCase();
    }
}

// Extract platform-specific media group ID to bundle related video and audio streams
export function extractMediaGroupId(url) {
    if (!url) return null;
    try {
        const parsed = new URL(url);
        const baseDomain = getBaseDomain(parsed.hostname);

        // 1. Twitter / X: /amplify_video/<id>/... or /ext_tw_video/<id>/...
        const twMatch = parsed.pathname.match(/\/(amplify_video|ext_tw_video)\/(\d+)/i);
        if (twMatch) {
            return `tw_${twMatch[1]}_${twMatch[2]}`;
        }

        // 1b. Bluesky: /watch/<did>/<cid>/playlist.m3u8 or /watch/<did>/<cid>/<quality>/video.m3u8
        const bskyMatch = parsed.pathname.match(/\/watch\/([^/]+)\/([^/]+)\//i);
        if (bskyMatch) {
            let did = bskyMatch[1];
            try {
                did = decodeURIComponent(did);
            } catch (e) {}
            return `bsky_${did}_${bskyMatch[2]}`;
        }

        // 2. Video filename in path: e.g. /.../fc1t0.mp4:hls:manifest.m3u8 or /movie.mp4/playlist.m3u8
        const fileMatch = parsed.pathname.match(/\/([a-zA-Z0-9_-]{3,}\.(?:mp4|mkv|webm|m4v|flv|avi))(?::|\/|\.|$)/i);
        if (fileMatch) {
            return `file_${fileMatch[1].replace('.', '_')}`;
        }

        // 3. Meaningful M3U8 filename (ignore generic names like master, index, playlist, manifest)
        const m3u8Match = parsed.pathname.match(/\/([a-zA-Z0-9_-]{3,})\.m3u8$/i);
        if (m3u8Match) {
            const name = m3u8Match[1].toLowerCase();
            const genericNames = new Set(['master', 'index', 'playlist', 'manifest', 'stream', 'chunklist', 'video', 'audio']);
            if (!genericNames.has(name) && !/^\d+$/.test(name)) {
                return `${baseDomain}_${name}`;
            }
        }

        // 4. Generic video platforms: /video(s)/<id> or /media/<id> or /v/<id>
        const genMatch = parsed.pathname.match(/\/(?:videos?|media|v|stream)\/([a-zA-Z0-9_-]{6,})/i);
        if (genMatch) {
            return `${baseDomain}_${genMatch[1]}`;
        }

        // 5. Fallback for generic HLS filenames: group by parent path before rendition/quality folders
        const isGenericHlsFile = /\/(?:master|index|playlist|manifest|stream|chunklist|video|audio)[^/]*\.m3u8$/i.test(parsed.pathname);
        if (isGenericHlsFile) {
            const dirPath = parsed.pathname.replace(/\/[^/]+$/, '');
            const cleanParent = dirPath.replace(/\/(?:\d{3,4}p|avc1|mp4a|h264|hevc|h265|vid|video|audio|hd|sd|uhd|high|med|low)(?:\/.*)?$/i, '');
            if (cleanParent.length > 3) {
                return `${baseDomain}_${cleanParent}`;
            }
        } else {
            const renditionMatch = parsed.pathname.match(/^(.*)\/(?:avc1|mp4a|h264|hevc|h265|vid|video|audio)\b/i);
            if (renditionMatch && renditionMatch[1].length > 3) {
                return `${baseDomain}_${renditionMatch[1]}`;
            }
        }

        return null;
    } catch (e) {
        return null;
    }
}

// Generate a deterministic, unique ID for a stream based on its media group ID or canonical URL
export function generateMediaId(url) {
    if (!url) return 'stream_' + Math.random().toString(36).slice(2, 9);
    try {
        const groupId = extractMediaGroupId(url);
        const baseKey = groupId ? groupId.toLowerCase() : canonicalUrl(url);

        let hash = 5381;
        for (let i = 0; i < baseKey.length; i++) {
            hash = ((hash << 5) + hash) + baseKey.charCodeAt(i);
            hash |= 0;
        }
        return 'm3u8_' + Math.abs(hash).toString(36);
    } catch (e) {
        let hash = 5381;
        for (let i = 0; i < url.length; i++) {
            hash = ((hash << 5) + hash) + url.charCodeAt(i);
            hash |= 0;
        }
        return 'm3u8_' + Math.abs(hash).toString(36);
    }
}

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

// Canonicalize URL for reliable comparison while preserving identifying query params on dynamic endpoints
export function canonicalUrl(url) {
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

// Helper: check if a URL or codecs indicates an audio-only stream
export function isAudioStream(url = '', codecs = '', text = '') {
    const codecsLower = (codecs || '').toLowerCase();
    const textLower = (text || '').toLowerCase();

    // 1. Any explicit video codec -> DEFINITELY not audio-only
    if (/avc1|hvc1|hev1|vp0?9|av0?1|mp4v/i.test(codecsLower)) {
        return false;
    }

    // 2. Check URL path (not host) for video rendition indicators
    let pathname = '';
    try {
        pathname = new URL(url).pathname.toLowerCase();
    } catch (e) {
        pathname = (url || '').split('?')[0].toLowerCase();
    }

    if (/\/(avc1|h264|hevc|h265|vp9|av1|video)\//i.test(pathname) || /-(?:video|vid)\./i.test(pathname)) {
        return false;
    }

    // 3. Explicit audio codec without any video codec
    if (/mp4a|aac|opus|flac|ac-3|ec-3/i.test(codecsLower)) {
        return true;
    }

    // 4. Audio indicators in URL pathname
    if (/\/(mp4a|aac|audio)\//i.test(pathname) || /-(?:audio)\./i.test(pathname)) {
        return true;
    }

    // 5. Playlist text indicator for audio-only playlists
    if (textLower.includes('type=audio') && !textLower.includes('#ext-x-stream-inf')) {
        return true;
    }

    return false;
}

// Helper to format seconds into mm:ss or hh:mm:ss
export function formatDuration(seconds) {
    if (typeof seconds !== 'number' || isNaN(seconds) || seconds < 0) {
        return 'Unknown';
    }
    const totalSecs = Math.round(seconds);
    const hrs = Math.floor(totalSecs / 3600);
    const mins = Math.floor((totalSecs % 3600) / 60);
    const secs = totalSecs % 60;

    const pad = (n) => String(n).padStart(2, '0');
    if (hrs > 0) {
        return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
    }
    return `${pad(mins)}:${pad(secs)}`;
}

// Helper to format bytes into KB, MB, GB
export function formatFileSize(bytes) {
    if (typeof bytes !== 'number' || isNaN(bytes) || bytes <= 0) {
        return 'Unknown size';
    }
    if (bytes >= 1024 * 1024 * 1024) {
        return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    }
    if (bytes >= 1024 * 1024) {
        return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }
    return `${Math.round(bytes / 1024)} KB`;
}

// Helper to format bitrate (e.g. 3120000 -> "3.1 Mbps", 128000 -> "128 kbps")
export function formatBitrate(bps) {
    if (!bps || isNaN(bps)) return '';
    if (bps >= 1000000) {
        return `${(bps / 1000000).toFixed(1)} Mbps`;
    }
    return `${Math.round(bps / 1000)} kbps`;
}

// Helper to provide realistic baseline bitrates per resolution
export function getStandardBitrate(resolution = '', isAudio = false) {
    if (isAudio) return 128_000;
    if (!resolution) return 1_600_000;
    const res = resolution.toLowerCase();
    if (res.includes('2160') || res.includes('4k')) return 12_000_000;
    if (res.includes('1440') || res.includes('2k')) return 6_000_000;
    if (res.includes('1080')) return 3_200_000;
    if (res.includes('720')) return 1_800_000;
    if (res.includes('480')) return 800_000;
    if (res.includes('360')) return 450_000;
    if (res.includes('240')) return 250_000;
    return 1_600_000;
}

// Helper: derive resolution label from resolution string, preserving exact WxH (e.g. "1290x1612", "764x548")
export function getResolutionLabel(resolutionStr) {
    if (!resolutionStr) return null;
    const match = resolutionStr.match(/^(\d+)x(\d+)$/i);
    if (match) {
        return `${match[1]}x${match[2]}`;
    }
    if (/^\d+p$/i.test(resolutionStr)) {
        return resolutionStr.toLowerCase();
    }
    return resolutionStr;
}

// Helper: fallback resolution detection from URL string
export function detectResolutionFromUrl(url) {
    if (!url) return null;

    // 1. Explicit dimension tag like 1920x1080 or 1280x720
    const dimMatch = url.match(/(?:_|-|\/|:|\b)(\d{3,4}x\d{3,4})(?:_|-|\/|:|\b)/i);
    if (dimMatch) return dimMatch[1];

    // 2. Explicit 'p' notation like 1080p, 720p, etc.
    const pMatch = url.match(/(?:_|-|\/|:|\b)(2160p|1440p|1080p|720p|540p|480p|360p|270p|240p)\b/i);
    if (pMatch) return pMatch[1].toLowerCase();

    // 3. Query parameter resolution or height (e.g. ?quality=1080, ?res=720, ?height=1080)
    const paramMatch = url.match(/[?&](?:quality|res|resolution|height)=(\d{3,4})\b/i);
    if (paramMatch) {
        const val = parseInt(paramMatch[1], 10);
        if ([2160, 1440, 1080, 720, 540, 480, 360, 270, 240].includes(val)) {
            return `${val}p`;
        }
    }

    // 4. Standard video rendition markers (e.g. /1080/manifest.m3u8, _1080.m3u8, :1080:, /1080.mp4)
    const numMatch = url.match(/(?:_|-|\/|:)(2160|1440|1080|720|540|480|360|270|240)(?:\.m3u8|\/|:|_|-|\.mp4|\.mkv|\?|$)/i);
    if (numMatch) return `${numMatch[1]}p`;

    return null;
}

// Parse media playlist lines to calculate duration, byte ranges, extract init segment and representative media segments
export function parseMediaPlaylist(text, baseUrl) {
    let totalDuration = 0;
    let segmentCount = 0;
    let hasEndList = false;
    let totalByteRanges = 0;
    let hasByteRanges = false;
    let bitrateTag = 0;

    let initSegUrl = null;
    const segments = [];

    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();

        if (line.startsWith('#EXT-X-BITRATE:')) {
            const bm = line.match(/^#EXT-X-BITRATE:(\d+)/i);
            if (bm) bitrateTag = parseInt(bm[1], 10) * 1000;
        }

        if (line.startsWith('#EXT-X-BYTERANGE:')) {
            const brm = line.match(/^#EXT-X-BYTERANGE:(\d+)/i);
            if (brm) {
                totalByteRanges += parseInt(brm[1], 10);
                hasByteRanges = true;
            }
        }

        if (line.startsWith('#EXT-X-MAP:')) {
            const mapMatch = line.match(/URI="([^"]+)"/i);
            if (mapMatch && baseUrl) {
                try {
                    initSegUrl = new URL(mapMatch[1], baseUrl).href;
                } catch (e) {}
            }
        }

        if (line.startsWith('#EXTINF:')) {
            const match = line.match(/^#EXTINF:([\d.]+)/);
            if (match) {
                const segDur = parseFloat(match[1]);
                totalDuration += segDur;
                segmentCount++;

                let j = i + 1;
                while (j < lines.length && (lines[j].trim() === '' || lines[j].trim().startsWith('#'))) {
                    j++;
                }
                if (j < lines.length && baseUrl) {
                    try {
                        const segUrl = new URL(lines[j].trim(), baseUrl).href;
                        segments.push({ url: segUrl, duration: segDur });
                    } catch (e) {}
                }
            }
        } else if (line.startsWith('#EXT-X-ENDLIST')) {
            hasEndList = true;
        }
    }

    const firstSegUrl = segments[0]?.url || null;
    const firstSegDuration = segments[0]?.duration || 0;

    // Pick a representative active segment for bitrate estimation:
    // Avoid segment 0 (which is typically a black screen, studio logo, or silence with tiny bitrate)
    let sampleSegUrl = firstSegUrl;
    let sampleSegDuration = firstSegDuration;
    if (segments.length >= 10) {
        const midIdx = Math.min(8, Math.floor(segments.length / 2));
        sampleSegUrl = segments[midIdx].url;
        sampleSegDuration = segments[midIdx].duration;
    } else if (segments.length >= 3) {
        sampleSegUrl = segments[2].url;
        sampleSegDuration = segments[2].duration;
    }

    return {
        duration: totalDuration,
        segmentCount,
        isLive: !hasEndList && segmentCount > 0,
        bitrateTag,
        totalByteRanges: hasByteRanges ? totalByteRanges : 0,
        initSegUrl,
        firstSegUrl,
        firstSegDuration,
        sampleSegUrl,
        sampleSegDuration
    };
}

// Parse a Master Playlist for both #EXT-X-STREAM-INF (video variants) and #EXT-X-MEDIA:TYPE=AUDIO (audio tracks)
export function parseMasterPlaylist(text, masterUrl) {
    const variants = [];
    const audioRenditions = [];
    const lines = text.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();

        if (line.startsWith('#EXT-X-MEDIA:') && line.includes('TYPE=AUDIO')) {
            const uriMatch = line.match(/URI="([^"]+)"/i);
            if (uriMatch) {
                const audioPath = uriMatch[1];
                try {
                    const audioUrl = new URL(audioPath, masterUrl).href;
                    const rateMatch = audioUrl.match(/\/(\d{5,6})\//);
                    const bw = rateMatch ? parseInt(rateMatch[1], 10) : 128000;

                    audioRenditions.push({
                        url: audioUrl,
                        resolution: null,
                        resolutionLabel: `Audio (${formatBitrate(bw) || '128 kbps'})`,
                        bandwidth: bw,
                        codecs: 'mp4a',
                        frameRate: null,
                        isAudio: true
                    });
                } catch (e) {}
            }
        }

        if (line.startsWith('#EXT-X-STREAM-INF:')) {
            const attrStr = line.substring('#EXT-X-STREAM-INF:'.length);

            // Prefer AVERAGE-BANDWIDTH (true average stream bitrate) over peak burst BANDWIDTH
            const avgBwMatch = attrStr.match(/AVERAGE-BANDWIDTH=(\d+)/i);
            const bwMatch = attrStr.match(/BANDWIDTH=(\d+)/i);
            const bandwidth = avgBwMatch ? parseInt(avgBwMatch[1], 10) : (bwMatch ? parseInt(bwMatch[1], 10) : 0);

            const resMatch = attrStr.match(/RESOLUTION=(\d+x\d+)/i);
            const resolution = resMatch ? resMatch[1] : null;

            const codecsMatch = attrStr.match(/CODECS="([^"]+)"/i);
            const codecs = codecsMatch ? codecsMatch[1] : '';

            const fpsMatch = attrStr.match(/FRAME-RATE=([\d.]+)/i);
            const frameRate = fpsMatch ? parseFloat(fpsMatch[1]) : null;

            let j = i + 1;
            while (j < lines.length && (lines[j].trim() === '' || lines[j].trim().startsWith('#'))) {
                j++;
            }

            if (j < lines.length) {
                const subPath = lines[j].trim();
                try {
                    const variantUrl = new URL(subPath, masterUrl).href;
                    const resLabel = getResolutionLabel(resolution) || getResolutionLabel(detectResolutionFromUrl(variantUrl));
                    const isAudio = !resolution && isAudioStream(variantUrl, codecs);

                    variants.push({
                        url: variantUrl,
                        resolution: resolution,
                        resolutionLabel: resLabel || (isAudio ? 'Audio' : 'Auto'),
                        bandwidth,
                        codecs,
                        frameRate,
                        isAudio
                    });
                } catch (e) {
                    console.warn('Invalid variant URL:', subPath, e);
                }
            }
        }
    }

    variants.sort((a, b) => b.bandwidth - a.bandwidth);

    audioRenditions.forEach(audio => {
        if (!variants.some(v => canonicalUrl(v.url) === canonicalUrl(audio.url))) {
            variants.push(audio);
        }
    });

    return variants;
}

// Bit reader for parsing H.264 Sequence Parameter Set (SPS) NAL units
class BitReader {
    constructor(buffer) {
        this.buf = buffer;
        this.bytePos = 0;
        this.bitPos = 0;
    }
    readBit() {
        if (this.bytePos >= this.buf.length) return 0;
        const bit = (this.buf[this.bytePos] >> (7 - this.bitPos)) & 1;
        this.bitPos++;
        if (this.bitPos === 8) {
            this.bitPos = 0;
            this.bytePos++;
        }
        return bit;
    }
    readBits(n) {
        let v = 0;
        for (let i = 0; i < n; i++) {
            v = (v << 1) | this.readBit();
        }
        return v;
    }
    readUE() {
        let zeros = 0;
        while (this.readBit() === 0 && zeros < 32 && this.bytePos < this.buf.length) {
            zeros++;
        }
        if (zeros === 0) return 0;
        const val = this.readBits(zeros);
        return (1 << zeros) - 1 + val;
    }
    readSE() {
        const ue = this.readUE();
        const sign = (ue & 1) ? 1 : -1;
        return sign * Math.ceil(ue / 2);
    }
}

// Parse H.264 SPS bytes to get exact pixel dimensions (width x height)
function parseSPS(spsBytes) {
    try {
        const rbsp = [];
        for (let i = 0; i < spsBytes.length; i++) {
            if (i + 2 < spsBytes.length && spsBytes[i] === 0 && spsBytes[i+1] === 0 && spsBytes[i+2] === 3) {
                rbsp.push(0);
                rbsp.push(0);
                i += 2;
            } else {
                rbsp.push(spsBytes[i]);
            }
        }
        const br = new BitReader(rbsp);
        const profile = br.readBits(8);
        br.readBits(8); // constraints
        br.readBits(8); // level
        br.readUE(); // sps_id

        if ([100, 110, 122, 244, 44, 83, 86, 118, 128].includes(profile)) {
            const chroma_format_idc = br.readUE();
            if (chroma_format_idc === 3) br.readBit();
            br.readUE();
            br.readUE();
            br.readBit();
            const seq_scaling_matrix_present = br.readBit();
            if (seq_scaling_matrix_present) {
                const count = (chroma_format_idc !== 3) ? 8 : 12;
                for (let i = 0; i < count; i++) {
                    if (br.readBit()) {
                        let last = 8, next = 8;
                        const size = i < 6 ? 16 : 64;
                        for (let j = 0; j < size; j++) {
                            if (next !== 0) {
                                const delta = br.readSE();
                                next = (last + delta + 256) % 256;
                            }
                            last = next === 0 ? last : next;
                        }
                    }
                }
            }
        }

        br.readUE(); // log2_max_frame_num_minus4
        const pic_order_cnt_type = br.readUE();
        if (pic_order_cnt_type === 0) {
            br.readUE(); // log2_max_pic_order_cnt_lsb_minus4
        } else if (pic_order_cnt_type === 1) {
            br.readBit();
            br.readSE();
            br.readSE();
            const num_ref_frames_in_pic_order_cnt_cycle = br.readUE();
            for (let i = 0; i < num_ref_frames_in_pic_order_cnt_cycle; i++) {
                br.readSE();
            }
        }

        br.readUE(); // max_num_ref_frames
        br.readBit(); // gaps_in_frame_num_value_allowed_flag
        const pic_width_in_mbs_minus1 = br.readUE();
        const pic_height_in_map_units_minus1 = br.readUE();
        const frame_mbs_only_flag = br.readBit();
        if (!frame_mbs_only_flag) br.readBit();
        br.readBit();

        let width = (pic_width_in_mbs_minus1 + 1) * 16;
        let height = (pic_height_in_map_units_minus1 + 1) * 16 * (2 - frame_mbs_only_flag);

        const frame_cropping_flag = br.readBit();
        if (frame_cropping_flag) {
            const crop_left = br.readUE();
            const crop_right = br.readUE();
            const crop_top = br.readUE();
            const crop_bottom = br.readUE();
            width -= (crop_left + crop_right) * 2;
            height -= (crop_top + crop_bottom) * 2;
        }

        if (width > 0 && width <= 7680 && height > 0 && height <= 4320) {
            return `${width}x${height}`;
        }
    } catch (e) {}
    return null;
}

// Extract exact resolution from raw TS / MP4 segment chunk
export function extractResolutionFromBytes(bytes) {
    if (!bytes || bytes.length < 16) return null;

    // 1. Search for H.264 SPS in Transport Stream packets or raw Annex B
    for (let i = 0; i < bytes.length - 32; i++) {
        if (bytes[i] === 0 && bytes[i+1] === 0) {
            let nalOffset = -1;
            if (bytes[i+2] === 1) {
                nalOffset = i + 3;
            } else if (bytes[i+2] === 0 && bytes[i+3] === 1) {
                nalOffset = i + 4;
            }

            if (nalOffset >= 0 && nalOffset < bytes.length) {
                const nalHeader = bytes[nalOffset];
                const nalType = nalHeader & 0x1F;
                if (nalType === 7) {
                    const spsPayload = bytes.subarray(nalOffset + 1, Math.min(bytes.length, nalOffset + 65));
                    const res = parseSPS(spsPayload);
                    if (res) return res;
                }
            }
        }
    }

    // 2. Search for MP4 'tkhd' box (track header; ISO 14496-12 width/height at +80/+84 for v0, +92/+96 for v1)
    for (let i = 4; i < bytes.length - 96; i++) {
        if (bytes[i] === 0x74 && bytes[i+1] === 0x6b && bytes[i+2] === 0x68 && bytes[i+3] === 0x64) {
            const boxSize = (((bytes[i-4] << 24) | (bytes[i-3] << 16) | (bytes[i-2] << 8) | bytes[i-1]) >>> 0);
            const version = bytes[i + 4];
            if (boxSize < 84 || boxSize > 256 || (version !== 0 && version !== 1)) continue;
            const widthOffset = (version === 1) ? i + 92 : i + 80;
            if (widthOffset + 8 <= bytes.length) {
                const w = (bytes[widthOffset] << 8) | bytes[widthOffset + 1];
                const h = (bytes[widthOffset + 4] << 8) | bytes[widthOffset + 5];
                if (w > 0 && w <= 7680 && h > 0 && h <= 4320) {
                    return `${w}x${h}`;
                }
            }
        }
    }

    return null;
}

// Extract exact duration (seconds) from MP4 'mvhd' box (movie header)
export function extractDurationFromBytes(bytes) {
    if (!bytes || bytes.length < 40) return 0;
    try {
        const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        for (let i = 4; i <= bytes.length - 36; i++) {
            if (bytes[i] === 0x6d && bytes[i+1] === 0x76 && bytes[i+2] === 0x68 && bytes[i+3] === 0x64) {
                const boxSize = dv.getUint32(i - 4);
                const version = bytes[i + 4];
                if (boxSize < 100 || boxSize > 256 || (version !== 0 && version !== 1)) continue;
                const timescale = version === 1 ? dv.getUint32(i + 24) : dv.getUint32(i + 16);
                const rawDuration = version === 1 ? Number(dv.getBigUint64(i + 28)) : dv.getUint32(i + 20);
                if (timescale > 0 && rawDuration > 0 && Number.isFinite(rawDuration)) {
                    const seconds = rawDuration / timescale;
                    if (seconds > 0 && seconds < 86400) {
                        return seconds;
                    }
                }
            }
        }
    } catch (e) {}
    return 0;
}

async function safeReadHeadBytes(response, maxBytes = 65536) {
    if (!response) return new Uint8Array(0);
    if (!response.body || typeof response.body.getReader !== 'function') {
        const cl = parseInt(response.headers.get('content-length') || '0', 10);
        if (cl > maxBytes * 4) return new Uint8Array(0);
        const buf = await response.arrayBuffer();
        return new Uint8Array(buf.slice(0, maxBytes));
    }

    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
        while (total < maxBytes) {
            const { done, value } = await reader.read();
            if (done || !value) break;
            const remaining = maxBytes - total;
            const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
            chunks.push(slice);
            total += slice.byteLength;
            if (total >= maxBytes) {
                try {
                    await reader.cancel();
                } catch (e) {}
                break;
            }
        }
    } catch (e) {}

    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
    }
    return out;
}

// Probe media segment or file size via HTTP HEAD / Range request
// Returns { segmentBytes, totalResourceBytes, resourceBytes, detectedResolution, detectedDuration, contentType, finalUrl }
async function probeSegmentSize(segmentUrl, initSegUrl = null) {
    if (!segmentUrl && !initSegUrl) return { segmentBytes: 0, totalResourceBytes: 0, resourceBytes: 0, detectedResolution: null, detectedDuration: 0, contentType: '', finalUrl: '' };
    try {
        let clBytes = 0;
        let totalResourceBytes = 0;
        let detectedResolution = null;
        let detectedDuration = 0;
        let contentType = '';
        let finalUrl = segmentUrl || '';

        // 1. If init segment exists (fMP4 #EXT-X-MAP), probe it for exact tkhd dimensions
        if (initSegUrl) {
            try {
                const initCtrl = new AbortController();
                const initTimeout = setTimeout(() => initCtrl.abort(), 3500);
                const initResp = await fetch(initSegUrl, {
                    headers: { 'Accept': '*/*', 'Range': 'bytes=0-32767' },
                    signal: initCtrl.signal
                });
                clearTimeout(initTimeout);
                if (initResp.ok || initResp.status === 206) {
                    const bytes = await safeReadHeadBytes(initResp, 32768);
                    if (bytes.byteLength > 16) {
                        detectedResolution = extractResolutionFromBytes(bytes);
                        detectedDuration = extractDurationFromBytes(bytes);
                    }
                }
            } catch (e) {}
        }

        if (segmentUrl) {
            try {
                const controller = new AbortController();
                const timeoutId = setTimeout(() => controller.abort(), 3500);

                const headResp = await fetch(segmentUrl, {
                    method: 'HEAD',
                    headers: { 'Accept': '*/*' },
                    signal: controller.signal
                });
                clearTimeout(timeoutId);

                if (headResp.url) {
                    finalUrl = headResp.url;
                }

                if (headResp.ok) {
                    contentType = headResp.headers.get('content-type') || '';
                    const cl = headResp.headers.get('content-length');
                    if (cl) clBytes = parseInt(cl, 10);
                }
            } catch (e) {}

            // Try Range request (first 64 KB) to inspect Content-Range AND detect exact video resolution & duration
            try {
                const rangeController = new AbortController();
                const rangeTimeoutId = setTimeout(() => rangeController.abort(), 3500);
                const rangeResp = await fetch(segmentUrl, {
                    headers: { 'Range': 'bytes=0-65535' },
                    signal: rangeController.signal
                });
                clearTimeout(rangeTimeoutId);

                if (rangeResp.url) {
                    finalUrl = rangeResp.url;
                }

                if (!contentType) {
                    contentType = rangeResp.headers.get('content-type') || '';
                }

                const cr = rangeResp.headers.get('content-range');
                if (cr) {
                    const total = parseContentRangeTotal(cr);
                    if (total > 0) totalResourceBytes = total;
                } else if (rangeResp.status === 200 && !clBytes) {
                    const cl = rangeResp.headers.get('content-length');
                    if (cl) clBytes = parseInt(cl, 10);
                }

                if ((!detectedResolution || !detectedDuration) && (rangeResp.ok || rangeResp.status === 206)) {
                    const bytes = await safeReadHeadBytes(rangeResp, 65536);
                    if (bytes.byteLength > 16) {
                        if (!detectedResolution) detectedResolution = extractResolutionFromBytes(bytes);
                        if (!detectedDuration) detectedDuration = extractDurationFromBytes(bytes);
                    }
                } else if (rangeResp.body && typeof rangeResp.body.cancel === 'function') {
                    try {
                        await rangeResp.body.cancel();
                    } catch (e) {}
                }
            } catch (re) {}
        }

        const resourceBytes = totalResourceBytes || clBytes || 0;

        return {
            segmentBytes: clBytes || 0,
            totalResourceBytes,
            resourceBytes,
            detectedResolution,
            detectedDuration,
            contentType,
            finalUrl
        };
    } catch (e) {}
    return { segmentBytes: 0, totalResourceBytes: 0, resourceBytes: 0, detectedResolution: null, detectedDuration: 0, contentType: '', finalUrl: segmentUrl || '' };
}

// Accurately compute estimated video size and bitrate from probed bytes
export function calculateStreamSize(resourceBytes, targetUrl, segUrl, totalDuration, segDur, segmentCount, resolution = '', isAudio = false) {
    if (!totalDuration || totalDuration <= 0) {
        return { estimatedBytes: 0, bandwidth: 0 };
    }

    const standardBps = getStandardBitrate(resolution, isAudio);

    if (!resourceBytes || resourceBytes <= 0) {
        const estBytes = Math.round((standardBps / 8) * totalDuration);
        return { estimatedBytes: estBytes, bandwidth: standardBps };
    }

    let durationPerSeg = segDur;
    if (!durationPerSeg || durationPerSeg <= 0) {
        durationPerSeg = segmentCount > 0 ? (totalDuration / segmentCount) : 6.0;
    }

    const rateFull = Math.round((resourceBytes * 8) / totalDuration);
    const rateSeg = Math.round((resourceBytes * 8) / durationPerSeg);

    // If stream is very short (<= 1 segment duration), resourceBytes is the entire stream
    if (totalDuration <= durationPerSeg * 1.25) {
        return { estimatedBytes: resourceBytes, bandwidth: rateFull };
    }

    // Physical sanity check 1:
    // If rateFull < 35,000 bps (35 kbps), resourceBytes CANNOT be the whole video.
    // It is indisputably a single segment chunk.
    let derivedBps = 0;
    if (rateFull < 35_000) {
        derivedBps = rateSeg;
    } else if (rateSeg > 35_000_000) {
        // Physical sanity check 2:
        // If rateSeg > 35,000,000 bps, resourceBytes cannot be a single segment. It is the entire file.
        return { estimatedBytes: resourceBytes, bandwidth: rateFull };
    } else {
        const segUrlLower = (segUrl || '').toLowerCase();
        const isSegmentPattern = /\.(ts|m4s|aac|m4a)(?:\?|$)/i.test(segUrlLower) ||
            /(?:segment|seg-|chunk-|fragment|frag-)/i.test(segUrlLower);

        if (isSegmentPattern || totalDuration > durationPerSeg * 3) {
            derivedBps = rateSeg;
        } else {
            return { estimatedBytes: resourceBytes, bandwidth: rateFull };
        }
    }

    // Sanity check against realistic resolution bitrates:
    // If the sampled segment was an intro fade-in / silent black frame, derivedBps would be abnormally low.
    // Ensure derived bitrate is not lower than 50% of the standard bitrate for this resolution.
    if (resolution && !isAudio && derivedBps < standardBps * 0.50) {
        derivedBps = standardBps;
    }

    const estimatedBytes = Math.round((derivedBps / 8) * totalDuration);
    return { estimatedBytes, bandwidth: derivedBps };
}

// Main fetch & parse routine with timeout and resilient fallback
export async function inspectM3U8(targetUrl, pageInfo = {}) {
    const mediaGroupId = extractMediaGroupId(targetUrl);
    const mediaId = generateMediaId(targetUrl);
    let detectedRes = detectResolutionFromUrl(targetUrl);
    let resLabel = getResolutionLabel(detectedRes);
    const isAudio = isAudioStream(targetUrl);

    try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 5000);

        const headers = {
            'Accept': 'application/vnd.apple.mpegurl, application/x-mpegURL, text/plain, */*'
        };
        if (pageInfo.url) {
            try {
                headers['Referer'] = new URL(pageInfo.url).origin + '/';
            } catch (e) {}
        }

        const response = await fetch(targetUrl, {
            headers,
            signal: controller.signal
        });
        clearTimeout(timeoutId);

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        const effectiveUrl = response.url || targetUrl;
        const effectiveMediaId = generateMediaId(effectiveUrl);
        const aliases = [...new Set([canonicalUrl(targetUrl), canonicalUrl(effectiveUrl)].filter(Boolean))];

        const text = await response.text();
        if (!text || !text.includes('#EXTM3U')) {
            return null;
        }

        const isMaster = text.includes('#EXT-X-STREAM-INF') || text.includes('#EXT-X-MEDIA:TYPE=AUDIO');

        if (isMaster) {
            const variants = parseMasterPlaylist(text, effectiveUrl);

            let duration = 0;
            let isLive = false;

            const sampleVariant = variants.find(v => !v.isAudio) || variants[0];
            if (sampleVariant) {
                try {
                    const sampleController = new AbortController();
                    const sTimeout = setTimeout(() => sampleController.abort(), 4000);
                    const sampleResp = await fetch(sampleVariant.url, {
                        headers: { 'Accept': '*/*' },
                        signal: sampleController.signal
                    });
                    clearTimeout(sTimeout);

                    if (sampleResp.ok) {
                        const sampleText = await sampleResp.text();
                        const mediaInfo = parseMediaPlaylist(sampleText, sampleVariant.url);
                        duration = mediaInfo.duration;
                        isLive = mediaInfo.isLive;
                    }
                } catch (e) {}
            }

            const populatedVariants = variants.map(v => {
                let estimatedBytes = 0;
                if (duration > 0 && v.bandwidth > 0) {
                    estimatedBytes = Math.round((v.bandwidth / 8) * duration);
                }
                return {
                    ...v,
                    duration,
                    formattedDuration: formatDuration(duration),
                    estimatedBytes,
                    formattedSize: formatFileSize(estimatedBytes),
                    formattedBitrate: formatBitrate(v.bandwidth)
                };
            });

            const hasVideo = variants.some(v => !v.isAudio);

            return {
                id: effectiveMediaId,
                mediaGroupId: mediaGroupId || extractMediaGroupId(effectiveUrl),
                masterUrl: effectiveUrl,
                aliases,
                isMaster: true,
                isHls: true,
                mediaFormat: 'M3U8',
                mediaType: hasVideo ? 'video' : 'audio',
                title: pageInfo.title || 'Discovered Media Stream',
                origin: new URL(effectiveUrl).hostname,
                duration,
                formattedDuration: formatDuration(duration),
                isLive,
                variants: populatedVariants,
                discoveredAt: Date.now()
            };
        } else {
            // Direct Media Playlist
            const mediaInfo = parseMediaPlaylist(text, effectiveUrl);

            let estimatedBytes = 0;
            let bandwidth = 0;

            // 1. If explicit byte ranges were present in the playlist, sum them
            if (mediaInfo.totalByteRanges > 0) {
                estimatedBytes = mediaInfo.totalByteRanges;
                if (mediaInfo.duration > 0) {
                    bandwidth = Math.round((estimatedBytes * 8) / mediaInfo.duration);
                }
            }
            // 2. If #EXT-X-BITRATE tag was present
            else if (mediaInfo.bitrateTag > 0 && mediaInfo.duration > 0) {
                bandwidth = mediaInfo.bitrateTag;
                estimatedBytes = Math.round((bandwidth / 8) * mediaInfo.duration);
            }
            // 3. Probe segment / resource size and exact resolution via HTTP probe
            else if ((mediaInfo.sampleSegUrl || mediaInfo.firstSegUrl || mediaInfo.initSegUrl) && mediaInfo.duration > 0) {
                const probeTargetUrl = mediaInfo.sampleSegUrl || mediaInfo.firstSegUrl;
                const probeTargetDur = mediaInfo.sampleSegDuration || mediaInfo.firstSegDuration;
                const { resourceBytes, detectedResolution } = await probeSegmentSize(probeTargetUrl, mediaInfo.initSegUrl);

                if (detectedResolution) {
                    detectedRes = detectedResolution;
                    resLabel = getResolutionLabel(detectedResolution) || detectedResolution;
                }

                const sizeResult = calculateStreamSize(
                    resourceBytes,
                    targetUrl,
                    probeTargetUrl,
                    mediaInfo.duration,
                    probeTargetDur,
                    mediaInfo.segmentCount,
                    detectedRes || resLabel || '',
                    isAudio
                );
                estimatedBytes = sizeResult.estimatedBytes;
                bandwidth = sizeResult.bandwidth;
            }

            // Fallback estimation of bandwidth and size if segment probe was unavailable or blocked
            if (!estimatedBytes && mediaInfo.duration > 0 && !isAudio) {
                const standardBps = getStandardBitrate(detectedRes || resLabel || '');
                bandwidth = standardBps;
                estimatedBytes = Math.round((bandwidth / 8) * mediaInfo.duration);
            }

            if (!bandwidth && isAudio) {
                const rateMatch = targetUrl.match(/\/(\d{5,6})\//);
                if (rateMatch) {
                    bandwidth = parseInt(rateMatch[1], 10);
                    if (mediaInfo.duration > 0) {
                        estimatedBytes = Math.round((bandwidth / 8) * mediaInfo.duration);
                    }
                }
            }

            let qualityLabel = resLabel || detectedRes;
            if (!qualityLabel && !isAudio) {
                if (bandwidth >= 2_500_000) {
                    qualityLabel = '~1080p';
                } else if (bandwidth >= 1_200_000) {
                    qualityLabel = '~720p';
                } else if (bandwidth >= 250_000) {
                    qualityLabel = '~480p';
                } else if (bandwidth >= 80_000) {
                    qualityLabel = '~360p';
                } else {
                    qualityLabel = 'Direct Stream';
                }
            }

            const variant = {
                url: effectiveUrl,
                resolution: detectedRes,
                resolutionLabel: qualityLabel || (isAudio ? `Audio (${formatBitrate(bandwidth) || '128 kbps'})` : 'Direct Stream'),
                bandwidth,
                duration: mediaInfo.duration,
                formattedDuration: formatDuration(mediaInfo.duration),
                estimatedBytes,
                formattedSize: formatFileSize(estimatedBytes),
                formattedBitrate: formatBitrate(bandwidth),
                isAudio
            };

            return {
                id: effectiveMediaId,
                mediaGroupId: mediaGroupId || extractMediaGroupId(effectiveUrl),
                masterUrl: effectiveUrl,
                aliases,
                isMaster: false,
                isHls: true,
                mediaFormat: 'M3U8',
                mediaType: isAudio ? 'audio' : 'video',
                title: pageInfo.title || 'Discovered Media Stream',
                origin: new URL(effectiveUrl).hostname,
                duration: mediaInfo.duration,
                formattedDuration: formatDuration(mediaInfo.duration),
                isLive: mediaInfo.isLive,
                variants: [variant],
                discoveredAt: Date.now()
            };
        }
    } catch (err) {
        console.warn(`M3U8 Sniffer: Manifest inspection skipped (${err?.message || 'network'}) for ${targetUrl}`);

        return {
            id: mediaId,
            mediaGroupId,
            masterUrl: targetUrl,
            aliases: [canonicalUrl(targetUrl)],
            isMaster: false,
            isHls: true,
            mediaFormat: 'M3U8',
            mediaType: isAudio ? 'audio' : 'video',
            title: pageInfo.title || 'Discovered Media Stream',
            origin: new URL(targetUrl).hostname,
            duration: 0,
            formattedDuration: 'Unknown',
            isLive: false,
            fetchFailed: true,
            variants: [{
                url: targetUrl,
                resolution: detectedRes,
                resolutionLabel: resLabel || (isAudio ? 'Audio' : 'Direct Stream'),
                bandwidth: 0,
                duration: 0,
                formattedDuration: 'Unknown',
                estimatedBytes: 0,
                formattedSize: 'Unknown size',
                formattedBitrate: '',
                isAudio
            }],
            discoveredAt: Date.now()
        };
    }
}

export function parseContentRangeTotal(contentRange) {
    if (!contentRange || typeof contentRange !== 'string') return 0;
    const match = contentRange.match(/\/\s*(\d+)\s*$/);
    if (!match) return 0;
    const total = parseInt(match[1], 10);
    return Number.isFinite(total) && total > 0 ? total : 0;
}

export function extractFilenameFromDisposition(disposition) {
    if (!disposition || typeof disposition !== 'string') return '';
    const utfMatch = disposition.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')?([^;\r\n]+)/i);
    if (utfMatch) {
        try {
            return decodeURIComponent(utfMatch[1].trim().replace(/^["']|["']$/g, ''));
        } catch (e) {
            return utfMatch[1].trim().replace(/^["']|["']$/g, '');
        }
    }
    const plainMatch = disposition.match(/filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\r\n]+)/i);
    const raw = plainMatch ? (plainMatch[1] || plainMatch[2] || '') : '';
    return raw.trim().replace(/^["']|["']$/g, '');
}

export function isSegmentUrl(url) {
    if (!url || typeof url !== 'string') return false;
    try {
        const parsed = new URL(url);
        const pathLower = parsed.pathname.toLowerCase();
        if (/\.(ts|m4s|m4f|m4i|cmfv|cmfa|vtt|srt|webvtt|key|png|jpe?g|gif|webp|svg|ico|css|js|woff2?|ttf)$/i.test(pathLower)) {
            return true;
        }
        return false;
    } catch (e) {
        return false;
    }
}

export function isDirectMediaUrl(url, resourceType = '') {
    if (!url || typeof url !== 'string') return false;
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return false;
        }
        if (isSegmentUrl(url)) {
            return false;
        }

        const pathLower = parsed.pathname.toLowerCase();
        if (pathLower.includes('.m3u8')) {
            return false;
        }

        const directVideoExt = /\.(mp4|m4v|webm|mov|mkv|ogv|flv)(?:$|[/?#&])/i;
        const directAudioExt = /\.(mp3|m4a|ogg|opus|wav|flac)(?:$|[/?#&])/i;

        if (directVideoExt.test(pathLower) || directAudioExt.test(pathLower)) {
            return true;
        }

        if (resourceType === 'media' && /\.aac$/i.test(pathLower)) {
            return true;
        }

        // Check query parameter values (e.g. remote_control.php?file=...mp4&acctoken=...)
        for (const val of parsed.searchParams.values()) {
            const valLower = val.toLowerCase();
            if (valLower.includes('.m3u8')) return false;
            if (directVideoExt.test(valLower) || directAudioExt.test(valLower)) {
                return true;
            }
        }

        return false;
    } catch (e) {
        return false;
    }
}

export function detectMediaFormat(url = '', contentType = '', fileName = '') {
    const ct = (contentType || '').split(';')[0].trim().toLowerCase();
    const fn = (fileName || '').toLowerCase();
    const urlLower = (url || '').toLowerCase();

    const mimeMap = {
        'video/mp4': { formatLabel: 'MP4', isAudio: false },
        'video/webm': { formatLabel: 'WEBM', isAudio: false },
        'video/quicktime': { formatLabel: 'MOV', isAudio: false },
        'video/x-m4v': { formatLabel: 'M4V', isAudio: false },
        'video/x-matroska': { formatLabel: 'MKV', isAudio: false },
        'video/ogg': { formatLabel: 'OGV', isAudio: false },
        'video/x-flv': { formatLabel: 'FLV', isAudio: false },
        'audio/mpeg': { formatLabel: 'MP3', isAudio: true },
        'audio/mp3': { formatLabel: 'MP3', isAudio: true },
        'audio/mp4': { formatLabel: 'M4A', isAudio: true },
        'audio/aac': { formatLabel: 'AAC', isAudio: true },
        'audio/ogg': { formatLabel: 'OGG', isAudio: true },
        'audio/opus': { formatLabel: 'OPUS', isAudio: true },
        'audio/wav': { formatLabel: 'WAV', isAudio: true },
        'audio/x-wav': { formatLabel: 'WAV', isAudio: true },
        'audio/flac': { formatLabel: 'FLAC', isAudio: true },
        'audio/webm': { formatLabel: 'WEBM', isAudio: true }
    };

    if (ct && mimeMap[ct]) {
        return mimeMap[ct];
    }

    const extTests = [
        [/\.mp4(?:$|[?&#])/i, 'MP4', false],
        [/\.m4v(?:$|[?&#])/i, 'M4V', false],
        [/\.webm(?:$|[?&#])/i, 'WEBM', false],
        [/\.mov(?:$|[?&#])/i, 'MOV', false],
        [/\.mkv(?:$|[?&#])/i, 'MKV', false],
        [/\.ogv(?:$|[?&#])/i, 'OGV', false],
        [/\.flv(?:$|[?&#])/i, 'FLV', false],
        [/\.mp3(?:$|[?&#])/i, 'MP3', true],
        [/\.m4a(?:$|[?&#])/i, 'M4A', true],
        [/\.ogg(?:$|[?&#])/i, 'OGG', true],
        [/\.opus(?:$|[?&#])/i, 'OPUS', true],
        [/\.wav(?:$|[?&#])/i, 'WAV', true],
        [/\.flac(?:$|[?&#])/i, 'FLAC', true],
        [/\.aac(?:$|[?&#])/i, 'AAC', true]
    ];

    for (const [regex, label, isAudio] of extTests) {
        if (regex.test(fn) || regex.test(urlLower)) {
            return { formatLabel: label, isAudio };
        }
    }

    if (ct.startsWith('audio/')) {
        return { formatLabel: ct.slice(6).toUpperCase() || 'AUDIO', isAudio: true };
    }
    if (ct.startsWith('video/')) {
        return { formatLabel: ct.slice(6).toUpperCase() || 'VIDEO', isAudio: false };
    }

    return { formatLabel: 'VIDEO', isAudio: false };
}

// Inspect a direct/proxied progressive media file (e.g. MP4, WebM, PHP stream endpoint)
export async function inspectDirectMedia(targetUrl, pageInfo = {}, headerMeta = {}) {
    let effectiveUrl = targetUrl;
    let totalBytes = Number(headerMeta.totalBytes) || 0;
    let contentType = headerMeta.contentType || '';
    const fileName = headerMeta.fileName || '';

    let detectedRes = pageInfo.resolution || detectResolutionFromUrl(targetUrl) || null;
    let duration = Number(pageInfo.duration) || 0;

    const initialFmt = detectMediaFormat(targetUrl, contentType, fileName);
    const hintedAudio = pageInfo.mediaHint === 'audio';
    let isAudio = hintedAudio || initialFmt.isAudio || isAudioStream(targetUrl);

    // Probe when size, duration, video resolution, or final redirect URL is unknown
    if (totalBytes === 0 || duration === 0 || (!detectedRes && !isAudio)) {
        const probe = await probeSegmentSize(targetUrl, null);
        if (probe.finalUrl) {
            effectiveUrl = probe.finalUrl;
        }
        if (!totalBytes && probe.resourceBytes > 0) {
            totalBytes = probe.resourceBytes;
        }
        if (!detectedRes && probe.detectedResolution) {
            detectedRes = probe.detectedResolution;
        }
        if (!duration && probe.detectedDuration > 0) {
            duration = probe.detectedDuration;
        }
        if (!contentType && probe.contentType) {
            contentType = probe.contentType;
        }
    }

    const ctLower = contentType.split(';')[0].trim().toLowerCase();
    if (
        ctLower &&
        (ctLower.startsWith('text/') ||
            ctLower.startsWith('image/') ||
            ctLower.startsWith('font/') ||
            ctLower === 'video/mp2t' ||
            ctLower === 'video/vnd.dlna.mpeg-tts' ||
            ctLower === 'application/json' ||
            ctLower === 'application/javascript' ||
            ctLower === 'application/xml' ||
            ctLower === 'application/xhtml+xml')
    ) {
        return null;
    }

    if (!detectedRes) {
        detectedRes = detectResolutionFromUrl(effectiveUrl);
    }

    const finalFmt = detectMediaFormat(effectiveUrl, contentType, fileName);
    isAudio = hintedAudio || finalFmt.isAudio || (!detectedRes && isAudioStream(effectiveUrl));
    const formatLabel = isAudio && !finalFmt.isAudio ? 'AUDIO' : finalFmt.formatLabel;

    let bandwidth = 0;
    if (totalBytes > 0 && duration > 0) {
        bandwidth = Math.round((totalBytes * 8) / duration);
    }

    const resLabel = getResolutionLabel(detectedRes);
    const qualityLabel = resLabel || (isAudio ? `${formatLabel} Audio` : `${formatLabel} Video`);

    let hostname = '';
    try {
        hostname = new URL(effectiveUrl).hostname;
    } catch (e) {}

    const mediaId = generateMediaId(effectiveUrl);
    const aliases = [...new Set([canonicalUrl(targetUrl), canonicalUrl(effectiveUrl)].filter(Boolean))];

    const variant = {
        url: effectiveUrl,
        resolution: detectedRes,
        resolutionLabel: qualityLabel,
        bandwidth,
        duration,
        formattedDuration: formatDuration(duration),
        estimatedBytes: totalBytes,
        formattedSize: formatFileSize(totalBytes),
        formattedBitrate: formatBitrate(bandwidth),
        isAudio
    };

    return {
        id: mediaId,
        mediaGroupId: null,
        masterUrl: effectiveUrl,
        aliases,
        isMaster: false,
        isHls: false,
        mediaFormat: formatLabel,
        fileName: fileName || '',
        mediaType: isAudio ? 'audio' : 'video',
        title: fileName || pageInfo.title || 'Discovered Media File',
        origin: hostname,
        duration,
        formattedDuration: formatDuration(duration),
        isLive: false,
        variants: [variant],
        discoveredAt: Date.now()
    };
}

export function isYouTubeHostname(hostname = '') {
    const host = String(hostname || '').toLowerCase();
    return host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com';
}

export function getYouTubeVideoInfo(rawUrl = '') {
    if (!rawUrl || typeof rawUrl !== 'string') {
        return { isYouTube: false, isVideoPage: false, videoId: '', pageUrl: '' };
    }
    try {
        const parsed = new URL(rawUrl);
        if (!isYouTubeHostname(parsed.hostname)) {
            return { isYouTube: false, isVideoPage: false, videoId: '', pageUrl: '' };
        }
        const path = parsed.pathname || '/';
        let videoId = '';
        if (path === '/watch' || path === '/watch/') {
            videoId = (parsed.searchParams.get('v') || '').trim();
        } else {
            const match = path.match(/^\/(shorts|live)\/([A-Za-z0-9_-]{6,})/);
            if (match) {
                videoId = match[2];
            }
        }
        return {
            isYouTube: true,
            isVideoPage: Boolean(videoId),
            videoId,
            pageUrl: rawUrl
        };
    } catch (e) {
        return { isYouTube: false, isVideoPage: false, videoId: '', pageUrl: '' };
    }
}
