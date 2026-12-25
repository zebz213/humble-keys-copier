// ==UserScript==
// @name         Humble Choice Bulk Key Extractor
// @namespace    https://violentmonkey.github.io/
// @version      3.7.0
// @description  Copy every key from a Humble Choice month in one click, label keys for games you already own on Steam, and redeem the rest to your Steam account.
// @author       zebz213
// @match        https://www.humblebundle.com/home/library
// @match        https://www.humblebundle.com/home/library/*
// @match        https://store.steampowered.com/account/registerkey
// @match        https://store.steampowered.com/account/registerkey/*
// @icon         https://www.google.com/s2/favicons?domain=humblebundle.com&sz=32
// @updateURL    https://raw.githubusercontent.com/zebz213/humble-keys-copier/main/humble-choice-bulk-key-extractor.user.js
// @downloadURL  https://raw.githubusercontent.com/zebz213/humble-keys-copier/main/humble-choice-bulk-key-extractor.user.js
// @homepageURL  https://github.com/zebz213/humble-keys-copier
// @license      MIT
// @grant        GM_setClipboard
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @connect      store.steampowered.com
// @connect      steamcommunity.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

/*
 * Works on the redesigned (Nov 2026) Humble library: /home/library and the
 * per-purchase pages /home/library/group/<id> ("November 2026 Humble Choice").
 *
 * Key discovery is DOM-only. Each item is a card whose action button carries
 * the state: a key (already revealed), "Reveal" (not revealed), or
 * "Copy Gift Link" (not a key). Nothing is fetched to read keys.
 *
 * Steam-only: Humble labels every Steam key with an aria-label="Steam"
 * platform badge. Cards without that badge (GOG, Epic, IGN Plus, Boot.dev, …)
 * are hidden from the list and never revealed, copied or redeemed.
 *
 * Steam integration (optional, needs you signed in to Steam in this browser):
 *   - store.steampowered.com/dynamicstore/userdata gives rgOwnedApps.
 *   - store.steampowered.com/api/storesearch maps a Humble title to an appid.
 *     Only confident name matches are labelled "already owned" — a wrong match
 *     would hide a key you actually need, so unmatched titles stay unlabelled.
 *
 * No cookie access: Steam's session cookies are never read, copied or forged.
 * Everything that needs the Steam login (reading the owned library, activating
 * keys) runs first-party on store.steampowered.com, where the browser attaches
 * the session itself and fetch({credentials:'same-origin'}) just works. Results
 * cross tabs through userscript storage:
 *   - Sync: the Humble page opens registerkey?hbkc=sync in a tab; that tab
 *     fetches dynamicstore/userdata, stores rgOwnedApps and closes itself.
 *   - Redeem: keys go into a queue in userscript storage and the Steam redeem
 *     page is opened. The same script activates them there through Steam's own
 *     /account/ajaxregisterkey endpoint, showing a per-key result.
 * Anonymous title lookups (storesearch, suggest, SearchApps) use
 * GM_xmlhttpRequest, which needs no cookies.
 * Rate limits: 10 failed / 50 successful activations per hour.
 */

