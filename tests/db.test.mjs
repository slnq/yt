// IndexedDB 統合テスト（仕様 2.3 / 2.5 / 2.7 / 9.2）
// 実行には fake-indexeddb が必要: npm i -D fake-indexeddb
// 未インストール環境ではスキップする。
import { test } from 'node:test';
import assert from 'node:assert/strict';

let db = null;
try {
  await import('fake-indexeddb/auto');
  db = await import('../site/js/db.js');
} catch { /* skip */ }

const reg = (id) => ({
  id, videoId: 'dQw4w9WgXcQ',
  url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  title: 'テスト動画', createdAt: 1000,
});

test('受信→重複排除→削除後も復活しない', { skip: !db && 'fake-indexeddb 未インストール' }, async () => {
  assert.equal(await db.receiveRegistration(reg('reg-0001')), 'stored');
  assert.equal(await db.receiveRegistration(reg('reg-0001')), 'duplicate');
  assert.equal((await db.listDrafts()).length, 1);

  // 同時受信（複数タブ相当）でも下書きは1件だけ
  const results = await Promise.all([
    db.receiveRegistration(reg('reg-0002')),
    db.receiveRegistration(reg('reg-0002')),
    db.receiveRegistration(reg('reg-0002')),
  ]);
  assert.deepEqual([...results].sort(), ['duplicate', 'duplicate', 'stored']);
  assert.equal((await db.listDrafts()).length, 2);

  // 下書き削除後の再送でも復活しない（receipt保持）
  await db.deleteDraft('reg-0001');
  assert.equal(await db.receiveRegistration(reg('reg-0001')), 'duplicate');
  assert.equal((await db.listDrafts()).length, 1);
});

test('下書き→クリップ変換 / 置き換えインポートでreceipt保持', { skip: !db && 'fake-indexeddb 未インストール' }, async () => {
  const clip = {
    id: 'clip-1', videoId: 'dQw4w9WgXcQ', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    title: 'テスト動画', startTime: 5, endTime: 12, createdAt: 1, updatedAt: 1, sortOrder: 0,
  };
  await db.convertDraftToClip('reg-0002', clip);
  assert.equal((await db.listDrafts()).length, 0);
  assert.equal((await db.listClips()).length, 1);

  // 置き換えインポート: clipsは入れ替わるが receipt は消えない
  await db.importClips([{ ...clip, id: 'clip-2', title: '置換後' }], { volume: 50 }, 'replace');
  const clips = await db.listClips();
  assert.equal(clips.length, 1);
  assert.equal(clips[0].id, 'clip-2');
  assert.equal(await db.receiveRegistration(reg('reg-0002')), 'duplicate');
  assert.equal((await db.listDrafts()).length, 0);

  // 統合インポートは末尾に追加
  await db.importClips([{ ...clip, id: 'clip-3' }], null, 'merge');
  assert.deepEqual((await db.listClips()).map(c => c.id), ['clip-2', 'clip-3']);

  // 設定の保存・取得
  await db.saveSettings({ fadeIn: 3, volume: 40 });
  const s = await db.getSettings({ fadeIn: 1, fadeOut: 2, volume: 100 });
  assert.equal(s.fadeIn, 3);
  assert.equal(s.fadeOut, 2);
  assert.equal(s.volume, 40);
});

test('範囲付き登録は直接クリップになり、削除後の再送でも復活しない', { skip: !db && 'fake-indexeddb 未インストール' }, async () => {
  const ranged = { ...reg('reg-1001'), startTime: 5, endTime: 12 };
  assert.equal(await db.receiveRegistration(ranged), 'stored');
  const clips = await db.listClips();
  assert.ok(clips.some(c => c.id === 'reg-1001' && c.startTime === 5 && c.endTime === 12));
  assert.equal((await db.listDrafts()).length, 0);
  assert.equal(await db.receiveRegistration(ranged), 'duplicate');
  await db.deleteClip('reg-1001');
  assert.equal(await db.receiveRegistration(ranged), 'duplicate');
  assert.ok(!(await db.listClips()).some(c => c.id === 'reg-1001'));
});
