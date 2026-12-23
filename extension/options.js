const CONFIG_SITE_URL = 'config:siteUrl';
const DEFAULT_SITE_URL = 'https://slnq.github.io/yt/';
const input = document.getElementById('site-url');
const status = document.getElementById('status');

(async () => {
  const { [CONFIG_SITE_URL]: siteUrl } = await chrome.storage.local.get(CONFIG_SITE_URL);
  input.value = siteUrl || DEFAULT_SITE_URL;
})();

document.getElementById('btn-save').addEventListener('click', async () => {
  const value = input.value.trim();
  let url;
  try { url = new URL(value); } catch { status.textContent = 'URLの形式が不正です'; return; }
  if (!['http:', 'https:'].includes(url.protocol)) {
    status.textContent = 'http / https のURLを指定してください';
    return;
  }
  const isLocal = ['localhost', '127.0.0.1'].includes(url.hostname)
    || url.origin === new URL(DEFAULT_SITE_URL).origin;
  if (!isLocal) {
    // ユーザー操作のタイミングで、そのオリジンだけのアクセス許可を求める
    const granted = await chrome.permissions.request({ origins: [`${url.origin}/*`] });
    if (!granted) {
      status.textContent = 'アクセスが許可されなかったため、連携を有効化できませんでした';
      return;
    }
  }
  await chrome.storage.local.set({ [CONFIG_SITE_URL]: url.href });
  const res = await chrome.runtime.sendMessage({ type: 'site-url-changed', siteUrl: url.href });
  status.textContent = res?.ok
    ? `保存しました。${url.origin} で連携が有効です。サイトを開いている場合は再読み込みしてください。`
    : `保存しましたが連携の有効化に失敗しました: ${res?.error ?? ''}`;
});
