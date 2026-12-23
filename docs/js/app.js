// YouTube区間プレイヤー Webサイト本体（仕様書 v3.3 + クロスフェード改訂）
// IndexedDB が正本。再生は YouTube IFrame Player API（デッキA/Bの2埋め込み）。
// フェードイン/アウトは「次曲と重ねる時間」: 終了 overlap 秒前から次クリップを
// もう一方のデッキで再生し、一時的に2つの埋め込みが同時再生される。
import {
  SCHEMA_VERSION, extractVideoId, canonicalUrl, parseTimeInput, formatTime,
  validateClipRange, fadeVolume, crossfadePlan, clamp, PlayQueue,
  validateRegistration, validateExportData, planImport,
} from './core.js';
import * as db from './db.js';

const $ = id => document.getElementById(id);
const DEFAULT_SETTINGS = { fadeIn: 1, fadeOut: 2, volume: 100, shuffle: false, repeat: 'off' };
const NS = 'yt-clip-player';

let settings = { ...DEFAULT_SETTINGS };
let clips = [];
let drafts = [];
let selected = new Set();
let activeTab = 'clips';

// ---- デュアルデッキ（クロスフェード用に埋め込みを2台持つ） ----
// player / loadedVideoId は常に「アクティブデッキ」のものを指す。
const decks = [
  { elId: 'player-a', wrapId: 'deck-a', player: null, ready: null, isReady: false, videoId: null },
  { elId: 'player-b', wrapId: 'deck-b', player: null, ready: null, isReady: false, videoId: null },
];
let activeDeck = 0;
let player = null;
let loadedVideoId = null;
// クロスフェードで鳴り続けている旧デッキ {deckIndex, player, clip, stopAt, fadeOutDur}
let outgoing = null;
// クロスフェードで入ってきた側の実効フェードイン秒数（完了したら null）
let incomingFadeInEff = null;
// ユーザーが再生を意図しているか。背面でブラウザに止められた場合の自動再開判定に使う。
let intendedPlaying = false;
let lastPlayRetryAt = 0;
let loadStartedAt = 0; // 直近のloadClip開始時刻（自動再生ブロック判定用）

let appState = 'IDLE';          // IDLE LOADING PLAYING PAUSED BUFFERING TRANSITIONING STOPPED ERROR
let queue = null;
let queueScope = 'all';         // 'all' | 'selected'
let queueIds = new Set();
let currentClip = null;         // 再生中スナップショット（編集は次回再生から反映: 7.1）
let generation = 0;             // 再生要求の世代番号（5.3）
let errorHandledGen = -1;
let editMode = null;            // {kind:'draft'|'clip', id, videoId, title, resumeQueue:boolean}
let pendingImport = null;
let toastTimer = null;

const IS_MOBILE_UA = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
let pausedInBackground = false;

const channel = 'BroadcastChannel' in window ? new BroadcastChannel(NS) : null;
channel?.addEventListener('message', e => {
  if (e.data?.type === 'data-changed') refresh({ fromOtherTab: true });
});
function notifyDataChanged() { channel?.postMessage({ type: 'data-changed' }); }

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}

function setRangeProgress(input) {
  const min = Number(input.min || 0);
  const max = Number(input.max || 100);
  const pct = max > min ? clamp((Number(input.value) - min) / (max - min), 0, 1) * 100 : 0;
  input.style.setProperty('--range-progress', `${pct}%`);
}

function setState(s) {
  appState = s;
  updateStateLabel();
  updateMediaSession();
  $('btn-play-icon').setAttribute('href',
    s === 'PLAYING' || s === 'BUFFERING' ? '#icon-pause' : '#icon-play');
  renderPlayingHighlight();
}
function updateStateLabel() {
  const base = {
    IDLE: '', LOADING: '読み込み中…', PLAYING: '再生中', PAUSED: '一時停止中',
    BUFFERING: 'バッファリング中…', TRANSITIONING: '切り替え中…',
    STOPPED: '停止中', ERROR: 'エラー',
  }[appState] ?? appState;
  $('player-state').textContent = outgoing && (appState === 'PLAYING' || appState === 'LOADING')
    ? `${base}（クロスフェード中）` : base;
}

// ================= YouTube IFrame Player API =================
let apiReadyPromise = null;
function ensureApi() {
  if (window.YT?.Player) return Promise.resolve();
  if (apiReadyPromise) return apiReadyPromise;
  apiReadyPromise = new Promise((resolve, reject) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => { prev?.(); resolve(); };
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.onerror = () => { apiReadyPromise = null; reject(new Error('YouTube Player API を読み込めませんでした')); };
    document.head.appendChild(script);
    setTimeout(() => {
      if (!window.YT?.Player) { apiReadyPromise = null; reject(new Error('YouTube Player API の読み込みがタイムアウトしました')); }
    }, 20000);
  });
  return apiReadyPromise;
}

async function ensureDeck(index) {
  const deck = decks[index];
  if (deck.isReady && deck.player) return deck.player;
  if (deck.ready) return deck.ready;
  deck.ready = (async () => {
    await ensureApi();
    return new Promise((resolve, reject) => {
      deck.player = new YT.Player(deck.elId, {
        width: '100%', height: '100%',
        playerVars: { rel: 0, playsinline: 1, color: 'white', controls: 1,
                        iv_load_policy: 3, origin: location.origin },
        events: {
          onReady: () => { deck.isReady = true; resolve(deck.player); },
          onStateChange: e => onPlayerStateChange(index, e),
          onError: e => onPlayerError(index, e),
        },
      });
      setTimeout(() => { if (!deck.isReady) { deck.ready = null; reject(new Error('プレイヤーの初期化がタイムアウトしました')); } }, 20000);
    });
  })();
  return deck.ready;
}

/** アクティブデッキのプレイヤーを用意し、player / loadedVideoId を同期する。 */
async function ensurePlayer() {
  const p = await ensureDeck(activeDeck);
  player = p;
  loadedVideoId = decks[activeDeck].videoId;
  return p;
}

function setLoadedVideoId(videoId) {
  loadedVideoId = videoId;
  decks[activeDeck].videoId = videoId;
}

