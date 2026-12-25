#!/usr/bin/env node
/* Runs the userscript against test/fixtures/group.html — a real capture of the
 * redesigned library page with the keys replaced by fakes. Steam is stubbed.
 *
 *   NODE_PATH=<dir with jsdom> node test/run.js
 */

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const FIXTURE = path.join(__dirname, 'fixtures', 'group.html');
const USERSCRIPT = path.join(ROOT, 'humble-choice-bulk-key-extractor.user.js');
const PAGE_URL = 'https://www.humblebundle.com/home/library/group/nov-2026';

const YAKUZA_APPID = 1388590;
const DYSMANTLE_APPID = 846770;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];

function check(name, condition, detail) {
  results.push({ name, ok: Boolean(condition), detail });
  console.log(
    (condition ? 'PASS  ' : 'FAIL  ') + name + (condition || detail === undefined ? '' : '  → ' + JSON.stringify(detail)),
  );
}

async function waitFor(fn, timeout = 20000, interval = 80) {
  const started = Date.now();
  for (;;) {
    let value;
    try {
      value = fn();
    } catch (err) {
      value = undefined;
    }
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('timeout waiting for condition');
    await sleep(interval);
  }
}

/* Fake Steam: two of the nine titles are owned. Ownership comes from the
 * cache the Steam sync tab writes, never from a request made on Humble. */
const STEAM_STUB = `
  window.__copied = [];
  window.__opened = [];
  window.__activated = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText(text) { window.__copied.push(text); return Promise.resolve(); } },
  });
  window.open = function (url) { window.__opened.push(url); return { closed: false }; };

  window.GM_xmlhttpRequest = function (options) {
    setTimeout(function () {
      var url = String(options.url);
      var status = 200;
      var text = '';

      if (url.indexOf('dynamicstore/userdata') !== -1) {
        status = 404; /* authenticated Steam calls must never run on the Humble tab */
      } else if (url.indexOf('api/storesearch') !== -1) {
        var term = decodeURIComponent((url.match(/term=([^&]+)/) || [])[1] || '').toLowerCase();
        var items;
        if (term.indexOf('yakuza') !== -1) {
          items = [{ type: 'app', id: ${YAKUZA_APPID}, name: 'Yakuza 6: The Song of Life' }];
        } else if (term.indexOf('dysmantle') !== -1) {
          items = [{ type: 'app', id: ${DYSMANTLE_APPID}, name: 'DYSMANTLE' }];
        } else {
          items = [{ type: 'app', id: 5000 + term.length, name: (url.match(/term=([^&]+)/) || [])[1] }];
          items[0].name = decodeURIComponent(items[0].name);
        }
        text = JSON.stringify({ items: items });
      } else if (url.indexOf('account/ajaxregisterkey') !== -1) {
        var params = new URLSearchParams(String(options.data || ''));
        window.__activated.push({ key: params.get('product_key'), sessionid: params.get('sessionid') });
        text = JSON.stringify({ success: 1, purchase_receipt_info: { line_items: [] } });
      } else if (url.indexOf('store.steampowered.com/account/') !== -1) {
        text = '<script>g_steamID = "76561198000000001"; g_sessionID = "abc123";<\\/script>';
      } else {
        status = 404;
      }

      options.onload({ status: status, responseText: text });
    }, 1);
  };
`;

function load(htmlOverride, pageUrl, options) {
  const opts = options || {};
  const fixture = htmlOverride || fs.readFileSync(opts.fixture || FIXTURE, 'utf8');
  const userscript = fs.readFileSync(USERSCRIPT, 'utf8');

  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (err) => console.log('[jsdom] ' + err.message));
  virtualConsole.on('error', (...args) => console.log('[console.error]', ...args));
  virtualConsole.on('warn', (...args) => console.log('[console.warn]', ...args));

  /* Ownership is whatever the Steam sync tab last stored. */
  const seed = {};
  if (opts.owned) {
    seed['hbkc.steam.owned'] = JSON.stringify({ appids: opts.owned, at: opts.ownedAt || Date.now() });
  }
  if (opts.seed) Object.assign(seed, opts.seed);

  const seedScript = Object.keys(seed).length
    ? '<script>' +
      Object.entries(seed)
        .map(([key, value]) => 'localStorage.setItem(' + JSON.stringify(key) + ',' + JSON.stringify(value) + ');')
        .join('') +
      '</script>'
    : '';
  const fetchStub = opts.fetchStub ? '<script>' + opts.fetchStub + '</script>' : '';
  const html = fixture.replace(
    '</body>',
    seedScript + '<script>' + STEAM_STUB + '</script>' + fetchStub + '\n<script>\n' + userscript + '\n</script>\n</body>',
  );
  return new JSDOM(html, {
    url: pageUrl || PAGE_URL,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole,
  });
}

const sr = (dom) => dom.window.document.getElementById('hbkc-host').shadowRoot;
const openPanel = (dom) => {
  const trigger = dom.window.document.querySelector('.hbkc-trigger');
  if (trigger) return trigger.click();
  return sr(dom).querySelector('.pill').click();
};
const statusOf = (dom) => sr(dom).querySelector('.status').textContent;
const copyButton = (dom) => sr(dom).querySelectorAll('.actions .btn')[0];
const redeemButton = (dom) => sr(dom).querySelectorAll('.actions .btn')[1];
const items = (dom) => Array.from(sr(dom).querySelectorAll('.item .name')).map((n) => n.textContent);
const tagsOf = (dom, title) => {
  const row = Array.from(sr(dom).querySelectorAll('.item')).find((n) => n.querySelector('.name').textContent === title);
  return row ? Array.from(row.querySelectorAll('.tag')).map((t) => t.textContent) : [];
};
const skipCheckbox = (dom) => sr(dom).querySelector('.steam input[type="checkbox"]');
const steamText = (dom) => sr(dom).querySelector('.steam .state').textContent;

