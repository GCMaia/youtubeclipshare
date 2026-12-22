/*
 * YouClip web player (youclip.ca): plays just the shared part of a YouTube video, for anyone
 * and on any device, without the extension.
 * Link format: /watch/<video id>?start=<s>&end=<s>[&more=<s>-<s>…][&title=<clip title>]
 * (on youclip.ca, worker/index.mjs answers every /watch/… address with this page).
 * A link can hold several clips of the video (`more`): each stops at its end, with a
 * "Next clip" button for the next one.
 *
 * Under the video: a progress bar with grey dots at each clip's start and end, the range of
 * the clip playing (and which one it is, with several) and how long they all last, the clip
 * title (when the link has one), the video's own name, and a link to the clip on YouTube.
 *
 * It uses YouTube's official IFrame Player API with the privacy-enhanced
 * youtube-nocookie.com player. The clip lives entirely in the link, so nothing is stored.
 */
(() => {
  'use strict';

  const C = window.YTClip;
  const STRINGS = window.YOUCLIP_STRINGS;
  const $ = (id) => document.getElementById(id);

  const locale = C.pickLocale(
    navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language],
    Object.keys(STRINGS)
  );
  function t(key, subs = []) {
    const text = STRINGS[locale]?.[key] ?? STRINGS.en[key] ?? key;
    return text.replace(/\$(\d)/g, (_, i) => subs[i - 1] ?? '');
  }
  document.documentElement.lang = t('lang');
  document.documentElement.dir = C.isRtlLang(t('lang')) ? 'rtl' : 'ltr';
  // The footer's links to the extension in the Chrome Web Store and to "Buy me a pizza"
  // (there even when the clip link is broken).
  $('get-extension').textContent = t('siteGetExtension');
  $('buy-pizza').textContent = t('siteBuyPizza');

  function el(tag, className, ...children) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.append(...children.filter((child) => child != null && child !== ''));
    return node;
  }

  const clip = C.parseWebClipUrl(location.href);
  if (!clip) {
    $('stage').hidden = true;
    $('message').textContent = t('siteInvalidLink');
    $('message').hidden = false;
    return;
  }

  const { clips } = clip;
  let index = 0; // the clip playing now
  // Whether that clip has started playing. YouTube can report "ended" again just after the next
  // clip is loaded; only an end after the clip has played counts.
  let started = false;
  const lastEnd = Math.max(...clips.map((c) => c.end));
  const rangeOf = (c) => `${C.formatTime(c.start)} – ${C.formatTime(c.end)}`;
  const youtubeUrl = C.buildClipUrl(clip.videoId, clips);

  function showLabel() {
    $('clip-label').textContent =
      clips.length > 1
        ? t('badgeLabelMulti', [String(index + 1), String(clips.length), rangeOf(clips[index])])
        : t('badgeLabel', [rangeOf(clips[0])]);
  }
  showLabel();
  $('clip-length').textContent = t('clipLength', [C.formatTime(C.totalLength(clips))]);
  $('yt-link').href = youtubeUrl;
  $('yt-link').textContent = t('watchOnYouTube');

  // The sharer's own title for the clip, if they gave one. It's text from the link, so it's
  // only ever set as textContent (never as HTML).
  if (clip.title) {
    $('clip-title').textContent = clip.title;
    $('clip-title').hidden = false;
    $('details').classList.add('has-clip-title');
    document.title = `${clip.title} · YouClip`;
  }

  let player = null;
  let clipMode = true; // false after "Keep watching": the video plays on past the clip

  function showOverlay(title, detail, actions) {
    const card = $('overlay-card');
    card.setAttribute('aria-label', title);
    const parts = [el('div', 'card-title', title), detail ? el('div', 'card-detail', detail) : null, el('div', 'card-actions', ...actions)];
    card.replaceChildren(...parts.filter(Boolean)); // (replaceChildren would print a null as "null")
    card.querySelector('.card-detail')?.setAttribute('dir', 'ltr');
    $('overlay').hidden = false;
  }

  function hideOverlay() {
    $('overlay').hidden = true;
  }

  function button(label, primary, onClick) {
    const b = el('button', primary ? 'btn primary' : 'btn', label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }

  /** Plays clip `i` (from `from`, by default its start) up to its end. */
  function playClip(i, from = clips[i].start) {
    index = i;
    started = false;
    clipMode = true;
    showLabel();
    hideOverlay();
    player.loadVideoById({ videoId: clip.videoId, startSeconds: from, endSeconds: clips[i].end });
  }

  const replay = () => playClip(index); // the clip that just ended, again
  const next = () => playClip(index + 1);
  const previous = () => playClip(index - 1);

  function keepWatching() {
    clipMode = false;
    hideOverlay();
    player.loadVideoById({ videoId: clip.videoId, startSeconds: clips[index].end });
  }

  /**
   * The end card: Replay clip, then Previous clip (after any clip but the first), then Next clip
   * before the last clip, or Keep watching after it. The main choice is highlighted: Next clip,
   * or Replay clip at the end.
   */
  function showClipEnded() {
    // One clip: its range. Several: which one ended ("Clip 1 of 3: 0:43 – 0:50").
    const detail = clips.length > 1 ? t('badgeLabelMulti', [String(index + 1), String(clips.length), rangeOf(clips[index])]) : rangeOf(clips[0]);
    const hasNext = index < clips.length - 1;
    const buttons = [
      button(t('replayClip'), !hasNext, replay),
      index > 0 ? button(t('previousClip'), false, previous) : null,
      hasNext ? button(t('nextClip'), true, next) : button(t('keepWatching'), false, keepWatching),
    ];
    showOverlay(t('clipEnded'), detail, buttons.filter(Boolean));
  }

  /** The video's own name, from YouTube's player, under the clip title. */
  function showTitle() {
    const title = player?.getVideoData?.()?.title;
    if (!title) return;
    $('title').textContent = title;
    if (!clip.title) document.title = `${title} · YouClip`;
  }

  // ------------------------------------------- progress bar with the clips' grey dots
  const bar = {
    root: $('timeline'),
    track: $('timeline-track'),
    played: $('timeline-played'),
    head: $('timeline-head'),
  };
  // Each clip's stretch of the bar (under the played part) and its two dots (above it).
  const marks = clips.map(() => {
    const mark = { span: el('div', 'timeline-clip'), start: el('span', 'timeline-marker'), end: el('span', 'timeline-marker') };
    bar.track.insertBefore(mark.span, bar.played);
    bar.track.insertBefore(mark.start, bar.head);
    bar.track.insertBefore(mark.end, bar.head);
    return mark;
  });
  let playerFailed = false;

  /** The video's length in seconds, or 0 while it's unknown (or while something shorter, like an ad, plays). */
  function videoLength() {
    const length = playerFailed ? 0 : Number(player?.getDuration?.()) || 0;
    return length >= lastEnd - 1 ? length : 0;
  }

  function drawTimeline() {
    const length = videoLength();
    bar.root.hidden = !length;
    if (length) {
      const at = (seconds) => `${Math.min(100, Math.max(0, (seconds / length) * 100))}%`;
      const now = Number(player.getCurrentTime?.()) || 0;
      clips.forEach((c, i) => {
        marks[i].start.style.left = marks[i].span.style.left = at(c.start);
        marks[i].end.style.left = at(c.end);
        marks[i].span.style.width = at(c.end - c.start);
      });
      bar.played.style.width = bar.head.style.left = at(now);
    }
    requestAnimationFrame(drawTimeline);
  }

  /**
   * Jumps to a moment. Inside one of the clips, that clip plays from there to its end. Before
   * the clip playing now it's still that clip; past it (and outside the clips), the video just
   * plays on.
   */
  function jumpTo(seconds) {
    hideOverlay();
    const ended = player.getPlayerState() === window.YT.PlayerState.ENDED;
    const inside = clips.findIndex((c) => seconds >= c.start && seconds < c.end);
    if (clipMode && inside !== -1 && (inside !== index || ended)) {
      playClip(inside, seconds);
    } else if (clipMode && inside === -1 && seconds >= clips[index].end) {
      clipMode = false;
      player.loadVideoById({ videoId: clip.videoId, startSeconds: seconds });
    } else if (clipMode && ended) {
      playClip(index, seconds);
    } else {
      player.seekTo(seconds, true);
      player.playVideo();
    }
  }

  bar.root.addEventListener('click', (e) => {
    const length = videoLength();
    if (!length) return;
    const rect = bar.track.getBoundingClientRect();
    jumpTo(Math.max(0, Math.min(length - 0.5, ((e.clientX - rect.left) / rect.width) * length)));
  });

  window.onYouTubeIframeAPIReady = () => {
    player = new window.YT.Player('player', {
      host: 'https://www.youtube-nocookie.com',
      videoId: clip.videoId,
      width: '100%',
      height: '100%',
      playerVars: {
        start: clips[0].start,
        end: clips[0].end,
        autoplay: 1,
        playsinline: 1,
        rel: 0,
        origin: location.origin,
      },
      events: {
        onReady() {
          showTitle();
          requestAnimationFrame(drawTimeline);
        },
        onStateChange(e) {
          const { PLAYING, ENDED } = window.YT.PlayerState;
          if (e.data === PLAYING) {
            started = true;
            hideOverlay();
            showTitle();
          } else if (e.data === ENDED && clipMode && started) {
            // The end of a clip: the end card, with "Next clip" until the last one.
            showClipEnded();
          }
        },
        // e.g. the owner doesn't allow playing the video outside youtube.com
        onError() {
          playerFailed = true;
          const link = el('a', 'btn primary', t('watchOnYouTube'));
          link.href = youtubeUrl;
          link.target = '_blank';
          link.rel = 'noopener';
          showOverlay(t('siteCantEmbed'), '', [link]);
        },
      },
    });
  };

  const api = document.createElement('script');
  api.src = 'https://www.youtube.com/iframe_api';
  document.head.append(api);
})();