function reflectDeckZIndex() {
  decks.forEach((d, i) => { $(d.wrapId).style.zIndex = i === activeDeck ? 2 : 1; });
}

/** クロスフェード中の旧デッキを止める。 */
function killOutgoing() {
  if (!outgoing) return;
  try { outgoing.player.pauseVideo(); } catch { /* noop */ }
  outgoing = null;
  updateStateLabel();
}

/** プレイヤーイベントが現在の再生要求に対応するか検証（仕様 5.3）。 */
function eventMatchesCurrent() {
  if (!player || !currentClip) return false;
  try {
    const vid = extractVideoId(player.getVideoUrl() ?? '');
    if (vid !== currentClip.videoId) return false; // 広告・旧動画のイベントは無視
    const t = player.getCurrentTime();
    // 同一videoIdの別クリップと区別するため、位置が範囲近傍にあることも確認
    return t >= currentClip.startTime - 1.5 && t <= currentClip.endTime + 1.5;
  } catch { return false; }
}

function onPlayerStateChange(deckIndex, e) {
  if (deckIndex !== activeDeck) return; // 旧デッキ（クロスフェード中）のイベントは無視
  const code = e.data; // -1未開始 0終了 1再生 2一時停止 3バッファ 5キュー済
  if (editMode) {
    if (code === 1) setState('PLAYING');
    else if (code === 2 || code === 0 || code === 5) setState('PAUSED');
    else if (code === 3) setState('BUFFERING');
    return;
  }
  if (appState === 'TRANSITIONING') return;
  if (!eventMatchesCurrent()) return;       // 古い世代のイベントは状態変更の根拠にしない
  if (code === 0) { advanceAuto('ended'); return; }
  if (code === 1) { $('autoplay-hint').hidden = true; setState('PLAYING'); }
  else if (code === 3) setState('BUFFERING');
  else if (code === 2 && appState !== 'LOADING' && appState !== 'STOPPED') {
    if (intendedPlaying && document.hidden) {
      // 背面でブラウザに止められた: 一時停止扱いにせず再開を試みる
      pausedInBackground = true;
      try { player.playVideo(); } catch { /* noop */ }
    } else if (intendedPlaying && Date.now() - loadStartedAt < 4000) {
      // 開始直後に止まった: 自動再生ブロックの可能性が高い。
      // 再生意図は保持し、案内を出す（もう一度押せば操作起点で再生できる）。
      setState('PAUSED');
      $('autoplay-hint').hidden = false;
    } else {
      intendedPlaying = false; // 前面での一時停止はユーザーの意思として尊重
      setState('PAUSED');
    }
  }
}

function onPlayerError(deckIndex, e) {
  if (deckIndex !== activeDeck) { killOutgoing(); return; }
  if (editMode) {
    $('edit-error').textContent = `この動画は再生できない可能性があります（エラー ${e.data}）`;
    return;
  }
  if (errorHandledGen === generation) return; // 同じエラーの重複遷移防止（7.6）
  errorHandledGen = generation;
  if (!currentClip || !queue) return;
  killOutgoing();
  incomingFadeInEff = null;
  setState('ERROR');
  toast(`「${currentClip.title}」は再生できませんでした。次へ進みます`);
  const result = queue.onError(); // ONEリピートでも次へ（5.6 / 7.6）
  transitionTo(result, { manual: false });
}

/**
 * クリップを読み込む。crossfade 指定時は現在のデッキを旧デッキとして鳴らし続け、
 * もう一方のデッキで次クリップを開始する（2埋め込み同時再生）。
 * crossfade = { stopAt, fadeOutDur, fadeInEff }
 */
async function loadClip(clip, { autoplay = true, crossfade = null } = {}) {
  const gen = ++generation;
  loadStartedAt = Date.now();
  intendedPlaying = autoplay;
  const prevClip = currentClip;
  const prevPlayer = player;
  const prevDeck = activeDeck;
  currentClip = { ...clip };
  setState('LOADING');
  $('player-placeholder').hidden = true;
  $('now-playing').textContent = clip.title;
  updateMediaSession();
  if (autoplay) ensureWakeLock();
  $('time-range').textContent = `${formatTime(clip.startTime)} – ${formatTime(clip.endTime)}`;

  if (crossfade && prevPlayer && prevClip && autoplay) {
    killOutgoing(); // 既に重なっていた旧デッキは止める
    outgoing = {
      deckIndex: prevDeck, player: prevPlayer, clip: prevClip,
      stopAt: crossfade.stopAt, fadeOutDur: crossfade.fadeOutDur,
    };
    incomingFadeInEff = crossfade.fadeInEff > 0 ? crossfade.fadeInEff : null;
    activeDeck = 1 - prevDeck;
    player = decks[activeDeck].player;
    loadedVideoId = decks[activeDeck].videoId;
    reflectDeckZIndex();
  } else {
    killOutgoing();
    incomingFadeInEff = null;
  }

  try {
    await ensurePlayer();
  } catch (err) {
    if (gen === generation) { setState('ERROR'); toast(err.message); }
    return;
  }
  if (gen !== generation) return; // 古い読み込み処理は破棄（5.3）
  applyVolumeAt(clip.startTime);
  if (loadedVideoId === clip.videoId) {
    player.seekTo(clip.startTime, true);
    if (autoplay) player.playVideo(); else player.pauseVideo();
  } else if (autoplay) {
    player.loadVideoById({ videoId: clip.videoId, startSeconds: clip.startTime });
    setLoadedVideoId(clip.videoId);
  } else {
    player.cueVideoById({ videoId: clip.videoId, startSeconds: clip.startTime });
    setLoadedVideoId(clip.videoId);
  }
  updateStateLabel();
  if (autoplay) setTimeout(prepareNextDeck, 800);
  if (autoplay) {
    // 自動再生ブロック検知（8.4）。クロスフェード中は旧デッキが鳴っているので案内しない。
    setTimeout(() => {
      if (gen !== generation || editMode || outgoing) return;
      const code = player?.getPlayerState();
      if (code === 2 || code === 5 || code === -1) {
        if (document.hidden && intendedPlaying) {
          try { player.playVideo(); } catch { /* noop */ } // 背面では案内を出さず再開を試みる
        } else {
          setState('PAUSED');
          $('autoplay-hint').hidden = false;
        }
      }
    }, 3000);
  }
}

