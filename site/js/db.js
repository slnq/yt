// IndexedDB ラッパー（仕様 2.1〜2.5, 9.2, 10）
// ストア: drafts / clips / receipts（受信済み登録ID）/ meta（設定）
// receipts は下書き・クリップの削除や置き換えインポートでも消さない。

const DB_NAME = 'yt-clip-player';
const DB_VERSION = 1;

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('drafts')) db.createObjectStore('drafts', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('clips')) db.createObjectStore('clips', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('receipts')) db.createObjectStore('receipts', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });
}

function reqDone(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function readAll(store) {
  const db = await openDB();
  return reqDone(db.transaction(store, 'readonly').objectStore(store).getAll());
}

export async function listDrafts() {
  const drafts = await readAll('drafts');
  return drafts.sort((a, b) => a.createdAt - b.createdAt);
}

export async function listClips() {
  const clips = await readAll('clips');
  return clips.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.createdAt - b.createdAt);
}

export async function deleteDraft(id) {
  const db = await openDB();
  const tx = db.transaction('drafts', 'readwrite');
  tx.objectStore('drafts').delete(id); // receipts は残す（再送で復活させない）
  await txDone(tx);
}

export async function deleteClip(id) {
  const db = await openDB();
  const tx = db.transaction('clips', 'readwrite');
  tx.objectStore('clips').delete(id);
  await txDone(tx);
}

export async function putClip(clip) {
  const db = await openDB();
  const tx = db.transaction('clips', 'readwrite');
  tx.objectStore('clips').put(clip);
  await txDone(tx);
}

/** 並び順を一括保存（sortOrder を振り直す）。 */
export async function reorderClips(orderedIds) {
  const db = await openDB();
  const tx = db.transaction('clips', 'readwrite');
  const store = tx.objectStore('clips');
  orderedIds.forEach((id, i) => {
    const get = store.get(id);
    get.onsuccess = () => {
      if (get.result) store.put({ ...get.result, sortOrder: i });
    };
  });
  await txDone(tx);
}

/**
 * 拡張機能からの登録受信（仕様 2.3 / 2.5）。
 * receipts の確認と drafts への保存を同一トランザクションで行うため、
 * 複数タブが同時に受信しても最初に完了したタブだけが下書きを作る。
 * 戻り値: 'stored' | 'duplicate'
 */
export async function receiveRegistration(reg) {
  const db = await openDB();
  const hasRange = reg.startTime != null && reg.endTime != null;
  const tx = db.transaction(['receipts', 'drafts', 'clips'], 'readwrite');
  const receipts = tx.objectStore('receipts');
  const existing = await reqDone(receipts.get(reg.id));
  if (existing) {
    await txDone(tx).catch(() => {});
    return 'duplicate';
  }
  receipts.add({ id: reg.id, receivedAt: Date.now() });
  if (hasRange) {
    // 拡張機能で範囲指定済み: 下書きを経由せず直接クリップとして保存
    const clipsStore = tx.objectStore('clips');
    const all = await reqDone(clipsStore.getAll());
    const sortOrder = all.reduce((m, c) => Math.max(m, (c.sortOrder ?? 0) + 1), 0);
    clipsStore.add({
      id: reg.id,
      videoId: reg.videoId,
      url: reg.url,
      title: reg.title,
      startTime: reg.startTime,
      endTime: reg.endTime,
      createdAt: reg.createdAt,
      updatedAt: reg.createdAt,
      sortOrder,
    });
  } else {
    tx.objectStore('drafts').add({
      id: reg.id,
      videoId: reg.videoId,
      url: reg.url,
      title: reg.title,
      createdAt: reg.createdAt,
    });
  }
  await txDone(tx); // 成功してから呼び出し側が受領確認（ack）を返す
  return 'stored';
}

/** 下書き→クリップ変換（仕様 2.7）。変換完了した下書きは削除する。 */
export async function convertDraftToClip(draftId, clip) {
  const db = await openDB();
  const tx = db.transaction(['drafts', 'clips'], 'readwrite');
  tx.objectStore('clips').put(clip);
  tx.objectStore('drafts').delete(draftId);
  await txDone(tx);
}

export async function getSettings(defaults) {
  const db = await openDB();
  const row = await reqDone(db.transaction('meta', 'readonly').objectStore('meta').get('settings'));
  return { ...defaults, ...(row?.value ?? {}) };
}

export async function saveSettings(settings) {
  const db = await openDB();
  const tx = db.transaction('meta', 'readwrite');
  tx.objectStore('meta').put({ key: 'settings', value: settings });
  await txDone(tx);
}

/**
 * インポート（仕様 9.2）。
 * mode='replace': clips を全置換するが receipts / drafts は保持する。
 * mode='merge': 既存の末尾へ追加する。
 */
export async function importClips(clips, settings, mode) {
  const db = await openDB();
  const tx = db.transaction(['clips', 'meta'], 'readwrite');
  const store = tx.objectStore('clips');
  if (mode === 'replace') {
    store.clear();
    clips.forEach((c, i) => store.put({ ...c, sortOrder: i }));
  } else {
    const existing = await reqDone(store.getAll());
    const base = existing.reduce((m, c) => Math.max(m, (c.sortOrder ?? 0) + 1), 0);
    clips.forEach((c, i) => store.put({ ...c, sortOrder: base + i }));
  }
  if (settings) tx.objectStore('meta').put({ key: 'settings', value: settings });
  await txDone(tx);
}

/** 永続ストレージ要求（仕様 10）。許可されるかは環境依存。 */
export async function requestPersistence() {
  try {
    if (navigator.storage?.persist) return await navigator.storage.persist();
  } catch { /* 無視 */ }
  return false;
}
