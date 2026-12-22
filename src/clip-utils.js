/*
 * Shared helpers for YouClip: time parsing/formatting and clip link encoding.
 * Loaded as a content script, by the popup, by the web player and by the Node tests.
 *
 * Clip link formats:
 *   https://www.youtube.com/watch?v=<id>&t=<start>s&end=<end>[&more=<start>-<end>…]
 *     - `t` is YouTube's own start parameter, so the link still starts at the
 *       right moment for viewers who don't have the extension.
 *     - `end` (seconds) is read by the extension, which pauses playback there.
 *   <WEB_PLAYER_URL>watch/<id>?start=<start>&end=<end>[&more=<start>-<end>…][&title=<clip title>]
 *     - YouClip's web player (web/, at youclip.ca), which plays just the clip for anyone.
 *     - `title` is optional and shown above the video's own name.
 *
 * A link holds up to MAX_CLIPS clips of the same video, played one after the other. The
 * first is in t/start and end, so a link with one clip looks as it always has; each further
 * clip is a `more` parameter in seconds (more=60-75), in playing order. Links read as a list
 * of clips: { videoId, clips: [{ start, end }, …] }.
 */
(function (root) {
  'use strict';

  const END_PARAM = 'end';
  const MORE_PARAM = 'more';
  const MAX_CLIPS = 5; // clips in one link
  const VIDEO_ID_RE = /^[\w-]{11}$/;

  /** How long a list of clips plays, in seconds. */
  const totalLength = (clips) => clips.reduce((sum, clip) => sum + (clip.end - clip.start), 0);

  /** 83 -> "1:23", 3723 -> "1:02:03" */
  function formatTime(totalSeconds) {
    const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
  }

  /**
   * Parses "83", "83s", "1:23", "1:02:03", "1m23s", "1h2m3s" into whole seconds.
   * Returns null when the input isn't a valid time.
   */
  function parseTime(input) {
    if (input == null) return null;
    const str = String(input).trim().toLowerCase();
    if (!str) return null;

    if (/^\d+(\.\d+)?$/.test(str)) return Math.round(parseFloat(str));

    if (/^\d+(:\d{1,2}){1,2}(\.\d+)?$/.test(str)) {
      const parts = str.split(':').map(Number);
      if (parts.slice(1).some((p) => p >= 60)) return null;
      return Math.round(parts.reduce((acc, p) => acc * 60 + p, 0));
    }

    const m = str.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/);
    if (m && (m[1] || m[2] || m[3])) {
      return Math.round((Number(m[1]) || 0) * 3600 + (Number(m[2]) || 0) * 60 + (Number(m[3]) || 0));
    }
    return null;
  }

  /**
   * Returns null when the clip is valid, otherwise { key, subs }: a message key from
   * _locales plus its substitutions (show it with msg(error.key, error.subs)).
   */
  function validateClip(start, end, duration) {
    if (start == null) return { key: 'errorStartInvalid' };
    if (end == null) return { key: 'errorEndInvalid' };
    if (end <= start) return { key: 'errorEndBeforeStart' };
    if (duration > 0 && start >= duration) return { key: 'errorStartPastVideo', subs: [formatTime(duration)] };
    if (duration > 0 && end > Math.ceil(duration)) return { key: 'errorEndPastVideo', subs: [formatTime(duration)] };
    return null;
  }

  /**
   * What the share picker's fields add up to (the Clip button's picker and the toolbar popup).
   * `added` are the clips already added with "Next clip"; the times being edited join them
   * once both are filled in. Empty times are fine after "Next clip" (the link is then just the
   * clips added), anything else invalid is an error. Returns { clips, error, blank }: the
   * clips for the link, null or a validateClip() error, and whether both times are empty.
   */
  function pickerClips(added, startText, endText, duration) {
    const blank = !String(startText ?? '').trim() && !String(endText ?? '').trim();
    if (blank && added.length) return { clips: added.slice(), error: null, blank };
    const start = parseTime(startText);
    const end = parseTime(endText);
    const error = validateClip(start, end, duration);
    return { clips: error ? [] : [...added, { start, end }], error, blank };
  }

  /**
   * Translated UI text from _locales/<language>/messages.json. Chrome picks the
   * language from the browser's display language (by default the system language)
   * and falls back to English. Outside the extension (tests) it returns the key.
   */
  function msg(key, substitutions) {
    const i18n = root.chrome && root.chrome.i18n;
    return (i18n && i18n.getMessage(key, substitutions)) || key;
  }

  const isRtlLang = (lang) => /^(ar|fa|he|ur)\b/i.test(lang);

  /** Sets lang and dir on an element to match the translation in use (e.g. right-to-left for Arabic). */
  function applyLocale(el) {
    const lang = msg('lang');
    if (lang !== 'lang') {
      el.lang = lang;
      el.dir = isRtlLang(lang) ? 'rtl' : 'ltr';
    }
    return el;
  }

  /**
   * Picks the best of the `available` locale folder names (en, pt_BR, zh_TW…) for the
   * browser's language list (e.g. navigator.languages = ["pt-BR", "en"]). Used by the web player.
   */
  function pickLocale(languageTags, available) {
    for (const tag of languageTags || []) {
      const parts = String(tag).split(/[-_]/);
      const lang = parts[0].toLowerCase();
      const region = (parts.slice(1).find((p) => /^[a-z]{2}$/i.test(p)) || '').toUpperCase();
      const script = (parts.slice(1).find((p) => /^[a-z]{4}$/i.test(p)) || '').toLowerCase();
      if (lang === 'zh') {
        const traditional = script === 'hant' || ['TW', 'HK', 'MO'].includes(region);
        const pick = traditional ? 'zh_TW' : 'zh_CN';
        if (available.includes(pick)) return pick;
      }
      if (region && available.includes(`${lang}_${region}`)) return `${lang}_${region}`;
      if (available.includes(lang)) return lang;
      const sameLanguage = available.find((l) => l.startsWith(`${lang}_`));
      if (sameLanguage) return sameLanguage;
    }
    return 'en';
  }

  /** Adds the clips after the first as `more` parameters (at most MAX_CLIPS clips in all). */
  function addMoreClips(url, clips) {
    for (const clip of clips.slice(1, MAX_CLIPS)) url.searchParams.append(MORE_PARAM, `${clip.start}-${clip.end}`);
  }

  /**
   * A youtube.com link for a list of clips [{ start, end }, …]: starts at the first clip for
   * everyone; people with the extension get just the clips, one after the other.
   */
  function buildClipUrl(videoId, clips) {
    const url = new URL('https://www.youtube.com/watch');
    url.searchParams.set('v', videoId);
    url.searchParams.set('t', `${clips[0].start}s`);
    url.searchParams.set(END_PARAM, String(clips[0].end));
    addMoreClips(url, clips);
    return url.toString();
  }

  // Address where YouClip's web player (the web/ folder) is hosted. It plays a clip
  // for anyone, on any device, without the extension. Keep the trailing slash. Setting
  // it to '' hides the "Link for everyone" option, so only YouTube links are copied.
  const WEB_PLAYER_URL = 'https://youclip.ca/';

  const TITLE_PARAM = 'title';
  const MAX_TITLE_LENGTH = 100; // characters

  /**
   * Tidies an optional clip title: one line, no control or text-direction override
   * characters, at most MAX_TITLE_LENGTH characters. Returns '' when there's no title.
   */
  function cleanClipTitle(title) {
    const text = String(title ?? '')
      .replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return Array.from(text).slice(0, MAX_TITLE_LENGTH).join('').trim();
  }

  /** A web player link, which works without the extension: <base>watch/<id>?start=…&end=…[&more=…][&title=…] */
  function buildWebClipUrl(videoId, clips, title = '', base = WEB_PLAYER_URL) {
    const url = new URL(`watch/${videoId}`, base);
    url.searchParams.set('start', String(clips[0].start));
    url.searchParams.set('end', String(clips[0].end));
    addMoreClips(url, clips);
    const cleanTitle = cleanClipTitle(title);
    if (cleanTitle) url.searchParams.set(TITLE_PARAM, cleanTitle);
    return url.toString();
  }

  // The kinds of link the share picker offers: 'everyone' (web player) and 'youtube'.
  const LINK_TYPES = WEB_PLAYER_URL ? ['everyone', 'youtube'] : ['youtube'];
  const DEFAULT_LINK_TYPE = LINK_TYPES[0];

  /** The link the picker copies, for its clips. The clip title only goes in web player links, which show it. */
  function buildClipLink(linkType, videoId, clips, title = '') {
    return linkType === 'everyone' && WEB_PLAYER_URL ? buildWebClipUrl(videoId, clips, title) : buildClipUrl(videoId, clips);
  }

  function toUrl(href) {
    try {
      return new URL(href, 'https://www.youtube.com');
    } catch {
      return null;
    }
  }

  /** Extracts the video ID from watch, youtu.be, shorts, embed and live URLs. */
  function getVideoIdFromUrl(href) {
    const url = toUrl(href);
    if (!url) return null;
    const host = url.hostname.replace(/^(www|m)\./, '');
    let id = null;
    if (host === 'youtu.be') {
      id = url.pathname.slice(1).split('/')[0];
    } else if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtube-nocookie.com') {
      if (url.pathname === '/watch') {
        id = url.searchParams.get('v');
      } else {
        const m = url.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?#]+)/);
        if (m) id = m[1];
      }
    }
    return id && VIDEO_ID_RE.test(id) ? id : null;
  }

  /** The link's first clip followed by its `more` clips (unreadable ones are skipped), at most MAX_CLIPS. */
  function clipsFrom(url, start, end) {
    const clips = [{ start, end }];
    for (const value of url.searchParams.getAll(MORE_PARAM)) {
      const m = value.match(/^([^-]+)-([^-]+)$/);
      const moreStart = m ? parseTime(m[1]) : null;
      const moreEnd = m ? parseTime(m[2]) : null;
      if (moreStart != null && moreEnd != null && moreEnd > moreStart) clips.push({ start: moreStart, end: moreEnd });
    }
    return clips.slice(0, MAX_CLIPS);
  }

  /** Returns { videoId, clips: [{ start, end }, …] } when the URL is a clip link, otherwise null. */
  function parseClipFromUrl(href) {
    const url = toUrl(href);
    if (!url) return null;
    const videoId = getVideoIdFromUrl(url.href);
    const endRaw = url.searchParams.get(END_PARAM);
    if (!videoId || endRaw == null) return null;
    const end = parseTime(endRaw);
    const start = parseTime(url.searchParams.get('t') ?? url.searchParams.get('start') ?? '0') ?? 0;
    if (end == null || end <= start) return null;
    return { videoId, clips: clipsFrom(url, start, end) };
  }

  /**
   * Reads the clips from a web player link: /watch/<id>?start=…&end=…[&more=…][&title=…] (also
   * accepts `t` for the start, and the YouTube-style ?v=…&t=…&end=… form). Returns
   * { videoId, clips, title? } (title only when the link has one), or null.
   */
  function parseWebClipUrl(href) {
    let url;
    try {
      url = new URL(href);
    } catch {
      return null;
    }
    let clip;
    const m = url.pathname.match(/\/watch\/([\w-]{11})\/?$/);
    if (m) {
      const end = parseTime(url.searchParams.get(END_PARAM));
      const start = parseTime(url.searchParams.get('start') ?? url.searchParams.get('t') ?? '0') ?? 0;
      clip = end == null || end <= start ? null : { videoId: m[1], clips: clipsFrom(url, start, end) };
    } else {
      clip = parseClipFromUrl(`https://www.youtube.com/watch${url.search}`);
    }
    const title = cleanClipTitle(url.searchParams.get(TITLE_PARAM));
    if (clip && title) clip.title = title;
    return clip;
  }

  const api = {
    END_PARAM,
    MAX_CLIPS,
    totalLength,
    WEB_PLAYER_URL,
    MAX_TITLE_LENGTH,
    cleanClipTitle,
    LINK_TYPES,
    DEFAULT_LINK_TYPE,
    formatTime,
    parseTime,
    validateClip,
    pickerClips,
    msg,
    applyLocale,
    isRtlLang,
    pickLocale,
    buildClipUrl,
    buildWebClipUrl,
    buildClipLink,
    getVideoIdFromUrl,
    parseClipFromUrl,
    parseWebClipUrl,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.YTClip = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