/**
 * 次クリップを空きデッキに先読み（キュー）しておく。
 * クロスフェード開始時に読み込み待ちで重なりが消えるのを防ぐ。
 */
async function prepareNextDeck() {
  if (editMode || outgoing || !queue) return;
  const next = queue.peekNextClip();
  if (!next) return;
  const idx = 1 - activeDeck;
  try {
    const p = await ensureDeck(idx);
    if (outgoing || editMode || idx === activeDeck) return;
    try { p.setVolume(0); } catch { /* noop */ }
    if (decks[idx].videoId !== next.videoId) {
      p.cueVideoById({ videoId: next.videoId, startSeconds: next.startTime });
      decks[idx].videoId = next.videoId;
    } else {
      p.seekTo(next.startTime, true);
      p.pauseVideo();
    }
  } catch { /* 先読み失敗はクロスフェード時の通常読み込みで吸収 */ }
}

function applyVolumeAt(t) {
  if (!player || !currentClip) return;
  let v;
  if (incomingFadeInEff != null) {
    // クロスフェードで入ってきた側: 開始位置から fadeInEff 秒かけて上げる。
    // 次が無い場合のみ、終了に向けて下げる。
    let ratio = clamp((t - currentClip.startTime) / incomingFadeInEff, 0, 1);
    if (ratio >= 1) incomingFadeInEff = null;
    if (!queue?.hasNextAuto()) {
      const eff = crossfadePlan({ clipA: currentClip, clipB: currentClip, fadeIn: 0, fadeOut: settings.fadeOut });
      if (eff.fadeOutEff > 0 && t > currentClip.endTime - eff.fadeOutEff) {
        ratio = Math.min(ratio, clamp((currentClip.endTime - t) / eff.fadeOutEff, 0, 1));
      }
    }
    v = settings.volume * ratio;
  } else if (queue?.hasNextAuto()) {
    // 次がある場合は終了間際のフェードアウトをクロスフェード側で行うため、
    // ここではフェードインのみ（最初のクリップ用）。
    v = fadeVolume({
      t, startTime: currentClip.startTime, endTime: currentClip.endTime,
      fadeIn: settings.fadeIn, fadeOut: 0, volume: settings.volume,
    });
  } else {
    v = fadeVolume({
      t, startTime: currentClip.startTime, endTime: currentClip.endTime,
      fadeIn: settings.fadeIn, fadeOut: settings.fadeOut, volume: settings.volume,
    });
  }
  try { player.setVolume(Math.round(v)); } catch { /* noop */ } // ミュートは強制解除しない（8.2）
}

function applyOutgoingVolume() {
  if (!outgoing) return;
  let t, code;
  try { t = outgoing.player.getCurrentTime(); code = outgoing.player.getPlayerState(); }
  catch { killOutgoing(); return; }
  if (code === 0 || t >= outgoing.stopAt) { killOutgoing(); return; }
  const ratio = outgoing.fadeOutDur > 0
    ? clamp((outgoing.stopAt - t) / outgoing.fadeOutDur, 0, 1)
    : 1;
  try { outgoing.player.setVolume(Math.round(settings.volume * ratio)); } catch { /* noop */ }
}

/**
 * キューの遷移結果を実行する。
 * 再生中はクロスフェード（重ね再生）で切り替える。重なり時間は
 * max(フェードイン, フェードアウト)（短いクリップでは実効値で頭打ち）。
 */
function transitionTo(result, { manual, plan = null }) {
  if (!result || result.type === 'stop') {
    stopPlayback(result?.reason === 'all-error'
      ? 'すべてのクリップが再生できませんでした' : '再生が終了しました');
    return;
  }
  const wasPlaying = appState === 'PLAYING' || appState === 'BUFFERING';
  if (wasPlaying && player && currentClip && !editMode) {
    const p = plan ?? crossfadePlan({
      clipA: currentClip, clipB: result.clip,
      fadeIn: settings.fadeIn, fadeOut: settings.fadeOut,
    });
    if (p.overlap > 0) {
      let stopAt, fadeOutDur;
      if (manual) {
        // 手動切り替え: 今から overlap 秒かけて旧デッキを消す
        let t = currentClip.startTime;
        try { t = player.getCurrentTime(); } catch { /* noop */ }
        stopAt = Math.min(currentClip.endTime, t + p.overlap);
        fadeOutDur = settings.fadeOut > 0 ? Math.max(0.05, stopAt - t) : 0;
      } else {
        // 自動遷移（クロスフェード開始点で呼ばれる）: 旧クリップの終了まで鳴らす
        stopAt = currentClip.endTime;
        fadeOutDur = p.fadeOutEff;
      }
      loadClip(result.clip, { crossfade: { stopAt, fadeOutDur, fadeInEff: p.fadeInEff } });
      return;
    }
  }
  loadClip(result.clip);
}

function advanceAuto(reason) {
  if (!queue || !currentClip) return;
  if (appState === 'TRANSITIONING' || appState === 'LOADING') return; // 二重遷移防止（8.1）
  killOutgoing();
  transitionTo(queue.onEnded(), { manual: false });
}

function stopPlayback(message) {
  generation++;
  intendedPlaying = false;
  killOutgoing();
  releaseWakeLock();
  incomingFadeInEff = null;
  try { player?.pauseVideo(); } catch { /* noop */ }
  if (currentClip && player && loadedVideoId === currentClip.videoId) {
    try { player.seekTo(currentClip.startTime, true); } catch { /* noop */ }
  }
  setState('STOPPED');
  if (message) toast(message);
}

function startQueue(list, { startId = null, scope = 'all' } = {}) {
  if (!list.length) { toast('再生できるクリップがありません'); return; }
  exitEditMode({ restore: false });
  killOutgoing();
  queue = new PlayQueue(list, { shuffle: settings.shuffle, repeat: settings.repeat, startId });
  queueScope = scope;
  queueIds = new Set(list.map(c => c.id));
  loadClip(queue.current());
}

