// 実ブラウザE2E（要 puppeteer-core と Chrome。サイトを http://127.0.0.1:8765/ で配信しておくこと）
import puppeteer from 'puppeteer-core';

const EXT = '/home/hatch/workspace/youtube-clip-player/extension';
const SITE = 'http://127.0.0.1:8765/';
const log = (...a) => console.log('[e2e]', ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));



const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH, // 例: CHROME_PATH=/path/to/chrome node tests/e2e.mjs
  headless: true,
  args: [
    '--no-sandbox', '--disable-dev-shm-usage',
    '--autoplay-policy=no-user-gesture-required',
    `--disable-extensions-except=${EXT}`,
    `--load-extension=${EXT}`,
    '--window-size=1400,1000',
  ],
});
const results = [];
const check = (name, ok, extra = '') => { results.push([name, ok, extra]); log(ok ? 'PASS' : 'FAIL', name, extra); };

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1400, height: 1000 });
  page.on('console', m => { if (m.type() === 'error') log('page console error:', m.text()); });
  page.on('pageerror', e => log('pageerror:', e.message));
  page.on('dialog', async d => { log('dialog:', d.message()); await d.accept(); });

  await page.goto(SITE, { waitUntil: 'networkidle2', timeout: 30000 });
  check('ページ読み込み', (await page.title()).includes('区間プレイヤー'));

  // 拡張機能ブリッジ接続（content script 静的登録 localhost）
  await sleep(2500);
  const extStatus = await page.$eval('#ext-status-text', e => e.textContent);
  check('拡張機能ブリッジ接続', extStatus.includes('接続中'), extStatus);

  // 拡張機能SWから未送信データを投入 → サイトが下書き受信 → ackでキー削除
  const swTarget = await browser.waitForTarget(t => t.type() === 'service_worker', { timeout: 10000 }).catch(() => null);
  check('拡張機能Service Worker起動', !!swTarget, swTarget?.url() ?? '');
  if (swTarget) {
    const worker = await swTarget.worker();
    await worker.evaluate(async () => {
      await chrome.storage.local.set({
        'pending:e2e-reg-0001': {
          id: 'e2e-reg-0001', videoId: 'aqz-KE-bpKQ',
          url: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
          title: 'Big Buck Bunny (extension)', createdAt: Date.now(),
        },
      });
    });
    await sleep(3000);
    const draftCount = await page.$eval('#count-drafts', e => e.textContent);
    check('拡張機能経由で下書き受信', draftCount === '1', `drafts=${draftCount}`);
    const pendingLeft = await worker.evaluate(async () => {
      const all = await chrome.storage.local.get(null);
      return Object.keys(all).filter(k => k.startsWith('pending:'));
    });
    check('ack後に未送信キー削除', pendingLeft.length === 0, JSON.stringify(pendingLeft));

    // 再送（同じID）しても復活・重複しない
    await worker.evaluate(async () => {
      await chrome.storage.local.set({
        'pending:e2e-reg-0001': {
          id: 'e2e-reg-0001', videoId: 'aqz-KE-bpKQ',
          url: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
          title: 'Big Buck Bunny (extension)', createdAt: Date.now(),
        },
      });
    });
    await sleep(3000);
    const draftCount2 = await page.$eval('#count-drafts', e => e.textContent);
    check('再送で重複登録されない', draftCount2 === '1', `drafts=${draftCount2}`);
  }

  // 範囲付き登録（拡張機能パネルで区間指定した場合）は直接クリップになる
  if (swTarget) {
    const worker = await swTarget.worker();
    await worker.evaluate(async () => {
      await chrome.storage.local.set({
        'pending:e2e-reg-0002': {
          id: 'e2e-reg-0002', videoId: 'aqz-KE-bpKQ',
          url: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
          title: 'Big Buck Bunny (ranged)', createdAt: Date.now(),
          startTime: 30, endTime: 37,
        },
      });
    });
    await sleep(3000);
    check('範囲付き登録が直接クリップ化',
      (await page.$eval('#count-clips', e => e.textContent)) === '1' &&
      (await page.$eval('#count-drafts', e => e.textContent)) === '1');
  }

  // 下書き→クリップ変換
  await page.click('#tab-drafts');
  await sleep(500);
  const draftTitle = await page.$eval('#draft-list .title', e => e.textContent).catch(() => '');
  check('下書きタイトル表示', draftTitle.includes('Big Buck Bunny'), draftTitle);
  await page.evaluate(() => {
    [...document.querySelectorAll('#draft-list button')].find(b => b.textContent.includes('区間を設定')).click();
  });
  await sleep(2500);
  check('編集パネル表示', await page.$eval('#edit-panel', e => !e.hidden));
  await page.$eval('#edit-start', e => { e.value = '0:05'; });
  await page.$eval('#edit-end', e => { e.value = '0:12'; });
  await page.click('#btn-edit-save');
  await sleep(1000);
  const clipCount = await page.$eval('#count-clips', e => e.textContent);
  const clipSub = await page.$eval('#clip-list .sub', e => e.textContent).catch(() => '');
  check('下書き→クリップ変換', clipCount === '2' && clipSub.includes('0:30'), `clips=${clipCount} ${clipSub}`);

  // 2本目を手動追加（同一動画の別区間: 連続再生テスト）
  await page.type('#manual-url', 'https://www.youtube.com/watch?v=aqz-KE-bpKQ');
  await page.$eval('#manual-add button[type=submit]', e => e.click());
  await sleep(2500);
  await page.evaluate(() => {
    [...document.querySelectorAll('#draft-list button')].find(b => b.textContent.includes('区間を設定')).click();
  });
  await sleep(1500);
  await page.$eval('#edit-start', e => { e.value = '0:20'; });
  await page.$eval('#edit-end', e => { e.value = '0:27'; });
  await page.click('#btn-edit-save');
  await sleep(1000);
  check('2本目クリップ追加', (await page.$eval('#count-clips', e => e.textContent)) === '3');

  // すべて再生 → 1本目が再生され、終了で2本目へ自動遷移
  await page.click('#btn-play-all');
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    const st = await page.$eval('#player-state', e => e.textContent);
    if (st.includes('再生中')) break;
  }
  const state1 = await page.$eval('#player-state', e => e.textContent);
  // フェードイン1秒/アウト2秒 → 終了2秒前から次クリップと重なるはず
  let crossfaded = false;
  for (let i = 0; i < 15; i++) {
    const st = await page.$eval('#player-state', e => e.textContent);
    if (st.includes('クロスフェード中')) { crossfaded = true; break; }
    await sleep(500);
  }
  check('クロスフェード（2埋め込み重ね再生）開始', crossfaded);
  const time1 = await page.$eval('#time-current', e => e.textContent);
  const range1 = await page.$eval('#time-range', e => e.textContent);
  check('1本目再生中', state1.includes('再生中'), `state=${state1} t=${time1} range=${range1}`);
  await page.screenshot({ path: '/home/hatch/workspace/youtube-clip-player/tests/screenshot-playing.png' });

  // 1本目終了(0:12)まで待って2本目(0:20-)へ遷移するか
  let advanced = false;
  for (let i = 0; i < 20; i++) {
    await sleep(1000);
    const range = await page.$eval('#time-range', e => e.textContent);
    if (range.includes('0:20')) { advanced = true; break; }
  }
  const state2 = await page.$eval('#player-state', e => e.textContent);
  check('終了時間で次のクリップへ自動遷移', advanced, `state=${state2}`);

  // 一時停止
  await page.click('#btn-play');
  await sleep(800);
  const state3 = await page.$eval('#player-state', e => e.textContent);
  check('一時停止', state3.includes('一時停止'), state3);

  // リロードで永続化
  await page.reload({ waitUntil: 'networkidle2' });
  await sleep(1500);
  check('リロード後もクリップ保持', (await page.$eval('#count-clips', e => e.textContent)) === '3');

  // zenレイアウト: PCは左固定・右スクロール、スマホはプレイヤー固定＋リスト2行
  await page.screenshot({ path: 'tests/screenshot-site-desktop.png' });
  const layoutPc = await page.evaluate(() => {
    const lib = document.querySelector('.library-col');
    const playerTopBefore = document.getElementById('player-wrap').getBoundingClientRect().top;
    lib.scrollTop = 300;
    return {
      bodyOverflow: getComputedStyle(document.body).overflow,
      libOverflowY: getComputedStyle(lib).overflowY,
      playerTopBefore,
      playerTopAfter: document.getElementById('player-wrap').getBoundingClientRect().top,
      headerExists: !!document.querySelector('header'),
      playIcon: document.querySelector('#btn-play use')?.getAttribute('href'),
      pipAbsent: !document.getElementById('btn-pip'),
      iframeSrc: document.querySelector('#player-wrap iframe')?.src ?? '',
    };
  });
  check('PC: 左カラム固定・右カラムスクロール',
    layoutPc.libOverflowY === 'auto' &&
    layoutPc.playerTopBefore === layoutPc.playerTopAfter &&
    layoutPc.playerTopBefore > 30 && !layoutPc.headerExists &&
    layoutPc.pipAbsent,
    JSON.stringify(layoutPc));
  await page.evaluate(() => { document.querySelector('.library-col').scrollTop = 0; });
  await page.setViewport({ width: 412, height: 915, isMobile: true, hasTouch: true });
  await sleep(800);
  const layoutMobile = await page.evaluate(() => {
    const item = document.querySelector('#clip-list .item');
    const meta = item?.querySelector('.meta')?.getBoundingClientRect();
    const thumb = item?.querySelector('img.thumb')?.getBoundingClientRect();
    const actions = item?.querySelector('.actions')?.getBoundingClientRect();
    const lib = document.querySelector('.library-col');
    const playerTopBefore = document.getElementById('player-wrap').getBoundingClientRect().top;
    lib.scrollTop = 300;
    return {
      metaTop: meta?.top, thumbTop: thumb?.top, actionsTop: actions?.top,
      playerTopBefore,
      playerTopAfter: document.getElementById('player-wrap').getBoundingClientRect().top,
      libOverflowY: getComputedStyle(lib).overflowY,
    };
  });
  check('スマホ: プレイヤー固定＋リスト2行構成',
    layoutMobile.libOverflowY === 'auto' &&
    layoutMobile.playerTopBefore === layoutMobile.playerTopAfter &&
    layoutMobile.thumbTop > layoutMobile.metaTop + 10 &&
    Math.abs(layoutMobile.actionsTop - layoutMobile.thumbTop) < 24,
    JSON.stringify(layoutMobile));
  await page.evaluate(() => { document.querySelector('.library-col').scrollTop = 0; });
  await page.screenshot({ path: 'tests/screenshot-site-mobile.png' });
  await page.setViewport({ width: 1400, height: 1000 });
  await sleep(500);

  // バックグラウンド再生: 別タブを前面にしても再生と曲送りが続く
  await page.click('#btn-play-all');
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    const st = await page.$eval('#player-state', e => e.textContent);
    if (st.includes('再生中')) break;
  }
  const bgRangeBefore = await page.$eval('#time-range', e => e.textContent);
  const otherTab = await browser.newPage();
  await otherTab.goto('about:blank');
  await otherTab.bringToFront();
  await sleep(10000);
  const bgInfo = await page.evaluate(() => ({
    visibility: document.visibilityState,
    range: document.getElementById('time-range').textContent,
    state: document.getElementById('player-state').textContent,
  }));
  check('バックグラウンドでも曲送り継続',
    bgInfo.range !== bgRangeBefore && !bgInfo.state.includes('停止'),
    JSON.stringify({ before: bgRangeBefore, ...bgInfo }));
  await otherTab.close();
  await page.bringToFront();
  const embedSrc = await page.evaluate(() =>
    document.querySelector('#player-wrap iframe')?.src ?? '');
  check('埋め込みがcolor=white', embedSrc.includes('color=white'), embedSrc.slice(0, 90));
  await page.click('#btn-play').catch(() => {});
  await sleep(500);

  // スマホでPC版サイト表示（レイアウト幅980・実画面412・タッチ）の再現
  const phonePage = await browser.newPage();
  await phonePage.emulate({
    viewport: { width: 980, height: 1800, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  });
  await phonePage.evaluateOnNewDocument(() => {
    Object.defineProperty(window.screen, 'width', { get: () => 412 });
  });
  await phonePage.goto(SITE, { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  const phoneInfo = await phonePage.evaluate(() => ({
    cls: document.body.className,
    zoom: getComputedStyle(document.body).zoom,
    mainCols: getComputedStyle(document.querySelector('main')).gridTemplateColumns,
    coarse: matchMedia('(pointer: coarse)').matches,
    innerWidth: window.innerWidth,
  }));
  check('スマホPC版表示で拡大補正＋1カラム',
    phoneInfo.cls.includes('desktop-on-phone') && Number(phoneInfo.zoom) > 2,
    JSON.stringify(phoneInfo));
  await phonePage.screenshot({ path: 'tests/screenshot-phone-desktop.png' });
  await phonePage.close();

  // YouTubeページ内パネル: 2カラムでは右カラム上部、区間指定して登録できる
  const yt = await browser.newPage();
  await yt.setViewport({ width: 1400, height: 900 });
  await yt.goto('https://www.youtube.com/watch?v=aqz-KE-bpKQ', { waitUntil: 'domcontentloaded' }).catch(() => {});
  let panelInfo = null;
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    panelInfo = await yt.evaluate(() => {
      const host = document.getElementById('ytcp-panel-host');
      if (!host) return null;
      return {
        placement: host.dataset.placement,
        parentId: host.parentElement?.id,
        isFirst: host.parentElement?.firstElementChild === host,
        shadowText: host.shadowRoot?.textContent ?? '',
      };
    }).catch(() => null);
    if (panelInfo?.placement === 'right-column') break;
  }
  check('パネルが右カラム上部に配置',
    panelInfo?.placement === 'right-column' && panelInfo.isFirst &&
    panelInfo.shadowText.includes('今で設定') &&
    panelInfo.shadowText.includes('プレイヤーに追加'),
    JSON.stringify(panelInfo && { ...panelInfo, shadowText: panelInfo.shadowText.slice(0, 40) }));
  await yt.screenshot({ path: 'tests/screenshot-panel-wide.png' });

  // 「今で設定」がクリックと同時に反映される（定期更新なし）
  const nowSet = await yt.evaluate(() => {
    const v = document.querySelector('video');
    if (v) v.currentTime = 65;
    const root = document.getElementById('ytcp-panel-host').shadowRoot;
    root.getElementById('btn-set-start').click();
    return {
      value: root.getElementById('range-start').value,
      hasPosDisplay: !!root.getElementById('current-pos'),
    };
  });
  check('今で設定が即時反映（位置表示なし）',
    /^1:05/.test(nowSet.value) && !nowSet.hasPosDisplay, JSON.stringify(nowSet));

  // パネルから区間指定して登録 → サイト側にクリップが増える
  const clipsBefore = Number(await page.$eval('#count-clips', e => e.textContent));
  await yt.evaluate(() => {
    const root = document.getElementById('ytcp-panel-host').shadowRoot;
    root.getElementById('range-start').value = '0:40';
    root.getElementById('range-start').dispatchEvent(new Event('input'));
    root.getElementById('range-end').value = '0:47';
    root.getElementById('range-end').dispatchEvent(new Event('input'));
    root.getElementById('btn-register').click();
  });
  let panelRegistered = false;
  for (let i = 0; i < 20; i++) {
    await sleep(1000);
    const n = Number(await page.$eval('#count-clips', e => e.textContent).catch(() => clipsBefore));
    if (n === clipsBefore + 1) { panelRegistered = true; break; }
  }
  const panelStatus = await yt.evaluate(() =>
    document.getElementById('ytcp-panel-host')?.shadowRoot?.getElementById('status')?.textContent ?? '');
  check('パネルから区間登録がサイトに届く', panelRegistered, `status=${panelStatus}`);

  // 狭幅（1カラム）ではプレイヤー直下・タイトル上へ移動
  await yt.setViewport({ width: 700, height: 1000 });
  let narrowInfo = null;
  for (let i = 0; i < 15; i++) {
    await sleep(1000);
    narrowInfo = await yt.evaluate(() => {
      const host = document.getElementById('ytcp-panel-host');
      if (!host) return null;
      const below = document.querySelector('#below');
      return {
        placement: host.dataset.placement,
        beforeBelow: below ? host.nextElementSibling === below || host.compareDocumentPosition(below) & Node.DOCUMENT_POSITION_FOLLOWING : null,
        parentId: host.parentElement?.id,
      };
    }).catch(() => null);
    if (narrowInfo?.placement === 'under-player') break;
  }
  check('1カラムではプレイヤー直下に配置',
    narrowInfo?.placement === 'under-player' && !!narrowInfo.beforeBelow,
    JSON.stringify(narrowInfo));
  await yt.screenshot({ path: 'tests/screenshot-panel-narrow.png' });
  await yt.close();

  if (swTarget) {
    const extId = new URL(swTarget.url()).host;
    const options = await browser.newPage();
    await options.goto(`chrome-extension://${extId}/options.html`, { waitUntil: 'networkidle2' }).catch(() => {});
    await sleep(500);
    check('オプションページ描画', (await options.evaluate(() => document.body.innerText)).includes('サイトURL'));
  }
} finally {
  await browser.close();
}
const failed = results.filter(r => !r[1]);
console.log(`\n[e2e] ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
