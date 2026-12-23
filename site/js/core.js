// YouTube区間プレイヤー コアロジック（DOM / IndexedDB / Player API 非依存）
// 仕様書 v3.3 のうち、単体テスト可能な純粋ロジックをここに集約する。

export const SCHEMA_VERSION = 1;
export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/** URL または生の videoId から videoId を取り出す。取れなければ null。 */
export function extractVideoId(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (VIDEO_ID_RE.test(s)) return s;
  let u;
  try { u = new URL(s); } catch { return null; }
  const host = u.hostname.replace(/^www\.|^m\.|^music\./, '');
  if (host === 'youtu.be') {
    const id = u.pathname.split('/').filter(Boolean)[0];
    return VIDEO_ID_RE.test(id ?? '') ? id : null;
  }
  if (host !== 'youtube.com' && host !== 'youtube-nocookie.com') return null;
  const v = u.searchParams.get('v');
  if (VIDEO_ID_RE.test(v ?? '')) return v;
  const parts = u.pathname.split('/').filter(Boolean);
  if (['shorts', 'live', 'embed', 'v', 'clip'].includes(parts[0])) {
    return VIDEO_ID_RE.test(parts[1] ?? '') ? parts[1] : null;
  }
  return null;
}

export function canonicalUrl(videoId) {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

/**
 * 時間入力をパースする。対応形式: HH:MM:SS / MM:SS / 秒数（小数可）。
 * 不正なら null。
 */
export function parseTimeInput(input) {
  if (typeof input === 'number') return Number.isFinite(input) && input >= 0 ? input : null;
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const m = s.match(/^(?:(\d+):)?([0-5]?\d):([0-5]?\d(?:\.\d+)?)$/);
  if (!m) return null;
  const h = m[1] ? Number(m[1]) : 0;
  return h * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/** 秒 → "MM:SS"（1時間以上は "H:MM:SS"）。小数秒は切り捨て表示。 */
export function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  return `${h > 0 ? h + ':' : ''}${mm}:${String(s).padStart(2, '0')}`;
}

/** クリップ時間範囲の検証。問題なければ null、あれば理由文字列。 */
export function validateClipRange(startTime, endTime) {
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) return '開始・終了時間を入力してください';
  if (startTime < 0) return '開始時間は0以上にしてください';
  if (endTime <= startTime) return '終了時間は開始時間より後にしてください';
  return null;
}

/**
 * 短いクリップでは fadeIn+fadeOut が長さを超えたら比率を保って短縮する（仕様 6.4）。
 */
export function effectiveFades(clipLength, fadeIn, fadeOut) {
  const len = Math.max(0, clipLength);
  const fi = clamp(fadeIn, 0, 30);
  const fo = clamp(fadeOut, 0, 30);
  const sum = fi + fo;
  if (sum <= len || sum === 0) return { fadeIn: fi, fadeOut: fo };
  const scale = len / sum;
  return { fadeIn: fi * scale, fadeOut: fo * scale };
}

/**
 * 再生位置 t における音量（0〜100）。仕様 6.2 / 6.3 / 6.6:
 * 位置基準で計算するので一時停止・シークでもそのまま再計算できる。
 */
export function fadeVolume({ t, startTime, endTime, fadeIn, fadeOut, volume }) {
  const base = clamp(volume, 0, 100);
  const len = endTime - startTime;
  if (len <= 0) return 0;
  const eff = effectiveFades(len, fadeIn, fadeOut);
  let ratio = 1;
  if (eff.fadeIn > 0 && t < startTime + eff.fadeIn) {
    ratio = Math.min(ratio, clamp((t - startTime) / eff.fadeIn, 0, 1));
  }
  if (eff.fadeOut > 0 && t > endTime - eff.fadeOut) {
    ratio = Math.min(ratio, clamp((endTime - t) / eff.fadeOut, 0, 1));
  }
  return base * ratio;
}

/**
 * クロスフェード（重ね再生）の計算。
 * フェードイン/アウトは「動画を重ねる時間」: 次クリップは現在クリップの
 * 終了 overlap 秒前から再生を始め、2つの埋め込みが一時的に同時再生される。
 * overlap = max(現在側の実効フェードアウト, 次側の実効フェードイン)。
 * 例: イン・アウトとも2秒なら、曲Aの終わり2秒前から曲Bが流れ始める。
 */