/** ライブラリ変更をキューの「次サイクル用ソース」へ反映（7.3 / 7.4）。 */
function syncQueueSource() {
  if (!queue) return;
  queue.updateSource(queueScope === 'all' ? clips : clips.filter(c => queueIds.has(c.id)));
  queue.setRepeat(settings.repeat);
}

// ---- 100ms 監視（8.3）: 位置基準でクロスフェード・範囲判定 ----
// バックグラウンドタブでは通常の setInterval が強くスロットリングされる
// （Chromeでは最悪1分間隔）ため、Web Worker から tick を送る。
// Worker のタイマーはページの可視状態に左右されにくい。
function monitorTick() {
  if (!player) return;
  let t, code;
  try { t = player.getCurrentTime(); code = player.getPlayerState(); } catch { return; }
  if (editMode) {
    $('edit-current-time').textContent = formatTime(t);
    const d = (() => { try { return player.getDuration(); } catch { return 0; } })();
    $('edit-duration').textContent = d > 0 ? ` / 動画の長さ ${formatTime(d)}` : '';
    $('time-current').textContent = formatTime(t);
    return;
  }
  if (!currentClip) return;
  $('time-current').textContent = formatTime(t);
  if (document.activeElement !== $('seek')) {
    const len = currentClip.endTime - currentClip.startTime;
    $('seek').value = String(Math.round(clamp((t - currentClip.startTime) / len, 0, 1) * 1000));
    setRangeProgress($('seek'));
  }
  applyOutgoingVolume();
  if (intendedPlaying && (code === 2 || code === 5 || code === -1) &&
      appState !== 'STOPPED' &&
      (document.hidden || appState === 'LOADING' || appState === 'BUFFERING') &&
      Date.now() - lastPlayRetryAt > 1000) {
    lastPlayRetryAt = Date.now();
    try { player.playVideo(); } catch { /* noop */ }
  }
  // LOADING 中に再生が始まっていたら PLAYING へ昇格（イベント取りこぼし対策）
  if ((appState === 'LOADING' || (appState === 'PAUSED' && intendedPlaying)) &&
      code === 1 && eventMatchesCurrent()) setState('PLAYING');
  if (appState !== 'PLAYING') return; // BUFFERING/LOADING/TRANSITIONING では判定しない
  const vid = extractVideoId((() => { try { return player.getVideoUrl(); } catch { return ''; } })());
  if (vid !== currentClip.videoId) return; // 広告等: 誤動作防止のため判定しない（8.5）
  if (t < currentClip.startTime - 0.5) { player.seekTo(currentClip.startTime, true); return; }
  if (t >= currentClip.endTime) { advanceAuto('range'); return; } // 許容幅なし（7.5）
  // クロスフェード開始: 終了 overlap 秒前から次クリップを別デッキで再生
  if (queue?.hasNextAuto()) {
    const nextClip = queue.peekNextClip() ?? currentClip;
    const plan = crossfadePlan({
      clipA: currentClip, clipB: nextClip,
      fadeIn: settings.fadeIn, fadeOut: settings.fadeOut,
    });
    if (plan.overlap > 0 && t >= currentClip.endTime - plan.overlap) {
      const result = queue.onEnded();
      if (result.type === 'play' || result.type === 'replay') {
        // 先読みできなかった場合（シャッフル新サイクル）は実クリップで計画し直す
        const realPlan = queue.peekNextClip() ? plan : crossfadePlan({
          clipA: currentClip, clipB: result.clip,
          fadeIn: settings.fadeIn, fadeOut: settings.fadeOut,
        });
        transitionTo(result, { manual: false, plan: realPlan });
        return;
      }
    }
  }
  applyVolumeAt(t);
}
(function startMonitor() {
  try {
    const workerSrc = 'setInterval(() => postMessage(0), 100);';
    const worker = new Worker(URL.createObjectURL(
      new Blob([workerSrc], { type: 'text/javascript' })));
    worker.onmessage = () => monitorTick();
    worker.onerror = () => setInterval(monitorTick, 100);
  } catch {
    setInterval(monitorTick, 100);
  }
})();

// ================= バックグラウンド再生 =================
// 実機確認の結果、無音キープアライブは効果がなかったため撤去した。
// 背面でも止まらないかどうかはYouTubeプレイヤーのUA依存で決まる。
// ここに残すのは、止まらない環境で曲送りを正確に続けるための仕組み。

// Media Session: OSのメディアコントロール（ロック画面・通知・イヤホン操作）に
// 現在のクリップを表示し、再生/一時停止/次へ/前へを受け付ける。
function updateMediaSession() {
  if (!('mediaSession' in navigator) || !currentClip) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: currentClip.title,
      artist: 'YouTube区間プレイヤー',
      artwork: [{ src: `https://i.ytimg.com/vi/${currentClip.videoId}/hqdefault.jpg`, sizes: '480x360', type: 'image/jpeg' }],
    });
    navigator.mediaSession.playbackState =
      appState === 'PLAYING' || appState === 'BUFFERING' || appState === 'LOADING' ? 'playing' : 'paused';
  } catch { /* noop */ }
}
function setupMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const set = (action, fn) => { try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* noop */ } };
  set('play', () => { if (appState !== 'PLAYING') $('btn-play').click(); });
  set('pause', () => { if (appState === 'PLAYING' || appState === 'BUFFERING') $('btn-play').click(); });
  set('nexttrack', () => { if (queue && !editMode) transitionTo(queue.nextManual(), { manual: true }); });
  set('previoustrack', () => { if (queue && !editMode) transitionTo(queue.prevManual(), { manual: true }); });
  set('stop', () => { if (currentClip) stopPlayback(); });
}
document.addEventListener('visibilitychange', () => {
  // 背面に回っても再生は止めない。前面復帰時は即座に状態を再同期する。
  if (!document.hidden) {
    monitorTick();
    if (pausedInBackground && IS_MOBILE_UA) {
      toast('背面で再生が止まりました。スマホではブラウザの「PC版サイト」をONにするとバックグラウンド再生できます');
    }
    pausedInBackground = false;
    if (intendedPlaying) ensureWakeLock();
  }
});

