const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../src/clip-utils.js');

test('formatTime', () => {
  assert.equal(C.formatTime(0), '0:00');
  assert.equal(C.formatTime(7), '0:07');
  assert.equal(C.formatTime(83), '1:23');
  assert.equal(C.formatTime(59.9), '0:59');
  assert.equal(C.formatTime(3723), '1:02:03');
  assert.equal(C.formatTime(-5), '0:00');
});

test('parseTime accepts the usual formats', () => {
  assert.equal(C.parseTime('83'), 83);
  assert.equal(C.parseTime('83s'), 83);
  assert.equal(C.parseTime(' 1:23 '), 83);
  assert.equal(C.parseTime('1:2'), 62);
  assert.equal(C.parseTime('01:02:03'), 3723);
  assert.equal(C.parseTime('1m23s'), 83);
  assert.equal(C.parseTime('1h2m3s'), 3723);
  assert.equal(C.parseTime('1h'), 3600);
  assert.equal(C.parseTime('1:23.6'), 84);
  assert.equal(C.parseTime(90), 90);
});

test('parseTime rejects invalid input', () => {
  for (const bad of ['', '   ', 'abc', '1:75', '1:2:3:4', '-5', '1:', ':30', 'm', null, undefined]) {
    assert.equal(C.parseTime(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test('validateClip', () => {
  assert.equal(C.validateClip(10, 20, 100), null);
  assert.equal(C.validateClip(10, 20, 0), null, 'unknown duration skips the bounds checks');
  assert.equal(C.validateClip(0, 100, 99.6), null, 'end may round up to the duration');
  assert.deepEqual(C.validateClip(null, 20, 100), { key: 'errorStartInvalid' });
  assert.deepEqual(C.validateClip(10, null, 100), { key: 'errorEndInvalid' });
  assert.deepEqual(C.validateClip(20, 20, 100), { key: 'errorEndBeforeStart' });
  assert.deepEqual(C.validateClip(30, 20, 100), { key: 'errorEndBeforeStart' });
  assert.deepEqual(C.validateClip(10, 120, 100), { key: 'errorEndPastVideo', subs: ['1:40'] });
  assert.deepEqual(C.validateClip(100, 120, 100), { key: 'errorStartPastVideo', subs: ['1:40'] });
});

test('msg falls back to the key outside the extension', () => {
  assert.equal(C.msg('shareClip'), 'shareClip');
});

test('getVideoIdFromUrl', () => {
  const id = 'dQw4w9WgXcQ';
  assert.equal(C.getVideoIdFromUrl(`https://www.youtube.com/watch?v=${id}&t=10`), id);
  assert.equal(C.getVideoIdFromUrl(`https://youtu.be/${id}?si=abc`), id);
  assert.equal(C.getVideoIdFromUrl(`https://youtube.com/shorts/${id}?si=abc`), id);
  assert.equal(C.getVideoIdFromUrl(`https://m.youtube.com/watch?v=${id}`), id);
  assert.equal(C.getVideoIdFromUrl(`https://www.youtube.com/embed/${id}`), id);
  assert.equal(C.getVideoIdFromUrl(`/watch?v=${id}`), id, 'relative URLs resolve against youtube.com');
  assert.equal(C.getVideoIdFromUrl('https://www.youtube.com/playlist?list=PL123'), null);
  assert.equal(C.getVideoIdFromUrl(`https://notyoutube.com/watch?v=${id}`), null);
  assert.equal(C.getVideoIdFromUrl('https://www.youtube.com/watch?v=short'), null);
  assert.equal(C.getVideoIdFromUrl('not a url ::'), null);
});

test('buildClipUrl and parseClipFromUrl round-trip', () => {
  const url = C.buildClipUrl('dQw4w9WgXcQ', [{ start: 83, end: 120 }]);
  assert.equal(url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=83s&end=120');
  assert.deepEqual(C.parseClipFromUrl(url), { videoId: 'dQw4w9WgXcQ', clips: [{ start: 83, end: 120 }] });
});

test('web player links', () => {
  const base = 'https://player.example/';
  const url = C.buildWebClipUrl('dQw4w9WgXcQ', [{ start: 83, end: 120 }], '', base);
  assert.equal(url, 'https://player.example/watch/dQw4w9WgXcQ?start=83&end=120');
  assert.deepEqual(C.parseWebClipUrl(url), { videoId: 'dQw4w9WgXcQ', clips: [{ start: 83, end: 120 }] });
  assert.deepEqual(C.parseWebClipUrl(`${base}watch/dQw4w9WgXcQ/?t=1m&end=90`), { videoId: 'dQw4w9WgXcQ', clips: [{ start: 60, end: 90 }] });
  assert.deepEqual(C.parseWebClipUrl(`${base}?v=dQw4w9WgXcQ&t=83s&end=120`), { videoId: 'dQw4w9WgXcQ', clips: [{ start: 83, end: 120 }] }, 'query form');
  assert.equal(C.parseWebClipUrl(`${base}watch/dQw4w9WgXcQ?start=10`), null, 'no end');
  assert.equal(C.parseWebClipUrl(`${base}watch/dQw4w9WgXcQ?start=30&end=20`), null, 'end before start');
  assert.equal(C.parseWebClipUrl(`${base}watch/short?start=1&end=5`), null, 'bad video id');
  assert.equal(C.parseWebClipUrl(base), null);
  assert.equal(C.parseWebClipUrl('not a url'), null);
});

test('links for everyone go to the web player at youclip.ca', () => {
  assert.equal(C.WEB_PLAYER_URL, 'https://youclip.ca/');
  assert.deepEqual(C.LINK_TYPES, ['everyone', 'youtube']);
  assert.equal(C.DEFAULT_LINK_TYPE, 'everyone', 'new users get links that work without the extension');
  const link = C.buildClipLink('everyone', 'dQw4w9WgXcQ', [{ start: 83, end: 120 }]);
  assert.equal(link, 'https://youclip.ca/watch/dQw4w9WgXcQ?start=83&end=120');
  assert.deepEqual(C.parseWebClipUrl(link), { videoId: 'dQw4w9WgXcQ', clips: [{ start: 83, end: 120 }] });
  assert.equal(C.buildClipLink('youtube', 'dQw4w9WgXcQ', [{ start: 83, end: 120 }]), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=83s&end=120');
});

test('clip titles', () => {
  const link = C.buildClipLink('everyone', 'dQw4w9WgXcQ', [{ start: 83, end: 120 }], '  The best part!  ');
  assert.equal(link, 'https://youclip.ca/watch/dQw4w9WgXcQ?start=83&end=120&title=The+best+part%21');
  assert.deepEqual(C.parseWebClipUrl(link), { videoId: 'dQw4w9WgXcQ', clips: [{ start: 83, end: 120 }], title: 'The best part!' });

  // Any language and emoji survive the round trip.
  for (const title of ['Melhor momento 😂', 'أفضل جزء', '最高の瞬間', 'a & b = c?#d']) {
    assert.equal(C.parseWebClipUrl(C.buildClipLink('everyone', 'dQw4w9WgXcQ', [{ start: 1, end: 5 }], title)).title, title);
  }

  // No title: nothing added, and parsed clips have no title key.
  for (const empty of ['', '   ', null, undefined]) {
    assert.equal(C.buildClipLink('everyone', 'dQw4w9WgXcQ', [{ start: 1, end: 5 }], empty), 'https://youclip.ca/watch/dQw4w9WgXcQ?start=1&end=5');
  }
  assert.deepEqual(C.parseWebClipUrl('https://youclip.ca/watch/dQw4w9WgXcQ?start=1&end=5&title=%20%20'), { videoId: 'dQw4w9WgXcQ', clips: [{ start: 1, end: 5 }] });

  // YouTube links don't carry the title.
  assert.equal(C.buildClipLink('youtube', 'dQw4w9WgXcQ', [{ start: 1, end: 5 }], 'Hi'), C.buildClipUrl('dQw4w9WgXcQ', [{ start: 1, end: 5 }]));

  // A title on an invalid clip doesn't make it valid.
  assert.equal(C.parseWebClipUrl('https://youclip.ca/watch/dQw4w9WgXcQ?start=9&end=5&title=x'), null);
  // The query form (?v=…) keeps its title too.
  assert.equal(C.parseWebClipUrl('https://youclip.ca/?v=dQw4w9WgXcQ&t=1s&end=5&title=Hey').title, 'Hey');
});

test('cleanClipTitle keeps titles to one tidy line', () => {
  assert.equal(C.cleanClipTitle('  two\nlines\tand  spaces '), 'two lines and spaces');
  assert.equal(C.cleanClipTitle('evil‮override⁦isolate\u0000null'), 'evil override isolate null');
  assert.equal(C.cleanClipTitle('emoji 👨‍👩‍👧 kept'), 'emoji 👨‍👩‍👧 kept', 'joiners inside emoji stay');
  assert.equal(C.cleanClipTitle('x'.repeat(250)).length, C.MAX_TITLE_LENGTH);
  assert.equal(Array.from(C.cleanClipTitle('😀'.repeat(150))).length, C.MAX_TITLE_LENGTH, 'counts characters, not UTF-16 units');
  assert.equal(C.cleanClipTitle(null), '');
  // A long title in a link is cut to the limit when read.
  const long = C.parseWebClipUrl(`https://youclip.ca/watch/dQw4w9WgXcQ?start=1&end=5&title=${'y'.repeat(300)}`);
  assert.equal(long.title.length, C.MAX_TITLE_LENGTH);
});

test('pickLocale', () => {
  const available = ['ar', 'de', 'en', 'es', 'pt_BR', 'pt_PT', 'zh_CN', 'zh_TW'];
  assert.equal(C.pickLocale(['pt-BR', 'en'], available), 'pt_BR');
  assert.equal(C.pickLocale(['pt-PT'], available), 'pt_PT');
  assert.equal(C.pickLocale(['pt'], available), 'pt_BR', 'bare language picks a regional variant');
  assert.equal(C.pickLocale(['es-MX'], available), 'es', 'region falls back to the language');
  assert.equal(C.pickLocale(['de-AT', 'en'], available), 'de');
  assert.equal(C.pickLocale(['zh-HK'], available), 'zh_TW');
  assert.equal(C.pickLocale(['zh-Hant-SG'], available), 'zh_TW');
  assert.equal(C.pickLocale(['zh'], available), 'zh_CN');
  assert.equal(C.pickLocale(['sv-SE', 'de'], available), 'de', 'skips untranslated languages');
  assert.equal(C.pickLocale(['sv'], available), 'en');
  assert.equal(C.pickLocale([], available), 'en');
  assert.equal(C.isRtlLang('ar'), true);
  assert.equal(C.isRtlLang('pt-BR'), false);
});

test('parseClipFromUrl', () => {
  const id = 'dQw4w9WgXcQ';
  assert.deepEqual(C.parseClipFromUrl(`https://www.youtube.com/watch?v=${id}&t=1m23s&end=2:00`), { videoId: id, clips: [{ start: 83, end: 120 }] });
  assert.deepEqual(C.parseClipFromUrl(`https://www.youtube.com/watch?v=${id}&end=30`), { videoId: id, clips: [{ start: 0, end: 30 }] });
  assert.deepEqual(C.parseClipFromUrl(`https://youtu.be/${id}?t=10&end=20`), { videoId: id, clips: [{ start: 10, end: 20 }] });
  assert.equal(C.parseClipFromUrl(`https://www.youtube.com/watch?v=${id}&t=10`), null, 'no end -> not a clip');
  assert.equal(C.parseClipFromUrl(`https://www.youtube.com/watch?v=${id}&t=30&end=20`), null, 'end before start');
  assert.equal(C.parseClipFromUrl(`https://www.youtube.com/watch?v=${id}&end=soon`), null, 'bad end');
  assert.equal(C.parseClipFromUrl('https://www.youtube.com/feed/subscriptions?end=20'), null, 'no video');
});

test('several clips in one link', () => {
  const id = 'dQw4w9WgXcQ';
  const clips = [{ start: 10, end: 20 }, { start: 65, end: 80 }, { start: 30, end: 35 }];
  const yt = C.buildClipLink('youtube', id, clips);
  assert.equal(yt, `https://www.youtube.com/watch?v=${id}&t=10s&end=20&more=65-80&more=30-35`, 'first clip as before, then the others in order');
  assert.deepEqual(C.parseClipFromUrl(yt), { videoId: id, clips });

  const web = C.buildClipLink('everyone', id, clips, 'Best bits');
  assert.equal(web, `https://youclip.ca/watch/${id}?start=10&end=20&more=65-80&more=30-35&title=Best+bits`);
  assert.deepEqual(C.parseWebClipUrl(web), { videoId: id, clips, title: 'Best bits' });
  assert.deepEqual(C.parseWebClipUrl(`https://youclip.ca/?v=${id}&t=10s&end=20&more=65-80`).clips, clips.slice(0, 2), 'query form');

  // At most MAX_CLIPS clips, when writing and when reading.
  assert.equal(C.MAX_CLIPS, 5);
  const seven = Array.from({ length: 7 }, (_, i) => ({ start: i * 10, end: i * 10 + 5 }));
  assert.equal(C.parseClipFromUrl(C.buildClipUrl(id, seven)).clips.length, 5);
  assert.equal(C.parseWebClipUrl(`https://youclip.ca/watch/${id}?start=0&end=5${'&more=10-15'.repeat(9)}`).clips.length, 5);

  // Unreadable extra clips are skipped; times can be written like YouTube's.
  const messy = C.parseClipFromUrl(`https://www.youtube.com/watch?v=${id}&t=1s&end=2&more=9-5&more=abc&more=1:00-1:30&more=7&more=-3`);
  assert.deepEqual(messy.clips, [{ start: 1, end: 2 }, { start: 60, end: 90 }]);
  // A broken first clip still means no clip, whatever follows.
  assert.equal(C.parseClipFromUrl(`https://www.youtube.com/watch?v=${id}&t=9s&end=5&more=10-20`), null);
});

test('totalLength', () => {
  assert.equal(C.totalLength([{ start: 10, end: 20 }, { start: 65, end: 80 }]), 25);
  assert.equal(C.totalLength([]), 0);
});

test('pickerClips: the clips added with "Next clip" plus the times being edited', () => {
  const added = [{ start: 10, end: 20 }];
  assert.deepEqual(C.pickerClips([], '0:05', '0:15', 100), { clips: [{ start: 5, end: 15 }], error: null, blank: false });
  assert.deepEqual(C.pickerClips(added, '1:00', '1:30', 100).clips, [{ start: 10, end: 20 }, { start: 60, end: 90 }], 'edited clip goes last');
  // Empty times after "Next clip": the link is just the clips added so far.
  assert.deepEqual(C.pickerClips(added, '', ' ', 100), { clips: added, error: null, blank: true });
  // Empty times with nothing added yet, or half-filled times, are an error and give no link.
  assert.deepEqual(C.pickerClips([], '', '', 100), { clips: [], error: { key: 'errorStartInvalid' }, blank: true });
  assert.deepEqual(C.pickerClips(added, '1:00', '', 100), { clips: [], error: { key: 'errorEndInvalid' }, blank: false });
  assert.deepEqual(C.pickerClips(added, '1:00', '2:00', 90).error, { key: 'errorEndPastVideo', subs: ['1:30'] });
  // The list passed in is not changed.
  C.pickerClips(added, '1:00', '1:30', 100);
  assert.equal(added.length, 1);
});