export function crossfadePlan({ clipA, clipB, fadeIn, fadeOut }) {
  const lenA = Math.max(0, clipA.endTime - clipA.startTime);
  const lenB = Math.max(0, clipB.endTime - clipB.startTime);
  let fadeOutEff = effectiveFades(lenA, 0, fadeOut).fadeOut;
  let fadeInEff = effectiveFades(lenB, fadeIn, 0).fadeIn;
  // クリップ自体より長い重なりは連鎖遷移になるため、短い方の半分を上限にする
  const overlap = Math.min(Math.max(fadeOutEff, fadeInEff), lenA / 2, lenB / 2);
  if (overlap > 0) {
    fadeOutEff = Math.min(fadeOutEff, overlap);
    fadeInEff = Math.min(fadeInEff, overlap);
  }
  return { overlap, fadeInEff, fadeOutEff };
}

export function clamp(v, lo, hi) {
  v = Number(v);
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, v));
}

/** Fisher–Yates。avoidFirstId が先頭に来たら可能な限り避ける（仕様 5.5）。 */
export function shuffleBag(items, avoidFirstId = null, rng = Math.random) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  if (arr.length > 1 && avoidFirstId != null && arr[0].id === avoidFirstId) {
    const j = 1 + Math.floor(rng() * (arr.length - 1));
    [arr[0], arr[j]] = [arr[j], arr[0]];
  }
  return arr;
}

/**
 * 再生キュー（仕様 5.4〜5.8, 7.2〜7.4, 7.6）。
 *
 * - 構築時点のクリップ一覧をスナップショットとして保持する。
 *   再生中の追加・並び替え・編集は updateSource() で「次サイクル用」に渡す。
 * - 削除は remove() で即時反映する（以後の再生対象から外す）。
 * - 各操作は {type:'play'|'replay'|'stop', clip?} を返す。
 */
export class PlayQueue {
  constructor(clips, { shuffle = false, repeat = 'off', rng = Math.random, startId = null } = {}) {
    this.shuffle = shuffle;
    this.repeat = repeat; // 'off' | 'all' | 'one'
    this.rng = rng;
    this.source = clips.map(c => ({ ...c }));      // 次サイクルの元データ
    this.history = [];
    this.hPos = 0;
    this.order = this.#buildOrder(startId);
    this.pos = startId && !shuffle
      ? Math.max(0, this.order.findIndex(c => c.id === startId))
      : 0;
    this.history = this.current() ? [this.current()] : [];
    this.hPos = 0;
    this.errorIds = new Set(); // このサイクルで再生不能だったクリップ
  }