// Wake Lock: 前面再生中に画面がスリープして止まるのを防ぐ
let wakeLock = null;
async function ensureWakeLock() {
  if (document.hidden || wakeLock) return;
  try {
    wakeLock = await navigator.wakeLock?.request('screen');
    wakeLock?.addEventListener('release', () => { wakeLock = null; });
  } catch { /* 非対応・拒否時は無視 */ }
}
function releaseWakeLock() {
  try { wakeLock?.release(); } catch { /* noop */ }
  wakeLock = null;
}

// ================= ライブラリ描画 =================
function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
}
function thumb(videoId) {
  const img = el('img', 'thumb');
  img.src = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  img.alt = '';
  img.loading = 'lazy';
  return img;
}
function iconSvg(name) {
  return `<svg class="icon" aria-hidden="true"><use href="#icon-${name}"></use></svg>`;
}
function actionBtn(label, title, onClick, className) {
  const isIcon = label.startsWith('icon:');
  const b = el('button', isIcon ? `icon-btn ${className ?? ''}`.trim() : className);
  b.type = 'button';
  b.title = title;
  b.setAttribute('aria-label', title);
  if (isIcon) b.innerHTML = iconSvg(label.slice(5));
  else b.textContent = label;
  b.addEventListener('click', onClick);
  return b;
}

function render() {
  $('count-clips').textContent = clips.length;
  $('count-drafts').textContent = drafts.length;
  $('tab-clips').setAttribute('aria-selected', activeTab === 'clips');
  $('tab-drafts').setAttribute('aria-selected', activeTab === 'drafts');
  $('clip-list').hidden = activeTab !== 'clips';
  $('draft-list').hidden = activeTab !== 'drafts';
  $('empty-clips').hidden = !(activeTab === 'clips' && clips.length === 0);
  $('empty-drafts').hidden = !(activeTab === 'drafts' && drafts.length === 0);

  const list = $('clip-list');
  list.replaceChildren();
  clips.forEach((clip, i) => {
    const li = el('li', 'item');
    li.dataset.id = clip.id;
    const check = el('input');
    check.type = 'checkbox';
    check.checked = selected.has(clip.id);
    check.setAttribute('aria-label', '選択');
    check.addEventListener('change', () => {
      check.checked ? selected.add(clip.id) : selected.delete(clip.id);
      renderSelectionBar();
    });
    const handle = el('span', 'drag-handle');
    handle.innerHTML = iconSvg('grip');
    handle.title = 'ドラッグで並び替え';
    handle.draggable = true;
    handle.addEventListener('dragstart', e => {
      e.dataTransfer.setData('text/plain', clip.id);
      e.dataTransfer.effectAllowed = 'move';
    });
    li.addEventListener('dragover', e => { e.preventDefault(); li.classList.add('drag-over'); });
    li.addEventListener('dragleave', () => li.classList.remove('drag-over'));
    li.addEventListener('drop', async e => {
      e.preventDefault();
      li.classList.remove('drag-over');
      const fromId = e.dataTransfer.getData('text/plain');
      await moveClip(fromId, i);
    });
    const meta = el('div', 'meta');
    meta.append(
      el('div', 'title', clip.title),
      el('div', 'sub', `${formatTime(clip.startTime)} – ${formatTime(clip.endTime)}（${formatTime(clip.endTime - clip.startTime)}）`),
    );
    const actions = el('div', 'actions');
    actions.append(
      actionBtn('icon:play', 'このクリップから再生', () => startQueue(clips, { startId: clip.id, scope: 'all' })),
      actionBtn('icon:chevron-up', '上へ', () => moveClip(clip.id, i - 1)),
      actionBtn('icon:chevron-down', '下へ', () => moveClip(clip.id, i + 1)),
      actionBtn('icon:edit', '区間を編集', () => openEdit('clip', clip)),
      actionBtn('icon:trash', '削除', () => deleteClips([clip.id]), 'danger'),
    );
    li.append(check, handle, thumb(clip.videoId), meta, actions);
    list.append(li);
  });

  const dlist = $('draft-list');
  dlist.replaceChildren();
  for (const draft of drafts) {
    const li = el('li', 'item draft');
    const meta = el('div', 'meta');
    meta.append(el('div', 'title', draft.title), el('div', 'sub', draft.url));
    const actions = el('div', 'actions');
    actions.append(
      actionBtn('区間を設定', '開始・終了時間を指定してクリップ化', () => openEdit('draft', draft), 'primary'),
      actionBtn('icon:trash', '下書きを削除', async () => {
        if (!confirm(`下書き「${draft.title}」を削除しますか？`)) return;
        await db.deleteDraft(draft.id);
        await refresh();
        notifyDataChanged();
      }, 'danger'),
    );
    li.append(thumb(draft.videoId), meta, actions);
    dlist.append(li);
  }
  renderSelectionBar();
  renderPlayingHighlight();
}

function renderPlayingHighlight() {
  document.querySelectorAll('#clip-list .item').forEach(li => {
    li.classList.toggle('playing', !!currentClip && li.dataset.id === currentClip.id && !editMode);
  });
}

function renderSelectionBar() {
  selected = new Set([...selected].filter(id => clips.some(c => c.id === id)));
  $('selection-bar').hidden = selected.size === 0;
  $('selection-count').textContent = `${selected.size}件選択中`;
}

async function refresh({ fromOtherTab = false } = {}) {
  [clips, drafts] = await Promise.all([db.listClips(), db.listDrafts()]);
  if (!fromOtherTab) syncQueueSource();
  else syncQueueSource();
  render();
}

async function moveClip(id, toIndex) {
  const from = clips.findIndex(c => c.id === id);
  if (from < 0 || toIndex < 0 || toIndex >= clips.length || from === toIndex) return;
  const ids = clips.map(c => c.id);
  ids.splice(toIndex, 0, ids.splice(from, 1)[0]);
  await db.reorderClips(ids);
  await refresh();
  notifyDataChanged();
}