(async () => {
  const dom = load(null, PAGE_URL, {
    seed: { 'hbkc.activateGapMs': '20' },
    owned: [YAKUZA_APPID, DYSMANTLE_APPID, 111],
  });
  try {
    const { window } = dom;
    await waitFor(() => window.document.getElementById('hbkc-host'));
    const shadow = sr(dom);

    await waitFor(() => /keys/.test(statusOf(dom)));
    check('status names the purchase and counts keys', statusOf(dom) === 'November 2026 Humble Choice · 9 keys', statusOf(dom));
    check('nine item rows listed', items(dom).length === 9, items(dom));
    check('non-game card ignored', !items(dom).some((name) => /how to redeem/i.test(name)));

    /* Opening the panel triggers the Steam ownership check. */
    openPanel(dom);
    const trigger = window.document.querySelector('.hbkc-trigger');
    check('trigger rendered inline in the page', Boolean(trigger));
    const triggerHost = window.document.getElementById('hbkc-trigger-host');
    check('trigger is mounted outside the page React tree', triggerHost && triggerHost.parentElement === window.document.body);
    check('trigger floats over the list', triggerHost && /absolute/.test(triggerHost.style.position || triggerHost.style.cssText));
    check('trigger label is Bulk Extractor', trigger.textContent === 'Bulk Extractor', trigger.textContent);
    check('trigger copies the Steam button styling', /bg-primary/.test(trigger.className), trigger.className.slice(0, 80));
    check(
      'trigger is right-anchored under the redeem link',
      /translateX\(-100%\)/.test(triggerHost.style.transform || ''),
      triggerHost.style.transform,
    );

    /* Placement maths, with layout stubbed (jsdom has no layout engine). */
    const redeemAnchor = Array.from(window.document.querySelectorAll('a[href*="support.humblebundle.com"]')).find((a) =>
      /how to redeem/i.test(a.textContent),
    );
    const firstCard = window.document.querySelector('[class*="bg-card"]');
    const secondCard = window.document.querySelectorAll('[class*="bg-card"]')[1];
    redeemAnchor.getBoundingClientRect = () => ({ top: 40, bottom: 62, left: 900, right: 1180, width: 280, height: 22 });
    firstCard.getBoundingClientRect = () => ({ top: 120, bottom: 300, left: 24, right: 1180, width: 1156, height: 180 });
    secondCard.getBoundingClientRect = () => ({ top: 320, bottom: 500, left: 24, right: 1180, width: 1156, height: 180 });
    triggerHost.getBoundingClientRect = () => ({ top: 0, bottom: 36, left: 0, right: 140, width: 140, height: 36 });
    window.dispatchEvent(new window.Event('resize'));

    check('trigger centred in the header-to-list gap', parseFloat(triggerHost.style.top) === 76, triggerHost.style.top);
    check('trigger right edge tracks the redeem link', parseFloat(triggerHost.style.left) === 1180, triggerHost.style.left);
    check(
      'list is pushed down to match the card gap',
      firstCard.parentElement.style.paddingTop === '24px',
      firstCard.parentElement.style.paddingTop,
    );

    /* Panel opens beside the trigger in the free gutter, not over key cards. */
    const panelEl = shadow.querySelector('.panel');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1920 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 1080 });
    trigger.getBoundingClientRect = () => ({ top: 263, bottom: 299, left: 1316, right: 1412, width: 96, height: 36 });
    window.dispatchEvent(new window.Event('resize'));
    check('panel opens beside the trigger in the gutter', panelEl.style.left === '1420px', panelEl.style.left);
    check('panel top aligns with the trigger', panelEl.style.top === '257px', panelEl.style.top);
    check('panel no longer uses bottom-right anchoring', panelEl.style.right === 'auto' && panelEl.style.bottom === 'auto', panelEl.style.cssText);
    await waitFor(() => /Steam: 3 owned/.test(steamText(dom)));
    check('steam reports owned app count', steamText(dom) === 'Steam: 3 owned · 2 here', steamText(dom));
    check('owned Yakuza labelled', tagsOf(dom, 'Yakuza 6: Song of Life').includes('already owned'), tagsOf(dom, 'Yakuza 6: Song of Life'));
    check('owned Dysmantle labelled', tagsOf(dom, 'Dysmantle').includes('already owned'), tagsOf(dom, 'Dysmantle'));
    check('unowned title not labelled', tagsOf(dom, 'Space Haven').length === 0, tagsOf(dom, 'Space Haven'));
    check('owned keys excluded from copy count', copyButton(dom).textContent === 'Copy 7 keys', copyButton(dom).textContent);

    copyButton(dom).click();
    await waitFor(() => window.__copied.length === 1);
    await waitFor(() => copyButton(dom).disabled === false);

    const lines = window.__copied[0].split('\n');
    check('one line per unowned key', lines.length === 7, lines.length);
    check('first owned game omitted', !window.__copied[0].includes('Yakuza'), window.__copied[0].slice(0, 80));
    check('dysmantle omitted', !window.__copied[0].includes('Dysmantle'));
    check('first line is the next unowned game', lines[0] === 'Mafia: The Old Country - Padrino Pack: FAKE2-AAAA2-BBBB2', lines[0]);

    /* Turning "skip owned" off includes them again. */
    skipCheckbox(dom).checked = false;
    skipCheckbox(dom).dispatchEvent(new window.Event('change'));
    check('skip-owned off restores the count', copyButton(dom).textContent === 'Copy 9 keys', copyButton(dom).textContent);
    copyButton(dom).click();
    await waitFor(() => window.__copied.length === 2);
    await waitFor(() => copyButton(dom).disabled === false);
    check('owned keys copied when skip is off', window.__copied[1].split('\n').length === 9, window.__copied[1].split('\n').length);

    skipCheckbox(dom).checked = true;
    skipCheckbox(dom).dispatchEvent(new window.Event('change'));

    /* Non-Steam keys are skipped entirely: not counted, copied, revealed or redeemed. */
    const spaceHavenCard = Array.from(window.document.querySelectorAll('[class*="bg-card"]')).find((card) =>
      card.textContent.includes('Space Haven'),
    );
    const platformIcon = spaceHavenCard.querySelector('[data-testid="platform-icons"] [aria-label]');
    platformIcon.setAttribute('aria-label', 'GOG');
    await waitFor(() => /Redeem 6 Steam keys/.test(redeemButton(dom).textContent));
    check('non-Steam key excluded from redeem', redeemButton(dom).textContent === 'Redeem 6 Steam keys', redeemButton(dom).textContent);
    check('non-Steam key excluded from copy', copyButton(dom).textContent === 'Copy 6 keys', copyButton(dom).textContent);
    check('non-Steam row is hidden from the list', !items(dom).includes('Space Haven'), items(dom));
    check('status names the skipped item', /1 non-Steam/.test(statusOf(dom)), statusOf(dom));
    check(
      'hint explains the skip',
      /non-Steam item hidden/i.test(shadow.querySelector('.note').textContent),
      shadow.querySelector('.note').textContent,
    );
    platformIcon.setAttribute('aria-label', 'Steam');
    await waitFor(() => /Redeem 7 Steam keys/.test(redeemButton(dom).textContent));
    check('Steam key restored to the copy count', copyButton(dom).textContent === 'Copy 7 keys', copyButton(dom).textContent);

    /* Redeem hands the queue to the Steam tab; no Steam call is made on Humble. */
    const copiesBeforeRedeem = window.__copied.length;
    redeemButton(dom).click();
    await waitFor(() => window.__opened.length === 1, 10000);
    check(
      'redeem opens the Steam redeem page',
      window.__opened[0] === 'https://store.steampowered.com/account/registerkey',
      window.__opened[0],
    );
    check(
      'redeem reports the tab handoff',
      /Sent 7 keys to the Steam tab/.test(shadow.querySelector('.toast').textContent),
      shadow.querySelector('.toast').textContent,
    );
    const queued = JSON.parse(window.localStorage.getItem('hbkc.pendingKeys') || 'null');
    check('redeem queues the seven unowned Steam keys', queued && queued.keys.length === 7, queued && queued.keys.length);
    check(
      'redeem leaves the clipboard alone on the normal path',
      window.__copied.length === copiesBeforeRedeem,
      window.__copied.length - copiesBeforeRedeem,
    );
    check('redeem never calls Steam from the Humble tab', window.__activated.length === 0, window.__activated.length);

    /* Gift links are not keys. */
    const allButtons = Array.from(window.document.querySelectorAll('button'));
    const thirdKey = allButtons.find((button) => /^FAKE3-/.test(button.textContent.trim()));
    thirdKey.textContent = 'Copy Gift Link';
    shadow.querySelector('[data-hbkc="refresh"]').click();
    await waitFor(() => /8 keys/.test(statusOf(dom)));
    check('gift link excluded from the count', /8 keys/.test(statusOf(dom)), statusOf(dom));
    check('gift link called out', /gift link is skipped/i.test(shadow.querySelector('.note').textContent), shadow.querySelector('.note').textContent);

    /* Reveal flow. */
    thirdKey.textContent = 'Reveal';
    thirdKey.addEventListener('click', () => {
      setTimeout(() => {
        thirdKey.textContent = 'FAKE3-AAAA3-BBBB3';
      }, 150);
    });
    shadow.querySelector('[data-hbkc="refresh"]').click();
    await waitFor(() => /1 unrevealed/.test(statusOf(dom)));
    check('unrevealed item counted', /1 unrevealed/.test(statusOf(dom)), statusOf(dom));
    check('copy button counts pending reveal', copyButton(dom).textContent === 'Copy 7 keys', copyButton(dom).textContent);

    copyButton(dom).click();
    check('first click arms, does not reveal', /Reveal 1 & copy 7/.test(copyButton(dom).textContent), copyButton(dom).textContent);
    check('warning explains irreversibility', /permanent/.test(shadow.querySelector('.note').textContent));

    copyButton(dom).click();
    await waitFor(() => window.__copied.length === 3, 20000);
    await waitFor(() => copyButton(dom).disabled === false);
    const revealed = window.__copied[2].split('\n');
    check('revealed key included after confirmation', revealed.includes('Mafia: The Old Country: FAKE3-AAAA3-BBBB3'), revealed[2]);
    check('reveal restores the full copy set', revealed.length === 7, revealed.length);
    check('no failure note on success', !/error|timed out/i.test(shadow.querySelector('.note').textContent || ''));

    const formats = Array.from(shadow.querySelectorAll('select option')).map((option) => option.value);
    check('format list is the three copy formats', formats.join(',') === 'name-key,key,tsv', formats);
  } catch (err) {
    console.error('\nRUNNER ERROR: ' + err.stack);
    results.push({ name: 'runner', ok: false, detail: err.message });
  } finally {
    dom.window.close();
  }

  /* Popup blocked on Redeem: clipboard is used only as that fallback. */
  try {
    const blockedRedeem = load(null, PAGE_URL, { owned: [YAKUZA_APPID, DYSMANTLE_APPID, 111] });
    const brw = blockedRedeem.window;
    await waitFor(() => brw.document.getElementById('hbkc-host'));
    openPanel(blockedRedeem);
    await waitFor(() => /Steam: 3 owned/.test(steamText(blockedRedeem)), 30000);
    brw.open = function () {
      return null;
    };
    redeemButton(blockedRedeem).click();
    await waitFor(() => brw.__copied.length === 1, 20000);
    check(
      'blocked redeem popup falls back to the clipboard',
      brw.__copied[0].split('\n').length === 7,
      brw.__copied[0].split('\n').length,
    );
    check(
      'blocked redeem says why it copied',
      /Popup blocked/.test(sr(blockedRedeem).querySelector('.toast').textContent),
      sr(blockedRedeem).querySelector('.toast').textContent,
    );
    blockedRedeem.window.close();
  } catch (err) {
    results.push({ name: 'blocked redeem popup', ok: false, detail: err.message });
    console.error('blocked redeem scenario failed: ' + err.message);
  }

  try {
    const indexDom = load(
      '<!doctype html><html><body><h1>Your Library</h1>' +
        '<a href="/home/library/group/nov-2026">November 2026 Humble Choice</a></body></html>',
      'https://www.humblebundle.com/home/library',
    );
    await waitFor(() => indexDom.window.document.getElementById('hbkc-host'));
    const indexShadow = sr(indexDom);
    check('no trigger on the library home', !indexDom.window.document.querySelector('.hbkc-trigger'));
    check('pill is hidden when the page has no keys', indexShadow.querySelector('.pill').hidden === true);

    /* Humble renders the list after first paint; the trigger must appear late. */
    indexDom.window.document.querySelector('h1').insertAdjacentHTML(
      'afterend',
      '<div class="bg-card text-card-foreground flex flex-col rounded-xl border-0">' +
        '<div class="flex items-center gap-2">' +
          '<div data-testid="platform-icons"><div aria-label="Steam" role="img"></div></div>' +
          '<div class="text-base leading-normal font-normal text-accent truncate">Late Game</div>' +
        '</div>' +
        '<button type="button"><span>LATE1-AAAAA-BBBBB</span></button></div>',
    );
    await waitFor(() => indexDom.window.document.querySelector('.hbkc-trigger'));
    check('trigger appears when a key card renders late', Boolean(indexDom.window.document.querySelector('.hbkc-trigger')));
    check('pill stays hidden while the inline trigger is active', indexShadow.querySelector('.pill').hidden === true);

    indexDom.window.close();
  } catch (err) {
    results.push({ name: 'library index', ok: false, detail: err.message });
    console.error('library index scenario failed: ' + err.message);
  }

  /* No cookie access: authenticated Steam calls live on the Steam tab only. */
  {
    const src = fs.readFileSync(USERSCRIPT, 'utf8');
    check('script declares no GM_cookie grant', !/@grant\s+GM_cookie/.test(src));
    check('script never reads or forwards cookies', !/GM_cookie/.test(src) && !/headers\.Cookie\b|\bCookie:/.test(src), true);
    check('script never opens the Steam account page for a session id', !/\/account\/'/.test(src));
  }

  /* Humble Sync click: opens the Steam tab and waits for the cache it writes. */
  try {
    const syncHumble = load(null, PAGE_URL, {});
    const hw = syncHumble.window;
    await waitFor(() => hw.document.getElementById('hbkc-host'));
    openPanel(syncHumble);
    await waitFor(() => /Steam: not synced/.test(steamText(syncHumble)));
    check('unsynced panel says so', steamText(syncHumble) === 'Steam: not synced', steamText(syncHumble));
    check(
      'unsynced hint points at Sync',
      /click Sync/i.test(sr(syncHumble).querySelector('.note').textContent),
      sr(syncHumble).querySelector('.note').textContent,
    );
    check('no tab opens automatically', hw.__opened.length === 0, hw.__opened);

    const opened = [];
    hw.open = function (url) {
      opened.push(String(url));
      const request = JSON.parse(hw.localStorage.getItem('hbkc.steam.syncRequest') || 'null');
      check('sync request marker is stored before opening the tab', Boolean(request && request.at), request);
      setTimeout(() => {
        hw.localStorage.setItem('hbkc.steam.owned', JSON.stringify({ appids: [YAKUZA_APPID], at: Date.now() }));
      }, 60);
      return { closed: false };
    };

    sr(syncHumble).querySelector('.steam .link').click();
    await waitFor(() => opened.length === 1);
    check(
      'sync opens the Steam tab with the sync flag',
      opened[0] === 'https://store.steampowered.com/account/registerkey?hbkc=sync',
      opened[0],
    );
    await waitFor(() => /Steam: 1 owned/.test(steamText(syncHumble)), 30000);
    check('panel picks up the synced owned count', steamText(syncHumble) === 'Steam: 1 owned · 1 here', steamText(syncHumble));
    check(
      'synced ownership labels the owned title',
      tagsOf(syncHumble, 'Yakuza 6: Song of Life').includes('already owned'),
      tagsOf(syncHumble, 'Yakuza 6: Song of Life'),
    );
    syncHumble.window.close();
  } catch (err) {
    results.push({ name: 'humble sync click', ok: false, detail: err.message });
    console.error('humble sync scenario failed: ' + err.message);
  }

  /* Popup blocked during Sync surfaces an error instead of hanging. */
  try {
    const blocked = load(null, PAGE_URL, {});
    const bw = blocked.window;
    await waitFor(() => bw.document.getElementById('hbkc-host'));
    openPanel(blocked);
    await waitFor(() => /Steam: not synced/.test(steamText(blocked)));
    bw.open = function () {
      return null;
    };
    sr(blocked).querySelector('.steam .link').click();
    await waitFor(() => /popup blocked/.test(steamText(blocked)), 10000);
    check('blocked popup surfaces an error', /popup blocked/.test(steamText(blocked)), steamText(blocked));
    blocked.window.close();
  } catch (err) {
    results.push({ name: 'sync popup blocked', ok: false, detail: err.message });
    console.error('blocked sync scenario failed: ' + err.message);
  }

  /* Steam sync tab: reads the library first-party and stores it for Humble. */
  const SYNC_FETCH = `
    window.__syncFetch = [];
    window.fetch = function (url, init) {
      window.__syncFetch.push({ url: String(url), credentials: init && init.credentials });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: function () { return Promise.resolve({ rgOwnedApps: [123, 456, 789] }); },
      });
    };
  `;

  try {
    const syncDom = load(null, 'https://store.steampowered.com/account/registerkey', {
      fixture: path.join(__dirname, 'fixtures', 'redeem.html'),
      seed: { 'hbkc.steam.syncRequest': JSON.stringify({ at: Date.now() }) },
      fetchStub: SYNC_FETCH,
    });
    const sw = syncDom.window;
    await waitFor(() => sw.document.getElementById('hbkc-steam-host'));
    const ss = sw.document.getElementById('hbkc-steam-host').shadowRoot;
    await waitFor(() => /Synced 3 owned games/.test(ss.querySelector('.status').textContent));
    check(
      'sync tab reports the synced library',
      ss.querySelector('.status').textContent === 'Synced 3 owned games',
      ss.querySelector('.status').textContent,
    );
    check(
      'sync tab fetches userdata same-origin',
      sw.__syncFetch.length >= 1 &&
        sw.__syncFetch[0].url.indexOf('/dynamicstore/userdata') !== -1 &&
        sw.__syncFetch[0].credentials === 'same-origin',
      sw.__syncFetch[0],
    );
    const stored = JSON.parse(sw.localStorage.getItem('hbkc.steam.owned') || 'null');
    check('sync tab stores the owned appids for the Humble tab', stored && stored.appids.join(',') === '123,456,789', stored);
    check('sync tab clears the request marker', sw.localStorage.getItem('hbkc.steam.syncRequest') === 'null');
    check(
      'sync tab tells a manual visitor the Humble tab picks it up',
      /picks this up automatically/.test(ss.querySelector('.note').textContent),
      ss.querySelector('.note').textContent,
    );
    syncDom.window.close();

    /* Not signed in: an empty library must not overwrite the cache. */
    const EMPTY_FETCH = `
      window.fetch = function () {
        return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve({ rgOwnedApps: [] }); } });
      };
    `;
    const emptyDom = load(null, 'https://store.steampowered.com/account/registerkey', {
      fixture: path.join(__dirname, 'fixtures', 'redeem.html'),
      seed: {
        'hbkc.steam.syncRequest': JSON.stringify({ at: Date.now() }),
        'hbkc.steam.owned': JSON.stringify({ appids: [999], at: Date.now() }),
      },
      fetchStub: EMPTY_FETCH,
    });
    const ew = emptyDom.window;
    await waitFor(() => ew.document.getElementById('hbkc-steam-host'));
    const es = ew.document.getElementById('hbkc-steam-host').shadowRoot;
    await waitFor(() => /Not synced/.test(es.querySelector('.status').textContent));
    check(
      'empty Steam library is reported as not signed in',
      /not signed in/i.test(es.querySelector('.note').textContent),
      es.querySelector('.note').textContent,
    );
    const kept = JSON.parse(ew.localStorage.getItem('hbkc.steam.owned') || 'null');
    check('failed sync keeps the previous owned cache', kept && kept.appids.join(',') === '999', kept);
    const syncErr = JSON.parse(ew.localStorage.getItem('hbkc.steam.syncError') || 'null');
    check('failed sync publishes an error for the Humble tab', syncErr && /not signed in/i.test(syncErr.message), syncErr);
    emptyDom.window.close();
  } catch (err) {
    results.push({ name: 'steam sync tab', ok: false, detail: err.message });
    console.error('steam sync scenario failed: ' + err.message);
  }

  /* Steam tab: activate the queued keys through Steam's own endpoint. */
  const STEAM_PAGE_FETCH = `
    window.__activated = [];
    window.__steamFetches = [];
    window.fetch = function (url, init) {
      if (String(url).indexOf('/dynamicstore/userdata') !== -1) {
        window.__steamFetches.push({ url: String(url), credentials: init && init.credentials });
        return Promise.resolve({
          ok: true,
          status: 200,
          json: function () { return Promise.resolve({ rgOwnedApps: [777] }); },
        });
      }
      var body = new URLSearchParams(init.body);
      var key = body.get('product_key');
      window.__activated.push({ url: String(url), key: key, sessionid: body.get('sessionid') });
      var fail = key === 'BBBBB-CCCCC-DDDD2';
      var result = fail
        ? { success: 2, purchase_result_details: 9, purchase_receipt_info: { result_detail: 9 } }
        : { success: 1, purchase_receipt_info: { line_items: [] } };
      return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve(result); } });
    };
  `;

  const pending = {
    keys: [
      { title: 'Alpha', code: null, key: 'AAAAA-BBBBB-CCCC1' },
      { title: 'Beta', code: null, key: 'BBBBB-CCCCC-DDDD2' },
      { title: 'Gamma', code: null, key: 'CCCCC-DDDDD-EEEE3' },
    ],
    source: 'November 2026 Humble Choice',
    at: Date.now(),
  };

  try {
    const steamDom = load(null, 'https://store.steampowered.com/account/registerkey', {
      fixture: path.join(__dirname, 'fixtures', 'redeem.html'),
      seed: { 'hbkc.pendingKeys': JSON.stringify(pending), 'hbkc.activateGapMs': '20' },
      fetchStub: STEAM_PAGE_FETCH,
    });

    const steamWindow = steamDom.window;
    await waitFor(() => steamWindow.document.getElementById('hbkc-steam-host'));
    const steamShadow = steamWindow.document.getElementById('hbkc-steam-host').shadowRoot;

    check(
      'steam tab clears the queued keys from storage on load',
      steamWindow.localStorage.getItem('hbkc.pendingKeys') === 'null',
      steamWindow.localStorage.getItem('hbkc.pendingKeys'),
    );
    check('steam tab shows the queued keys', steamShadow.querySelectorAll('.item').length === 3);
    check(
      'steam tab names the source month',
      /November 2026 Humble Choice/.test(steamShadow.querySelector('.status').textContent),
      steamShadow.querySelector('.status').textContent,
    );

    const activateButton = steamShadow.querySelector('.actions .btn');
    activateButton.click();
    check('activation needs confirmation', /Confirm activate 3/.test(activateButton.textContent), activateButton.textContent);
    check(
      'confirmation names the Steam account',
      /testaccount/.test(steamShadow.querySelector('.note').textContent),
      steamShadow.querySelector('.note').textContent,
    );

    activateButton.click();
    await waitFor(() => steamWindow.__activated.length === 3);
    await waitFor(() => activateButton.hidden === true);

    check(
      'activation posts to the steam endpoint',
      steamWindow.__activated.every((call) => call.url.indexOf('/account/ajaxregisterkey') !== -1),
      steamWindow.__activated[0].url,
    );
    check(
      'activation uses the page session id',
      steamWindow.__activated.every((call) => call.sessionid === 'fake-session-id-000000000000'),
      steamWindow.__activated[0].sessionid,
    );
    check(
      'activation sends each key in order',
      steamWindow.__activated.map((call) => call.key).join(',') === 'AAAAA-BBBBB-CCCC1,BBBBB-CCCCC-DDDD2,CCCCC-DDDDD-EEEE3',
      steamWindow.__activated.map((call) => call.key),
    );

    const tags = Array.from(steamShadow.querySelectorAll('.item .tag')).map((tag) => tag.textContent);
    check('results are shown per key', tags[0] === 'activated' && tags[2] === 'activated', tags);
    check('already-owned key reports Steam error 9', /already owned/.test(tags[1]), tags[1]);
    check('queue is cleared after activation', steamWindow.localStorage.getItem('hbkc.pendingKeys') === 'null');
    await waitFor(() => steamWindow.localStorage.getItem('hbkc.steam.owned') !== null);
    const steamCache = JSON.parse(steamWindow.localStorage.getItem('hbkc.steam.owned'));
    check(
      'redeem tab refreshes the ownership cache same-origin',
      steamCache.appids.join(',') === '777' &&
        steamWindow.__steamFetches.length >= 1 &&
        steamWindow.__steamFetches[0].credentials === 'same-origin',
      { cache: steamCache, fetches: steamWindow.__steamFetches },
    );

    steamDom.window.close();
  } catch (err) {
    results.push({ name: 'steam activation', ok: false, detail: err.message });
    console.error('steam activation scenario failed: ' + err.message);
  }

  const batchQueue = (count) => ({
    keys: Array.from({ length: count }, (_, i) => ({
      title: 'Title ' + String(i + 1).padStart(2, '0'),
      code: null,
      key: 'BATCH-' + String(i + 1).padStart(5, '0') + '-KEY' + String(i + 1).padStart(2, '0'),
    })),
    source: 'Batch Test',
    at: Date.now(),
  });

  /* Matches Augmented Steam's speed without its unbounded fire-hose: four
     requests in flight, starts staggered in queue order. */
  const CONC_FETCH = `
    window.__sent = [];
    window.__inFlight = 0;
    window.__maxInFlight = 0;
    window.fetch = function (url, init) {
      if (String(url).indexOf('/dynamicstore/userdata') !== -1) {
        return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve({ rgOwnedApps: [1] }); } });
      }
      const body = new URLSearchParams(init.body);
      window.__sent.push(body.get('product_key'));
      window.__inFlight += 1;
      window.__maxInFlight = Math.max(window.__maxInFlight, window.__inFlight);
      return new Promise(function (resolve) {
        setTimeout(function () {
          window.__inFlight -= 1;
          resolve({
            ok: true,
            status: 200,
            json: function () { return Promise.resolve({ success: 1, purchase_receipt_info: { line_items: [] } }); },
          });
        }, 40);
      });
    };
  `;

  try {
    const concDom = load(null, 'https://store.steampowered.com/account/registerkey', {
      fixture: path.join(__dirname, 'fixtures', 'redeem.html'),
      seed: { 'hbkc.pendingKeys': JSON.stringify(batchQueue(10)), 'hbkc.activateGapMs': '10' },
      fetchStub: CONC_FETCH,
    });
    const cw = concDom.window;
    await waitFor(() => cw.document.getElementById('hbkc-steam-host'));
    const cs = cw.document.getElementById('hbkc-steam-host').shadowRoot;
    const cbtn = cs.querySelector('.actions .btn');
    cbtn.click();
    cbtn.click();
    await waitFor(() => cw.__sent.length === 10 && cbtn.hidden === true, 30000);
    check('all ten batch keys attempted', cw.__sent.length === 10, cw.__sent.length);
    check('requests overlap but stay capped at four', cw.__maxInFlight >= 2 && cw.__maxInFlight <= 4, cw.__maxInFlight);
    check(
      'batch order follows the queue',
      cw.__sent.join(',') === batchQueue(10).keys.map((entry) => entry.key).join(','),
      cw.__sent.slice(0, 4),
    );
    const batchTags = Array.from(cs.querySelectorAll('.item .tag')).map((tag) => tag.textContent);
    check('all ten batch keys show activated', batchTags.filter((tag) => tag === 'activated').length === 10, batchTags);
    check(
      'success summary names ten activated',
      /10 activated/.test(cs.querySelector('.note').textContent),
      cs.querySelector('.note').textContent,
    );
    concDom.window.close();
  } catch (err) {
    results.push({ name: 'activation concurrency', ok: false, detail: err.message });
    console.error('concurrency scenario failed: ' + err.message);
  }

  /* Early stop on code 53: in-flight requests finish, unstarted rows stay queued. */
  const STOP_FETCH = `
    window.__sent = [];
    window.fetch = function (url, init) {
      if (String(url).indexOf('/dynamicstore/userdata') !== -1) {
        return Promise.resolve({ ok: true, status: 200, json: function () { return Promise.resolve({ rgOwnedApps: [1] }); } });
      }
      const body = new URLSearchParams(init.body);
      window.__sent.push(body.get('product_key'));
      const limited = window.__sent.length === 1;
      return new Promise(function (resolve) {
        setTimeout(function () {
          resolve({
            ok: true,
            status: 200,
            json: function () {
              return Promise.resolve(
                limited
                  ? { success: 2, purchase_result_details: 53, purchase_receipt_info: { result_detail: 53 } }
                  : { success: 1, purchase_receipt_info: { line_items: [] } },
              );
            },
          });
        }, 5);
      });
    };
  `;

  try {
    const stopDom = load(null, 'https://store.steampowered.com/account/registerkey', {
      fixture: path.join(__dirname, 'fixtures', 'redeem.html'),
      seed: { 'hbkc.pendingKeys': JSON.stringify(batchQueue(8)), 'hbkc.activateGapMs': '30' },
      fetchStub: STOP_FETCH,
    });
    const sw = stopDom.window;
    await waitFor(() => sw.document.getElementById('hbkc-steam-host'));
    const ss = sw.document.getElementById('hbkc-steam-host').shadowRoot;
    const sbtn = ss.querySelector('.actions .btn');
    sbtn.click();
    sbtn.click();
    await waitFor(() => sbtn.hidden === true, 30000);
    check('rate-limit 53 stops new starts', sw.__sent.length < 8, sw.__sent.length);
    const queuedTags = Array.from(ss.querySelectorAll('.item .tag')).filter((tag) => tag.textContent === 'queued').length;
    check(
      'unstarted rows stay queued after a 53',
      queuedTags === 8 - sw.__sent.length,
      { queued: queuedTags, sent: sw.__sent.length },
    );
    const stopNote = ss.querySelector('.note').textContent;
    check(
      'stop summary names the rate limit and unattempted count',
      /rate limit hit/.test(stopNote) && /not attempted/.test(stopNote),
      stopNote,
    );
    const stopTags = Array.from(ss.querySelectorAll('.item .tag')).map((tag) => tag.textContent);
    check(
      'the 53 row shows the rate-limit message',
      stopTags.filter((tag) => /too many activation attempts/i.test(tag)).length === 1,
      stopTags[0],
    );
    stopDom.window.close();
  } catch (err) {
    results.push({ name: 'activation rate-limit stop', ok: false, detail: err.message });
    console.error('rate-limit stop scenario failed: ' + err.message);
  }


  /* DLC keys resolve through the base game's dlc list. */
  const CARD = (title, key) => `
    <div class="bg-card text-card-foreground shadow-xs flex flex-col rounded-xl border-0">
      <div class="flex flex-wrap items-center justify-between gap-4 px-4 py-3">
        <div class="flex min-w-0 flex-1 items-center gap-2">
          <div data-testid="platform-icons"><div aria-label="Steam" role="img"></div></div>
          <div class="flex min-w-0 flex-1 flex-col justify-center">
            <div class="text-base leading-normal font-normal text-accent truncate">${title}</div>
          </div>
        </div>
        <div class="flex w-full flex-col gap-1 truncate">
          <button type="button"><span class="min-w-0 shrink truncate">${key}</span></button>
        </div>
      </div>
    </div>`;

  /* Steam-only extraction: non-Steam items are hidden and never revealed. */
  try {
    const skipStub = `
      window.__copied = [];
      window.__revealClicks = 0;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText(text) { window.__copied.push(text); return Promise.resolve(); } },
      });
      window.GM_xmlhttpRequest = function (options) { setTimeout(function () { options.onload({ status: 404, responseText: '' }); }, 1); };
    `;
    const epicCard = `
      <div class="bg-card text-card-foreground shadow-xs flex flex-col rounded-xl border-0">
        <div class="flex flex-wrap items-center justify-between gap-4 px-4 py-3">
          <div class="flex min-w-0 flex-1 items-center gap-2">
            <div class="flex cursor-pointer items-center justify-center h-6 w-6" aria-label="Epic Games" role="img"></div>
            <div class="text-base leading-normal font-normal text-accent truncate">Epic Unrevealed</div>
          </div>
          <div class="flex w-full flex-col gap-1 truncate"><button type="button"><span>Reveal</span></button></div>
        </div>
      </div>`;
    const bareHumbleCard = `
      <div class="bg-card text-card-foreground shadow-xs flex flex-col rounded-xl border-0">
        <div class="flex flex-wrap items-center justify-between gap-4 px-4 py-3">
          <div class="flex min-w-0 flex-1 items-center gap-2">
            <div class="text-base leading-normal font-normal text-accent truncate">One Month of IGN Plus</div>
          </div>
          <div class="flex w-full flex-col gap-1 truncate"><button type="button"><span>Reveal</span></button></div>
        </div>
      </div>`;
    const skipDom = load(
      '<!doctype html><html><body><h1>Humble Choice Test</h1>' +
        CARD('Steam Keyed', 'STEM-AAAAA-BBBBB') +
        CARD('GOG Keyed', 'GOGK-CCCCC-DDDDD').replace('aria-label="Steam"', 'aria-label="GOG"') +
        epicCard +
        bareHumbleCard +
        '</body></html>',
      PAGE_URL,
      { fetchStub: skipStub, owned: [1] },
    );
    const skw = skipDom.window;
    await waitFor(() => skw.document.getElementById('hbkc-host'));
    for (const button of Array.from(skw.document.querySelectorAll('button'))) {
      if (/^Reveal$/.test(button.textContent.trim())) {
        button.addEventListener('click', () => {
          skw.__revealClicks += 1;
        });
      }
    }
    openPanel(skipDom);
    await waitFor(() => /· 1 key/.test(statusOf(skipDom)));
    await waitFor(() => /3 non-Steam items hidden/.test(sr(skipDom).querySelector('.note').textContent));
    check('only Steam-keyed items are listed', items(skipDom).join('|') === 'Steam Keyed', items(skipDom));
    check('status counts Steam keys only', /· 1 key · 3 non-Steam/.test(statusOf(skipDom)), statusOf(skipDom));
    check('non-Steam unrevealed items never get a Reveal click', skw.__revealClicks === 0, skw.__revealClicks);
    check(
      'hint reports the hidden non-Steam items',
      /3 non-Steam items hidden/.test(sr(skipDom).querySelector('.note').textContent),
      sr(skipDom).querySelector('.note').textContent,
    );
    check('copy count ignores non-Steam keys', copyButton(skipDom).textContent === 'Copy 1 key', copyButton(skipDom).textContent);
    copyButton(skipDom).click();
    await waitFor(() => skw.__copied.length === 1);
    check('copy output contains only the Steam key', skw.__copied[0] === 'Steam Keyed: STEM-AAAAA-BBBBB', skw.__copied[0]);
    skipDom.window.close();
  } catch (err) {
    results.push({ name: 'steam-only extraction', ok: false, detail: err.message });
    console.error('steam-only scenario failed: ' + err.message);
  }

  /* Redeem reveals covered Steam keys on the first click; non-Steam reveal is untouched. */
  try {
    const revealStub = `
      window.__reveals = [];
      window.GM_xmlhttpRequest = function (options) { setTimeout(function () { options.onload({ status: 404, responseText: '' }); }, 1); };
    `;
    const revealCard = (title, label) => `
      <div class="bg-card text-card-foreground shadow-xs flex flex-col rounded-xl border-0">
        <div class="flex flex-wrap items-center justify-between gap-4 px-4 py-3">
          <div class="flex min-w-0 flex-1 items-center gap-2">
            <div data-testid="platform-icons"><div aria-label="${label}" role="img"></div></div>
            <div class="text-base leading-normal font-normal text-accent truncate">${title}</div>
          </div>
          <div class="flex w-full flex-col gap-1 truncate"><button type="button"><span>Reveal</span></button></div>
        </div>
      </div>`;
    const revealDom = load(
      '<!doctype html><html><body><h1>Humble Choice Test</h1>' +
        CARD('Steam Keyed', 'KEY1-AAAAA-BBBBB') +
        revealCard('Steam Covered', 'Steam') +
        revealCard('GOG Covered', 'GOG') +
        '</body></html>',
      PAGE_URL,
      { fetchStub: revealStub },
    );
    const rw = revealDom.window;
    await waitFor(() => rw.document.getElementById('hbkc-host'));
    for (const button of Array.from(rw.document.querySelectorAll('button'))) {
      if (!/^Reveal$/.test(button.textContent.trim())) continue;
      button.addEventListener('click', () => {
        const card = button.closest('[class*="bg-card"]');
        const title = card.querySelector('[class*="text-accent"]').textContent.trim();
        rw.__reveals.push(title);
        setTimeout(() => {
          button.querySelector('span').textContent =
            title === 'Steam Covered' ? 'REVL-11111-22222' : 'GOGV-33333-44444';
        }, 20);
      });
    }
    openPanel(revealDom);
    await waitFor(() => /1 unrevealed/.test(statusOf(revealDom)));
    redeemButton(revealDom).click();
    await waitFor(() => rw.__opened.length === 1, 20000);
    const queuedReveal = JSON.parse(rw.localStorage.getItem('hbkc.pendingKeys') || 'null');
    check(
      'redeem reveals covered Steam keys without a second click',
      Boolean(queuedReveal) && queuedReveal.keys.length === 2,
      queuedReveal && queuedReveal.keys.length,
    );
    check(
      'redeem queue includes the freshly revealed key',
      Boolean(queuedReveal) && queuedReveal.keys.some((entry) => entry.key === 'REVL-11111-22222'),
      queuedReveal && queuedReveal.keys,
    );
    check('only the Steam reveal button was clicked', rw.__reveals.join(',') === 'Steam Covered', rw.__reveals);
    check(
      'redeem hand-off happens on the first click',
      /Sent 2 keys to the Steam tab/.test(sr(revealDom).querySelector('.toast').textContent),
      sr(revealDom).querySelector('.toast').textContent,
    );
    revealDom.window.close();
  } catch (err) {
    results.push({ name: 'redeem auto-reveal', ok: false, detail: err.message });
    console.error('auto-reveal scenario failed: ' + err.message);
  }

  const DLC_STEAM = `
    window.__steamUrls = [];
    window.GM_xmlhttpRequest = function (options) {
      setTimeout(function () {
        var url = String(options.url);
        window.__steamUrls.push(url);
        var text = '{}';
        if (url.indexOf('api/storesearch') !== -1) {
          var term = decodeURIComponent((url.match(/term=([^&]+)/) || [])[1] || '');
          text = /padrino/i.test(term)
            ? JSON.stringify({ items: [] })
            : JSON.stringify({ items: [{ type: 'app', id: 1941540, name: 'Mafia: The Old Country' }] });
        } else if (url.indexOf('api/appdetails') !== -1) {
          var id = new URL(url).searchParams.get('appids');
          if (id === '1941540') {
            text = JSON.stringify({ '1941540': { success: true, data: { name: 'Mafia: The Old Country', type: 'game', dlc: [3269260] } } });
          } else if (id === '3269260') {
            text = JSON.stringify({ '3269260': { success: true, data: { name: 'Mafia: The Old Country - Padrino Pack', type: 'dlc' } } });
          }
        }
        options.onload({ status: 200, responseText: text });
      }, 1);
    };
  `;

  try {
    const dlcDom = load(
      '<!doctype html><html><body><h1>Humble Choice Test</h1>' +
        CARD('Mafia: The Old Country - Padrino Pack', 'PACK1-AAAAA-BBBBB') +
        CARD('Mafia: The Old Country', 'BASE1-CCCCC-DDDDD') +
        '</body></html>',
      PAGE_URL,
      { fetchStub: DLC_STEAM, owned: [3269260] },
    );

    await waitFor(() => dlcDom.window.document.getElementById('hbkc-host'));
    const dlcShadow = sr(dlcDom);
    openPanel(dlcDom);
    await waitFor(() => /Steam: 1 owned/.test(steamText(dlcDom)));

    check(
      'DLC resolves to its own appid and is labelled owned',
      tagsOf(dlcDom, 'Mafia: The Old Country - Padrino Pack').includes('already owned'),
      { tags: tagsOf(dlcDom, 'Mafia: The Old Country - Padrino Pack'), urls: dlcDom.window.__steamUrls },
    );
    check(
      'base game stays unlabelled when only the DLC is owned',
      tagsOf(dlcDom, 'Mafia: The Old Country').length === 0,
      tagsOf(dlcDom, 'Mafia: The Old Country'),
    );
    check('owned DLC excluded from copy count', copyButton(dlcDom).textContent === 'Copy 1 key', copyButton(dlcDom).textContent);

    copyButton(dlcDom).click();
    await waitFor(() => dlcDom.window.__copied.length === 1);
    check('base game key still copied', dlcDom.window.__copied[0] === 'Mafia: The Old Country: BASE1-CCCCC-DDDDD', dlcDom.window.__copied[0]);

    dlcDom.window.close();
  } catch (err) {
    results.push({ name: 'dlc ownership', ok: false, detail: err.message });
    console.error('dlc ownership scenario failed: ' + err.message);
  }


  /* en-GB vs en-US: Steam spells it "Theater", Humble says "Theatre". */
  const SPELL_STEAM = `
    window.GM_xmlhttpRequest = function (options) {
      setTimeout(function () {
        var url = String(options.url);
        var text = '{}';
        if (url.indexOf('api/storesearch') !== -1) {
          var term = new URL(url).searchParams.get('term') || '';
          if (/theatre/i.test(term)) text = JSON.stringify({ items: [] });
          else if (/theater/i.test(term)) text = JSON.stringify({ items: [{ type: 'app', id: 1790930, name: 'Crisol: Theater of Idols' }] });
          else text = JSON.stringify({ items: [{ type: 'app', id: 5999, name: term }] });
        }
        options.onload({ status: 200, responseText: text });
      }, 1);
    };
  `;

  try {
    const spellDom = load(
      '<!doctype html><html><body><h1>Humble Choice Test</h1>' +
        CARD('Crisol: Theatre of Idols', 'CRIS1-AAAAA-BBBBB') +
        CARD('Some Other Game', 'OTHR1-CCCCC-DDDDD') +
        '</body></html>',
      PAGE_URL,
      { fetchStub: SPELL_STEAM, owned: [1790930] },
    );

    await waitFor(() => spellDom.window.document.getElementById('hbkc-host'));
    const spellShadow = sr(spellDom);
    openPanel(spellDom);
    await waitFor(() => /Steam: 1 owned/.test(steamText(spellDom)));

    check(
      'en-GB title resolves against the en-US Steam name',
      tagsOf(spellDom, 'Crisol: Theatre of Idols').includes('already owned'),
      tagsOf(spellDom, 'Crisol: Theatre of Idols'),
    );
    check('unrelated game stays unlabelled', tagsOf(spellDom, 'Some Other Game').length === 0);
    check('spelling match is excluded from copy', copyButton(spellDom).textContent === 'Copy 1 key', copyButton(spellDom).textContent);

    spellDom.window.close();
  } catch (err) {
    results.push({ name: 'spelling', ok: false, detail: err.message });
    console.error('spelling scenario failed: ' + err.message);
  }


  /* Steam-search blind spots: suggest-only apps, edition suffixes, DLC naming. */
  const EDITION_STEAM = `
    window.GM_xmlhttpRequest = function (options) {
      setTimeout(function () {
        var url = String(options.url);
        var text = '{}';
        var term = '';
        if (url.indexOf('api/storesearch') !== -1) {
          term = (new URL(url).searchParams.get('term') || '').toLowerCase();
          var items = [];
          if (term === 'resident evil 0') items = [{ type: 'app', id: 339340, name: 'Resident Evil 0' }];
          else if (term === 'dead rising 3') items = [{ type: 'app', id: 265550, name: 'Dead Rising 3 Apocalypse Edition' }];
          else if (term === 'umbrella corps') items = [{ type: 'app', id: 390340, name: 'Umbrella Corps' }];
          text = JSON.stringify({ items: items });
        } else if (url.indexOf('search/suggest') !== -1) {
          term = (new URL(url).searchParams.get('term') || '').toLowerCase();
          var sug = [];
          if (term === 'resident evil') sug = [{ id: 2050650, name: 'Resident Evil 4' }, { id: 304240, name: 'Resident Evil' }];
          text = sug.map(function (item) {
            return '<a class="match" data-ds-appid="' + item.id + '"><div class="match_name">' + item.name + '</div></a>';
          }).join('');
        } else if (url.indexOf('api/appdetails') !== -1) {
          var id = new URL(url).searchParams.get('appids');
          if (id === '390340') text = JSON.stringify({ '390340': { success: true, data: { name: 'Umbrella Corps', dlc: [450000, 450001] } } });
          else if (id === '450000') text = JSON.stringify({ '450000': { success: true, data: { name: 'Upgrade Pack/エージェントゴーストパック', type: 'dlc' } } });
          else if (id === '450001') text = JSON.stringify({ '450001': { success: true, data: { name: 'Assault Pack', type: 'dlc' } } });
        }
        options.onload({ status: 200, responseText: text });
      }, 1);
    };
  `;

  try {
    const editionDom = load(
      '<!doctype html><html><body><h1>Humble Choice Test</h1>' +
        CARD('Resident Evil HD Remaster', 'REHD-AAAAA-BBBBB') +
        CARD('Resident Evil 0 HD Remaster', 'RE00-CCCCC-DDDDD') +
        CARD('Dead Rising 3', 'DR3X-EEEEE-FFFFF') +
        CARD('Umbrella Corps - Upgrade Pack', 'UMBR-GGGGG-HHHHH') +
        CARD('Umbrella Corps Upgrade Pack', 'UMB2-IIIII-JJJJJ') +
        '</body></html>',
      PAGE_URL,
      { fetchStub: EDITION_STEAM, owned: [304240, 339340, 265550, 450000] },
    );

    await waitFor(() => editionDom.window.document.getElementById('hbkc-host'));
    openPanel(editionDom);
    await waitFor(() => /Steam: 4 owned/.test(steamText(editionDom)), 30000);

    for (const title of [
      'Resident Evil HD Remaster',
      'Resident Evil 0 HD Remaster',
      'Dead Rising 3',
      'Umbrella Corps - Upgrade Pack',
      'Umbrella Corps Upgrade Pack',
    ]) {
      check('owned detected for ' + title, tagsOf(editionDom, title).includes('already owned'), tagsOf(editionDom, title));
    }

    editionDom.window.close();
  } catch (err) {
    results.push({ name: 'steam search blind spots', ok: false, detail: err.message });
    console.error('blind-spot scenario failed: ' + err.message);
  }


  /* Parenthetical names, and pinning an appid Steam search cannot find. */
  const PIN_STEAM = `
    window.prompt = function () { return '99999'; };
    window.GM_xmlhttpRequest = function (options) {
      setTimeout(function () {
        var url = String(options.url);
        var text = '{}';
        if (url.indexOf('api/storesearch') !== -1) {
          text = JSON.stringify({ items: [] });
        } else if (url.indexOf('search/suggest') !== -1) {
          var term = (new URL(url).searchParams.get('term') || '').toLowerCase();
          text = term === 'star wars dark forces'
            ? '<a class="match" data-ds-appid="32400"><div class="match_name">STAR WARS™ Dark Forces (Classic, 1995)</div></a>'
            : '';
        } else if (url.indexOf('api/appdetails') !== -1) {
          var id = new URL(url).searchParams.get('appids');
          if (id === '99999') text = JSON.stringify({ '99999': { success: true, data: { name: 'Some Delisted Game', type: 'game' } } });
        }
        options.onload({ status: 200, responseText: text });
      }, 1);
    };
  `;

  try {
    const pinDom = load(
      '<!doctype html><html><body><h1>Humble Choice Test</h1>' +
        CARD('STAR WARS Dark Forces', 'STAR-AAAAA-BBBBB') +
        CARD('Some Delisted Game', 'DLST-CCCCC-DDDDD') +
        '</body></html>',
      PAGE_URL,
      { fetchStub: PIN_STEAM, owned: [32400, 99999] },
    );

    await waitFor(() => pinDom.window.document.getElementById('hbkc-host'));
    openPanel(pinDom);
    await waitFor(() => /Steam: 2 owned/.test(steamText(pinDom)), 30000);

    check(
      'parenthetical Steam name matches the bare title',
      tagsOf(pinDom, 'STAR WARS Dark Forces').includes('already owned'),
      tagsOf(pinDom, 'STAR WARS Dark Forces'),
    );

    check('hidden app starts unlabelled', !tagsOf(pinDom, 'Some Delisted Game').includes('already owned'));
    check('hidden app is marked unlisted', tagsOf(pinDom, 'Some Delisted Game').includes('unlisted'), tagsOf(pinDom, 'Some Delisted Game'));

    const row = Array.from(sr(pinDom).querySelectorAll('.item')).find(
      (node) => node.querySelector('.name').textContent === 'Some Delisted Game',
    );
    const pinLink = row.querySelector('.link');
    check('unresolved row offers an appid pin', Boolean(pinLink));
    pinLink.click();
    await waitFor(() => tagsOf(pinDom, 'Some Delisted Game').includes('already owned'));

    check('pinned appid resolves ownership', tagsOf(pinDom, 'Some Delisted Game').includes('already owned'));
    check('unlisted label clears once pinned', !tagsOf(pinDom, 'Some Delisted Game').includes('unlisted'));
    const overrides = JSON.parse(pinDom.window.localStorage.getItem('hbkc.steam.appidOverrides') || '{}');
    check('pinned appid is stored per title', overrides['some delisted game'] === 99999, overrides);

    pinDom.window.close();
  } catch (err) {
    results.push({ name: 'appid pinning', ok: false, detail: err.message });
    console.error('appid pinning scenario failed: ' + err.message);
  }


  /* A transient Steam error must not blank a title permanently. */
  const FLAKY_STEAM = `
    window.__fail = true;
    window.__hit429 = false;
    window.GM_xmlhttpRequest = function (options) {
      setTimeout(function () {
        var url = String(options.url);
        var text = '';
        var status = 200;
        if (url.indexOf('api/storesearch') !== -1) {
          var term = (new URL(url).searchParams.get('term') || '').toLowerCase();
          if (term === 'flaky game' && !window.__hit429) { window.__hit429 = true; status = 429; }
          else if (term === 'flaky game') text = JSON.stringify({ items: [{ type: 'app', id: 111, name: 'Flaky Game' }] });
          else if (term === 'failing game') {
            if (window.__fail) status = 500;
            else text = JSON.stringify({ items: [{ type: 'app', id: 222, name: 'Failing Game' }] });
          } else text = JSON.stringify({ items: [] });
        } else if (url.indexOf('search/suggest') !== -1) {
          if (window.__fail) status = 500;
        }
        options.onload({ status: status, responseText: text });
      }, 1);
    };
  `;

  try {
    const flakyDom = load(
      '<!doctype html><html><body><h1>Humble Choice Test</h1>' +
        CARD('Flaky Game', 'FLKY-AAAAA-BBBBB') +
        CARD('Failing Game', 'FAIL-CCCCC-DDDDD') +
        '</body></html>',
      PAGE_URL,
      { seed: { 'hbkc.retryBaseMs': '10' }, fetchStub: FLAKY_STEAM, owned: [111, 222] },
    );

    await waitFor(() => flakyDom.window.document.getElementById('hbkc-host'));
    openPanel(flakyDom);
    await waitFor(() => /Steam: 2 owned/.test(steamText(flakyDom)), 30000);

    check('a 429 is retried and still resolves', tagsOf(flakyDom, 'Flaky Game').includes('already owned'), tagsOf(flakyDom, 'Flaky Game'));

    const cacheAfterFail = JSON.parse(flakyDom.window.localStorage.getItem('hbkc.steam.appids.v7') || '{}');
    check('a failed lookup is not cached as "no such game"', !('failing game' in cacheAfterFail), Object.keys(cacheAfterFail));
    check('the failed title stays unlabelled', !tagsOf(flakyDom, 'Failing Game').includes('already owned'));
    check('a failed lookup is not called unlisted', !tagsOf(flakyDom, 'Failing Game').includes('unlisted'), tagsOf(flakyDom, 'Failing Game'));

    /* Steam recovers; pressing Sync must retry the uncached title. */
    flakyDom.window.__fail = false;
    flakyDom.window.open = function () {
      setTimeout(() => {
        flakyDom.window.localStorage.setItem('hbkc.steam.owned', JSON.stringify({ appids: [111, 222], at: Date.now() }));
      }, 40);
      return { closed: false };
    };
    sr(flakyDom).querySelector('.steam .link').click();
    await waitFor(() => tagsOf(flakyDom, 'Failing Game').includes('already owned'), 30000);

    check('a later sync retries the uncached title', tagsOf(flakyDom, 'Failing Game').includes('already owned'));

    flakyDom.window.close();
  } catch (err) {
    results.push({ name: 'transient errors', ok: false, detail: err.message });
    console.error('transient error scenario failed: ' + err.message);
  }


  /* Community search as a third source when store search hides a title. */
  const COMMUNITY_STEAM = `
    window.GM_xmlhttpRequest = function (options) {
      setTimeout(function () {
        var url = String(options.url);
        if (url.indexOf('steamcommunity.com/actions/SearchApps/') !== -1) {
          options.onload({ status: 200, responseText: JSON.stringify([{ appid: 333, name: 'Community Only' }]) });
        } else if (url.indexOf('api/storesearch') !== -1) {
          options.onload({ status: 200, responseText: '{"items":[]}' });
        } else if (url.indexOf('search/suggest') !== -1) {
          options.onload({ status: 200, responseText: '' });
        } else {
          options.onload({ status: 404, responseText: '' });
        }
      }, 1);
    };
  `;

  try {
    const communityDom = load(
      '<!doctype html><html><body><h1>Humble Choice Test</h1>' + CARD('Community Only', 'CMTY-AAAAA-BBBBB') + '</body></html>',
      PAGE_URL,
      { fetchStub: COMMUNITY_STEAM, owned: [333] },
    );

    await waitFor(() => communityDom.window.document.getElementById('hbkc-host'));
    openPanel(communityDom);
    await waitFor(() => /Steam: 1 owned/.test(steamText(communityDom)), 30000);

    check('community search resolves a store-hidden title', tagsOf(communityDom, 'Community Only').includes('already owned'), tagsOf(communityDom, 'Community Only'));

    communityDom.window.close();
  } catch (err) {
    results.push({ name: 'community fallback', ok: false, detail: err.message });
    console.error('community fallback scenario failed: ' + err.message);
  }

  const failed = results.filter((result) => !result.ok);
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' checks passed');
  process.exit(failed.length ? 1 : 0);
})();