  #buildOrder(startId = null, avoidFirstId = null) {
    if (!this.shuffle) return this.source.map(c => ({ ...c }));
    if (startId) {
      const first = this.source.find(c => c.id === startId);
      const rest = this.source.filter(c => c.id !== startId);
      return first ? [{ ...first }, ...shuffleBag(rest, null, this.rng).map(c => ({ ...c }))]
                   : shuffleBag(this.source, avoidFirstId, this.rng).map(c => ({ ...c }));
    }
    return shuffleBag(this.source, avoidFirstId, this.rng).map(c => ({ ...c }));
  }

  current() {
    return this.history[this.hPos] ?? this.order[this.pos] ?? null;
  }

  get size() { return this.order.length; }

  /** 次サイクルから反映する一覧を渡す（追加・並び替え・編集）。 */
  updateSource(clips) {
    this.source = clips.map(c => ({ ...c }));
  }

  setRepeat(repeat) { this.repeat = repeat; }

  /** 削除の即時反映。現在再生中かどうかは呼び出し側が判断する。 */
  remove(id) {
    this.source = this.source.filter(c => c.id !== id);
    const cur = this.current();
    this.order = this.order.filter(c => c.id !== id);
    // 履歴からは削除済みを外す（現在位置より前を消すと hPos がずれるので補正）
    const removedBefore = this.history.slice(0, this.hPos).filter(c => c.id === id).length;
    this.history = this.history.filter((c, i) => c.id !== id || i === this.hPos);
    this.hPos -= removedBefore;
    if (cur && cur.id !== id) {
      const p = this.order.findIndex(c => c.id === cur.id);
      if (p >= 0) this.pos = p;
    }
    this.pos = Math.min(this.pos, Math.max(0, this.order.length - 1));
  }

  /**
   * 現在再生中のクリップを削除して次へ進む（仕様 7.2）。
   * 削除したクリップは履歴からも外し、以後再生されない。
   */
  removeCurrentAndAdvance() {
    const cur = this.current();
    if (!cur) return { type: 'stop' };
    this.source = this.source.filter(c => c.id !== cur.id);
    this.order = this.order.filter(c => c.id !== cur.id);
    this.history = this.history.filter(c => c.id !== cur.id);
    this.hPos = this.history.length - 1;
    this.errorIds.delete(cur.id);
    if (!this.order.length) return { type: 'stop' };
    if (this.pos < this.order.length) {
      this.#pushHistory(this.order[this.pos]);
      return { type: 'play', clip: this.order[this.pos] };
    }
    if (this.repeat !== 'off') return this.#newCycle();
    return { type: 'stop' };
  }

  #pushHistory(clip) {
    this.history = this.history.slice(0, this.hPos + 1);
    this.history.push(clip);
    this.hPos = this.history.length - 1;
  }

  #newCycle() {
    const lastId = this.current()?.id ?? null;
    this.order = this.#buildOrder(null, lastId);
    this.pos = 0;
    this.errorIds.clear();
    if (!this.order.length) return { type: 'stop' };
    this.#pushHistory(this.order[0]);
    return { type: 'play', clip: this.order[0] };
  }

  /** 履歴に次があればそれを、なければサイクルを進める共通処理。 */
  #advance({ wrap }) {
    if (this.hPos < this.history.length - 1) {
      this.hPos++;
      const clip = this.history[this.hPos];
      const p = this.order.findIndex(c => c.id === clip.id);
      if (p >= 0) this.pos = p;
      return { type: 'play', clip };
    }
    if (this.pos < this.order.length - 1) {
      this.pos++;
      this.#pushHistory(this.order[this.pos]);
      return { type: 'play', clip: this.order[this.pos] };
    }
    if (wrap) return this.#newCycle();
    return { type: 'stop' };
  }

  /** クリップが終了時間に到達した（自動遷移）。 */
  onEnded() {
    if (this.repeat === 'one' && this.current()) {
      return { type: 'replay', clip: this.current() };
    }
    return this.#advance({ wrap: this.repeat === 'all' });
  }

  /** 手動「次へ」。ONE でも次へ進む（仕様 5.6）。末尾では OFF のみ停止。 */
  nextManual() {
    return this.#advance({ wrap: this.repeat !== 'off' });
  }

  /** 手動「前へ」。シャッフル時は履歴を辿る（仕様 5.8）。先頭では再読み込み。 */
  prevManual() {
    if (this.shuffle) {
      if (this.hPos > 0) {
        this.hPos--;
        const clip = this.history[this.hPos];
        const p = this.order.findIndex(c => c.id === clip.id);
        if (p >= 0) this.pos = p;
        return { type: 'play', clip };
      }
      return this.current() ? { type: 'replay', clip: this.current() } : { type: 'stop' };
    }
    if (this.pos > 0) {
      this.pos--;
      this.#pushHistory(this.order[this.pos]);
      return { type: 'play', clip: this.order[this.pos] };
    }
    return this.current() ? { type: 'replay', clip: this.current() } : { type: 'stop' };
  }

  /**
   * 再生不能エラー（仕様 7.6）。ONE を無視して次へ。
   * サイクル内の全クリップが失敗したら停止し、無限ループを防ぐ。
   */
  onError() {
    const cur = this.current();
    if (cur) this.errorIds.add(cur.id);
    const remaining = this.order.filter(c => !this.errorIds.has(c.id));
    if (!remaining.length) return { type: 'stop', reason: 'all-error' };
    // 履歴の先に未失敗があればそちらへ、なければ order を前方→巻き戻しで探す
    for (let i = this.hPos + 1; i < this.history.length; i++) {
      if (!this.errorIds.has(this.history[i].id)) {
        this.hPos = i;
        const p = this.order.findIndex(c => c.id === this.history[i].id);
        if (p >= 0) this.pos = p;
        return { type: 'play', clip: this.history[i] };
      }
    }
    for (let step = 1; step <= this.order.length; step++) {
      const idx = (this.pos + step) % this.order.length;
      if (!this.errorIds.has(this.order[idx].id)) {
        // サイクルを跨いだらエラー記録をリセット（新しい試行サイクル）
        if (idx <= this.pos) this.errorIds.clear();
        this.pos = idx;
        this.#pushHistory(this.order[idx]);
        return { type: 'play', clip: this.order[idx] };
      }
    }
    return { type: 'stop', reason: 'all-error' };
  }

  /** 自動遷移で次に再生するものがあるか（クロスフェード開始判定用）。 */
  hasNextAuto() {
    if (!this.current()) return false;
    if (this.repeat === 'one' || this.repeat === 'all') return this.order.length > 0;
    return this.hPos < this.history.length - 1 || this.pos < this.order.length - 1;
  }

  /**
   * 次に再生されるクリップの先読み（状態は変えない）。
   * シャッフルの新サイクル先頭など、進めるまで確定しない場合は null。
   */
  peekNextClip() {
    if (!this.hasNextAuto()) return null;
    if (this.repeat === 'one') return this.current();
    if (this.hPos < this.history.length - 1) return this.history[this.hPos + 1];
    if (this.pos < this.order.length - 1) return this.order[this.pos + 1];
    if (!this.shuffle && this.repeat === 'all' && this.source.length) return this.source[0];
    return null;
  }

  /** 特定クリップへ直接ジャンプ（ライブラリ選択）。 */
  jumpTo(id) {
    const clip = this.order.find(c => c.id === id) ?? this.source.find(c => c.id === id);
    if (!clip) return { type: 'stop' };
    const p = this.order.findIndex(c => c.id === id);
    if (p >= 0) this.pos = p;
    this.#pushHistory({ ...clip });
    return { type: 'play', clip: this.current() };
  }
}