async function deleteClips(ids) {
  const targets = clips.filter(c => ids.includes(c.id));
  if (!targets.length) return;
  if (!confirm(`${targets.length}件のクリップを削除しますか？`)) return;
  const deletingCurrent = currentClip && ids.includes(currentClip.id) && queue && !editMode;
  for (const id of ids) await db.deleteClip(id);
  ids.forEach(id => selected.delete(id));
  if (queue) {
    ids.filter(id => id !== currentClip?.id).forEach(id => queue.remove(id));
  }
  await refresh();
  notifyDataChanged();
  if (deletingCurrent) {
    // 再生中クリップの削除: 切り替えて次へ（7.2）
    transitionTo(queue.removeCurrentAndAdvance(), { manual: false });
  } else {
    syncQueueSource();
  }
  toast('削除しました');
}

// ================= 編集（仕様 4） =================
async function openEdit(kind, item) {
  const resumeQueue = !!(queue && currentClip && currentClip.id === item.id && kind === 'clip');
  editMode = { kind, id: item.id, videoId: item.videoId, title: item.title, resumeQueue };
  $('edit-panel').hidden = false;
  $('edit-title').textContent = kind === 'draft' ? '区間を設定してクリップ化' : 'クリップを編集';
  $('edit-video-title').textContent = item.title;
  $('edit-error').textContent = '';
  $('edit-start').value = kind === 'clip' ? formatTime(item.startTime) : '0:00';
  $('edit-end').value = kind === 'clip' ? formatTime(item.endTime) : '';
  $('edit-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  // 編集中は範囲制限を無効化（4.3）。再生中クリップ自身の編集なら再生は止めない。
  if (!resumeQueue) {
    generation++;
    killOutgoing();
    incomingFadeInEff = null;
    currentClip = null;
    queue = null;
    $('now-playing').textContent = item.title;
    $('player-placeholder').hidden = true;
    try {
      await ensurePlayer();
      const start = kind === 'clip' ? item.startTime : 0;
      if (loadedVideoId === item.videoId) {
        player.seekTo(start, true);
        player.pauseVideo();
      } else {
        player.cueVideoById({ videoId: item.videoId, startSeconds: start });
        setLoadedVideoId(item.videoId);
      }
      try { player.setVolume(settings.volume); } catch { /* noop */ }
      setState('PAUSED');
    } catch (err) { toast(err.message); }
  }
}

function exitEditMode({ restore = true } = {}) {
  if (!editMode) return;
  const wasResume = editMode.resumeQueue;
  editMode = null;
  $('edit-panel').hidden = true;
  if (restore && wasResume && currentClip && player) {
    // 旧スナショットの範囲に戻す。範囲外なら次へ進む。
    let t = 0;
    try { t = player.getCurrentTime(); } catch { /* noop */ }
    if (t >= currentClip.endTime) advanceAuto('range');
    else if (t < currentClip.startTime - 0.5) player.seekTo(currentClip.startTime, true);
    setState(player.getPlayerState() === 1 ? 'PLAYING' : 'PAUSED');
  } else if (restore) {
    try { player?.pauseVideo(); } catch { /* noop */ }
    setState('IDLE');
    $('now-playing').textContent = '—';
  }
}

function readEditRange() {
  const startTime = parseTimeInput($('edit-start').value);
  const endTime = parseTimeInput($('edit-end').value);
  const err = validateClipRange(startTime, endTime);
  if (err) { $('edit-error').textContent = err; return null; }
  $('edit-error').textContent = '';
  return { startTime, endTime };
}

$('btn-set-start').addEventListener('click', () => {
  if (player) $('edit-start').value = formatTime(player.getCurrentTime());
});
$('btn-set-end').addEventListener('click', () => {
  if (player) $('edit-end').value = formatTime(player.getCurrentTime());
});
$('btn-edit-preview').addEventListener('click', async () => {
  const range = readEditRange();
  if (!range || !editMode) return;
  await ensurePlayer();
  if (loadedVideoId !== editMode.videoId) {
    player.loadVideoById({ videoId: editMode.videoId, startSeconds: range.startTime });
    setLoadedVideoId(editMode.videoId);
  } else {
    player.seekTo(range.startTime, true);
    player.playVideo();
  }
});
$('btn-edit-cancel').addEventListener('click', () => exitEditMode());
$('btn-edit-save').addEventListener('click', async () => {
  if (!editMode) return;
  const range = readEditRange();
  if (!range) return;
  let duration = 0;
  try { duration = player?.getDuration() ?? 0; } catch { /* noop */ }
  if (duration > 0 && range.endTime > duration) {
    // 警告するが保存はできる（4.2）
    if (!confirm(`終了時間（${formatTime(range.endTime)}）が動画の長さ（${formatTime(duration)}）を超えています。このまま保存しますか？`)) return;
  }
  const now = Date.now();
  if (editMode.kind === 'draft') {
    const clip = {
      id: crypto.randomUUID(),
      videoId: editMode.videoId,
      url: canonicalUrl(editMode.videoId),
      title: editMode.title,
      ...range,
      createdAt: now, updatedAt: now,
      sortOrder: clips.reduce((m, c) => Math.max(m, (c.sortOrder ?? 0) + 1), 0),
    };
    await db.convertDraftToClip(editMode.id, clip);
    toast('クリップとして保存しました');
    activeTab = 'clips';
  } else {
    const existing = clips.find(c => c.id === editMode.id);
    if (existing) {
      await db.putClip({ ...existing, ...range, updatedAt: now });
      toast('保存しました（再生中の場合は次回再生から反映されます）');
    }
  }
  exitEditMode();
  await refresh();
  notifyDataChanged();
});

// ================= コントロール =================
$('btn-play').addEventListener('click', async () => {
  $('autoplay-hint').hidden = true;
  if (editMode) {
    await ensurePlayer();
    player.getPlayerState() === 1 ? player.pauseVideo() : player.playVideo();
    return;
  }
  if (!queue || !currentClip) { startQueue(clips, { scope: 'all' }); return; }
  await ensurePlayer();
  if (appState === 'PLAYING' || appState === 'BUFFERING' ||
      (appState === 'LOADING' && intendedPlaying)) {
    intendedPlaying = false;
    player.pauseVideo();
    try { outgoing?.player.pauseVideo(); } catch { /* noop */ }
      releaseWakeLock();
    setState('PAUSED');
  } else if (appState === 'STOPPED') {
    intendedPlaying = true;
    player.seekTo(currentClip.startTime, true);
    player.playVideo();
    setState('LOADING');
  } else {
    intendedPlaying = true;
    player.playVideo();
    try { outgoing?.player.playVideo(); } catch { /* noop */ }
    setState('LOADING');
  }
});
$('btn-stop').addEventListener('click', () => {
  if (editMode) { player?.pauseVideo(); return; }
  if (currentClip) stopPlayback();
});
$('btn-next').addEventListener('click', () => {
  if (queue && !editMode) transitionTo(queue.nextManual(), { manual: true });
});
$('btn-prev').addEventListener('click', () => {
  if (queue && !editMode) transitionTo(queue.prevManual(), { manual: true });
});
$('btn-play-all').addEventListener('click', () => startQueue(clips, { scope: 'all' }));

// キーボード: スペース=再生/一時停止、→=次の曲、←=前の曲。
// 入力欄・スライダー操作中とダイアログ表示中は邪魔しない。
document.addEventListener('keydown', e => {
  if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
  const t = e.target;
  if (t instanceof HTMLElement &&
      (t.matches('input, textarea, select') || t.isContentEditable)) return;
  if (document.querySelector('dialog[open]')) return;
  if (e.code === 'Space') {
    e.preventDefault();
    if (t instanceof HTMLElement) t.blur();
    $('btn-play').click();
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    $('btn-next').click();
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    $('btn-prev').click();
  }
});
// フォーカス中のボタンがスペースkeyupで二重発火しないようにする
document.addEventListener('keyup', e => {
  const t = e.target;
  if (e.code !== 'Space') return;
  if (t instanceof HTMLElement &&
      (t.matches('input, textarea, select') || t.isContentEditable)) return;
  e.preventDefault();
});
$('btn-play-selected').addEventListener('click', () => {
  startQueue(clips.filter(c => selected.has(c.id)), { scope: 'selected' });
});
$('btn-delete-selected').addEventListener('click', () => deleteClips([...selected]));
$('btn-clear-selection').addEventListener('click', () => { selected.clear(); render(); });
$('tab-clips').addEventListener('click', () => { activeTab = 'clips'; render(); });
$('tab-drafts').addEventListener('click', () => { activeTab = 'drafts'; render(); });
$('seek').addEventListener('input', e => {
  setRangeProgress(e.target);
  if (!player || !currentClip || editMode) return;
  const ratio = Number(e.target.value) / 1000;
  killOutgoing();
  incomingFadeInEff = null;
  player.seekTo(currentClip.startTime + ratio * (currentClip.endTime - currentClip.startTime), true);
});

function reflectSettings() {
  $('fade-in').value = settings.fadeIn;
  $('fade-out').value = settings.fadeOut;
  $('volume').value = settings.volume;
  setRangeProgress($('volume'));
  $('volume-label').textContent = `${settings.volume}%`;
  $('btn-repeat').dataset.mode = settings.repeat;
  $('btn-shuffle').setAttribute('aria-pressed', String(settings.shuffle));
  $('repeat-label').textContent = settings.repeat.toUpperCase();
  $('btn-repeat').title = `リピート: ${settings.repeat.toUpperCase()}`;
}
let saveTimer = null;
function persistSettings() {
  reflectSettings();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => db.saveSettings(settings), 250);
}
$('fade-in').addEventListener('input', e => { settings.fadeIn = clamp(e.target.value, 0, 30); persistSettings(); });
$('fade-out').addEventListener('input', e => { settings.fadeOut = clamp(e.target.value, 0, 30); persistSettings(); });
$('volume').addEventListener('input', e => {
  settings.volume = clamp(e.target.value, 0, 100);
  persistSettings();
  if (editMode && player) { try { player.setVolume(settings.volume); } catch { /* noop */ } }
  else if (player && currentClip) applyVolumeAt(player.getCurrentTime());
});
$('btn-repeat').addEventListener('click', () => {
  settings.repeat = { off: 'all', all: 'one', one: 'off' }[settings.repeat];
  queue?.setRepeat(settings.repeat);
  persistSettings();
  toast(`リピート: ${settings.repeat.toUpperCase()}`);
});
$('btn-shuffle').addEventListener('click', () => {
  settings.shuffle = !settings.shuffle;
  persistSettings();
  toast(`シャッフル: ${settings.shuffle ? 'ON' : 'OFF'}`);
  if (queue && currentClip && !editMode) {
    // 再生中は現在クリップを起点にキューを作り直す
    const list = queueScope === 'all' ? clips : clips.filter(c => queueIds.has(c.id));
    queue = new PlayQueue(list, { shuffle: settings.shuffle, repeat: settings.repeat, startId: currentClip.id });
  }
});

