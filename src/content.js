/*
 * YouClip for YouTube — content script (runs on www.youtube.com).
 *
 * 1. Viewer side: when the URL is a clip link (…&t=83s&end=120[&more=150-160…]), make sure
 *    playback starts at `t`, jump to each further clip when one ends, and pause the video at
 *    the end of the last one.
 * 2. Sharer side: add a "Clip" button left of the Like button (and, in fullscreen, to the
 *    buttons YouTube shows inside the player). It opens a pop-over where the user picks
 *    start/end times, optionally a clip title, and copies the clip link.
 * 3. Answer messages from the toolbar popup, which offers the same picker.
 *
 * YouTube enforces Trusted Types, so all UI is built with DOM APIs (no innerHTML).
 */
(() => {
  'use strict';

  const C = globalThis.YTClip;
  const t = C.msg; // translated text, see _locales/
  const DEFAULT_CLIP_LENGTH = 30; // seconds, used to prefill the end time
  const rangeText = (start, end) => `${C.formatTime(start)} – ${C.formatTime(end)}`;

  // ------------------------------------------------------------------ DOM helpers

  function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value === true ? '' : String(value));
    }
    el.append(...children.filter((child) => child != null && child !== false));
    return el;
  }

  // Material "content_cut" icon (Apache 2.0).
  const SCISSORS_PATH =
    'M9.64 7.64c.23-.5.36-1.05.36-1.64 0-2.21-1.79-4-4-4S2 3.79 2 6s1.79 4 4 4c.59 0 1.14-.13 1.64-.36L10 12l-2.36 2.36C7.14 14.13 6.59 14 6 14c-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4c0-.59-.13-1.14-.36-1.64L12 14l7 7h3v-1L9.64 7.64zM6 8c-1.1 0-2-.89-2-2s.9-2 2-2 2 .89 2 2-.9 2-2 2zm0 12c-1.1 0-2-.89-2-2s.9-2 2-2 2 .89 2 2-.9 2-2 2zm6-7.5c-.28 0-.5-.22-.5-.5s.22-.5.5-.5.5.22.5.5-.22.5-.5.5zM19 3l-6 6 2 2 7-7V3h-3z';

  function scissorsIcon(size) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', size);
    svg.setAttribute('height', size);
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'ytcs-icon');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', SCISSORS_PATH);
    svg.append(path);
    return svg;
  }

  /** Keep clicks/keys on our in-player UI from reaching YouTube's player handlers. */
  function isolateFromPlayer(el) {
    for (const type of ['click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'keydown', 'contextmenu']) {
      el.addEventListener(type, (e) => e.stopPropagation());
    }
  }

  // --------------------------------------------------------------- player helpers

  const isMainVideo = (el) =>
    el instanceof HTMLVideoElement && el.classList.contains('html5-main-video') && !!el.closest('#movie_player');
  const getPageVideo = () => document.querySelector('#movie_player video.html5-main-video');
  const playerOf = (video) => video.closest('.html5-video-player');
  const urlVideoId = () => C.getVideoIdFromUrl(location.href);
  /** A regular watch page: /watch?v=… or /live/… (live streams and past streams keep that URL). */
  const isWatchPage = () => location.pathname === '/watch' || location.pathname.startsWith('/live/');
  /** The video of the regular watch page (not Shorts, not the miniplayer on other pages). */
  const watchVideoId = () => (isWatchPage() ? urlVideoId() : null);

  function isAdPlaying(video) {
    const player = playerOf(video);
    return !!player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'));
  }

  function playbackInfo() {
    const video = getPageVideo();
    if (!video || !watchVideoId() || isAdPlaying(video)) return null;
    return {
      currentTime: video.currentTime,
      duration: Number.isFinite(video.duration) ? video.duration : 0,
    };
  }

  function videoTitle() {
    return document.title.replace(/^\(\d+\)\s*/, '').replace(/\s+-\s+YouTube$/, '');
  }

  // ------------------------------------------------------------------ viewer side

  // The link being played: its clips (one or more), which one is playing now (index), whether
  // playback stops at that clip's end (armed), whether the last one has ended, and so on.
  let clip = null; // { videoId, clips: [{ start, end }…], index, armed, ended, startApplied, preview, jump }
  const cur = () => clip.clips[clip.index];
  let pendingClip = null; // clip link clicked inside YouTube, waiting for the in-app navigation
  let lastHref = '';
  let ignoreSeeksUntil = 0;
  let rafId = 0;
  let badgeEl = null;
  let overlayEl = null;
  let previewReturn = null; // { time, paused } before Preview started, for "Cancel preview"
  let onClipChanged = () => {}; // set by the picker below, so it can show/hide "Cancel preview"

  function activateClip({ videoId, clips }, { startApplied = false, preview = false } = {}) {
    clip = { videoId, clips, index: 0, armed: true, ended: false, startApplied, preview, jump: null };
    if (!preview) previewReturn = null;
    stopWatchLoop();
    removeOverlay();
    removeBadge();
    removeMarkers();
    onClipChanged();
  }

  function deactivateClip() {
    clip = null;
    previewReturn = null;
    stopWatchLoop();
    removeOverlay();
    removeBadge();
    removeMarkers();
    setSpotlight(false);
    onClipChanged();
  }

  const isPreviewing = (videoId) => !!clip?.preview && clip.videoId === videoId;

  function syncClipWithLocation() {
    lastHref = location.href;
    const videoId = urlVideoId();
    const fromUrl = C.parseClipFromUrl(location.href);
    const pending = pendingClip;
    pendingClip = null;

    if (fromUrl) {
      // YouTube may tidy the URL after load; keep the running clip if it's the same one.
      if (!clip || clip.videoId !== fromUrl.videoId || clip.clips[0].end !== fromUrl.clips[0].end) activateClip(fromUrl);
    } else if (pending && pending.videoId === videoId && Date.now() - pending.at < 15000) {
      activateClip(pending);
    } else if (clip && clip.videoId !== videoId) {
      deactivateClip();
    }
  }

  function seekTo(video, time) {
    ignoreSeeksUntil = performance.now() + 1000;
    video.currentTime = time;
  }

  function clipAppliesTo(video) {
    return !!clip && !isAdPlaying(video) && clip.videoId === urlVideoId();
  }

  function checkClipEnd(video) {
    if (!clip || !clip.armed || !clip.startApplied || !clipAppliesTo(video)) return;
    if (clip.jump) {
      // Just went to a clip's start: the video may still report the old time for a moment.
      if (Math.abs(video.currentTime - clip.jump.to) > 1 && performance.now() < clip.jump.until) return;
      clip.jump = null;
    }
    if (video.currentTime < cur().end) return;
    // Every clip stops at its end; the end card offers the next one (or "Keep watching" after the last).
    clip.armed = false;
    clip.ended = true;
    stopWatchLoop();
    video.pause();
    showOverlay(video);
  }

  // timeupdate only fires ~4x per second, so while a clip plays we also check every frame.
  function startWatchLoop(video) {
    stopWatchLoop();
    const tick = () => {
      rafId = 0;
      if (!clip || !clip.armed || video.paused) return;
      checkClipEnd(video);
      if (clip && clip.armed) rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  function stopWatchLoop() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
  }

  /** Plays clip `i` of the link from its start, stopping at its end. */
  function playClipAt(video, i) {
    clip.index = i;
    clip.armed = true;
    clip.ended = false;
    clip.jump = { to: cur().start, until: performance.now() + 2000 };
    removeOverlay();
    seekTo(video, cur().start);
    showBadge(video);
    showMarkers(video);
    video.play().catch(() => {});
  }

  const hasNextClip = () => !!clip && clip.index < clip.clips.length - 1;

  /** "Replay clip": the clip that just ended, again. */
  function replayClip(video) {
    if (clip) playClipAt(video, clip.index);
  }

  /** "Next clip": the link's next clip. */
  function nextClip(video) {
    if (hasNextClip()) playClipAt(video, clip.index + 1);
  }

  /** "Previous clip": the clip before the one that just ended. */
  function previousClip(video) {
    if (clip?.index > 0) playClipAt(video, clip.index - 1);
  }

  function onTimeUpdate(e) {
    const video = e.target;
    if (!isMainVideo(video)) return;
    if (location.href !== lastHref) syncClipWithLocation();
    refreshSpotlight(video);
    if (!clipAppliesTo(video)) return;

    showBadge(video);
    showMarkers(video);
    if (!clip.startApplied) {
      // First real frame of the clip's video: YouTube normally honours `t`, but make sure.
      if (video.readyState < 1) return;
      clip.startApplied = true;
      if (video.currentTime < cur().start - 1 || video.currentTime >= cur().end) seekTo(video, cur().start);
      return;
    }
    checkClipEnd(video);
  }

  function onPlaying(e) {
    const video = e.target;
    if (!isMainVideo(video) || !clip) return;
    if (clip.ended && video.currentTime >= cur().end - 0.5) {
      // Pressed play after a clip ended: on to the next clip, or after the last one, keep watching.
      if (hasNextClip()) nextClip(video);
      else deactivateClip();
      return;
    }
    if (clip.armed) startWatchLoop(video);
    refreshSpotlight(video);
  }

  function onPlay(e) {
    if (isMainVideo(e.target)) spotlightDismissed = false; // pressing play brings the dimming back
  }

  function onSeeking(e) {
    const video = e.target;
    if (!isMainVideo(video) || !clip || !clip.startApplied || !clipAppliesTo(video)) return;
    if (performance.now() < ignoreSeeksUntil) return;
    const t = video.currentTime;
    const inside = clip.clips.findIndex((c) => t >= c.start - 0.5 && t < c.end - 0.5);
    const rearm = () => {
      clip.ended = false;
      clip.armed = true;
      clip.jump = null;
      removeOverlay();
      showBadge(video);
      showMarkers(video);
      if (!video.paused) startWatchLoop(video);
    };
    if (inside !== -1 && (inside !== clip.index || clip.ended)) {
      // Jumped into another of the link's clips (or back into one after the end): go on from there.
      clip.index = inside;
      rearm();
    } else if (inside === -1 && t > cur().end + 0.5) {
      // Jumped past the clip on purpose: let them watch freely.
      deactivateClip();
    } else if (clip.ended && t < cur().end - 0.5) {
      // Jumped back into a clip after it ended: stop at its end again.
      rearm();
    }
  }

  function onPause(e) {
    if (!isMainVideo(e.target)) return;
    stopWatchLoop();
    refreshSpotlight(e.target);
  }

  function showBadge(video) {
    const player = playerOf(video);
    if (!player || !clip) return;
    const { start, end } = cur();
    const count = clip.clips.length;
    const key = `${clip.videoId}:${clip.index}/${count}:${start}:${end}`;
    if (badgeEl && badgeEl.parentElement === player && badgeEl.dataset.key === key) return;
    removeBadge();
    badgeEl = h(
      'div',
      { class: 'ytcs-badge', title: t('badgeTooltip') },
      scissorsIcon(16),
      h(
        'span',
        {},
        count > 1
          ? t('badgeLabelMulti', [String(clip.index + 1), String(count), rangeText(start, end)])
          : t('badgeLabel', [rangeText(start, end)])
      ),
      h(
        'button',
        {
          class: 'ytcs-badge-close',
          type: 'button',
          title: t('badgeCloseTooltip'),
          'aria-label': t('badgeCloseLabel'),
          onclick: deactivateClip,
        },
        '✕'
      )
    );
    badgeEl.dataset.key = key;
    C.applyLocale(badgeEl);
    isolateFromPlayer(badgeEl);
    player.append(badgeEl);
  }

  function removeBadge() {
    badgeEl?.remove();
    badgeEl = null;
  }

  function showOverlay(video) {
    const player = playerOf(video);
    if (!player || !clip) return;
    removeOverlay();
    const card = h(
      'div',
      { class: 'ytcs-end-card', role: 'dialog', 'aria-label': t('clipEnded') },
      h('div', { class: 'ytcs-end-title' }, t('clipEnded')),
      // One clip: its range. Several: which one ended ("Clip 1 of 3: 0:43 – 0:50").
      clip.clips.length > 1
        ? h('div', { class: 'ytcs-end-range' }, t('badgeLabelMulti', [String(clip.index + 1), String(clip.clips.length), rangeText(cur().start, cur().end)]))
        : h('div', { class: 'ytcs-end-range', dir: 'ltr' }, rangeText(cur().start, cur().end)),
      endActions(video)
    );
    C.applyLocale(card);
    isolateFromPlayer(card);
    overlayEl = h('div', { class: 'ytcs-end-overlay' }, card);
    player.append(overlayEl);
  }

  /**
   * The end card's buttons: Replay clip, then Previous clip (after any clip but the first), then
   * Next clip before the last clip, or Keep watching after it. The main choice is highlighted:
   * Next clip, or Replay clip at the end.
   */
  function endActions(video) {
    const next = hasNextClip();
    const button = (text, primary, onclick) =>
      h('button', { class: primary ? 'ytcs-btn ytcs-btn-primary' : 'ytcs-btn', type: 'button', onclick }, text);
    const keepWatching = () => {
      deactivateClip();
      video.play().catch(() => {});
    };
    return h(
      'div',
      { class: 'ytcs-end-actions' },
      button(t('replayClip'), !next, () => replayClip(video)),
      clip.index > 0 ? button(t('previousClip'), false, () => previousClip(video)) : null,
      next ? button(t('nextClip'), true, () => nextClip(video)) : button(t('keepWatching'), false, keepWatching)
    );
  }

  function removeOverlay() {
    overlayEl?.remove();
    overlayEl = null;
  }

  // ------------------------------------------------- clip start/end dots on the progress bar

  let markersEl = null;

  function showMarkers(video) {
    const bar = playerOf(video)?.querySelector('.ytp-progress-bar');
    const duration = video.duration;
    if (!bar || !clip || !Number.isFinite(duration) || duration <= 0) return removeMarkers();
    const { start, end } = cur(); // dots for the clip playing now
    const key = `${start}:${end}:${duration}`;
    if (markersEl && markersEl.parentElement === bar && markersEl.dataset.key === key) return;

    removeMarkers();
    const dot = (time) => {
      const el = h('span', { class: 'ytcs-marker' });
      el.style.left = `${Math.min(100, (time / duration) * 100)}%`;
      return el;
    };
    markersEl = h('div', { class: 'ytcs-markers', 'aria-hidden': 'true' }, dot(start), dot(end));
    markersEl.dataset.key = key;

    // Sit just under YouTube's red current-time dot: same layer, earlier in the DOM.
    let scrubber = bar.querySelector('.ytp-scrubber-container');
    while (scrubber && scrubber.parentElement !== bar) scrubber = scrubber.parentElement;
    if (scrubber) markersEl.style.zIndex = getComputedStyle(scrubber).zIndex;
    bar.insertBefore(markersEl, scrubber);
  }

  function removeMarkers() {
    markersEl?.remove();
    markersEl = null;
  }

  // ------------------------------------------------- spotlight: dim the page around the player

  // While a clip plays, everything except the video is dimmed. A transparent box sits
  // exactly over the player and its huge shadow does the dimming, so the player itself
  // stays untouched and the page underneath stays clickable.
  let shadeEl = null;
  let shadeRaf = 0;
  let spotlightOn = false;
  let spotlightDismissed = false; // clicked elsewhere on the page: stay off until play is pressed again

  function setSpotlight(on) {
    if (on === spotlightOn) return;
    spotlightOn = on;
    cancelAnimationFrame(shadeRaf);
    shadeRaf = 0;
    if (on) positionShade();
    else shadeEl?.classList.remove('ytcs-shade-on');
  }

  function refreshSpotlight(video) {
    setSpotlight(!!clip && clip.armed && !video.paused && !spotlightDismissed && clipAppliesTo(video));
  }

  const youtubeDialogOpen = () => [...document.querySelectorAll('tp-yt-paper-dialog')].some((d) => d.offsetWidth > 0);

  /** Corner radius of the box YouTube draws the player in, so the bright cut-out matches it. */
  function playerRadius(player, rect) {
    for (let el = player; el && el !== document.body; el = el.parentElement) {
      const r = el.getBoundingClientRect();
      if (Math.abs(r.width - rect.width) > 1 || Math.abs(r.height - rect.height) > 1) break;
      const radius = getComputedStyle(el).borderTopLeftRadius;
      if (radius && radius !== '0px') return radius;
    }
    return '0px';
  }

  // Runs every frame while the spotlight is on, so the cut-out follows scrolling and resizing.
  function positionShade() {
    shadeRaf = requestAnimationFrame(positionShade);
    const player = document.getElementById('movie_player');
    const rect = player?.getBoundingClientRect();
    const mostlyOnScreen =
      !!rect && rect.width > 0 && Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0) >= rect.height / 2;
    const show = mostlyOnScreen && !document.fullscreenElement && !youtubeDialogOpen() && !pickerOpen;

    if (show) {
      if (!shadeEl) {
        shadeEl = h('div', { class: 'ytcs-shade', 'aria-hidden': 'true' });
        document.body.append(shadeEl);
      }
      const box = `${rect.left},${rect.top},${rect.width},${rect.height}`;
      if (shadeEl.dataset.box !== box) {
        const size = `${rect.width}x${rect.height}`;
        if (shadeEl.dataset.size !== size) shadeEl.style.borderRadius = playerRadius(player, rect);
        shadeEl.dataset.box = box;
        shadeEl.dataset.size = size;
        shadeEl.style.left = `${rect.left}px`;
        shadeEl.style.top = `${rect.top}px`;
        shadeEl.style.width = `${rect.width}px`;
        shadeEl.style.height = `${rect.height}px`;
      }
    }
    shadeEl?.classList.toggle('ytcs-shade-on', show);
  }

  // Clicking anywhere outside the player (comments, menus, search…) turns the dimming off.
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (!spotlightOn || (e.target instanceof Element && e.target.closest('#movie_player'))) return;
      spotlightDismissed = true;
      setSpotlight(false);
    },
    true
  );

  /** Plays clips [{ start, end }, …] of the current watch-page video one after the other, as the link would. */
  function previewClip(clips) {
    const video = getPageVideo();
    const videoId = watchVideoId();
    if (!video || !videoId || isAdPlaying(video) || !clips.length) return false;
    // Remember where the video was, for "Cancel preview". Previewing again keeps the first spot.
    const returnTo = isPreviewing(videoId) && previewReturn ? previewReturn : { time: video.currentTime, paused: video.paused };
    activateClip({ videoId, clips }, { startApplied: true, preview: true });
    previewReturn = returnTo;
    seekTo(video, clips[0].start);
    video.play().catch(() => {});
    return true;
  }

  /** Clips sent by the popup, kept only if they look right: [{ start, end }, …], at most `max`. */
  function validClips(list, max = C.MAX_CLIPS) {
    return (Array.isArray(list) ? list : [])
      .filter((c) => Number.isFinite(c?.start) && Number.isFinite(c?.end) && c.start >= 0 && c.end > c.start)
      .slice(0, max)
      .map(({ start, end }) => ({ start, end }));
  }

  /** Stops a preview and puts the video back where it was before Preview was pressed. */
  function cancelPreview() {
    const video = getPageVideo();
    if (!video || !isPreviewing(watchVideoId())) return false;
    const back = previewReturn;
    deactivateClip();
    if (back) {
      seekTo(video, back.time);
      if (back.paused) video.pause();
      else video.play().catch(() => {});
    }
    return true;
  }

  // Media events don't bubble, but they do pass through capture listeners on the document.
  document.addEventListener('timeupdate', onTimeUpdate, true);
  document.addEventListener('play', onPlay, true);
  document.addEventListener('playing', onPlaying, true);
  document.addEventListener('seeking', onSeeking, true);
  document.addEventListener('pause', onPause, true);

  // YouTube navigates in-app and may drop unknown URL params, so remember clip links on click.
  document.addEventListener(
    'click',
    (e) => {
      const link = e.target instanceof Element ? e.target.closest('a[href]') : null;
      const found = link && C.parseClipFromUrl(link.href);
      if (found) pendingClip = { ...found, at: Date.now() };
    },
    true
  );
  document.addEventListener('yt-navigate-finish', syncClipWithLocation);
  window.addEventListener('popstate', syncClipWithLocation);

  // Read the clip from the URL before YouTube's own scripts get a chance to rewrite it.
  syncClipWithLocation();

  // ------------------------------------------------------------------ sharer side

  // Which kind of link to copy ('everyone' = web player, 'youtube' = youtube.com link).
  // Saved in chrome.storage so the choice is remembered and shared with the popup.
  let linkType = C.DEFAULT_LINK_TYPE;

  function onLinkTypeChanged(type) {
    if (!C.LINK_TYPES.includes(type)) return;
    linkType = type;
    picker?.update();
  }

  function chooseLinkType(type) {
    onLinkTypeChanged(type);
    chrome.storage?.sync.set({ linkType: type }).catch(() => {});
  }

  chrome.storage?.sync
    .get({ linkType: C.DEFAULT_LINK_TYPE })
    .then((stored) => onLinkTypeChanged(stored.linkType))
    .catch(() => {});
  chrome.storage?.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.linkType) onLinkTypeChanged(changes.linkType.newValue);
  });

  // What the user typed, kept while the picker closes/reopens and shared with the toolbar
  // popup: the times being edited and the title as raw strings, plus the clips already added
  // with "Next clip" as numbers. { videoId, start, end, title, clips: [{ start, end }…] }.
  let draft = null;

  function setDraft(videoId, start, end, title = '', clips = []) {
    draft = videoId ? { videoId, start, end, title: String(title ?? ''), clips: validClips(clips, C.MAX_CLIPS - 1) } : null;
  }

  /**
   * Initial picker values for a video, { start, end, title, clips } (clips: those already added):
   * last draft > clip being watched (its last clip to edit, the others added) > current time.
   */
  function initialRange(videoId, isCurrentVideo) {
    if (draft && draft.videoId === videoId) {
      return { start: draft.start, end: draft.end, title: draft.title, clips: draft.clips.slice() };
    }
    if (clip && clip.videoId === videoId) {
      const last = clip.clips[clip.clips.length - 1];
      return { start: C.formatTime(last.start), end: C.formatTime(last.end), title: '', clips: clip.clips.slice(0, -1) };
    }
    const info = isCurrentVideo ? playbackInfo() : null;
    const start = info ? Math.floor(info.currentTime) : 0;
    let end = start + DEFAULT_CLIP_LENGTH;
    if (info?.duration) end = Math.min(end, Math.floor(info.duration));
    return { start: C.formatTime(start), end: C.formatTime(end), title: '', clips: [] };
  }

  function nowTime(kind) {
    const info = playbackInfo();
    if (!info) return null;
    // Round outward so the moment you clicked on is inside the clip.
    return kind === 'end' ? Math.ceil(info.currentTime) : Math.floor(info.currentTime);
  }

  async function copyText(text, fallbackInput) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      try {
        fallbackInput.focus();
        fallbackInput.select();
        return document.execCommand('copy');
      } catch {
        return false;
      }
    }
  }

  /** Whether the element sits on a dark background, so the panel can pick readable colours. */
  function onDarkBackground(el) {
    if (document.documentElement.hasAttribute('dark')) return true; // YouTube's dark theme
    for (let node = el; node instanceof Element; node = node.parentElement) {
      const rgba = getComputedStyle(node).backgroundColor.match(/^rgba?\(([^)]+)\)/);
      if (!rgba) continue;
      const [r, g, b, a = 1] = rgba[1].split(/[\s,/]+/).map(Number);
      if (a < 0.5) continue; // transparent: look further up
      return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
    }
    return false;
  }

  function timeInput(label) {
    return h('input', {
      class: 'ytcs-input ytcs-time-input',
      type: 'text',
      dir: 'ltr',
      inputmode: 'numeric',
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: '0:00',
      'aria-label': label,
    });
  }

  /** The clip picker (start/end times, link, copy), shown in a pop-over under the Clip button. */
  function createPicker() {
    const startInput = timeInput(t('startTimeLabel'));
    const endInput = timeInput(t('endTimeLabel'));
    const nowButton = () => h('button', { class: 'ytcs-btn ytcs-btn-small', type: 'button', title: t('nowTooltip') }, t('now'));
    const startNow = nowButton();
    const endNow = nowButton();
    const previewBtn = h('button', { class: 'ytcs-btn ytcs-btn-small', type: 'button', title: t('previewTooltip') }, t('preview'));
    // Adds the clip being edited to the link and clears the times for another one.
    const nextBtn = h('button', { class: 'ytcs-btn ytcs-btn-small', type: 'button', title: t('nextClipTooltip', [String(C.MAX_CLIPS)]) }, t('nextClip'));
    // The clips already added, under the link: "Clip 1 - Start: 0:43 End: 0:50" ✕
    const addedList = h('ol', { class: 'ytcs-clips' });
    // Only shown while a preview is running.
    const cancelPreviewBtn = h(
      'button',
      { class: 'ytcs-btn ytcs-btn-small', type: 'button', title: t('cancelPreviewTooltip'), hidden: true, onclick: cancelPreview },
      t('cancelPreview')
    );
    const lengthEl = h('span', { class: 'ytcs-length' });
    const linkInput = h('input', {
      class: 'ytcs-input ytcs-link',
      type: 'text',
      dir: 'ltr',
      readonly: true,
      spellcheck: 'false',
      'aria-label': t('clipLinkLabel'),
    });
    const copyBtn = h('button', { class: 'ytcs-btn ytcs-btn-primary', type: 'button' }, t('copy'));
    const errorEl = h('div', { class: 'ytcs-error', role: 'status', 'aria-live': 'polite' });
    const hintEl = h('div', { class: 'ytcs-hint' });
    const typeButtons = {
      everyone: h('button', { class: 'ytcs-segment', type: 'button', onclick: () => chooseLinkType('everyone') }, t('linkEveryone')),
      youtube: h('button', { class: 'ytcs-segment', type: 'button', onclick: () => chooseLinkType('youtube') }, t('linkYouTube')),
    };
    // Optional. It goes in "Link for everyone" links and shows on the clip's web page, so
    // the field is hidden while "YouTube link" is selected.
    const titleInput = h('input', {
      class: 'ytcs-input ytcs-title-input',
      type: 'text',
      dir: 'auto',
      maxlength: C.MAX_TITLE_LENGTH,
      autocomplete: 'off',
      placeholder: t('clipTitlePlaceholder'),
    });
    const titleField = h('label', { class: 'ytcs-field ytcs-title-field' }, h('span', { class: 'ytcs-label' }, t('clipTitle')), titleInput);

    const field = (label, input, nowBtn) =>
      h('div', { class: 'ytcs-field' }, h('span', { class: 'ytcs-label' }, label), h('div', { class: 'ytcs-time' }, input, nowBtn));

    const closeBtn = h(
      'button',
      { class: 'ytcs-close', type: 'button', title: t('close'), 'aria-label': t('close'), onclick: () => closePicker({ focusButton: true }) },
      '✕'
    );

    const root = h(
      'div',
      { class: 'ytcs-picker', role: 'dialog', 'aria-label': t('shareClip'), hidden: true },
      h('div', { class: 'ytcs-header' }, scissorsIcon(20), h('span', { class: 'ytcs-title' }, t('shareClip')), lengthEl, closeBtn),
      h(
        'div',
        { class: 'ytcs-row' },
        field(t('start'), startInput, startNow),
        field(t('end'), endInput, endNow),
        h('div', { class: 'ytcs-preview-actions' }, previewBtn, nextBtn, cancelPreviewBtn)
      ),
      h(
        'div',
        // Only shown once the web player has an address (WEB_PLAYER_URL in clip-utils.js).
        { class: 'ytcs-segmented', role: 'group', 'aria-label': t('linkTypeLabel'), hidden: C.LINK_TYPES.length < 2 },
        typeButtons.everyone,
        typeButtons.youtube
      ),
      titleField,
      h('div', { class: 'ytcs-link-row' }, linkInput, copyBtn),
      addedList,
      errorEl,
      hintEl
    );
    C.applyLocale(root);
    isolateFromPlayer(root); // in fullscreen it sits inside the player: clicks must not pause the video

    // added: the clips added with "Next clip"; clips: everything in the link (for Preview).
    const state = { videoId: null, link: '', added: [], clips: [] };

    function showAdded() {
      addedList.replaceChildren(
        ...state.added.map((c, i) => {
          const remove = t('removeClip', [String(i + 1)]);
          return h(
            'li',
            { class: 'ytcs-clip-item' },
            h('span', {}, t('clipListItem', [String(i + 1), C.formatTime(c.start), C.formatTime(c.end)])),
            h(
              'button',
              {
                class: 'ytcs-clip-remove',
                type: 'button',
                title: remove,
                'aria-label': remove,
                onclick: () => {
                  state.added.splice(i, 1);
                  onEdited();
                },
              },
              '✕'
            )
          );
        })
      );
    }

    /** Fills the picker in for the video on the page (called each time it opens). */
    function refresh() {
      state.videoId = watchVideoId();
      root.dataset.video = state.videoId ?? '';
      root.classList.toggle('ytcs-dark', pickerInPlayer || onDarkBackground(document.body));
      if (!state.videoId) return;
      const range = initialRange(state.videoId, true);
      startInput.value = range.start;
      endInput.value = range.end;
      titleInput.value = range.title;
      state.added = range.clips;
      update();
    }

    function update() {
      if (!state.videoId) return;
      const start = C.parseTime(startInput.value);
      const end = C.parseTime(endInput.value);
      const duration = playbackInfo()?.duration ?? 0;
      const { clips, error, blank } = C.pickerClips(state.added, startInput.value, endInput.value, duration);
      const emptyIsFine = blank && state.added.length > 0;

      startInput.classList.toggle('ytcs-invalid', !emptyIsFine && start == null);
      endInput.classList.toggle('ytcs-invalid', !emptyIsFine && (end == null || (start != null && end <= start)));
      errorEl.textContent = error ? t(error.key, error.subs) : '';
      state.clips = clips;
      state.link = error ? '' : C.buildClipLink(linkType, state.videoId, clips, titleInput.value);
      linkInput.value = state.link;
      lengthEl.textContent = error ? '' : t('clipLength', [C.formatTime(C.totalLength(clips))]);
      copyBtn.disabled = previewBtn.disabled = !!error;
      nextBtn.disabled = !!error || blank || state.added.length >= C.MAX_CLIPS - 1;
      showAdded();
      cancelPreviewBtn.hidden = !isPreviewing(state.videoId);
      for (const [type, button] of Object.entries(typeButtons)) button.setAttribute('aria-pressed', String(type === linkType));
      titleField.hidden = linkType === 'youtube';
      hintEl.textContent = linkType === 'youtube' ? t('stopHint') : t('everyoneHint');
    }

    function onEdited() {
      setDraft(state.videoId, startInput.value, endInput.value, titleInput.value, state.added);
      update();
    }

    titleInput.addEventListener('input', onEdited);
    titleInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && state.link) {
        e.preventDefault();
        copyBtn.click();
      }
    });

    for (const input of [startInput, endInput]) {
      input.addEventListener('input', onEdited);
      input.addEventListener('change', () => {
        const t = C.parseTime(input.value);
        if (t != null) input.value = C.formatTime(t);
        onEdited();
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          const step = (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 10 : 1);
          input.value = C.formatTime(Math.max(0, (C.parseTime(input.value) ?? 0) + step));
          onEdited();
        } else if (e.key === 'Enter' && state.link) {
          e.preventDefault();
          copyBtn.click();
        }
      });
    }

    startNow.addEventListener('click', () => {
      const t = nowTime('start');
      if (t != null) startInput.value = C.formatTime(t);
      onEdited();
    });
    endNow.addEventListener('click', () => {
      const t = nowTime('end');
      if (t != null) endInput.value = C.formatTime(t);
      onEdited();
    });
    previewBtn.addEventListener('click', () => {
      update();
      if (state.clips.length) previewClip(state.clips);
    });
    nextBtn.addEventListener('click', () => {
      update();
      if (nextBtn.disabled) return;
      state.added = state.clips.slice(); // the clip being edited joins the list
      startInput.value = endInput.value = '';
      onEdited();
      startInput.focus();
    });

    let copiedTimer = 0;
    copyBtn.addEventListener('click', async () => {
      update();
      if (!state.link) return;
      const ok = await copyText(state.link, linkInput);
      copyBtn.textContent = ok ? t('copied') : t('copyFailed');
      clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => (copyBtn.textContent = t('copy')), 1600);
    });
    linkInput.addEventListener('focus', () => linkInput.select());

    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closePicker({ focusButton: true });
      }
      e.stopPropagation(); // keep YouTube's keyboard shortcuts out of the way while using the picker
    });

    return { root, refresh, update };
  }

  // ------------------------------------------------------------------ Clip button

  let picker = null; // created the first time it's opened
  let pickerOpen = false;
  onClipChanged = () => picker?.update(); // a preview started or ended: show/hide "Cancel preview"
  let pickerButton = null; // the Clip button the open picker hangs under
  let pickerInPlayer = false; // opened from the Clip button inside the player (fullscreen)
  let pickerRaf = 0;

  const togglePicker = (button) => (pickerOpen && pickerButton === button ? closePicker() : openPicker(button));

  function createClipButton() {
    const button = h(
      'button',
      { class: 'ytcs-clip-button', type: 'button', title: t('actionTitle'), 'aria-haspopup': 'dialog', 'aria-expanded': 'false' },
      scissorsIcon(20),
      h('span', {}, t('clipButton'))
    );
    button.addEventListener('click', () => togglePicker(button));
    return button;
  }

  /** The icon-only Clip button for the round buttons YouTube shows inside the player in fullscreen. */
  function createPlayerClipButton() {
    const button = h(
      'button',
      {
        class: 'ytcs-player-clip-button',
        type: 'button',
        title: t('actionTitle'),
        'aria-label': t('actionTitle'),
        'aria-haspopup': 'dialog',
        'aria-expanded': 'false',
      },
      scissorsIcon(24)
    );
    isolateFromPlayer(button);
    button.addEventListener('click', () => togglePicker(button));
    return button;
  }

  // "Studio" layout while the picker is open: the video at its normal size on the left
  // and the picker docked in YouTube's right-hand column, beside it. In theater mode we
  // switch back to the normal layout first, and restore theater mode on close.
  let leftTheaterMode = false;
  let dockWaitUntil = 0; // after leaving theater mode, give YouTube a moment to re-lay out

  const watchLayout = () => document.querySelector('ytd-watch-flexy');
  const sizeButton = () => document.querySelector('#movie_player .ytp-size-button');

  function leaveTheaterMode() {
    if (!watchLayout()?.hasAttribute('theater') || document.fullscreenElement || !sizeButton()) return;
    sizeButton().click();
    leftTheaterMode = true;
    dockWaitUntil = performance.now() + 700;
  }

  function restoreTheaterMode() {
    if (!leftTheaterMode) return;
    leftTheaterMode = false;
    if (!watchLayout()?.hasAttribute('theater')) sizeButton()?.click();
  }

  /** YouTube's right-hand column, if it currently sits beside the player (two-column layout). */
  function sideColumn() {
    const player = document.getElementById('movie_player');
    const column = document.querySelector('ytd-watch-flexy #secondary-inner') ?? document.querySelector('ytd-watch-flexy #secondary');
    if (!player || !column) return null;
    const p = player.getBoundingClientRect();
    const c = column.getBoundingClientRect();
    return p.width > 0 && c.width >= 280 && c.left >= p.right - 4 && c.top < p.bottom ? column : null;
  }

  function openPicker(button) {
    if (!watchVideoId()) return;
    picker ??= createPicker();
    if (!picker.root.isConnected) document.body.append(picker.root);
    pickerButton?.setAttribute('aria-expanded', 'false');
    pickerButton = button;
    pickerInPlayer = !!button.closest('#movie_player');
    button.setAttribute('aria-expanded', 'true');
    pickerOpen = true;
    picker.root.dataset.pos = '';
    if (!pickerInPlayer) {
      leaveTheaterMode();
      const player = document.getElementById('movie_player');
      if (player && player.getBoundingClientRect().top < 56) window.scrollTo({ top: 0, behavior: 'smooth' });
    }
    picker.root.hidden = false;
    picker.refresh();
    cancelAnimationFrame(pickerRaf);
    layoutPicker();
  }

  function closePicker({ focusButton = false } = {}) {
    if (!pickerOpen) return;
    pickerOpen = false;
    picker.root.hidden = true;
    cancelAnimationFrame(pickerRaf);
    pickerRaf = 0;
    pickerButton?.setAttribute('aria-expanded', 'false');
    restoreTheaterMode();
    if (focusButton) pickerButton?.focus();
  }

  // Runs every frame while the picker is open. Docks it beside the video when YouTube's
  // layout has a right-hand column, otherwise floats it under the Clip button, and follows
  // layout changes (theater mode, window size…). Closes it when the page moves to another video.
  function layoutPicker() {
    pickerRaf = requestAnimationFrame(layoutPicker);
    if (!pickerButton?.isConnected || watchVideoId() !== picker.root.dataset.video) return closePicker();
    const root = picker.root;
    if (pickerInPlayer) return layoutPickerInPlayer(root);

    const column = sideColumn();
    if (column) {
      if (column.firstElementChild !== root) column.prepend(root);
      root.classList.add('ytcs-docked');
      root.style.visibility = '';
      root.style.left = root.style.top = '';
      root.dataset.pos = '';
      return;
    }

    // Leaving theater mode takes YouTube a moment; don't flash the floating version meanwhile.
    root.style.visibility = performance.now() < dockWaitUntil ? 'hidden' : '';
    if (root.parentElement !== document.body) document.body.append(root);
    root.classList.remove('ytcs-docked');

    const r = pickerButton.getBoundingClientRect();
    if (!r.width) return; // button briefly hidden while YouTube re-lays out
    const margin = 16;
    const width = root.offsetWidth;
    const pageWidth = document.documentElement.clientWidth || innerWidth;
    const left = Math.max(margin, Math.min(r.left, pageWidth - width - margin));
    const pos = `${Math.round(left + scrollX)},${Math.round(r.bottom + 8 + scrollY)}`;
    if (root.dataset.pos === pos) return;
    root.dataset.pos = pos;
    const [x, y] = pos.split(',');
    root.style.left = `${x}px`;
    root.style.top = `${y}px`;
  }

  // Fullscreen shows only the player, so the picker goes inside it, just above the Clip button
  // in YouTube's bar. That bar shifts when YouTube hides its controls; the picker stays put then.
  function layoutPickerInPlayer(root) {
    const player = pickerButton.closest('#movie_player');
    if (!player) return closePicker();
    if (root.parentElement !== player) player.append(root);
    root.classList.remove('ytcs-docked');
    root.style.visibility = '';
    if (root.dataset.pos && player.classList.contains('ytp-autohide')) return;

    const r = pickerButton.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const p = player.getBoundingClientRect();
    const margin = 16;
    const left = Math.round(Math.max(margin, Math.min(r.left - p.left, p.width - root.offsetWidth - margin)));
    const top = Math.round(Math.max(margin, r.top - p.top - root.offsetHeight - 12));
    const pos = `${left},${top}`;
    if (root.dataset.pos === pos) return;
    root.dataset.pos = pos;
    root.style.left = `${left}px`;
    root.style.top = `${top}px`;
  }

  // Entering or leaving fullscreen swaps which Clip button is on screen: close the picker.
  // Times and title typed so far are kept for when it opens again.
  document.addEventListener('fullscreenchange', () => closePicker());

  // Where the Clip buttons go: first in the row of buttons that holds Like, so left of Like and of
  // anything YouTube puts before it. The rows are known by name (ROW_…). When YouTube's markup
  // changes and Like is no longer in that row, the button follows Like to the row it's in now;
  // when Like itself can't be found (renamed), the known row is still used.
  const LIKE_GROUP = 'segmented-like-dislike-button-view-model, ytd-segmented-like-dislike-button-renderer';
  const LIKE = `${LIKE_GROUP}, like-button-view-model`;
  const ROW_UNDER_VIDEO = 'ytd-watch-metadata #top-level-buttons-computed';
  const ROW_IN_PLAYER = '#movie_player yt-player-quick-action-buttons'; // shown in fullscreen

  let clipButton = null; // under the video
  let playerClipButton = null; // inside the player, in fullscreen

  /** The video's Like button (with Dislike, when they're one group): under the video or inside the player. */
  function findLike(inPlayer) {
    const likes = [...document.querySelectorAll(LIKE)]
      .map((el) => el.closest(LIKE_GROUP) ?? el)
      // Comments and side panels have Like buttons of their own.
      .filter((el) => !!el.closest('#movie_player') === inPlayer)
      .filter((el) => !el.closest('ytd-comments, #comments, #secondary, ytd-engagement-panel-section-list-renderer'));
    // The bar inside the player is hidden outside fullscreen; under the video, prefer the one on screen.
    if (inPlayer || likes.length < 2) return likes[0];
    return likes.find((el) => el.getBoundingClientRect().width > 0) ?? likes[0];
  }

  /** The row that holds `el`: its nearest ancestor with other children (wrappers around it alone are skipped). */
  function rowOf(el) {
    while (el.parentElement && el.parentElement !== document.body && el.parentElement.childElementCount === 1) {
      el = el.parentElement;
    }
    return el.parentElement;
  }

  /** The row for a Clip button: the known row while it holds Like, otherwise the row Like is in now. */
  function buttonRow(knownRow, inPlayer) {
    const known = document.querySelector(knownRow);
    const like = findLike(inPlayer);
    return !like || known?.contains(like) ? known : rowOf(like);
  }

  function putFirst(row, button) {
    // Missing, or YouTube inserted its own buttons in front of it: (re)place it first.
    if (row && row.firstElementChild !== button) row.prepend(button);
  }

  /** Adds the Clip buttons: under the video, and in the buttons YouTube shows inside the player in fullscreen. */
  function injectClipButtons() {
    if (!isWatchPage()) return;

    putFirst(buttonRow(ROW_UNDER_VIDEO, false), (clipButton ??= createClipButton()));

    // YouTube shows and hides the bar inside the player itself: only in fullscreen, and not
    // during ads, menus or seeking.
    const bar = buttonRow(ROW_IN_PLAYER, true);
    // Leave an empty bar alone: YouTube fills it in, and our button alone would make it show.
    if (bar && [...bar.children].some((child) => child !== playerClipButton)) {
      putFirst(bar, (playerClipButton ??= createPlayerClipButton()));
    }
  }

  // YouTube builds (and rebuilds) the page dynamically, so add the button whenever it's missing.
  let injectQueued = false;
  new MutationObserver(() => {
    if (injectQueued) return;
    injectQueued = true;
    requestAnimationFrame(() => {
      injectQueued = false;
      injectClipButtons();
    });
  }).observe(document, { childList: true, subtree: true });

  // ------------------------------------------------------------------ popup bridge

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg?.type) {
      case 'ytcs:getState': {
        const videoId = watchVideoId();
        sendResponse({
          videoId,
          title: videoTitle(),
          playback: playbackInfo(),
          initial: videoId ? initialRange(videoId, true) : null,
          previewing: isPreviewing(videoId),
        });
        break;
      }
      case 'ytcs:cancelPreview':
        sendResponse({ ok: cancelPreview() });
        break;
      case 'ytcs:setDraft':
        if (msg.videoId && msg.videoId === watchVideoId()) setDraft(msg.videoId, msg.start, msg.end, msg.title, msg.clips);
        sendResponse({ ok: true });
        break;
      case 'ytcs:preview':
        sendResponse({ ok: previewClip(validClips(msg.clips)) });
        break;
    }
  });
})();