/**
 * 拡張機能からの登録データ検証（仕様 11）。
 * 正規化した {id, videoId, url, title, createdAt} か、不正なら null。
 */
export function validateRegistration(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const { id, videoId, url, title, createdAt, startTime, endTime } = payload;
  if (typeof id !== 'string' || id.length < 8 || id.length > 128) return null;
  if (!VIDEO_ID_RE.test(videoId ?? '')) return null;
  if (typeof url !== 'string' || extractVideoId(url) !== videoId) return null;
  if (title != null && (typeof title !== 'string' || title.length > 500)) return null;
  const ts = typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : Date.now();
  const reg = {
    id,
    videoId,
    url: canonicalUrl(videoId),
    title: (title && title.trim()) || videoId,
    createdAt: ts,
  };
  // 範囲が両方指定されていればクリップとして、無ければ下書きとして受信する。
  // 片方だけ・不正な範囲は登録自体を拒否する。
  if (startTime != null || endTime != null) {
    if (validateClipRange(startTime, endTime)) return null;
    reg.startTime = startTime;
    reg.endTime = endTime;
  }
  return reg;
}

/** エクスポート JSON の検証（仕様 9.3）。問題なければ正規化データ、あれば {error}。 */
export function validateExportData(data) {
  if (!data || typeof data !== 'object') return { error: 'JSONの形式が不正です' };
  if (data.schemaVersion !== SCHEMA_VERSION) {
    return { error: `未対応のスキーマバージョンです（${data.schemaVersion}）` };
  }
  if (!Array.isArray(data.clips)) return { error: 'clips がありません' };
  const clips = [];
  for (const c of data.clips) {
    if (!c || !VIDEO_ID_RE.test(c.videoId ?? '')) return { error: '不正な videoId を含むクリップがあります' };
    const err = validateClipRange(c.startTime, c.endTime);
    if (err) return { error: `クリップの時間範囲が不正です: ${err}` };
    clips.push({
      id: typeof c.id === 'string' && c.id ? c.id : null,
      videoId: c.videoId,
      url: canonicalUrl(c.videoId),
      title: typeof c.title === 'string' && c.title ? c.title.slice(0, 500) : c.videoId,
      startTime: c.startTime,
      endTime: c.endTime,
      createdAt: Number.isFinite(c.createdAt) ? c.createdAt : Date.now(),
      updatedAt: Number.isFinite(c.updatedAt) ? c.updatedAt : Date.now(),
    });
  }
  const s = data.settings ?? {};
  return {
    clips,
    settings: {
      fadeIn: clamp(s.fadeIn ?? 1, 0, 30),
      fadeOut: clamp(s.fadeOut ?? 2, 0, 30),
      volume: clamp(s.volume ?? 100, 0, 100),
      shuffle: !!s.shuffle,
      repeat: ['off', 'all', 'one'].includes(s.repeat) ? s.repeat : 'off',
    },
  };
}

/**
 * インポート計画（仕様 9.2）: ID重複は再生成、同一 videoId+時間範囲は重複候補として列挙。
 */
export function planImport(existingClips, importedClips, idGen) {
  const existingIds = new Set(existingClips.map(c => c.id));
  const duplicates = [];
  const toAdd = [];
  for (const c of importedClips) {
    const dup = existingClips.find(e =>
      e.videoId === c.videoId &&
      Math.abs(e.startTime - c.startTime) < 0.001 &&
      Math.abs(e.endTime - c.endTime) < 0.001);
    if (dup) duplicates.push({ imported: c, existingId: dup.id });
    const id = c.id && !existingIds.has(c.id) ? c.id : idGen();
    existingIds.add(id);
    toAdd.push({ ...c, id, isDuplicate: !!dup });
  }
  return { toAdd, duplicates };
}