// ================= 手動追加（拡張機能なしでも試せるように） =================
$('manual-add').addEventListener('submit', async e => {
  e.preventDefault();
  const url = $('manual-url').value.trim();
  const videoId = extractVideoId(url);
  if (!videoId) { toast('YouTubeのURLとして認識できませんでした'); return; }
  let title = videoId;
  try {
    const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl(videoId))}&format=json`);
    if (res.ok) title = (await res.json()).title || videoId;
  } catch { /* タイトル取得失敗でも登録は続行（2.8） */ }
  const reg = validateRegistration({
    id: crypto.randomUUID(), videoId, url: canonicalUrl(videoId), title, createdAt: Date.now(),
  });
  await db.receiveRegistration(reg);
  $('manual-url').value = '';
  activeTab = 'drafts';
  await refresh();
  notifyDataChanged();
  toast('下書きに追加しました');
});

// ================= 拡張機能ブリッジ（仕様 2.3 / 2.6 / 11） =================
function postToExtension(msg) {
  window.postMessage({ ns: NS, version: 1, ...msg }, location.origin);
}
window.addEventListener('message', async e => {
  if (e.origin !== location.origin || e.source !== window) return;
  const data = e.data;
  if (!data || data.ns !== NS || data.version !== 1) return;
  if (data.type === 'hello') {
    $('ext-status').classList.add('connected');
    $('ext-status-text').textContent = '拡張機能 接続中';
    postToExtension({ type: 'ready' });
  } else if (data.type === 'register') {
    $('ext-status').classList.add('connected');
    $('ext-status-text').textContent = '拡張機能 接続中';
    const reg = validateRegistration(data.payload);
    if (!reg) {
      // 不正データは保存しない。無限再送を避けるため rejected で受領確認する。
      if (typeof data.payload?.id === 'string') {
        postToExtension({ type: 'ack', id: data.payload.id, status: 'rejected' });
      }
      return;
    }
    try {
      const status = await db.receiveRegistration(reg);
      // IndexedDB保存成功後にのみ ack（2.3 手順8）。再送時は duplicate で ack。
      postToExtension({ type: 'ack', id: reg.id, status });
      if (status === 'stored') {
        toast(`プレイヤーに追加しました: ${reg.title}`);
        await refresh();
        notifyDataChanged();
      }
    } catch (err) {
      // ack を返さなければ拡張機能側が保持して再送する
      console.error('登録保存に失敗', err);
    }
  }
});

// ================= JSON 入出力（仕様 9） =================
$('btn-export').addEventListener('click', () => {
  const data = {
    schemaVersion: SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    clips: clips.map(({ sortOrder, ...c }) => c), // 並び順は配列順で表現
    settings: { ...settings },
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `yt-clip-player-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  toast('エクスポートしました（下書き・受信履歴は含みません）');
});
$('btn-import').addEventListener('click', () => $('file-import').click());
$('file-import').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  let parsed;
  try { parsed = JSON.parse(await file.text()); }
  catch { toast('JSONとして読み込めませんでした'); return; }
  const validated = validateExportData(parsed);
  if (validated.error) { toast(validated.error); return; }
  pendingImport = validated;
  const { duplicates } = planImport(clips, validated.clips, () => crypto.randomUUID());
  $('import-summary').textContent =
    `${validated.clips.length}件のクリップと設定（フェード/音量/再生モード/リピート）をインポートします。`;
  $('import-duplicates').replaceChildren();
  if (duplicates.length) {
    $('import-duplicates').append(el('p', null,
      `重複候補が${duplicates.length}件あります（同一動画・同一時間範囲）:`));
    for (const d of duplicates.slice(0, 20)) {
      $('import-duplicates').append(el('div', null,
        `・${d.imported.title}（${formatTime(d.imported.startTime)} – ${formatTime(d.imported.endTime)}）`));
    }
  }
  $('import-skip-row').hidden = duplicates.length === 0;
  $('import-dialog').showModal();
});
$('btn-import-cancel').addEventListener('click', () => { pendingImport = null; $('import-dialog').close(); });
$('btn-import-confirm').addEventListener('click', async () => {
  if (!pendingImport) return;
  const mode = document.querySelector('input[name="import-mode"]:checked').value;
  const skipDup = $('import-skip-duplicates').checked;
  const base = mode === 'replace' ? [] : clips;
  const { toAdd } = planImport(base, pendingImport.clips, () => crypto.randomUUID());
  const finalClips = (mode === 'merge' && skipDup) ? toAdd.filter(c => !c.isDuplicate) : toAdd;
  await db.importClips(finalClips.map(({ isDuplicate, ...c }) => c), pendingImport.settings, mode);
  settings = { ...settings, ...pendingImport.settings };
  reflectSettings();
  pendingImport = null;
  $('import-dialog').close();
  await refresh();
  notifyDataChanged();
  toast(`${finalClips.length}件をインポートしました`);
});

