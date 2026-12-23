// YouTube区間プレイヤー: YouTube動画ページ内に常駐する登録パネル。
// 配置はカラム数で決める:
//   2カラム（右カラムが横にある）→ 右カラムの一番上
//   1カラム（狭い画面・スマホ幅）→ 動画プレイヤーのすぐ下、タイトルの上
// ポップアップは廃止し、開始/終了の「今で設定」と登録をここで行う。
(() => {
  // 拡張機能が再読み込み/更新されると、開いたままのタブのパネルは孤児化し、
  // chrome.* 呼び出しが同期的に "Extension context invalidated" を投げる。
  // .catch() では拾えないため、必ずこのヘルパー経由で呼ぶ。
  function contextAlive() {
    try { return !!chrome.runtime?.id; } catch { return false; }
  }
  async function safeSendMessage(msg) {
    if (!contextAlive()) return null;
    try { return await chrome.runtime.sendMessage(msg); } catch { return null; }
  }
  const RELOAD_NOTE = '拡張機能が更新されました。ページを再読み込みしてください。';

  'use strict';
  if (window.__ytcpPanelInstalled) return;
  window.__ytcpPanelInstalled = true;

  const HOST_ID = 'ytcp-panel-host';
  const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

  function currentVideoId() {
    try {
      const u = new URL(location.href);
      const v = u.searchParams.get('v');
      if ((u.pathname === '/watch' || u.pathname.startsWith('/live/')) && VIDEO_ID_RE.test(v ?? '')) return v;
      const parts = u.pathname.split('/').filter(Boolean);
      if (parts[0] === 'live' && VIDEO_ID_RE.test(parts[1] ?? '')) return parts[1];
    } catch { /* noop */ }
    return null;
  }

  /** HH:MM:SS / MM:SS / 秒数（小数可）→ 秒。不正なら null。サイト側 core.js と同じ仕様。 */
  function parseTimeInput(input) {
    const s = String(input ?? '').trim();
    if (!s) return null;
    if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
    const m = s.match(/^(?:(\d+):)?([0-5]?\d):([0-5]?\d(?:\.\d+)?)$/);
    if (!m) return null;
    return (m[1] ? Number(m[1]) : 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }

  /** 秒 → M:SS.d（小数1桁まで保持） */
  function formatTimeInput(sec) {
    const total = Math.max(0, sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const ss = (total % 60).toFixed(1).padStart(4, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  }

  // ---------- パネル本体（Shadow DOMでYouTube側のCSSと隔離） ----------
  const host = document.createElement('div');
  host.id = HOST_ID;
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      :host { display: block; margin: 0 0 20px; }
      .card {
        font-family: Roboto, system-ui, -apple-system, "Hiragino Kaku Gothic ProN", "Noto Sans JP", sans-serif;
        background: transparent; color: var(--ytcp-text, #f1f1f1);
        padding: 6px 2px 2px; font-size: 14px; line-height: 1.6;
      }
      .head { display: flex; align-items: center; gap: 4px; }
      .title {
        font-weight: 500; font-size: 13px; flex: 1;
        color: var(--ytcp-muted, #aaa); letter-spacing: .06em;
      }
      button {
        background: transparent; color: var(--ytcp-muted, #aaa); border: none;
        border-radius: 999px; padding: 7px 12px; cursor: pointer;
        font-size: 13px; font-family: inherit;
        transition: background .15s, color .15s;
      }
      button:hover { background: var(--ytcp-hover, rgba(255,255,255,.08)); color: var(--ytcp-text, #f1f1f1); }
      button:disabled { opacity: .45; cursor: default; }
      .row { display: flex; align-items: center; gap: 10px; margin-top: 10px; }
      .row label { width: 2.6em; color: var(--ytcp-muted, #aaa); flex: none; font-size: 13px; }
      .row input {
        flex: 1; min-width: 0; background: transparent; color: inherit;
        border: none; border-bottom: 1px solid var(--ytcp-line, rgba(255,255,255,.14));
        border-radius: 0; padding: 7px 2px; font-size: 14px;
        font-variant-numeric: tabular-nums; font-family: inherit;
      }
      .row input:focus { outline: none; border-bottom-color: var(--ytcp-muted, #aaa); }
      .row input::placeholder { color: var(--ytcp-faint, #717171); }
      .register {
        width: 100%; margin-top: 16px; padding: 10px; font-size: 14px; font-weight: 600;
        background: var(--ytcp-accent-bg, #f1f1f1); color: var(--ytcp-accent-text, #0f0f0f);
        border-radius: 999px;
      }
      .register:hover {
        background: var(--ytcp-accent-bg, #f1f1f1); color: var(--ytcp-accent-text, #0f0f0f);
        opacity: .88;
      }
      .status { color: var(--ytcp-muted, #aaa); font-size: 12.5px; margin-top: 10px; min-height: 1.4em; }
      .status.error { color: var(--ytcp-text, #f1f1f1); }
      .body[hidden] { display: none; }
      @media (pointer: coarse) {
        button { min-height: 42px; padding: 9px 12px; }
        .row input { min-height: 42px; font-size: 16px; }
        .register { min-height: 48px; }
      }
    </style>
    <div class="card">
      <div class="head">
        <span class="title">区間プレイヤー</span>
        <button id="btn-open-site" type="button" title="区間プレイヤーを開く">プレイヤーを開く</button>
        <button id="btn-collapse" type="button" title="折りたたむ">−</button>
      </div>
      <div class="body" id="panel-body">
        <div class="row">
          <label for="range-start">開始</label>
          <input id="range-start" type="text" inputmode="decimal" placeholder="例: 1:23">
          <button id="btn-set-start" type="button">今で設定</button>
        </div>
        <div class="row">
          <label for="range-end">終了</label>
          <input id="range-end" type="text" inputmode="decimal" placeholder="例: 2:05">
          <button id="btn-set-end" type="button">今で設定</button>
        </div>
        <button class="register" id="btn-register" type="button">プレイヤーに追加</button>
        <div class="status" id="status"></div>
      </div>
    </div>`;
  const $ = id => shadow.getElementById(id);

  function applyTheme() {
    const dark = document.documentElement.hasAttribute('dark');
    const vars = dark
      ? { text: '#f1f1f1', muted: '#aaaaaa', faint: '#717171',
          line: 'rgba(255,255,255,.14)', hover: 'rgba(255,255,255,.08)',
          'accent-bg': '#f1f1f1', 'accent-text': '#0f0f0f' }
      : { text: '#0f0f0f', muted: '#606060', faint: '#909090',
          line: 'rgba(0,0,0,.14)', hover: 'rgba(0,0,0,.06)',
          'accent-bg': '#0f0f0f', 'accent-text': '#ffffff' };
    for (const [k, v] of Object.entries(vars)) host.style.setProperty(`--ytcp-${k}`, v);
  }
  applyTheme();
  new MutationObserver(applyTheme).observe(document.documentElement, {
    attributes: true, attributeFilter: ['dark'],
  });

  // ---------- 配置（カラム数で判定） ----------
  function isVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  /**
   * 挿入先を返す。
   * 2カラム: 右カラム（#secondary）がプレイヤー列の横にある → その一番上
   * 1カラム: プレイヤーのすぐ下（タイトルを含む #below の前）
   */
  function findPlacement() {
    const primary = document.querySelector('#primary');
    const secondary = document.querySelector('#secondary');
    const secondaryInner = document.querySelector('#secondary-inner') || secondary;
    if (primary && secondary && isVisible(secondary)) {
      const p = primary.getBoundingClientRect();
      const s = secondary.getBoundingClientRect();
      // 右カラムが主カラムの右側に並んでいる = 2カラム
      if (s.left >= p.right - 8 && s.width >= 240) {
        return { parent: secondaryInner, before: secondaryInner.firstChild, mode: 'right-column' };
      }
    }
    const below = document.querySelector('#below');
    if (below?.parentElement) {
      return { parent: below.parentElement, before: below, mode: 'under-player' };
    }
    const player = document.querySelector('#player, ytd-player, #player-container-outer');
    if (player?.parentElement) {
      return { parent: player.parentElement, before: player.nextSibling, mode: 'under-player' };
    }
    // モバイル版YouTube（m.youtube.com）の簡易対応: タイトル要素の前
    const mobileTitle = document.querySelector(
      'ytm-slim-video-metadata-section-renderer, .slim-video-information-title, ytm-video-description-header-renderer');
    if (mobileTitle?.parentElement) {
      return { parent: mobileTitle.parentElement, before: mobileTitle, mode: 'under-player' };
    }
    return null;
  }

  let lastMode = null;
  function placePanel() {
    if (!currentVideoId()) {
      host.remove();
      lastMode = null;
      return;
    }
    const spot = findPlacement();
    if (!spot) return; // ページ構築中。遷移時の限定リトライで再試行する
    const alreadyThere = host.parentElement === spot.parent &&
      (spot.before ? host.nextSibling === spot.before : host === spot.parent.lastChild);
    if (!alreadyThere) spot.parent.insertBefore(host, spot.before);
    if (lastMode !== spot.mode) {
      lastMode = spot.mode;
      host.dataset.placement = spot.mode;
    }
  }

  // YouTubeはSPAだが、常時監視はページを重くするのでしない。
  // 配置判定は「初回・ページ遷移・リサイズ」のときだけ行い、
  // レイアウト確定まで数回だけリトライする。
  let shownVideoId = null;
  function onNavigate() {
    const id = currentVideoId();
    if (id !== shownVideoId) {
      shownVideoId = id;
      $('range-start').value = '';
      $('range-end').value = '';
      setStatus('');
      updateRegisterLabel();
    }
    applyTheme();
    placePanel();
    for (const delay of [300, 1000, 2500]) setTimeout(placePanel, delay);
  }
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(placePanel, 200);
  });
  document.addEventListener('yt-navigate-finish', onNavigate);
  window.addEventListener('popstate', onNavigate);

  function videoEl() { return document.querySelector('video'); }

  function setStatus(text, isError = false) {
    const el = $('status');
    el.textContent = text;
    el.classList.toggle('error', isError);
  }

  function readRange() {
    const startRaw = $('range-start').value.trim();
    const endRaw = $('range-end').value.trim();
    if (!startRaw && !endRaw) return { range: null };
    if (!startRaw || !endRaw) {
      setStatus('開始と終了の両方を指定するか、両方空にしてください', true);
      return { error: true };
    }
    const startTime = parseTimeInput(startRaw);
    const endTime = parseTimeInput(endRaw);
    if (startTime == null || endTime == null) {
      setStatus('時間の形式が不正です（例: 1:23 / 0:05.5 / 90）', true);
      return { error: true };
    }
    if (endTime <= startTime) {
      setStatus('終了時間は開始時間より後にしてください', true);
      return { error: true };
    }
    return { range: { startTime, endTime } };
  }

  function updateRegisterLabel() {
    const hasRange = $('range-start').value.trim() || $('range-end').value.trim();
    $('btn-register').textContent =
      hasRange ? 'この区間をプレイヤーに追加' : 'プレイヤーに追加';
  }
  for (const input of [$('range-start'), $('range-end')]) {
    input.addEventListener('keydown', e => e.stopPropagation());
    input.addEventListener('keyup', e => e.stopPropagation());
  }
  $('range-start').addEventListener('input', updateRegisterLabel);
  $('range-end').addEventListener('input', updateRegisterLabel);

  $('btn-set-start').addEventListener('click', () => {
    const v = videoEl();
    if (v && Number.isFinite(v.currentTime)) {
      $('range-start').value = formatTimeInput(v.currentTime);
      updateRegisterLabel();
    }
  });
  $('btn-set-end').addEventListener('click', () => {
    const v = videoEl();
    if (v && Number.isFinite(v.currentTime)) {
      $('range-end').value = formatTimeInput(v.currentTime);
      updateRegisterLabel();
    }
  });

  async function refreshPendingNote() {
    const res = await safeSendMessage({ type: 'get-status' });
    if (res?.pending > 0) {
      setStatus(`未送信の登録が${res.pending}件あります。区間プレイヤーを開くと送られます。`);
    }
  }

  $('btn-register').addEventListener('click', async () => {
    const { range, error } = readRange();
    if (error) return;
    const btn = $('btn-register');
    btn.disabled = true;
    const label = btn.textContent;
    btn.textContent = '登録中…';
    try {
      if (!contextAlive()) { setStatus(RELOAD_NOTE, true); return; }
      const res = await safeSendMessage({
        type: 'register-url',
        url: location.href,
        title: document.title,
        range,
      });
      if (!res) {
        setStatus(RELOAD_NOTE, true);
      } else if (res.ok) {
        setStatus(range
          ? `追加しました ✓（${formatTimeInput(range.startTime)} – ${formatTimeInput(range.endTime)}）`
          : 'プレイヤーに追加しました ✓');
        $('range-start').value = '';
        $('range-end').value = '';
      } else {
        setStatus(`失敗: ${res.error ?? '不明'}`, true);
      }
    } catch (err) {
      setStatus(`失敗: ${err.message}`, true);
    } finally {
      btn.disabled = false;
      btn.textContent = label;
      updateRegisterLabel();
    }
  });

  $('btn-open-site').addEventListener('click', async () => {
    if (!contextAlive() || !(await safeSendMessage({ type: 'open-site' }))) {
      setStatus(RELOAD_NOTE, true);
    }
  });

  // 折りたたみ（常駐が邪魔なとき用。状態は保持）
  const COLLAPSE_KEY = 'config:panelCollapsed';
  function setCollapsed(collapsed) {
    $('panel-body').hidden = collapsed;
    $('btn-collapse').textContent = collapsed ? '＋' : '−';
    $('btn-collapse').title = collapsed ? '開く' : '折りたたむ';
  }
  if (contextAlive()) {
    try {
      chrome.storage.local.get(COLLAPSE_KEY).then(data => {
        setCollapsed(data[COLLAPSE_KEY] === true);
      }).catch(() => {});
    } catch { /* 孤児化したパネルでは無視 */ }
  }
  $('btn-collapse').addEventListener('click', () => {
    const collapsed = !$('panel-body').hidden;
    setCollapsed(collapsed);
    if (contextAlive()) {
      try { chrome.storage.local.set({ [COLLAPSE_KEY]: collapsed }).catch(() => {}); }
      catch { /* 孤児化したパネルでは無視 */ }
    }
  });

  // ツールバーアイコンを押したらパネルへスクロールして目立たせる
  chrome.runtime.onMessage.addListener(msg => {
    if (msg?.type === 'ytcp-focus-panel') {
      placePanel();
      setCollapsed(false);
      host.scrollIntoView({ behavior: 'smooth', block: 'center' });
      host.animate(
        [{ outline: '2px solid rgba(160,160,160,.9)', outlineOffset: '2px' }, { outline: '2px solid transparent', outlineOffset: '2px' }],
        { duration: 1200 },
      );
    }
  });

  onNavigate();
  refreshPendingNote();
})();
