import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractVideoId, parseTimeInput, formatTime, validateClipRange,
  effectiveFades, fadeVolume, shuffleBag, PlayQueue,
  validateRegistration, validateExportData, planImport,
} from '../site/js/core.js';

const clip = (id, extra = {}) => ({
  id, videoId: 'dQw4w9WgXcQ', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  title: id, startTime: 0, endTime: 10, createdAt: 0, updatedAt: 0, ...extra,
});

test('extractVideoId: watch / shorts / live / youtu.be / 生ID / 不正', () => {
  assert.equal(extractVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42'), 'dQw4w9WgXcQ');
  assert.equal(extractVideoId('https://www.youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(extractVideoId('https://www.youtube.com/live/dQw4w9WgXcQ?si=x'), 'dQw4w9WgXcQ');
  assert.equal(extractVideoId('https://youtu.be/dQw4w9WgXcQ?t=1'), 'dQw4w9WgXcQ');
  assert.equal(extractVideoId('https://music.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(extractVideoId('dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(extractVideoId('https://example.com/watch?v=dQw4w9WgXcQ'), null);
  assert.equal(extractVideoId('https://www.youtube.com/watch?v=short'), null);
  assert.equal(extractVideoId(''), null);
  assert.equal(extractVideoId(null), null);
});

test('parseTimeInput: HH:MM:SS / MM:SS / 秒数 / 小数 / 不正', () => {
  assert.equal(parseTimeInput('1:02:03'), 3723);
  assert.equal(parseTimeInput('02:03'), 123);
  assert.equal(parseTimeInput('2:03.5'), 123.5);
  assert.equal(parseTimeInput('90'), 90);
  assert.equal(parseTimeInput('90.25'), 90.25);
  assert.equal(parseTimeInput(' 1:00 '), 60);
  assert.equal(parseTimeInput('1:99'), null);
  assert.equal(parseTimeInput('-5'), null);
  assert.equal(parseTimeInput('abc'), null);
  assert.equal(parseTimeInput(''), null);
});

test('formatTime / validateClipRange', () => {
  assert.equal(formatTime(0), '0:00');
  assert.equal(formatTime(65), '1:05');
  assert.equal(formatTime(3723), '1:02:03');
  assert.equal(validateClipRange(0, 10), null);
  assert.ok(validateClipRange(-1, 10));
  assert.ok(validateClipRange(10, 10));
  assert.ok(validateClipRange(10, 5));
  assert.ok(validateClipRange(NaN, 5));
});

test('フェード: 通常 / 短いクリップの比率短縮 / 位置基準', () => {
  assert.deepEqual(effectiveFades(10, 1, 2), { fadeIn: 1, fadeOut: 2 });
  // 長さ2秒に 1+2=3秒 → 比率 1:2 を保って 2/3, 4/3
  const eff = effectiveFades(2, 1, 2);
  assert.ok(Math.abs(eff.fadeIn - 2 / 3) < 1e-9);
  assert.ok(Math.abs(eff.fadeOut - 4 / 3) < 1e-9);
  const base = { startTime: 10, endTime: 20, fadeIn: 2, fadeOut: 2, volume: 80 };
  assert.equal(fadeVolume({ ...base, t: 10 }), 0);
  assert.equal(fadeVolume({ ...base, t: 11 }), 40);
  assert.equal(fadeVolume({ ...base, t: 15 }), 80);
  assert.equal(fadeVolume({ ...base, t: 19 }), 40);
  assert.equal(fadeVolume({ ...base, t: 20 }), 0);
  // フェード0なら常に設定音量
  assert.equal(fadeVolume({ startTime: 0, endTime: 5, fadeIn: 0, fadeOut: 0, volume: 50, t: 0 }), 50);
  // 短いクリップでも破綻しない（中央で最大、両端0）
  const short = { startTime: 0, endTime: 2, fadeIn: 10, fadeOut: 10, volume: 100 };
  assert.equal(fadeVolume({ ...short, t: 0 }), 0);
  assert.equal(fadeVolume({ ...short, t: 1 }), 100);
  assert.equal(fadeVolume({ ...short, t: 2 }), 0);
});

test('shuffleBag: 全件1回ずつ / 先頭回避', () => {
  const items = ['a', 'b', 'c', 'd', 'e'].map(id => clip(id));
  for (let i = 0; i < 50; i++) {
    const bag = shuffleBag(items, 'a');
    assert.deepEqual([...bag.map(c => c.id)].sort(), ['a', 'b', 'c', 'd', 'e']);
    assert.notEqual(bag[0].id, 'a');
  }
});

test('キュー順番再生: 末尾で停止 / ALLで先頭へ / 先頭で前へは再読み込み', () => {
  const q = new PlayQueue([clip('a'), clip('b')], { repeat: 'off' });
  assert.equal(q.current().id, 'a');
  assert.equal(q.prevManual().type, 'replay');
  assert.equal(q.onEnded().clip.id, 'b');
  assert.equal(q.onEnded().type, 'stop');

  const q2 = new PlayQueue([clip('a'), clip('b')], { repeat: 'all' });
  q2.onEnded();
  assert.equal(q2.onEnded().clip.id, 'a'); // 新サイクル先頭

  const q3 = new PlayQueue([clip('a'), clip('b')], { repeat: 'off' });
  q3.nextManual();
  assert.equal(q3.nextManual().type, 'stop'); // 末尾で次へ → 停止

  const q4 = new PlayQueue([clip('a'), clip('b'), clip('c')], {});
  q4.nextManual(); q4.nextManual();
  assert.equal(q4.prevManual().clip.id, 'b');
});

test('ONEリピート: 自動では繰り返し、手動次へでは進む、エラーでは無視', () => {
  const q = new PlayQueue([clip('a'), clip('b')], { repeat: 'one' });
  assert.equal(q.onEnded().type, 'replay');
  assert.equal(q.nextManual().clip.id, 'b');
  const q2 = new PlayQueue([clip('a'), clip('b')], { repeat: 'one' });
  assert.equal(q2.onError().clip.id, 'b');
});

test('エラー: 全件再生不能で停止（無限ループ防止）', () => {
  const q = new PlayQueue([clip('a'), clip('b')], { repeat: 'all' });
  assert.equal(q.onError().clip.id, 'b');
  const r = q.onError();
  assert.equal(r.type, 'stop');
  assert.equal(r.reason, 'all-error');
  const q1 = new PlayQueue([clip('a')], { repeat: 'one' });
  assert.equal(q1.onError().type, 'stop');
});

test('シャッフル: 履歴で前へ/次へ、サイクル内は全件1回', () => {
  let seed = 42;
  const rng = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const q = new PlayQueue([clip('a'), clip('b'), clip('c')], { shuffle: true, repeat: 'all', rng });
  const seen = [q.current().id];
  seen.push(q.onEnded().clip.id);
  seen.push(q.onEnded().clip.id);
  assert.deepEqual([...seen].sort(), ['a', 'b', 'c']);
  // 前へは履歴を辿り、次へは履歴の先を再生する
  assert.equal(q.prevManual().clip.id, seen[1]);
  assert.equal(q.prevManual().clip.id, seen[0]);
  assert.equal(q.prevManual().type, 'replay'); // 履歴先頭
  assert.equal(q.nextManual().clip.id, seen[1]);
  assert.equal(q.nextManual().clip.id, seen[2]);
  // 次サイクル先頭は前サイクル末尾と異なる
  const first = q.onEnded().clip.id;
  assert.notEqual(first, seen[2]);
});

test('再生中の追加・並び替えは次サイクルから、削除は即時除外', () => {
  const q = new PlayQueue([clip('a'), clip('b')], { repeat: 'all' });
  q.updateSource([clip('b'), clip('a'), clip('c')]); // 並び替え+追加
  assert.equal(q.onEnded().clip.id, 'b'); // 現サイクルは旧順序のまま
  assert.equal(q.onEnded().clip.id, 'b'); // 新サイクルは新順序（bが先頭）
  assert.equal(q.onEnded().clip.id, 'a');
  assert.equal(q.onEnded().clip.id, 'c');

  const q2 = new PlayQueue([clip('a'), clip('b'), clip('c')], { repeat: 'all' });
  q2.remove('b');
  assert.equal(q2.onEnded().clip.id, 'c'); // bは再生されない
});

test('validateRegistration: 正常系と不正系', () => {
  const ok = validateRegistration({
    id: '12345678-abcd', videoId: 'dQw4w9WgXcQ',
    url: 'https://youtu.be/dQw4w9WgXcQ?t=3', title: ' 曲名 ', createdAt: 123,
  });
  assert.equal(ok.title, '曲名');
  assert.equal(ok.url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  // タイトル無し → videoId 代替
  assert.equal(validateRegistration({ id: '12345678', videoId: 'dQw4w9WgXcQ', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }).title, 'dQw4w9WgXcQ');
  // videoId と URL の不一致は拒否
  assert.equal(validateRegistration({ id: '12345678', videoId: 'aaaaaaaaaaa', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }), null);
  assert.equal(validateRegistration({ id: 'x', videoId: 'dQw4w9WgXcQ', url: 'https://youtu.be/dQw4w9WgXcQ' }), null);
  assert.equal(validateRegistration(null), null);
  assert.equal(validateRegistration({ id: '12345678', videoId: 'bad', url: 'x' }), null);
});

test('validateExportData / planImport: バージョン・ID再生成・重複候補', () => {
  assert.ok(validateExportData({ schemaVersion: 99, clips: [] }).error);
  assert.ok(validateExportData({ schemaVersion: 1, clips: [{ videoId: 'bad', startTime: 0, endTime: 1 }] }).error);
  const ok = validateExportData({
    schemaVersion: 1,
    clips: [{ id: 'a', videoId: 'dQw4w9WgXcQ', title: 't', startTime: 0, endTime: 10 }],
    settings: { fadeIn: 99, repeat: 'bogus' },
  });
  assert.equal(ok.settings.fadeIn, 30); // クランプ
  assert.equal(ok.settings.repeat, 'off');

  let n = 0;
  const plan = planImport(
    [clip('a')],
    [clip('a'), clip('b', { startTime: 20, endTime: 30 })],
    () => `new-${++n}`,
  );
  assert.equal(plan.toAdd[0].id, 'new-1');      // ID重複 → 再生成
  assert.equal(plan.toAdd[0].isDuplicate, true); // 同一範囲 → 重複候補
  assert.equal(plan.duplicates.length, 1);
  assert.equal(plan.toAdd[1].id, 'b');
  assert.equal(plan.toAdd[1].isDuplicate, false);
});

test('再生中クリップの削除: 次へ進み、削除済みは二度と再生されない', () => {
  const q = new PlayQueue([clip('a'), clip('b'), clip('c')], { repeat: 'all' });
  assert.equal(q.removeCurrentAndAdvance().clip.id, 'b');
  assert.equal(q.onEnded().clip.id, 'c');
  assert.equal(q.onEnded().clip.id, 'b'); // aは戻ってこない
  const q2 = new PlayQueue([clip('a')], { repeat: 'all' });
  assert.equal(q2.removeCurrentAndAdvance().type, 'stop');
  const q3 = new PlayQueue([clip('a'), clip('b')], { repeat: 'off' });
  q3.nextManual();
  assert.equal(q3.removeCurrentAndAdvance().type, 'stop'); // 末尾削除+OFF
});

import { crossfadePlan } from '../site/js/core.js';

test('クロスフェード: イン・アウト2秒なら終了2秒前から重ねる', () => {
  const a = clip('a', { startTime: 0, endTime: 60 });
  const b = clip('b', { startTime: 10, endTime: 70 });
  assert.deepEqual(crossfadePlan({ clipA: a, clipB: b, fadeIn: 2, fadeOut: 2 }),
    { overlap: 2, fadeInEff: 2, fadeOutEff: 2 });
  // 片方だけ長い場合は長い方に合わせて重ねる
  assert.equal(crossfadePlan({ clipA: a, clipB: b, fadeIn: 5, fadeOut: 2 }).overlap, 5);
  assert.equal(crossfadePlan({ clipA: a, clipB: b, fadeIn: 0, fadeOut: 0 }).overlap, 0);
  // 短いクリップでは長さで頭打ち
  const short = clip('s', { startTime: 0, endTime: 3 });
  assert.equal(crossfadePlan({ clipA: short, clipB: b, fadeIn: 10, fadeOut: 10 }).overlap, 1.5);
});

test('hasNextAuto / peekNextClip', () => {
  const q = new PlayQueue([clip('a'), clip('b')], { repeat: 'off' });
  assert.equal(q.hasNextAuto(), true);
  assert.equal(q.peekNextClip().id, 'b');
  assert.equal(q.current().id, 'a'); // 先読みで状態は変わらない
  q.onEnded();
  assert.equal(q.hasNextAuto(), false);
  assert.equal(q.peekNextClip(), null);
  const qAll = new PlayQueue([clip('a'), clip('b')], { repeat: 'all' });
  qAll.onEnded();
  assert.equal(qAll.hasNextAuto(), true);
  assert.equal(qAll.peekNextClip().id, 'a');
  const qOne = new PlayQueue([clip('a')], { repeat: 'one' });
  assert.equal(qOne.peekNextClip().id, 'a');
});

test('範囲付き登録の検証', () => {
  const base = { id: '12345678', videoId: 'dQw4w9WgXcQ', url: 'https://youtu.be/dQw4w9WgXcQ' };
  const ok = validateRegistration({ ...base, startTime: 5, endTime: 12.5 });
  assert.equal(ok.startTime, 5);
  assert.equal(ok.endTime, 12.5);
  assert.equal(validateRegistration({ ...base, startTime: 5 }), null); // 片方だけは拒否
  assert.equal(validateRegistration({ ...base, startTime: 12, endTime: 5 }), null);
  assert.equal(validateRegistration(base).startTime, undefined); // 範囲なしは下書き
});
