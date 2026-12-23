// YouTube区間プレイヤー拡張機能 Service Worker（仕様 2.3 / 2.4 / 2.8）
// 役割: 現在のYouTubeタブのURL取得、oEmbedでタイトル取得、
//       未送信データを登録IDごとの独立キーで Chrome Storage に一時保存。
// ライブラリの正本はWebサイト側IndexedDB。ここはバックアップではない。

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const PENDING_PREFIX = 'pending:';
const CONFIG_SITE_URL = 'config:siteUrl';
const BRIDGE_SCRIPT_ID = 'site-bridge';

function extractVideoId(input) {
  if (typeof input !== 'string') return null;
  let u;
  try { u = new URL(input); } catch { return null; }
  const host = u.hostname.replace(/^www\.|^m\.|^music\./, '');
  if (host === 'youtu.be') {
    const id = u.pathname.split('/').filter(Boolean)[0];
    return VIDEO_ID_RE.test(id ?? '') ? id : null;
  }
  if (host !== 'youtube.com' && host !== 'youtube-nocookie.com') return null;
  const v = u.searchParams.get('v');
  if (VIDEO_ID_RE.test(v ?? '')) return v;
  const parts = u.pathname.split('/').filter(Boolean);
  if (['shorts', 'live', 'embed', 'v'].includes(parts[0])) {
    return VIDEO_ID_RE.test(parts[1] ?? '') ? parts[1] : null;
  }
  return null;
}

/** oEmbedでタイトル取得（2.8）。失敗しても登録自体は失敗させない。 */
async function fetchTitle(videoId, fallbackTitle) {
  const fallback = (fallbackTitle || '').replace(/\s*-\s*YouTube\s*$/, '').trim() || videoId;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const url = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`;
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return fallback;
    const data = await res.json();
    return typeof data.title === 'string' && data.title ? data.title : fallback;
  } catch {
    return fallback;
  }
}

/**
 * 登録データを未送信キューへ入れる。
 * 登録IDごとに独立したキーへ保存し、配列全体の上書きによる消失を防ぐ（2.4）。
 */
async function registerVideo(rawUrl, tabTitle, range = null) {
  const videoId = extractVideoId(rawUrl);
  if (!videoId) return { ok: false, error: 'YouTube動画のURLではありません' };
  if (range != null) {
    const { startTime, endTime } = range;
    if (!Number.isFinite(startTime) || !Number.isFinite(endTime) ||
        startTime < 0 || endTime <= startTime) {
      return { ok: false, error: '区間の指定が不正です' };
    }
  }
  const title = await fetchTitle(videoId, tabTitle);
  const record = {
    id: crypto.randomUUID(),
    videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    title,
    createdAt: Date.now(),
    // 範囲指定があればサイト側で直接クリップになる。無ければ下書き。
    ...(range ? { startTime: range.startTime, endTime: range.endTime } : {}),
  };
  await chrome.storage.local.set({ [`${PENDING_PREFIX}${record.id}`]: record });
  return { ok: true, record };
}

async function pendingCount() {
  const all = await chrome.storage.local.get(null);
  return Object.keys(all).filter(k => k.startsWith(PENDING_PREFIX)).length;
}

async function updateBadge() {
  const n = await pendingCount();
  await chrome.action.setBadgeText({ text: n ? String(n) : '' });
  await chrome.action.setBadgeBackgroundColor({ color: '#555555' });
}
chrome.storage.onChanged.addListener(updateBadge);

/**
 * 設定されたサイトURLのオリジンへ Content Script を動的登録する。
 * 専用ドメイン/サブドメインを後から指定できるようにするため（12.2）。
 * localhost は manifest の静的登録でカバー済み。
 */
async function ensureBridge(siteUrl) {
  if (!siteUrl) return { ok: false, error: 'サイトURLが未設定です' };
  let origin;
  try { origin = new URL(siteUrl).origin; } catch { return { ok: false, error: 'URLが不正です' }; }
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
    return { ok: true, note: 'localhost は静的登録済みです' };
  }
  const pattern = `${origin}/*`;
  const granted = await chrome.permissions.contains({ origins: [pattern] });
  if (!granted) return { ok: false, error: 'サイトへのアクセス許可がありません（オプション画面で許可してください）' };
  try { await chrome.scripting.unregisterContentScripts({ ids: [BRIDGE_SCRIPT_ID] }); } catch { /* 未登録なら無視 */ }
  await chrome.scripting.registerContentScripts([{
    id: BRIDGE_SCRIPT_ID,
    matches: [pattern],
    js: ['content.js'],
    runAt: 'document_idle',
    persistAcrossSessions: true,
  }]);
  return { ok: true };
}

async function restoreBridge() {
  const { [CONFIG_SITE_URL]: siteUrl } = await chrome.storage.local.get(CONFIG_SITE_URL);
  if (siteUrl) await ensureBridge(siteUrl).catch(() => {});
  updateBadge();
}
chrome.runtime.onInstalled.addListener(restoreBridge);
chrome.runtime.onStartup.addListener(restoreBridge);

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'register-page',
    title: 'この動画をプレイヤーに追加',
    contexts: ['page'],
    documentUrlPatterns: ['https://www.youtube.com/*', 'https://youtu.be/*'],
  });
  chrome.contextMenus.create({
    id: 'register-link',
    title: 'リンク先の動画をプレイヤーに追加',
    contexts: ['link'],
    targetUrlPatterns: ['https://www.youtube.com/*', 'https://youtu.be/*'],
  });
});
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const url = info.menuItemId === 'register-link' ? info.linkUrl : (info.pageUrl || tab?.url);
  await registerVideo(url, tab?.title);
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg?.type === 'register-current-tab') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.url) return sendResponse({ ok: false, error: '現在のタブを取得できません' });
      return sendResponse(await registerVideo(tab.url, tab.title, msg.range ?? null));
    }
    if (msg?.type === 'register-url') {
      return sendResponse(await registerVideo(msg.url, msg.title, msg.range ?? null));
    }
    if (msg?.type === 'get-status') {
      const { [CONFIG_SITE_URL]: siteUrl } = await chrome.storage.local.get(CONFIG_SITE_URL);
      return sendResponse({ ok: true, pending: await pendingCount(), siteUrl: siteUrl ?? '' });
    }
    if (msg?.type === 'open-site') {
      const { [CONFIG_SITE_URL]: siteUrl } = await chrome.storage.local.get(CONFIG_SITE_URL);
      if (siteUrl) await chrome.tabs.create({ url: siteUrl });
      else chrome.runtime.openOptionsPage();
      return sendResponse({ ok: true });
    }
    if (msg?.type === 'site-url-changed') {
      return sendResponse(await ensureBridge(msg.siteUrl));
    }
    return sendResponse({ ok: false, error: 'unknown message' });
  })();
  return true; // 非同期応答
});

// ポップアップは廃止。アイコンクリックは、YouTube動画ページなら
// ページ内パネルへスクロールし、それ以外では区間プレイヤーを開く。
chrome.action.onClicked.addListener(async tab => {
  if (tab?.id != null && extractVideoId(tab.url ?? '')) {
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'ytcp-focus-panel' });
      return;
    } catch { /* パネル未注入（再読込直後など）は下へフォールスルー */ }
  }
  const { [CONFIG_SITE_URL]: siteUrl } = await chrome.storage.local.get(CONFIG_SITE_URL);
  if (siteUrl) await chrome.tabs.create({ url: siteUrl });
  else chrome.runtime.openOptionsPage();
});