// スマホで「PC版サイト」表示にすると、レイアウト幅が約980pxに固定されて
// 全体が縮小され小さく見える。タッチ端末なのにレイアウト幅が実画面幅より
// 大きい状態を検出し、zoomで等倍相当に戻す。
let phoneZoomScreenWidth = null;
function adjustDesktopOnPhone() {
  const coarse = window.matchMedia('(pointer: coarse)').matches;
  const layoutWidth = window.innerWidth;
  const screenWidth = window.screen?.width || 0;
  if (document.body.classList.contains('desktop-on-phone')) {
    // zoom適用後はinnerWidthが変わるため、画面幅が変わったとき（回転等）だけ再判定
    if (screenWidth === phoneZoomScreenWidth) return;
    document.body.classList.remove('desktop-on-phone');
    phoneZoomScreenWidth = null;
    requestAnimationFrame(adjustDesktopOnPhone);
    return;
  }
  if (coarse && screenWidth > 0 && screenWidth <= 700 && layoutWidth > screenWidth * 1.3) {
    const zoom = Math.min(layoutWidth / screenWidth, 3.5);
    document.body.style.setProperty('--phone-zoom', String(zoom));
    document.body.classList.add('desktop-on-phone');
    phoneZoomScreenWidth = screenWidth;
  }
}

// ================= 初期化 =================
(async function init() {
  settings = await db.getSettings(DEFAULT_SETTINGS);
  reflectSettings();
  await refresh();
  db.requestPersistence(); // 仕様 10
  postToExtension({ type: 'ready' }); // 起動順序が前後しても取りこぼさない（2.6）
  setInterval(() => postToExtension({ type: 'ready' }), 5000);
  reflectDeckZIndex();
  setupMediaSession();
  ensureDeck(0).catch(() => {}); // 初回再生を操作起点のまま開始できるよう先読み
  adjustDesktopOnPhone();
  window.addEventListener('resize', adjustDesktopOnPhone);
  window.addEventListener('orientationchange', () => setTimeout(adjustDesktopOnPhone, 300));
  if (IS_MOBILE_UA && localStorage.getItem('ytcp-dismiss-mobile-banner') !== '1') {
    $('mobile-bg-banner').hidden = false;
  }
  $('btn-dismiss-banner').addEventListener('click', () => {
    $('mobile-bg-banner').hidden = true;
    localStorage.setItem('ytcp-dismiss-mobile-banner', '1');
  });
  setState('IDLE');
})();