(function () {
  'use strict';

  const FORMAT_KEY = 'format';
  const SKIP_OWNED_KEY = 'skipOwned';
  const APPID_CACHE_KEY = 'steam.appids.v7';
  const OVERRIDE_KEY = 'steam.appidOverrides';
  const OWNED_CACHE_KEY = 'steam.owned';
  const OWNED_TTL_MS = 6 * 60 * 60 * 1000;

  const PENDING_KEY = 'pendingKeys';
  const SYNC_REQUEST_KEY = 'steam.syncRequest';
  const SYNC_ERROR_KEY = 'steam.syncError';
  const SYNC_REQUEST_TTL_MS = 5 * 60 * 1000;
  const SYNC_WAIT_MS = 120000;
  const SYNC_POLL_MS = 400;
  /* Fast like Augmented Steam (which fires every key at once): up to four
     requests in flight with a short stagger between starts. Steam's real cap
     is per hour (50 ok / 10 failed), not per second, so this only changes wall
     clock; the code-53 stop is kept. */
  const ACTIVATE_CONCURRENCY = 4;
  const ACTIVATE_GAP_MS = 150;
  const ACTIVATE_TTL_MS = 10 * 60 * 1000;

  const REVEAL_GAP_MS = 700;
  const REVEAL_TIMEOUT_MS = 15000;
  const SEARCH_GAP_MS = 250;
  const CARD_SELECTOR = '[class*="bg-card"]';
  const REVEAL_RE = /^reveal(\s+key)?$/i;

  const STEAM = 'https://store.steampowered.com';
  const REDEEM_URL = STEAM + '/account/registerkey';

  /* Steam's purchase_result_details codes, as returned by ajaxregisterkey. */
  const REDEEM_ERRORS = {
    9: 'already owned on this Steam account',
    13: 'not available in this country',
    14: 'invalid product key',
    15: 'already activated on a different Steam account',
    24: 'requires the base game to be activated first',
    36: 'requires PlayStation 3 registration first',
    50: 'that is a Steam gift card / wallet code',
    53: 'too many activation attempts — wait and try later',
  };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /* ------------------------------------------------------------------ *
   * Settings
   * ------------------------------------------------------------------ */

  const settings = {
    get(key, fallback) {
      try {
        if (typeof GM_getValue === 'function') return GM_getValue(key, fallback);
        const raw = localStorage.getItem('hbkc.' + key);
        return raw === null ? fallback : JSON.parse(raw);
      } catch (err) {
        return fallback;
      }
    },
    set(key, value) {
      try {
        if (typeof GM_setValue === 'function') GM_setValue(key, value);
        else localStorage.setItem('hbkc.' + key, JSON.stringify(value));
      } catch (err) {
        /* best effort */
      }
    },
  };

  /* ------------------------------------------------------------------ *
   * Network (anonymous lookup helpers; authenticated Steam calls use fetch
   * on the Steam tab)
   * ------------------------------------------------------------------ */

  function request(options) {
    const { url, method = 'GET', data, headers, timeout = 20000 } = options;

    if (typeof GM_xmlhttpRequest === 'function') {
      return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          url,
          method,
          data,
          headers,
          timeout,
          onload: (response) => resolve({ status: response.status, text: response.responseText || '' }),
          onerror: () => reject(new Error('network error')),
          ontimeout: () => reject(new Error('request timed out')),
        });
      });
    }

    /* Fallback so the test harness can run; browsers block this cross-origin. */
    return fetch(url, { method, body: data, headers, credentials: 'include' }).then(async (response) => ({
      status: response.status,
      text: await response.text(),
    }));
  }

  /* Steam rate-limits bursts (we make ~20 lookups for a month), so a single
     429 must not be treated as "no such game". */
  async function requestWithRetry(options) {
    const backoff = Number(settings.get('retryBaseMs', 1000)) || 1000;
    let lastError = null;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await request(options);
        if (response.status === 429 || response.status >= 500) {
          lastError = new Error('HTTP ' + response.status);
          await sleep(backoff * (attempt + 1));
          continue;
        }
        return response;
      } catch (err) {
        lastError = err;
        await sleep(Math.round(backoff * 0.8) * (attempt + 1));
      }
    }

    throw lastError || new Error('request failed');
  }

  async function getJson(url, headers) {
    const response = await requestWithRetry({ url, headers });
    if (response.status !== 200) throw new Error('HTTP ' + response.status);
    try {
      return JSON.parse(response.text);
    } catch (err) {
      throw new Error('Steam returned something that is not JSON');
    }
  }

  /* ------------------------------------------------------------------ *
   * Name matching (deliberately strict: a wrong match hides a real key)
   * ------------------------------------------------------------------ */

  /* Steam is en-US; Humble mixes en-GB. "Theatre of Idols" finds nothing on
     Steam, "Theater of Idols" finds the game, so map both sides. */
  const SPELLINGS = [
    ['theatre', 'theater'],
    ['colour', 'color'],
    ['colours', 'colors'],
    ['armour', 'armor'],
    ['defence', 'defense'],
    ['centre', 'center'],
    ['catalogue', 'catalog'],
    ['grey', 'gray'],
    ['jewellery', 'jewelry'],
    ['licence', 'license'],
    ['practise', 'practice'],
    ['mould', 'mold'],
    ['fibre', 'fiber'],
    ['plough', 'plow'],
    ['sceptical', 'skeptical'],
    ['manoeuvre', 'maneuver'],
    ['aluminium', 'aluminum'],
  ];

  function usSpelling(value) {
    let text = String(value || '');
    for (const [uk, us] of SPELLINGS) {
      text = text.replace(new RegExp('\\b' + uk + '\\b', 'gi'), us);
    }
    return text;
  }

  function normalizeName(value) {
    return usSpelling(String(value || '').toLowerCase())
      .replace(/[®™©]/g, '')
      .replace(/&/g, ' and ')
      .replace(/\b(the|a|an)\b/g, ' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function tokenSet(value) {
    return new Set(normalizeName(value).split(' ').filter(Boolean));
  }

  function jaccard(a, b) {
    const left = tokenSet(a);
    const right = tokenSet(b);
    if (!left.size || !right.size) return 0;
    let shared = 0;
    for (const token of left) if (right.has(token)) shared += 1;
    return shared / (left.size + right.size - shared);
  }

  /* Words that only ever decorate a title ("Apocalypse Edition", "HD
     Remaster", "Game of the Year"), never distinguish two games. */
  const EDITION_TOKENS = new Set([
    'hd', 'remaster', 'remastered', 'remake', 'edition', 'definitive', 'deluxe', 'gold', 'complete',
    'ultimate', 'enhanced', 'special', 'collector', 'collectors', 'anniversary', 'premium', 'standard',
    'digital', 'apocalypse', 'legacy', 'goty', 'game', 'of', 'the', 'year', 'plus',
  ]);

  function stripEdition(value) {
    const words = normalizeName(value).split(' ').filter(Boolean);
    while (words.length > 1 && EDITION_TOKENS.has(words[words.length - 1])) words.pop();
    return words.join(' ');
  }

  function editionsOnly(value) {
    const words = normalizeName(value).split(' ').filter(Boolean);
    return words.length > 0 && words.every((word) => EDITION_TOKENS.has(word));
  }

  function stripParenthetical(value) {
    return String(value || '').replace(/\([^)]*\)/g, ' ');
  }

  function titleVariants(title) {
    const out = [];
    const add = (value) => {
      const trimmed = String(value || '').trim();
      if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    };

    for (const base of [title, stripParenthetical(title)]) {
      add(base);
      add(stripEdition(base));

      /* Colon subtitles ("Dead Rising 3: Apocalypse Edition") are safe to drop,
         but only for multi-word bases — "Crisol: …" would match the wrong app. */
      const colon = base.indexOf(':');
      if (colon > 3 && base.slice(0, colon).trim().split(/\s+/).length >= 2) {
        add(base.slice(0, colon));
        add(stripEdition(base.slice(0, colon)));
      }
    }

    return out;
  }

  function isConfidentMatch(humbleTitle, steamName) {
    const humble = normalizeName(humbleTitle);
    if (!humble) return false;

    const candidates = new Set();
    const add = (value) => {
      const normalized = normalizeName(value);
      if (normalized) candidates.add(normalized);
      const stripped = stripEdition(value);
      if (stripped) candidates.add(stripped);
    };

    add(steamName);
    add(stripParenthetical(steamName));
    for (const part of String(stripParenthetical(steamName)).split('/')) add(part);

    for (const candidate of candidates) {
      if (candidate === humble) return true;
      if (stripEdition(candidate) === stripEdition(humble)) return true;
      if (jaccard(candidate, humble) >= 0.9) return true;

      /* One title is the other plus decoration only. */
      if (candidate.startsWith(humble + ' ') && editionsOnly(candidate.slice(humble.length + 1))) return true;
      if (humble.startsWith(candidate + ' ') && editionsOnly(humble.slice(candidate.length + 1))) return true;
    }

    return false;
  }

  /* ------------------------------------------------------------------ *
   * Reading the Humble page
   * ------------------------------------------------------------------ */

  function looksLikeKey(text) {
    const value = String(text || '').trim();
    if (!value || /\s/.test(value)) return false;
    if (/^[A-Za-z0-9]{4,}(?:-[A-Za-z0-9]{4,}){1,5}$/.test(value)) return true;
    if (/^[A-Za-z0-9]{16,40}$/.test(value) && /\d/.test(value)) return true;
    return false;
  }

  const PLATFORM_LABEL_RE =
    /^(steam|gog(\.com)?|epic games|epic|origin|ea app|ea|ubisoft connect|uplay|xbox|microsoft store|nintendo|itch\.io|drm[- ]free)$/i;

  /* Steam cards carry `<div aria-label="Steam" role="img">` inside the
     platform-icons row. Fall back to any role=img badge in the card with a
     known platform label, in case Humble moves the icon out of that row. */
  function platformOf(card) {
    const names = [];
    const add = (node) => {
      const label = (node.getAttribute('aria-label') || '').trim();
      if (label && !names.includes(label)) names.push(label);
    };

    const scoped = card.querySelectorAll('[data-testid="platform-icons"] [aria-label]');
    for (const icon of scoped) add(icon);

    if (!names.length) {
      for (const icon of card.querySelectorAll('[role="img"][aria-label]')) {
        const label = (icon.getAttribute('aria-label') || '').trim();
        if (PLATFORM_LABEL_RE.test(label)) add(icon);
      }
    }

    return names.join(' / ');
  }

  function titleOf(card) {
    const accent = card.querySelector('[class*="text-accent"]');
    if (accent) {
      const text = accent.textContent.trim();
      if (text) return text;
    }

    for (const node of card.querySelectorAll('div, span, p')) {
      if (node.closest('button')) continue;
      if (node.children.length) continue;
      const text = (node.textContent || '').trim();
      if (!text || text.length > 120) continue;
      if (looksLikeKey(text)) continue;
      if (/^(steam|gog|epic games|epic|origin|ea app|xbox|ubisoft connect)$/i.test(text)) continue;
      return text;
    }
    return '';
  }

  function actionOf(card) {
    for (const button of card.querySelectorAll('button')) {
      const label = (button.innerText || button.textContent || '').trim();
      if (looksLikeKey(label)) return { kind: 'key', key: label, button };
      if (REVEAL_RE.test(label)) return { kind: 'reveal', button };
      if (/copy gift link/i.test(label)) return { kind: 'gift', button };
    }
    return null;
  }

  function scanItems() {
    const items = [];
    const seen = new Set();

    for (const button of document.querySelectorAll('button')) {
      const label = (button.innerText || button.textContent || '').trim();
      if (!looksLikeKey(label) && !REVEAL_RE.test(label) && !/copy gift link/i.test(label)) continue;

      const card = button.closest(CARD_SELECTOR);
      if (!card || seen.has(card)) continue;
      seen.add(card);

      const title = titleOf(card);
      if (!title) continue;

      const action = actionOf(card);
      if (!action) continue;

      items.push({
        card,
        title,
        platform: platformOf(card),
        kind: action.kind,
        key: action.key || '',
        button: action.button,
        appid: null,
        steamName: '',
        owned: null,
      });
    }

    return items;
  }

  function groupLinks() {
    const links = [];
    const seen = new Set();
    for (const anchor of document.querySelectorAll('a[href*="/home/library/group/"]')) {
      const href = anchor.getAttribute('href');
      const title = (anchor.innerText || anchor.textContent || '').trim().split('\n')[0];
      if (!href || !title || seen.has(href)) continue;
      seen.add(href);
      links.push({ href, title });
    }
    return links;
  }

  function pageTitle() {
    const heading = document.querySelector('h1');
    return heading ? heading.textContent.trim() : document.title;
  }

  function isGroupPage() {
    return /\/home\/library\/group\//.test(location.pathname);
  }

  /* ------------------------------------------------------------------ *
   * Steam: identity, owned apps, appid lookup
   * ------------------------------------------------------------------ */

  const steam = {
    status: 'idle',
    owned: null,
    at: 0,
    error: '',
    checking: false,
    waiting: false,
  };

  /* Strict: Humble labels every Steam key with an aria-label="Steam" badge.
     No Steam label (GOG, Epic, IGN Plus, Boot.dev, …) means not a Steam key. */
  function isSteamItem(item) {
    return /steam/i.test(item.platform || '');
  }

  /* Ownership is synced by a Steam tab and cached in userscript storage; the
     Humble tab never makes an authenticated Steam request. */
  function readOwnedCache() {
    const cached = settings.get(OWNED_CACHE_KEY, null);
    if (!cached || !Array.isArray(cached.appids) || !cached.appids.length) return null;
    return { appids: cached.appids, at: Number(cached.at) || 0 };
  }

  function useOwnedCache(cached) {
    steam.owned = new Set(cached.appids);
    steam.at = cached.at || 0;
  }

  function ownedStale() {
    return Boolean(steam.owned && steam.at && Date.now() - steam.at > OWNED_TTL_MS);
  }

  /* Runs on the Steam tab only: first-party fetch, the browser attaches the
     session cookie itself. Throws when Steam reports an empty library (not
     signed in) so a stale cache is never overwritten with nothing. */
  async function readOwnedOnSteamPage() {
    const response = await fetch('/dynamicstore/userdata/?_=' + Date.now(), { credentials: 'same-origin' });
    if (!response || !response.ok) throw new Error('Steam returned HTTP ' + (response ? response.status : 'error'));
    const data = await response.json();
    const appids = data && Array.isArray(data.rgOwnedApps) ? data.rgOwnedApps : [];
    if (!appids.length) throw new Error('not signed in on the Steam tab');
    settings.set(OWNED_CACHE_KEY, { appids, at: Date.now() });
    return appids;
  }

  /* Best-effort ownership refresh from the Steam page, used while a redeem
     queue is running and again after keys activate (so they show as owned). */
  async function refreshOwnedOnSteamPage(force) {
    const cached = readOwnedCache();
    if (!force && cached && Date.now() - cached.at < OWNED_TTL_MS) return cached.appids;
    try {
      const appids = await readOwnedOnSteamPage();
      settings.set(SYNC_REQUEST_KEY, null);
      settings.set(SYNC_ERROR_KEY, null);
      return appids;
    } catch (err) {
      return null;
    }
  }

  function syncRequestActive() {
    const request = settings.get(SYNC_REQUEST_KEY, null);
    return Boolean(request && typeof request.at === 'number' && Date.now() - request.at < SYNC_REQUEST_TTL_MS);
  }

  /* Humble tab: open the Steam sync tab, then wait for it to publish the cache
     (or an error) through userscript storage. */
  async function syncOwnedViaSteamTab() {
    const startedAt = Date.now();
    settings.set(SYNC_ERROR_KEY, null);
    settings.set(SYNC_REQUEST_KEY, { at: startedAt });

    const win = window.open(REDEEM_URL + '?hbkc=sync', '_blank');
    if (!win) {
      settings.set(SYNC_REQUEST_KEY, null);
      throw new Error('popup blocked — allow popups for Humble and click Sync');
    }

    const deadline = startedAt + SYNC_WAIT_MS;
    while (Date.now() < deadline) {
      await sleep(SYNC_POLL_MS);

      const error = settings.get(SYNC_ERROR_KEY, null);
      if (error && typeof error.at === 'number' && error.at >= startedAt) {
        throw new Error(error.message || 'sync failed');
      }

      const cached = readOwnedCache();
      if (cached && cached.at >= startedAt) return cached;

      if (win.closed) {
        const finalCache = readOwnedCache();
        if (finalCache && finalCache.at >= startedAt) return finalCache;
        throw new Error('the Steam tab closed before syncing');
      }
    }

    throw new Error('sync timed out — keep the Steam tab open');
  }

  async function queryStoresearch(title) {
    const query = STEAM + '/api/storesearch/?term=' + encodeURIComponent(title) + '&cc=US&l=en';
    const data = await getJson(query);
    const candidates = (data.items || []).filter((item) => item && item.type === 'app' && item.id);

    let best = null;
    for (const item of candidates) {
      const name = item.name || '';
      if (!isConfidentMatch(title, name)) continue;
      const score = normalizeName(title) === normalizeName(name) ? 2 : jaccard(title, name);
      if (!best || score > best.score) best = { appid: item.id, name, score };
    }
    return best;
  }

  function decodeEntities(value) {
    return String(value || '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#0?39;/g, "'")
      .replace(/&nbsp;/g, ' ');
  }

  /* Store search hides some older apps — "Resident Evil" (304240) never shows
     up in /api/storesearch, but the search-box autocomplete still lists it. */
  async function querySuggest(title) {
    const url = STEAM + '/search/suggest?term=' + encodeURIComponent(title) + '&f=games&cc=US&l=en';
    const response = await requestWithRetry({ url });
    if (response.status !== 200) return null;

    const pattern = /data-ds-appid="(\d+)"[\s\S]*?<div class="match_name">([^<]*)<\/div>/g;
    let best = null;
    let match;

    while ((match = pattern.exec(response.text)) !== null) {
      const name = decodeEntities(match[2]).trim();
      if (!isConfidentMatch(title, name)) continue;
      const score = normalizeName(title) === normalizeName(name) ? 2 : jaccard(title, name);
      if (!best || score > best.score) best = { appid: Number(match[1]), name, score };
    }

    return best;
  }

  /* Community search is a separate index/rate-limit; it also knows apps the
     store search hides. */
  async function queryCommunity(title) {
    const url = 'https://steamcommunity.com/actions/SearchApps/' + encodeURIComponent(title);
    const response = await requestWithRetry({ url });
    if (response.status !== 200) return null;

    let list = null;
    try {
      list = JSON.parse(response.text);
    } catch (err) {
      return null;
    }

    let best = null;
    for (const item of Array.isArray(list) ? list : []) {
      const name = item && item.name ? String(item.name) : '';
      if (!name || !isConfidentMatch(title, name)) continue;
      const score = normalizeName(title) === normalizeName(name) ? 2 : jaccard(title, name);
      if (!best || score > best.score) best = { appid: Number(item.appid), name, score };
    }
    return best;
  }

  async function searchAppDirect(title) {
    const queries = new Set();
    for (const variant of titleVariants(title)) {
      queries.add(variant);
      const american = usSpelling(variant);
      if (american) queries.add(american);
    }

    let attempts = 0;
    let failures = 0;

    for (const query of queries) {
      attempts += 1;
      let hit = null;
      try {
        hit = (await queryStoresearch(query)) || (await querySuggest(query));
      } catch (err) {
        failures += 1; /* keep trying the other variants */
      }
      if (hit) return hit;
      await sleep(120);
    }

    /* Every lookup errored → report failure, so the caller does not cache a
       "no such game" that would stick until the cache key changes. */
    if (attempts && failures === attempts) throw new Error('Steam lookups failed');

    /* Optional third source; a failure here must not change the verdict. */
    try {
      const community = await queryCommunity(title);
      if (community) return community;
    } catch (err) {
      /* ignore */
    }

    return null;
  }

  async function appDetails(appid) {
    const data = await getJson(STEAM + '/api/appdetails?appids=' + appid + '&l=en&cc=US');
    const entry = data && data[String(appid)];
    return entry && entry.success ? entry.data : null;
  }

  /* Split a title into candidate (base, suffix) pairs: an explicit dash first,
     then peeling the last two or three words. Humble is not consistent about
     the separator ("Umbrella Corps - Upgrade Pack" vs "… Upgrade Pack"). */
  function dlcSplits(title) {
    const out = [];
    const dashed = /^(.+?)\s+[-\u2013\u2014]\s+(.+)$/.exec(title);
    if (dashed) out.push([dashed[1].trim(), dashed[2].trim()]);

    const words = String(title).trim().split(/\s+/);
    for (const take of [2, 3]) {
      if (words.length - take < 2) continue;
      out.push([words.slice(0, words.length - take).join(' '), words.slice(words.length - take).join(' ')]);
    }

    return out;
  }

  /* DLC ("Game - Pack") never shows up in store search. Resolve the base game,
     walk Steam's dlc list, and match the DLC name exactly. */
  async function searchDlc(title) {
    for (const [baseTitle, suffix] of dlcSplits(title)) {
      let base = null;
      try {
        base = await searchAppDirect(baseTitle);
      } catch (err) {
        base = null;
      }
      if (!base) continue;

      const details = await appDetails(base.appid);
      const dlcIds = details && Array.isArray(details.dlc) ? details.dlc.slice(0, 12) : [];

      for (const appid of dlcIds) {
        await sleep(150);
        let dlc = null;
        try {
          dlc = await appDetails(appid);
        } catch (err) {
          dlc = null;
        }
        if (!dlc || !dlc.name) continue;
        /* DLC names often drop the base title ("Upgrade Pack/…"), so compare
           the Humble suffix too. */
        if (isConfidentMatch(title, dlc.name) || isConfidentMatch(suffix, dlc.name)) {
          return { appid, name: dlc.name, score: 1 };
        }
      }
    }

    return null;
  }

  async function searchApp(title) {
    const direct = await searchAppDirect(title);
    if (direct) return direct;
    return searchDlc(title);
  }

  async function resolveTitles(titles) {
    const cache = settings.get(APPID_CACHE_KEY, {}) || {};
    state.steamErrors = new Set();

    for (const title of titles) {
      const key = normalizeName(title);
      if (!key || Object.prototype.hasOwnProperty.call(cache, key)) continue;
      try {
        cache[key] = await searchApp(title);
      } catch (err) {
        /* Do not cache the failure — a transient error must not blank a title
           until the next cache-key bump. It is retried on the next check, and
           the row is not labelled "unlisted" because we do not know. */
        state.steamErrors.add(normalizeName(title));
        await sleep(SEARCH_GAP_MS);
        continue;
      }
      settings.set(APPID_CACHE_KEY, cache);
      await sleep(SEARCH_GAP_MS);
    }

    return cache;
  }

  function applyCachedSteam(items) {
    const cache = settings.get(APPID_CACHE_KEY, {}) || {};
    const overrides = settings.get(OVERRIDE_KEY, {}) || {};

    for (const item of items) {
      const key = normalizeName(item.title);
      const pinned = overrides[key];
      const hit = pinned ? { appid: Number(pinned), name: '' } : cache[key];
      if (hit && hit.appid) {
        item.appid = hit.appid;
        item.steamName = hit.name || '';
        item.owned = steam.owned ? steam.owned.has(hit.appid) : null;
      }
    }
    return items;
  }

  /* Some apps are delisted from every Steam name lookup (STAR WARS Dark Forces
     is unreachable by search, suggest or community search), so allow pinning
     the appid once; it is stored per title and reused. */
  async function teachAppId(item) {
    const entered = window.prompt('Steam appid for "' + item.title + '"', item.appid ? String(item.appid) : '');
    if (entered == null) return;

    const digits = String(entered).match(/(\d{2,})/);
    if (!digits) {
      toast('That is not an appid', 'error');
      return;
    }

    const appid = Number(digits[1]);
    try {
      const details = await appDetails(appid);
      if (!details) {
        toast('Steam has no app with id ' + appid, 'error');
        return;
      }

      const overrides = settings.get(OVERRIDE_KEY, {}) || {};
      overrides[normalizeName(item.title)] = appid;
      settings.set(OVERRIDE_KEY, overrides);
      toast('Pinned to ' + details.name);
      refresh();
    } catch (err) {
      toast('Could not verify that appid', 'error');
    }
  }

  async function checkSteam(force) {
    if (steam.checking) return;

    const cached = readOwnedCache();

    /* Auto (panel open / Refresh): use the synced cache; never open a tab. */
    if (!force) {
      if (cached) {
        useOwnedCache(cached);
        steam.status = 'checking';
        steam.waiting = false;
        steam.error = '';
        steam.checking = true;
        render();
        try {
          const titles = state.items
            .filter((item) => item.kind !== 'gift' && isSteamItem(item))
            .map((item) => item.title);
          await resolveTitles(titles);
          state.items = applyCachedSteam(scanItems());
          steam.status = 'ready';
        } finally {
          steam.checking = false;
          render();
        }
        return;
      }

      steam.owned = null;
      steam.at = 0;
      steam.status = 'unsynced';
      steam.error = '';
      render();
      return;
    }

    /* Explicit Sync: ask a Steam tab for the library. */
    steam.checking = true;
    steam.waiting = true;
    steam.status = 'checking';
    steam.error = '';
    render();

    try {
      const owned = await syncOwnedViaSteamTab();
      steam.waiting = false;
      useOwnedCache(owned);

      const titles = state.items
        .filter((item) => item.kind !== 'gift' && isSteamItem(item))
        .map((item) => item.title);
      await resolveTitles(titles);

      steam.status = 'ready';
      state.items = applyCachedSteam(scanItems());
    } catch (err) {
      steam.waiting = false;
      steam.error = err && err.message ? err.message : 'Steam sync failed';
      if (cached) {
        useOwnedCache(cached);
        steam.status = 'ready';
        toast('Steam sync failed: ' + steam.error, 'error');
        void resolveMissing();
      } else {
        steam.status = 'error';
        steam.owned = null;
        steam.at = 0;
      }
    } finally {
      steam.checking = false;
      render();
    }
  }

  function steamLabel() {
    if (steam.status === 'checking') {
      return steam.waiting ? 'Steam: waiting for Steam tab…' : 'Steam: checking…';
    }
    if (steam.status === 'error') return 'Steam: ' + steam.error;
    if (steam.status !== 'ready' || !steam.owned) return 'Steam: not synced';

    const ownedHere = state.items.filter((item) => item.owned).length;
    return (
      'Steam: ' + steam.owned.size.toLocaleString() + ' owned · ' + ownedHere + ' here' + (ownedStale() ? ' (stale)' : '')
    );
  }

  /* ------------------------------------------------------------------ *
   * Clipboard
   * ------------------------------------------------------------------ */

  async function copyText(text) {
    try {
      if (typeof GM_setClipboard === 'function') {
        GM_setClipboard(text, 'text');
        return true;
      }
    } catch (err) {
      /* fall through */
    }
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      /* fall through */
    }
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.cssText = 'position:fixed;top:-1000px;left:-1000px;opacity:0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch (err) {
      return false;
    }
  }

  /* ------------------------------------------------------------------ *
   * UI
   * ------------------------------------------------------------------ */

  const state = {
    items: [],
    busy: false,
    armed: false,
    failures: [],
    results: new Map(),
    trigger: null,
    pill: null,
    skipOwned: settings.get(SKIP_OWNED_KEY, true) !== false,
  };

  let shadow = null;
  let panel = null;
  let statusEl = null;
  let listEl = null;
  let copyBtn = null;
  let redeemBtn = null;
  let hintEl = null;
  let steamEl = null;
  let skipEl = null;
  let formatEl = null;
  let toastEl = null;
  let armTimer = 0;
  let toastTimer = 0;

  const styles = `
    :host { all: initial;
      --hbkc-bg: hsl(217 33% 17%);
      --hbkc-text: hsl(210 40% 98%);
      --hbkc-border: hsl(215 25% 27%);
      --hbkc-accent: hsl(262 83% 58%);
      --hbkc-on-accent: hsl(210 40% 98%);
      --hbkc-surface: hsl(215 25% 27%);
      --hbkc-muted: hsl(213 27% 84% / .62);
      --hbkc-danger: #ff7b72;
    }
    * { box-sizing: border-box; }
    .pill, .panel { font: 13px/1.45 Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
    .pill { position: fixed; right: 16px; bottom: 16px; z-index: 2147483000; display: flex; align-items: center;
      gap: 6px; padding: 9px 14px; border: 0; border-radius: 999px; background: var(--hbkc-accent);
      color: var(--hbkc-on-accent); font-weight: 600; cursor: pointer; box-shadow: 0 6px 20px rgba(0,0,0,.35); }
    .pill:hover { filter: brightness(1.1); }
    .panel { position: fixed; right: 16px; bottom: 64px; z-index: 2147483000; width: 420px;
      max-width: calc(100vw - 16px); max-height: 78vh; display: flex; flex-direction: column;
      background: var(--hbkc-bg); color: var(--hbkc-text);
      border: 1px solid color-mix(in srgb, var(--hbkc-border) 85%, transparent); border-radius: 12px; overflow: hidden;
      box-shadow: 0 18px 48px rgba(0,0,0,.55); }
    [hidden] { display: none !important; }
    header { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px;
      padding: 12px 12px 10px 14px; border-bottom: 1px solid color-mix(in srgb, var(--hbkc-border) 70%, transparent); }
    header strong { display: block; font-size: 14px; }
    .status { display: block; color: var(--hbkc-muted); font-size: 11.5px; margin-top: 2px; }
    .close { border: 0; background: transparent; color: var(--hbkc-muted); font-size: 20px; line-height: 1; cursor: pointer;
      padding: 0 4px; border-radius: 6px; }
    .close:hover { color: var(--hbkc-text); background: color-mix(in srgb, var(--hbkc-text) 10%, transparent); }
    .actions { padding: 10px 14px; border-bottom: 1px solid color-mix(in srgb, var(--hbkc-border) 70%, transparent);
      background: color-mix(in srgb, var(--hbkc-bg) 92%, var(--hbkc-text) 4%); }
    .buttons { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .btn { padding: 8px 10px; border-radius: 7px; border: 1px solid var(--hbkc-accent); background: var(--hbkc-accent);
      color: var(--hbkc-on-accent); font: inherit; font-weight: 600; cursor: pointer; }
    .btn:hover:not(:disabled) { filter: brightness(1.1); }
    .btn.secondary { border-color: var(--hbkc-border); background: var(--hbkc-surface); color: var(--hbkc-text); }
    .btn.secondary:hover:not(:disabled) { filter: brightness(1.08); background: var(--hbkc-surface); }
    .btn.warn { border-color: #d29922; background: #9e6a03; color: #fff; }
    .btn.warn:hover:not(:disabled) { filter: none; background: #bb8009; }
    .btn:disabled { opacity: .5; cursor: default; }
    .note { margin-top: 7px; font-size: 11.5px; color: #d29922; }
    .note.error { color: var(--hbkc-danger); white-space: pre-wrap; }
    .steam { display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 7px 14px; border-bottom: 1px solid color-mix(in srgb, var(--hbkc-border) 55%, transparent);
      color: var(--hbkc-muted); font-size: 11.5px; }
    .steam .state.error { color: var(--hbkc-danger); }
    .steam label { display: inline-flex; align-items: center; gap: 4px; }
    .steam input { accent-color: var(--hbkc-accent); }
    .list { overflow: auto; padding: 4px 10px 10px; flex: 1; }
    .item { display: flex; align-items: baseline; gap: 6px; padding: 6px 4px;
      border-bottom: 1px solid color-mix(in srgb, var(--hbkc-border) 40%, transparent); }
    .item:last-child { border-bottom: 0; }
    .item.owned .name { color: color-mix(in srgb, var(--hbkc-text) 45%, transparent); }
    .name { flex: 1; min-width: 0; font-size: 12.5px; overflow-wrap: anywhere; }
    .tag { flex: none; font-size: 9.5px; font-weight: 700; letter-spacing: .04em;
      padding: 1px 6px; border-radius: 999px; background: color-mix(in srgb, var(--hbkc-text) 9%, transparent);
      color: var(--hbkc-muted); }
    .tag.owned { background: color-mix(in srgb, var(--hbkc-accent) 30%, transparent);
      color: color-mix(in srgb, var(--hbkc-on-accent) 92%, transparent); }
    .tag.unlisted { background: rgba(210, 153, 34, .18); color: #e3b341; }
    .tag.ok { background: rgba(46, 160, 67, .28); color: #d7f5e3; }
    .tag.fail { background: rgba(248, 81, 73, .25); color: #ffb3ad; }
    .item .link { font-size: 10.5px; }
    .empty { color: var(--hbkc-muted); font-size: 12px; padding: 12px 6px; line-height: 1.5; }
    .empty a { color: color-mix(in srgb, var(--hbkc-accent) 55%, #fff); text-decoration: none; }
    .empty a:hover { text-decoration: underline; }
    footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 9px 14px;
      border-top: 1px solid color-mix(in srgb, var(--hbkc-border) 70%, transparent);
      background: color-mix(in srgb, var(--hbkc-bg) 80%, #000); color: var(--hbkc-muted); font-size: 11.5px; }
    select { margin-left: 5px; padding: 4px 6px; border-radius: 6px; border: 1px solid var(--hbkc-border);
      background: color-mix(in srgb, var(--hbkc-bg) 70%, #000); color: var(--hbkc-text); font: inherit; }
    .link { border: 0; background: transparent; color: color-mix(in srgb, var(--hbkc-accent) 55%, #fff);
      font: inherit; cursor: pointer; padding: 0; }
    .link:hover { text-decoration: underline; }
    .link:disabled { color: color-mix(in srgb, var(--hbkc-text) 40%, transparent); cursor: default; }
    .toast { position: absolute; left: 50%; bottom: 46px; transform: translateX(-50%); padding: 7px 12px;
      border-radius: 8px; background: var(--hbkc-accent); color: var(--hbkc-on-accent); font-size: 12px; font-weight: 600;
      box-shadow: 0 6px 18px rgba(0,0,0,.4); pointer-events: none; max-width: 90%; }
    .toast.error { background: #b62324; color: #fff; }
    .toast.info { background: var(--hbkc-surface); color: var(--hbkc-text); }
  `;

  /* Humble exposes shadcn-style HSL tokens on the document (--card,
     --foreground, --border, --primary, …). Read them at runtime so the panel
     follows the site's palette (and any future theme) instead of hardcoding
     colours; fall back to sampling real elements if the tokens disappear. */
  function applyTheme() {
    if (!shadow || !shadow.host) return;
    const host = shadow.host;
    const root = document.body || document.documentElement;
    if (!root) return;
    const style = getComputedStyle(root);

    const token = (name) => {
      const raw = (style.getPropertyValue(name) || '').trim();
      return raw ? 'hsl(' + raw.replace(/,/g, ' ').replace(/\s+/g, ' ').trim() + ')' : '';
    };
    const set = (prop, value) => {
      if (value) host.style.setProperty(prop, value);
    };

    set('--hbkc-bg', token('--card'));
    set('--hbkc-text', token('--foreground'));
    set('--hbkc-border', token('--border'));
    set('--hbkc-accent', token('--primary'));
    set('--hbkc-on-accent', token('--primary-foreground'));
    set('--hbkc-surface', token('--secondary'));
    const muted = token('--muted-foreground');
    if (muted) set('--hbkc-muted', 'color-mix(in srgb, ' + muted + ' 62%, transparent)');

    if (!token('--card')) {
      const isColor = (value) => value && value !== 'rgba(0, 0, 0, 0)' && value !== 'transparent';
      const card = document.querySelector(CARD_SELECTOR);
      const cardStyle = card ? getComputedStyle(card) : null;
      if (cardStyle) {
        if (isColor(cardStyle.backgroundColor)) set('--hbkc-bg', cardStyle.backgroundColor);
        if (cardStyle.color) set('--hbkc-text', cardStyle.color);
        if (isColor(cardStyle.borderColor)) set('--hbkc-border', cardStyle.borderColor);
      }
      const primaryButton = document.querySelector('button.bg-primary, a.bg-primary, [class*="bg-primary"]');
      const primaryStyle = primaryButton ? getComputedStyle(primaryButton) : null;
      if (primaryStyle && isColor(primaryStyle.backgroundColor)) set('--hbkc-accent', primaryStyle.backgroundColor);
    }
  }

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [key, value] of Object.entries(props)) {
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (value !== undefined && value !== null) node.setAttribute(key, value);
      }
    }
    for (const child of children) if (child) node.append(child);
    return node;
  }

  function toast(message, kind) {
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.className = 'toast' + (kind ? ' ' + kind : '');
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
    }, kind === 'error' ? 6000 : 2600);
  }

  function plural(count, one, many) {
    return count + ' ' + (count === 1 ? one : many);
  }

  /* Positioned from <body>, never inserted into Humble's React tree: mutating
     their markup before hydration triggers React #418 and the node gets
     dropped. Tailwind classes still apply, so the button looks native. */
  const REDEEM_LINK_RE = /how to redeem|steam instructions|redeem key/i;

  function redeemLink() {
    const candidates = Array.from(document.querySelectorAll('a[href*="support.humblebundle.com"]')).filter((anchor) => {
      const rect = anchor.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
    if (!candidates.length) return null;

    const first = document.querySelector(CARD_SELECTOR);
    const cardTop = first ? first.getBoundingClientRect().top : Number.POSITIVE_INFINITY;
    /* Header links above the cards. Single-item purchases can show two (e.g.
       "How to Redeem Keys" plus "Steam Instructions"); use the lowest one so
       the button lands under it, never on top of a visible link. */
    const above = candidates.filter((anchor) => anchor.getBoundingClientRect().bottom <= cardTop + 2);
    const pool = above.length ? above : candidates;
    const matching = pool.filter((anchor) => REDEEM_LINK_RE.test((anchor.textContent || '').trim()));
    const use = matching.length ? matching : pool;
    return use.reduce((lowest, anchor) =>
      anchor.getBoundingClientRect().bottom > lowest.getBoundingClientRect().bottom ? anchor : lowest,
    );
  }

  function mountTrigger(trigger) {
    const first = document.querySelector(CARD_SELECTOR);
    if (!first || !document.body) return false;

    /* Copy the card's Steam button, so the fill, height and radius match. */
    const sample =
      Array.from(document.querySelectorAll('button')).find(
        (button) => /^steam$/i.test((button.textContent || '').trim()) && /bg-primary/.test(button.className),
      ) || document.querySelector('button[class*="bg-primary"]');
    trigger.className = 'hbkc-trigger' + (sample ? ' ' + sample.className : '');
    applyTheme();

    const host = document.createElement('div');
    host.id = 'hbkc-trigger-host';
    host.style.cssText =
      'position:absolute;z-index:2147482000;display:flex;pointer-events:none;transform:translateX(-100%);';
    trigger.style.pointerEvents = 'auto';
    host.appendChild(trigger);
    document.body.appendChild(host);
    state.triggerHost = host;

    /* Right-aligned under the redeem/instructions link. The list gets pushed
       down by exactly enough that the space above and below the button equals
       the gap between two cards, and a small clearance keeps the button off
       the link's underline. */
    state.placeTrigger = () => {
      const link = redeemLink();
      const card = document.querySelector(CARD_SELECTOR);
      if (!card) return;

      const CLEARANCE = 6;
      let cardRect = card.getBoundingClientRect();
      const container = card.parentElement;
      const height = Math.round(host.getBoundingClientRect().height) || 36;

      if (!link) {
        /* No support link on this page: sit just above the card, right-aligned. */
        host.style.left = Math.max(0, cardRect.right + window.scrollX) + 'px';
        host.style.top = Math.max(0, cardRect.top + window.scrollY - height - CLEARANCE) + 'px';
        return;
      }

      const linkRect = link.getBoundingClientRect();

      if (state.gapExtra == null) {
        const cards = document.querySelectorAll(CARD_SELECTOR);
        const cardGap =
          cards.length > 1 ? Math.max(0, Math.round(cards[1].getBoundingClientRect().top - cardRect.bottom)) : 20;
        const wanted = height + 2 * cardGap + CLEARANCE;
        const current = Math.max(0, Math.round(cardRect.top - linkRect.bottom));
        state.gapExtra = Math.max(0, wanted - current);
      }

      if (state.gapExtra && container) {
        if (state.gapBase == null) state.gapBase = parseFloat(getComputedStyle(container).paddingTop) || 0;
        const value = state.gapBase + state.gapExtra + 'px';
        if (container.style.paddingTop !== value) {
          container.style.paddingTop = value;
          cardRect = card.getBoundingClientRect();
        }
      }

      host.style.left = Math.max(0, linkRect.right + window.scrollX) + 'px';

      const gapTop = linkRect.bottom + window.scrollY + CLEARANCE;
      const gapBottom = cardRect.top + window.scrollY;
      const centred = gapTop + (gapBottom - gapTop) / 2 - height / 2;
      host.style.top = Math.max(gapTop, Math.min(centred, gapBottom - height)) + 'px';
    };
    state.placeTrigger();

    window.addEventListener('resize', () => state.placeTrigger && state.placeTrigger());
    window.addEventListener('load', () => state.placeTrigger && state.placeTrigger());
    setTimeout(() => state.placeTrigger && state.placeTrigger(), 1200);
    return true;
  }

  /* Anchor the panel next to the Bulk Extractor button: in the free gutter to
     the button's right when there is room (so it covers no key cards), else
     tucked under the button as a fallback. */
  function positionPanel() {
    if (!panel || panel.hidden) return;
    const trigger = state.trigger;
    if (!trigger || !trigger.isConnected) {
      panel.style.left = '';
      panel.style.top = '';
      return;
    }

    const rect = trigger.getBoundingClientRect();
    const margin = 8;
    const width = Math.min(420, Math.max(300, window.innerWidth - margin * 2));
    const gutter = window.innerWidth - rect.right - margin;

    let left;
    let top;
    if (gutter >= width) {
      left = rect.right + margin;
      top = Math.max(margin, rect.top - 6);
    } else {
      left = Math.min(Math.max(margin, rect.right - width), window.innerWidth - width - margin);
      top = Math.min(rect.bottom + margin, Math.max(margin, window.innerHeight - 240));
    }

    panel.style.left = Math.round(left) + 'px';
    panel.style.top = Math.round(top) + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
    panel.style.width = Math.round(width) + 'px';
    panel.style.maxHeight = Math.max(240, Math.round(window.innerHeight - top - 12)) + 'px';
  }

  function togglePanel() {
    panel.hidden = !panel.hidden;
    if (!panel.hidden) {
      refresh();
      applyTheme();
      positionPanel();
      if (steam.status === 'idle') checkSteam(false);
    }
  }

  /* Only offer the button when the page actually has keys to extract — the
     library home renders cards too, but none of them carry a key. */
  function syncTrigger() {
    if (!state.items.some(isSteamItem)) {
      if (state.pill) state.pill.hidden = true;
      if (state.triggerHost) state.triggerHost.style.display = 'none';
      return;
    }

    if (!state.trigger) {
      const trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.textContent = 'Bulk Extractor';
      if (mountTrigger(trigger)) {
        trigger.addEventListener('click', togglePanel);
        state.trigger = trigger;
      }
    }

    if (state.pill) state.pill.hidden = Boolean(state.trigger);
    if (state.triggerHost) state.triggerHost.style.display = 'flex';
    if (state.placeTrigger) state.placeTrigger();
  }

  function build() {
    const host = document.createElement('div');
    host.id = 'hbkc-host';
    (document.body || document.documentElement).appendChild(host);
    shadow = host.attachShadow({ mode: 'open' });

    const pill = el('button', { class: 'pill', type: 'button', title: 'Humble keys — copy all' }, '🔑 Keys');
    state.pill = pill;
    pill.addEventListener('click', togglePanel);

    statusEl = el('span', { class: 'status', text: 'Reading page…' });
    const closeBtn = el('button', { class: 'close', type: 'button', title: 'Close', 'aria-label': 'Close' }, '×');

    copyBtn = el('button', { class: 'btn', type: 'button', text: 'Copy keys' });
    redeemBtn = el('button', { class: 'btn secondary', type: 'button', text: 'Redeem on Steam' });
    hintEl = el('div', { class: 'note', hidden: '' });

    steamEl = el('div', { class: 'steam' });
    skipEl = el('input', { type: 'checkbox' });
    skipEl.checked = state.skipOwned;

    formatEl = el('select', { 'aria-label': 'Copy format' });
    formatEl.append(
      el('option', { value: 'name-key' }, 'Name: KEY'),
      el('option', { value: 'key' }, 'KEY only'),
      el('option', { value: 'tsv' }, 'Name ⇥ KEY'),
    );
    formatEl.value = settings.get(FORMAT_KEY, 'name-key') || 'name-key';

    const refreshBtn = el('button', { class: 'link', type: 'button', 'data-hbkc': 'refresh' }, 'Refresh');
    const steamLink = el('button', { class: 'link', type: 'button', 'data-hbkc': 'steam' }, 'Steam page');
    steamLink.addEventListener('click', () => {
      const targets = selectableItems()
        .filter(isSteamItem)
        .map((item) => ({ title: item.title, key: item.key }));
      if (!targets.length) {
        toast('No Steam keys to send', 'info');
        return;
      }
      void handOff(targets, 'Sent ' + plural(targets.length, 'key', 'keys') + ' to the Steam tab');
    });

    listEl = el('div', { class: 'list' });
    toastEl = el('div', { class: 'toast', hidden: '' });

    panel = el(
      'div',
      { class: 'panel', hidden: '' },
      el('header', {}, el('div', {}, el('strong', { text: 'Humble Choice Bulk Key Extractor' }), statusEl), closeBtn),
      el('div', { class: 'actions' }, el('div', { class: 'buttons' }, copyBtn, redeemBtn), hintEl),
      steamEl,
      listEl,
      el('footer', {}, el('label', {}, 'Format', formatEl), el('span', {}, steamLink, ' · ', refreshBtn)),
      toastEl,
    );

    shadow.append(el('style', {}, styles), pill, panel);
    applyTheme();
    closeBtn.addEventListener('click', () => {
      panel.hidden = true;
    });
    copyBtn.addEventListener('click', onCopyClick);
    redeemBtn.addEventListener('click', onRedeemClick);
    skipEl.addEventListener('change', () => {
      state.skipOwned = skipEl.checked;
      settings.set(SKIP_OWNED_KEY, skipEl.checked);
      disarm();
      render();
    });
    formatEl.addEventListener('change', () => {
      settings.set(FORMAT_KEY, formatEl.value);
      render();
    });
    refreshBtn.addEventListener('click', () => {
      refresh();
      checkSteam(false);
    });

    const reposition = () => {
      if (panel && !panel.hidden) positionPanel();
    };
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, { passive: true });

    refresh();
  }

  function disarm() {
    state.armed = false;
    clearTimeout(armTimer);
  }

  function selectableItems() {
    return state.items.filter(
      (item) => item.kind === 'key' && isSteamItem(item) && !(state.skipOwned && item.owned),
    );
  }

  function redeemableItems() {
    return selectableItems();
  }

  function render() {
    const all = state.items;
    const visible = all.filter(isSteamItem);
    const skipped = all.filter((item) => !isSteamItem(item));
    const pending = visible.filter((item) => item.kind === 'reveal');
    const owned = visible.filter((item) => item.owned);
    const gifts = visible.filter((item) => item.kind === 'gift');
    const targets = selectableItems();
    const curable = visible.filter((item) => item.kind === 'key' || item.kind === 'reveal').length;
    const total = targets.length + pending.length;

    statusEl.textContent = all.length
      ? pageTitle() + ' · ' + plural(curable, 'key', 'keys') +
        (owned.length ? ' · ' + owned.length + ' owned' : '') +
        (pending.length ? ' · ' + pending.length + ' unrevealed' : '') +
        (skipped.length ? ' · ' + skipped.length + ' non-Steam' : '')
      : pageTitle();

    steamEl.textContent = '';
    const stateSpan = el('span', {
      class: 'state' + (steam.status === 'error' ? ' error' : ''),
      text: steamLabel(),
    });
    const right = el('span', {});
    const skipLabel = el('label', {}, skipEl, 'Skip owned');
    const checkLink = el('button', {
      class: 'link',
      type: 'button',
      title: 'Open a Steam tab to read your library (it closes itself)',
      text: steam.checking ? 'Syncing…' : 'Sync',
    });
    checkLink.disabled = steam.checking || state.busy;
    checkLink.addEventListener('click', () => checkSteam(true));
    right.append(skipLabel, document.createTextNode(' · '), checkLink);
    steamEl.append(stateSpan, right);

    if (!visible.length) {
      copyBtn.hidden = true;
      redeemBtn.hidden = true;
      hintEl.hidden = true;
      listEl.textContent = '';
      const groups = groupLinks();
      const empty = el('div', { class: 'empty' });
      if (skipped.length) {
        empty.textContent =
          plural(skipped.length, 'non-Steam item', 'non-Steam items') +
          ' on this page — this extractor only handles Steam keys.';
      } else if (groups.length) {
        empty.append(el('div', { text: 'Open a purchase to copy its keys:' }));
        for (const group of groups.slice(0, 12)) {
          empty.append(el('div', {}, el('a', { href: group.href, text: group.title })));
        }
        empty.append(el('div', { text: 'The month page lists every item with its key.' }));
      } else {
        empty.textContent = isGroupPage()
          ? 'No key cards found on this page. Wait for it to finish loading, then hit Refresh.'
          : 'Open a Humble Choice month from your library, then copy its keys here.';
      }
      listEl.append(empty);
      return;
    }

    const redeemable = redeemableItems().length;
    copyBtn.hidden = false;
    redeemBtn.hidden = false;
    copyBtn.disabled = state.busy || total === 0;
    redeemBtn.disabled = state.busy || redeemable === 0;

    copyBtn.textContent = state.armed
      ? 'Reveal ' + pending.length + ' & copy ' + total
      : 'Copy ' + plural(total, 'key', 'keys');
    copyBtn.className = 'btn' + (state.armed ? ' warn' : '');

    redeemBtn.textContent = 'Redeem ' + plural(redeemable, 'Steam key', 'Steam keys');
    redeemBtn.className = 'btn secondary';

    hintEl.hidden = false;
    if (state.failures.length) {
      hintEl.className = 'note error';
      hintEl.textContent = state.failures.join('\n');
    } else if (state.armed) {
      hintEl.className = 'note';
      hintEl.textContent = 'Revealing is permanent — Humble stops offering gift links for those items.';
    } else if (steam.status === 'error' && steam.error) {
      hintEl.className = 'note';
      hintEl.textContent = 'Steam sync: ' + steam.error + ' — ownership labels unavailable.';
    } else if (steam.status === 'unsynced') {
      hintEl.className = 'note';
      hintEl.textContent = 'Steam library not synced yet — click Sync to label games you already own.';
    } else if (gifts.length || skipped.length) {
      hintEl.className = 'note';
      const parts = [];
      if (skipped.length) parts.push(plural(skipped.length, 'non-Steam item', 'non-Steam items') + ' hidden');
      if (gifts.length) parts.push(plural(gifts.length, 'gift link is', 'gift links are') + ' skipped (not a key)');
      hintEl.textContent = parts.join(' · ');
    } else {
      hintEl.hidden = true;
    }

    listEl.textContent = '';
    for (const item of visible) {
      const tags = [];
      const steamKey = item.kind !== 'gift';
      if (item.owned) {
        tags.push(el('span', { class: 'tag owned', text: 'already owned' }));
      } else if (steam.status === 'ready' && steam.owned && !item.appid && item.kind !== 'gift'
        && !(state.steamErrors && state.steamErrors.has(normalizeName(item.title)))) {
        tags.push(el('span', {
          class: 'tag unlisted',
          title: 'Steam search does not list this title — it may be delisted. Use "appid" to pin it.',
          text: 'unlisted',
        }));
      }
      if (!item.owned && steamKey) {
        const pin = el('button', { class: 'link', type: 'button', title: 'Set the Steam appid for this title' }, 'appid');
        pin.addEventListener('click', () => teachAppId(item));
        tags.push(pin);
      }
      const result = state.results.get(item.title);
      if (result) {
        tags.push(el('span', { class: 'tag ' + (result.ok ? 'ok' : 'fail'), text: result.ok ? 'activated' : result.message }));
      }
      if (item.kind === 'reveal') tags.push(el('span', { class: 'tag', text: 'unrevealed' }));
      if (item.kind === 'gift') tags.push(el('span', { class: 'tag', text: 'gift link' }));

      listEl.append(
        el(
          'div',
          { class: 'item' + (item.owned ? ' owned' : '') },
          el('span', { class: 'name', text: item.title }),
          ...tags,
        ),
      );
    }
  }

  function refresh() {
    state.items = applyCachedSteam(scanItems());
    state.failures = [];
    disarm();
    render();
    void resolveMissing();
    syncTrigger();
  }

  /* Items can render after the Steam check (lazy lists, filters). Resolve only
     titles we have never looked up, so this settles after the first pass. */
  let resolving = false;

  async function resolveMissing() {
    if (steam.status !== 'ready' || resolving) return;
    resolving = true;
    try {
      const cache = settings.get(APPID_CACHE_KEY, {}) || {};
      const missing = state.items
        .filter((item) => item.kind !== 'gift' && isSteamItem(item))
        .map((item) => item.title)
        .filter((title) => !Object.prototype.hasOwnProperty.call(cache, normalizeName(title)));
      if (!missing.length) return;
      await resolveTitles(missing);
      state.items = applyCachedSteam(scanItems());
      render();
    } finally {
      resolving = false;
    }
  }

  function onCopyClick() {
    if (state.busy) return;
    const pending = state.items.filter((item) => item.kind === 'reveal' && isSteamItem(item));
    if (pending.length && !state.armed) {
      state.armed = true;
      clearTimeout(armTimer);
      armTimer = setTimeout(() => {
        state.armed = false;
        render();
      }, 8000);
      render();
      return;
    }
    disarm();
    runCopy();
  }

  /* Redeem reveals covered Steam keys on the first click — no second confirm. */
  function onRedeemClick() {
    if (state.busy) return;
    disarm();
    runRedeem();
  }

  function findReveal(title) {
    return scanItems().find((item) => item.title === title && item.kind === 'reveal');
  }

  function findKey(title) {
    return scanItems().find((item) => item.title === title && item.kind === 'key');
  }

  async function revealOne(title) {
    const item = findReveal(title);
    if (!item) {
      const existing = findKey(title);
      if (existing) return existing.key;
      throw new Error('no Reveal button found');
    }

    item.button.click();

    const deadline = Date.now() + REVEAL_TIMEOUT_MS;
    let dialogHandled = false;

    while (Date.now() < deadline) {
      await sleep(350);

      if (!dialogHandled) {
        const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]');
        if (dialog) {
          const confirm = Array.from(dialog.querySelectorAll('button')).find((button) =>
            /^(reveal|confirm|yes|continue|redeem)$/i.test((button.innerText || '').trim()),
          );
          if (confirm) {
            confirm.click();
            dialogHandled = true;
          }
        }
      }

      const revealed = findKey(title);
      if (revealed) return revealed.key;
    }

    throw new Error('no key appeared (timed out)');
  }

  async function revealPending(button) {
    const titles = state.items
      .filter((item) => item.kind === 'reveal' && isSteamItem(item))
      .map((item) => item.title);

    for (let index = 0; index < titles.length; index += 1) {
      button.textContent = 'Revealing ' + (index + 1) + '/' + titles.length + '…';
      try {
        await revealOne(titles[index]);
      } catch (err) {
        state.failures.push(titles[index] + ': ' + (err && err.message ? err.message : 'reveal failed'));
      }
      if (index < titles.length - 1) await sleep(REVEAL_GAP_MS);
    }
  }

  async function runCopy() {
    state.busy = true;
    state.failures = [];
    render();

    try {
      await revealPending(copyBtn);
    } finally {
      state.busy = false;
      state.items = applyCachedSteam(scanItems());
    }

    const format = formatEl.value;
    const lines = selectableItems().map((item) => formatLine(item, format));

    if (lines.length) {
      const copied = await copyText(lines.join('\n'));
      if (copied) {
        toast('Copied ' + plural(lines.length, 'key', 'keys') + (state.skipOwned && state.items.some((i) => i.owned) ? ' (owned skipped)' : ''));
      } else {
        toast('Clipboard blocked by the browser', 'error');
      }
    } else {
      toast('Nothing to copy — every key is already owned', 'info');
    }

    render();
  }

  async function handOff(targets, message) {
    settings.set(PENDING_KEY, { keys: targets, source: pageTitle(), at: Date.now() });
    let win = null;
    try {
      win = window.open(REDEEM_URL, '_blank');
    } catch (err) {
      win = null;
    }

    /* Normal path: keys travel through storage to the Steam tab, not the
       clipboard (clipboard history / other apps are a prime swipe target). */
    if (win) {
      toast(message);
      return;
    }

    /* Only when the popup was blocked do we fall back to the clipboard. */
    if (targets.length) await copyText(targets.map((target) => target.key).join('\n'));
    toast('Popup blocked — keys copied instead', 'error');
  }

  async function runRedeem() {
    const expected = state.items.filter(
      (item) => (item.kind === 'key' || item.kind === 'reveal') && isSteamItem(item) && !(state.skipOwned && item.owned),
    ).length;

    if (!expected) {
      toast('Nothing to redeem — every key is already owned', 'info');
      return;
    }

    state.busy = true;
    state.failures = [];
    state.results = new Map();
    render();

    try {
      await revealPending(redeemBtn);
      state.items = applyCachedSteam(scanItems());

      const targets = selectableItems()
        .filter(isSteamItem)
        .map((item) => ({ title: item.title, key: item.key }));

      if (!targets.length) {
        toast('Nothing to redeem — every key is already owned', 'info');
        return;
      }

      await handOff(targets, 'Sent ' + plural(targets.length, 'key', 'keys') + ' to the Steam tab');
    } finally {
      state.busy = false;
      state.items = applyCachedSteam(scanItems());
      render();
    }
  }

  function formatLine(item, format) {
    if (format === 'key') return item.key;
    if (format === 'tsv') return [item.title, item.platform || '', item.key].join('\t');
    const suffix = item.platform && !/steam/i.test(item.platform) ? ' (' + item.platform + ')' : '';
    return item.title + suffix + ': ' + item.key;
  }

  /* React re-renders replace cards, so re-scan when the page settles. Platform
     badges are aria-labels, which can arrive as attribute changes after the
     key button is already in the DOM — watch those too. */
  let mutationTimer = 0;
  const observer = new MutationObserver(() => {
    clearTimeout(mutationTimer);
    mutationTimer = setTimeout(() => {
      if (state.busy) return;
      const fresh = applyCachedSteam(scanItems());
      const changed =
        fresh.length !== state.items.length ||
        fresh.some((item, index) => {
          const prev = state.items[index];
          return (
            !prev ||
            prev.title !== item.title ||
            prev.kind !== item.kind ||
            prev.key !== item.key ||
            prev.platform !== item.platform
          );
        });
      if (changed) {
        state.items = fresh;
        state.failures = [];
        disarm();
        render();
        void resolveMissing();
      }
      syncTrigger();
    }, 600);
  });


  /* ------------------------------------------------------------------ *
   * Steam tab: activate the queue handed over from the Humble tab
   * ------------------------------------------------------------------ */

  function readPendingQueue() {
    const pending = settings.get(PENDING_KEY, null);
    if (!pending || !Array.isArray(pending.keys) || !pending.keys.length) return null;
    if (Date.now() - (pending.at || 0) > ACTIVATE_TTL_MS) {
      settings.set(PENDING_KEY, null);
      return null;
    }
    return pending;
  }

  function steamPageMain() {
    const first = readPendingQueue();

    if (first && !syncRequestActive()) {
      buildPanel(first);
      void refreshOwnedOnSteamPage(false);
      return;
    }

    /* A sync was requested from the Humble panel (possibly before a login
       redirect, which drops the query string — hence the storage marker). */
    if (syncRequestActive()) {
      buildSyncPanel();
      return;
    }

    /* The Humble tab may still be revealing keys before it writes the queue. */
    let attempts = 0;
    const timer = setInterval(() => {
      attempts += 1;
      const queue = readPendingQueue();
      if (queue) {
        clearInterval(timer);
        buildPanel(queue);
        void refreshOwnedOnSteamPage(false);
      } else if (attempts > 120) {
        clearInterval(timer);
      }
    }, 750);
  }

  /* Sync tab: read the owned library first-party and stash it in userscript
     storage for the Humble tab, then close if the script opened this tab. */
  function buildSyncPanel() {
    const host = document.createElement('div');
    host.id = 'hbkc-steam-host';
    (document.body || document.documentElement).appendChild(host);
    const shadowEl = host.attachShadow({ mode: 'open' });

    const statusEl = el('span', { class: 'status', text: 'Reading your Steam library…' });
    const closeBtn = el('button', { class: 'close', type: 'button', 'aria-label': 'Close' }, '×');
    const noteEl = el('div', { class: 'note', hidden: '' });
    const retryBtn = el('button', { class: 'btn', type: 'button', text: 'Retry' });
    const panel = el(
      'div',
      { class: 'panel' },
      el('header', {}, el('div', {}, el('strong', { text: 'Steam library sync' }), statusEl), closeBtn),
      el('div', { class: 'actions' }, retryBtn, noteEl),
    );
    shadowEl.append(el('style', {}, styles), panel);

    let busy = false;

    function setNote(text, kind) {
      noteEl.hidden = !text;
      noteEl.className = 'note' + (kind ? ' ' + kind : '');
      noteEl.textContent = text || '';
    }

    async function sync() {
      if (busy) return;
      busy = true;
      retryBtn.disabled = true;
      retryBtn.hidden = true;
      setNote('');
      statusEl.textContent = 'Reading your Steam library…';

      try {
        const appids = await readOwnedOnSteamPage();
        settings.set(SYNC_REQUEST_KEY, null);
        settings.set(SYNC_ERROR_KEY, null);
        statusEl.textContent = 'Synced ' + appids.length.toLocaleString() + ' owned games';

        const queue = readPendingQueue();
        if (queue) {
          host.remove();
          buildPanel(queue);
          return;
        }

        if (window.opener && !window.opener.closed) {
          setNote('Closing this tab…');
          setTimeout(() => window.close(), 600);
        } else {
          setNote('The Humble tab picks this up automatically — you can close this tab.');
        }
        busy = false;
      } catch (err) {
        const message = err && err.message ? err.message : 'sync failed';
        settings.set(SYNC_ERROR_KEY, { message, at: Date.now() });
        statusEl.textContent = 'Not synced';
        setNote(message + '. Sign in to Steam, then click Retry.', 'error');
        retryBtn.hidden = false;
        retryBtn.disabled = false;
        busy = false;
      }
    }

    retryBtn.addEventListener('click', sync);
    closeBtn.addEventListener('click', () => host.remove());
    void sync();
  }

  function buildPanel(pending) {
    const entries = pending.keys.slice();
    /* The Steam tab now holds the keys in memory only — clear the stored copy
       immediately so nothing is left at rest (re-clicking Redeem on Humble
       rebuilds the queue from the page at any time). */
    settings.set(PENDING_KEY, null);
    const host = document.createElement('div');
    host.id = 'hbkc-steam-host';
    (document.body || document.documentElement).appendChild(host);
    const shadowEl = host.attachShadow({ mode: 'open' });

    let busy = false;
    let armed = false;
    let armTimer = 0;

    const statusEl = el('span', { class: 'status', text: plural(entries.length, 'key', 'keys') + ' from ' + (pending.source || 'Humble') });
    const closeBtn = el('button', { class: 'close', type: 'button', 'aria-label': 'Close' }, '×');
    const activateBtn = el('button', { class: 'btn', type: 'button' });
    const noteEl = el('div', { class: 'note', hidden: '' });
    const listEl = el('div', { class: 'list' });
    const dismissBtn = el('button', { class: 'link', type: 'button' }, 'Dismiss');
    const copyBtn = el('button', { class: 'link', type: 'button' }, 'Copy keys');

    const rows = entries.map((entry) => {
      const tag = el('span', { class: 'tag', text: 'queued' });
      const row = el('div', { class: 'item' }, el('span', { class: 'name', text: entry.title }), tag);
      listEl.append(row);
      return { entry, tag, row, result: null };
    });

    const panel = el(
      'div',
      { class: 'panel' },
      el('header', {}, el('div', {}, el('strong', { text: 'Humble keys → Steam' }), statusEl), closeBtn),
      el('div', { class: 'actions' }, activateBtn, noteEl),
      listEl,
      el('footer', {}, copyBtn, dismissBtn),
    );

    shadowEl.append(el('style', {}, styles), panel);

    function setNote(text, kind) {
      noteEl.hidden = !text;
      noteEl.className = 'note' + (kind ? ' ' + kind : '');
      noteEl.textContent = text || '';
    }

    function paint() {
      const done = rows.filter((row) => row.result && row.result.ok).length;
      const failed = rows.filter((row) => row.result && !row.result.ok).length;
      statusEl.textContent =
        (pending.source ? pending.source + ' · ' : '') +
        plural(entries.length, 'key', 'keys') + ' · ' + done + ' activated' + (failed ? ' · ' + failed + ' failed' : '');
      activateBtn.disabled = busy || done + failed === entries.length;
      activateBtn.textContent = busy
        ? 'Activating…'
        : armed
          ? 'Confirm activate ' + entries.length
          : 'Activate ' + plural(entries.length, 'key', 'keys');
      activateBtn.className = 'btn' + (armed ? ' warn' : '');
    }

    function resetArm() {
      armed = false;
      clearTimeout(armTimer);
    }

    function readSessionId() {
      const page = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
      if (page && page.g_sessionID) return String(page.g_sessionID);
      const match = /g_sessionID\s*=\s*"([^"]+)"/.exec(document.documentElement.innerHTML);
      return match ? match[1] : '';
    }

    async function activateOne(entry, session) {
      const body = new URLSearchParams({ product_key: entry.key, sessionid: session });
      const accept = document.getElementById('accept_ssa');
      if (accept && accept.checked) body.set('accept_ssa', '1');

      const response = await fetch('/account/ajaxregisterkey', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: body.toString(),
      });

      let blob = null;
      try {
        blob = await response.json();
      } catch (err) {
        blob = null;
      }
      if (!blob) throw new Error('Steam returned a non-JSON response');

      if (blob.success === 1) return { ok: true, message: 'activated' };

      const code =
        blob.purchase_result_details != null
          ? blob.purchase_result_details
          : blob.purchase_receipt_info && blob.purchase_receipt_info.result_detail != null
            ? blob.purchase_receipt_info.result_detail
            : 0;

      return { ok: false, code, message: REDEEM_ERRORS[code] || 'Steam error ' + code };
    }

    async function run() {
      busy = true;
      resetArm();
      paint();

      const session = readSessionId();
      if (!session) {
        setNote('Steam session not found — reload this page and stay signed in.', 'error');
        busy = false;
        paint();
        return;
      }

      const gap = Math.max(0, Number(settings.get('activateGapMs', ACTIVATE_GAP_MS)));
      let stop = false;
      let next = 0;
      let done = 0;
      let lastStart = 0;

      /* Staggered starts in order: worker N begins gap*N after the previous,
         while up to ACTIVATE_CONCURRENCY requests are in flight. */
      async function paceStart() {
        if (!gap) return;
        const now = Date.now();
        const wait = lastStart ? Math.max(0, lastStart + gap - now) : 0;
        lastStart = Math.max(now, lastStart + gap);
        if (wait) await sleep(wait);
      }

      async function worker() {
        while (!stop) {
          const index = next;
          next += 1;
          if (index >= rows.length) return;

          await paceStart();
          if (stop) return;

          const row = rows[index];
          row.tag.className = 'tag';
          row.tag.textContent = 'working…';
          paint();

          try {
            row.result = await activateOne(row.entry, session);
          } catch (err) {
            row.result = { ok: false, message: err && err.message ? err.message : 'request failed' };
          }

          row.tag.className = 'tag ' + (row.result.ok ? 'ok' : 'fail');
          row.tag.textContent = row.result.ok ? 'activated' : row.result.message;
          done += 1;
          if (row.result.code === 53) stop = true;
          setNote(
            'Activating ' + done + '/' + rows.length + '…' + (stop ? ' — Steam rate limit hit, stopping…' : ''),
            stop ? 'error' : '',
          );
          paint();
        }
      }

      setNote('Activating 0/' + rows.length + '…');
      const workers = Math.max(1, Math.min(ACTIVATE_CONCURRENCY, rows.length));
      await Promise.all(Array.from({ length: workers }, () => worker()));

      const activated = rows.filter((row) => row.result && row.result.ok).length;
      const failed = rows.filter((row) => row.result && !row.result.ok).length;
      const left = rows.filter((row) => !row.result).length;
      setNote(
        activated + ' activated' +
          (failed ? ', ' + failed + ' failed' : '') +
          (left ? ', ' + left + ' not attempted' : '') +
          (stop ? ' — Steam rate limit hit, stopped early' : ''),
        failed || left ? 'error' : '',
      );

      settings.set(PENDING_KEY, null);
      busy = false;
      activateBtn.hidden = true;
      paint();
      if (activated) void refreshOwnedOnSteamPage(true);
    }

    activateBtn.addEventListener('click', () => {
      if (busy) return;
      if (!armed) {
        armed = true;
        armTimer = setTimeout(() => {
          armed = false;
          paint();
        }, 8000);
        const account = document.querySelector('.account_name');
        setNote(
          'Activates ' + plural(entries.length, 'key', 'keys') + ' on ' +
            (account ? account.textContent.trim() : 'this Steam account') + '. This cannot be undone.',
        );
        paint();
        return;
      }
      run();
    });

    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(entries.map((entry) => entry.key).join('\n'));
      setNote(ok ? 'Copied ' + plural(entries.length, 'key', 'keys') : 'Clipboard blocked', ok ? '' : 'error');
    });

    dismissBtn.addEventListener('click', () => {
      settings.set(PENDING_KEY, null);
      host.remove();
    });
    closeBtn.addEventListener('click', () => {
      panel.hidden = true;
    });

    paint();
    setNote('Keys sent from the Humble tab. Activation is permanent.');
  }

  if (location.hostname === 'store.steampowered.com') {
    steamPageMain();
  } else {
    build();
    if (document.body) {
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-label'],
      });
    }
  }
})();
