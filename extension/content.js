// Content Script: 専用Webサイトと拡張機能のブリッジ（仕様 2.3 / 2.6 / 11）
// - chrome.storage.onChanged はここ（Content Script側）で監視する
// - Webサイトとは window.postMessage で交換する
// - 受領確認（ack）を受け取った登録IDのキーだけを削除する
(() => {
  if (window.__ytClipBridgeInstalled) return;
  window.__ytClipBridgeInstalled = true;

  const NS = 'yt-clip-player';
  const PENDING_PREFIX = 'pending:';
  let siteReady = false;
  const lastSentAt = new Map(); // id -> timestamp（再送間隔の制御）

  function post(msg) {
    window.postMessage({ ns: NS, version: 1, ...msg }, location.origin);
  }
  function hello() {
    post({ type: 'hello' });
  }

  function contextAlive() {
    try { return !!chrome.runtime?.id; } catch { return false; }
  }

  async function sendPending() {
    if (!siteReady || !contextAlive()) return;
    let all;
    try { all = await chrome.storage.local.get(null); } catch { return; }
    const now = Date.now();
    for (const [key, record] of Object.entries(all)) {
      if (!key.startsWith(PENDING_PREFIX) || !record?.id) continue;
      if (now - (lastSentAt.get(record.id) ?? 0) < 4000) continue; // ack待ちの間は連送しない
      lastSentAt.set(record.id, now);
      post({ type: 'register', payload: record });
    }
  }

  window.addEventListener('message', async e => {
    if (e.origin !== location.origin || e.source !== window) return;
    const data = e.data;
    if (!data || data.ns !== NS || data.version !== 1) return;
    if (data.type === 'ready') {
      siteReady = true;
      sendPending();
    } else if (data.type === 'ack') {
      if (typeof data.id !== 'string') return;
      // 受領確認のあった登録IDのキーだけを削除する（2.3 手順9 / 2.4）
      if (!contextAlive()) return;
      try { await chrome.storage.local.remove(`${PENDING_PREFIX}${data.id}`); }
      catch { return; }
      lastSentAt.delete(data.id);
    }
  });

  // 未送信データの追加を検出したら送信。未接続なら接続問い合わせを再送（2.6）。
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    const hasPendingChange = Object.keys(changes).some(k => k.startsWith(PENDING_PREFIX));
    if (!hasPendingChange) return;
    if (siteReady) sendPending();
    else hello();
  });

  // 起動順序が前後しても取りこぼさないよう、応答があるまで問い合わせを繰り返す。
  // 接続後もハートビートとして定期送信し、ack未着分を再送する（サイト側で重複排除）。
  hello();
  const heartbeat = setInterval(() => {
    // 拡張機能の再読み込みで孤児化したら、hello連送を止めて静かに退場する
    // （新しいContent Scriptはページ再読み込み時に入る）。
    if (!contextAlive()) { clearInterval(heartbeat); return; }
    hello();
    if (siteReady) sendPending();
  }, 5000);
})();
