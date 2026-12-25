// ==UserScript==
// @name         Humble Choice Bulk Key Extractor
// @namespace    https://violentmonkey.github.io/
// @version      2.0.0
// @description  Copy every key from a Humble Choice month (or any library group) in one click, revealing unrevealed items first.
// @author       zebz213
// @match        https://www.humblebundle.com/home/library*
// @icon         https://www.google.com/s2/favicons?domain=humblebundle.com&sz=32
// @grant        GM_setClipboard
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-idle
// @noframes
// ==/UserScript==

/*
 * Works on the redesigned (Nov 2026) library: /home/library and the
 * per-purchase pages /home/library/group/<id> ("November 2026 Humble Choice").
 *
 * Every item is a card: a title plus an action button.
 *   - revealed key  -> button whose text is the key (clicking it copies)
 *   - unrevealed    -> button reading "Reveal"
 *   - gift link     -> button reading "Copy Gift Link" (skipped)
 *   - keyless       -> "Redeem"/"Link"/"Claim" (skipped: no transferable key)
 *
 * The script reads the keys straight out of those buttons, so already-revealed
 * keys need no network call at all. Unrevealed cards are clicked one at a time,
 * with a confirm in the panel because revealing is permanent (Humble stops
 * offering a gift link afterwards).
 */

(function () {
  'use strict';

  const FORMAT_KEY = 'format';
  const REVEAL_GAP_MS = 700;
  const REVEAL_TIMEOUT_MS = 15000;
  const CARD_SELECTOR = '[class*="bg-card"]';
  const REVEAL_RE = /^reveal(\s+key)?$/i;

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
   * Reading the page
   * ------------------------------------------------------------------ */

  function looksLikeKey(text) {
    const value = String(text || '').trim();
    if (!value || /\s/.test(value)) return false;
    if (/^[A-Za-z0-9]{4,}(?:-[A-Za-z0-9]{4,}){1,5}$/.test(value)) return true;
    if (/^[A-Za-z0-9]{16,40}$/.test(value) && /\d/.test(value)) return true;
    return false;
  }

  function platformOf(card) {
    const icons = card.querySelectorAll('[data-testid="platform-icons"] [aria-label]');
    const names = [];
    for (const icon of icons) {
      const label = icon.getAttribute('aria-label');
      if (label) names.push(label);
    }
    return names.join(' / ');
  }

  function titleOf(card) {
    const accent = card.querySelector('[class*="text-accent"]');
    if (accent) {
      const text = accent.textContent.trim();
      if (text) return text;
    }

    /* Fallback: the first short, leaf-level text block that is not a button. */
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
  };

  let shadow = null;
  let panel = null;
  let statusEl = null;
  let listEl = null;
  let copyBtn = null;
  let hintEl = null;
  let formatEl = null;
  let toastEl = null;
  let armTimer = 0;
  let toastTimer = 0;

  const styles = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .pill, .panel { font: 13px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
    .pill { position: fixed; right: 16px; bottom: 16px; z-index: 2147483000; display: flex; align-items: center;
      gap: 6px; padding: 9px 14px; border: 0; border-radius: 999px; background: #2ea043; color: #fff;
      font-weight: 600; cursor: pointer; box-shadow: 0 6px 20px rgba(0,0,0,.35); }
    .pill:hover { background: #3fb950; }
    .panel { position: fixed; right: 16px; bottom: 64px; z-index: 2147483000; width: 400px;
      max-width: calc(100vw - 32px); max-height: 72vh; display: flex; flex-direction: column;
      background: #14181d; color: #e6edf3; border: 1px solid #2b333c; border-radius: 12px; overflow: hidden;
      box-shadow: 0 18px 48px rgba(0,0,0,.55); }
    [hidden] { display: none !important; }
    header { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px;
      padding: 12px 12px 10px 14px; border-bottom: 1px solid #232a32; }
    header strong { display: block; font-size: 14px; }
    .status { display: block; color: #8b949e; font-size: 11.5px; margin-top: 2px; }
    .close { border: 0; background: transparent; color: #8b949e; font-size: 20px; line-height: 1; cursor: pointer;
      padding: 0 4px; border-radius: 6px; }
    .close:hover { color: #e6edf3; background: #232a32; }
    .actions { padding: 10px 14px; border-bottom: 1px solid #232a32; background: #171c22; }
    .note { margin-top: 7px; font-size: 11.5px; color: #d29922; }
    .note.error { color: #f85149; white-space: pre-wrap; }
    .list { overflow: auto; padding: 4px 10px 10px; flex: 1; }
    .item { display: flex; align-items: baseline; gap: 8px; padding: 6px 4px; border-bottom: 1px solid #1d242b; }
    .item:last-child { border-bottom: 0; }
    .name { flex: 1; min-width: 0; font-size: 12.5px; overflow-wrap: anywhere; }
    .meta { flex: none; font-size: 10.5px; color: #8b949e; }
    .meta.ready { color: #3fb950; }
    .meta.pending { color: #d29922; }
    .meta.skipped { color: #6e7681; }
    .empty { color: #8b949e; font-size: 12px; padding: 12px 6px; line-height: 1.5; }
    .empty a { color: #58a6ff; text-decoration: none; }
    .empty a:hover { text-decoration: underline; }
    footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 9px 14px;
      border-top: 1px solid #232a32; background: #10151a; color: #8b949e; font-size: 11.5px; }
    select { margin-left: 5px; padding: 4px 6px; border-radius: 6px; border: 1px solid #2b333c;
      background: #0d1116; color: #e6edf3; font: inherit; }
    .link { border: 0; background: transparent; color: #58a6ff; font: inherit; cursor: pointer; padding: 0; }
    .link:hover { text-decoration: underline; }
    .btn { padding: 8px 12px; border-radius: 7px; border: 1px solid #2ea043; background: #238636; color: #fff;
      font: inherit; font-weight: 600; cursor: pointer; width: 100%; }
    .btn:hover:not(:disabled) { background: #2ea043; }
    .btn.warn { background: #9e6a03; border-color: #d29922; }
    .btn.warn:hover:not(:disabled) { background: #bb8009; }
    .btn:disabled { opacity: .55; cursor: default; }
    .toast { position: absolute; left: 50%; bottom: 46px; transform: translateX(-50%); padding: 7px 12px;
      border-radius: 8px; background: #238636; color: #fff; font-size: 12px; font-weight: 600;
      box-shadow: 0 6px 18px rgba(0,0,0,.4); pointer-events: none; max-width: 90%; }
    .toast.error { background: #b62324; }
    .toast.info { background: #1f6feb; }
  `;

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

  function build() {
    const host = document.createElement('div');
    host.id = 'hbkc-host';
    (document.body || document.documentElement).appendChild(host);
    shadow = host.attachShadow({ mode: 'open' });

    const pill = el('button', { class: 'pill', type: 'button', title: 'Humble keys — copy all' }, '🔑 Keys');

    statusEl = el('span', { class: 'status', text: 'Reading page…' });
    const closeBtn = el('button', { class: 'close', type: 'button', title: 'Close', 'aria-label': 'Close' }, '×');

    copyBtn = el('button', { class: 'btn', type: 'button', text: 'Copy keys' });
    hintEl = el('div', { class: 'note', hidden: '' });

    formatEl = el('select', { 'aria-label': 'Copy format' });
    formatEl.append(
      el('option', { value: 'name-key' }, 'Name: KEY'),
      el('option', { value: 'key' }, 'KEY only'),
      el('option', { value: 'tsv' }, 'Name ⇥ KEY'),
    );
    formatEl.value = settings.get(FORMAT_KEY, 'name-key') || 'name-key';

    const refreshBtn = el('button', { class: 'link', type: 'button' }, 'Refresh');

    listEl = el('div', { class: 'list' });
    toastEl = el('div', { class: 'toast', hidden: '' });

    panel = el(
      'div',
      { class: 'panel', hidden: '' },
      el('header', {}, el('div', {}, el('strong', { text: 'Humble keys' }), statusEl), closeBtn),
      el('div', { class: 'actions' }, copyBtn, hintEl),
      listEl,
      el('footer', {}, el('label', {}, 'Format', formatEl), refreshBtn),
      toastEl,
    );

    shadow.append(el('style', {}, styles), pill, panel);

    pill.addEventListener('click', () => {
      panel.hidden = !panel.hidden;
      if (!panel.hidden) refresh();
    });
    closeBtn.addEventListener('click', () => {
      panel.hidden = true;
    });
    copyBtn.addEventListener('click', onCopyClick);
    formatEl.addEventListener('change', () => settings.set(FORMAT_KEY, formatEl.value));
    refreshBtn.addEventListener('click', refresh);

    refresh();
  }

  function disarm() {
    state.armed = false;
    clearTimeout(armTimer);
  }

  function render() {
    const keys = state.items.filter((item) => item.kind === 'key');
    const pending = state.items.filter((item) => item.kind === 'reveal');
    const skipped = state.items.filter((item) => item.kind === 'gift');

    const heading = pageTitle();
    statusEl.textContent = state.items.length
      ? heading + ' · ' + plural(keys.length + pending.length, 'key', 'keys') +
        (pending.length ? ' · ' + pending.length + ' unrevealed' : '')
      : heading;

    if (!state.items.length) {
      copyBtn.hidden = true;
      hintEl.hidden = true;
      listEl.textContent = '';
      const groups = groupLinks();
      const empty = el('div', { class: 'empty' });
      if (groups.length) {
        empty.append(el('div', { text: 'Open a purchase to copy its keys:' }));
        for (const group of groups.slice(0, 12)) {
          empty.append(
            el('div', {}, el('a', { href: group.href, text: group.title })),
          );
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

    copyBtn.hidden = false;
    const total = keys.length + pending.length;
    copyBtn.textContent = state.armed
      ? 'Reveal ' + pending.length + ' & copy ' + total
      : 'Copy ' + plural(total, 'key', 'keys');
    copyBtn.className = 'btn' + (state.armed ? ' warn' : '');
    copyBtn.disabled = state.busy;

    hintEl.hidden = false;
    if (state.failures.length) {
      hintEl.className = 'note error';
      hintEl.textContent = state.failures.join('\n');
    } else if (state.armed) {
      hintEl.className = 'note';
      hintEl.textContent = 'Revealing is permanent — Humble stops offering gift links for those items.';
    } else if (skipped.length) {
      hintEl.className = 'note';
      hintEl.textContent = plural(skipped.length, 'gift link is', 'gift links are') + ' skipped (not a key).';
    } else {
      hintEl.hidden = true;
    }

    listEl.textContent = '';
    for (const item of state.items) {
      const meta = item.kind === 'key' ? 'ready' : item.kind === 'reveal' ? 'unrevealed' : 'gift link';
      listEl.append(
        el(
          'div',
          { class: 'item' },
          el('span', { class: 'name', text: item.title }),
          el('span', { class: 'meta ' + (item.kind === 'key' ? 'ready' : item.kind === 'reveal' ? 'pending' : 'skipped'), text: meta }),
        ),
      );
    }
  }

  function refresh() {
    state.items = scanItems();
    state.failures = [];
    disarm();
    render();
  }

  function onCopyClick() {
    if (state.busy) return;
    const pending = state.items.filter((item) => item.kind === 'reveal');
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

  async function runCopy() {
    state.busy = true;
    state.failures = [];
    render();

    const pendingTitles = state.items.filter((item) => item.kind === 'reveal').map((item) => item.title);

    try {
      for (let index = 0; index < pendingTitles.length; index += 1) {
        const title = pendingTitles[index];
        copyBtn.textContent = 'Revealing ' + (index + 1) + '/' + pendingTitles.length + '…';
        try {
          await revealOne(title);
        } catch (err) {
          state.failures.push(title + ': ' + (err && err.message ? err.message : 'reveal failed'));
        }
        if (index < pendingTitles.length - 1) await sleep(REVEAL_GAP_MS);
      }
    } finally {
      state.busy = false;
      state.items = scanItems();
    }

    const format = formatEl.value;
    const keys = state.items.filter((item) => item.kind === 'key');
    const lines = keys.map((item) => formatLine(item, format));

    if (lines.length) {
      const copied = await copyText(lines.join('\n'));
      if (copied) toast('Copied ' + plural(lines.length, 'key', 'keys'));
      else toast('Clipboard blocked by the browser', 'error');
    } else {
      toast('Nothing to copy on this page', 'info');
    }

    render();
  }

  function formatLine(item, format) {
    if (format === 'key') return item.key;
    if (format === 'tsv') return [item.title, item.platform || '', item.key].join('\t');
    const suffix = item.platform && !/steam/i.test(item.platform) ? ' (' + item.platform + ')' : '';
    return item.title + suffix + ': ' + item.key;
  }

  /* React re-renders replace cards, so re-scan when the page settles. */
  let mutationTimer = 0;
  const observer = new MutationObserver(() => {
    clearTimeout(mutationTimer);
    mutationTimer = setTimeout(() => {
      if (state.busy) return;
      const fresh = scanItems();
      if (fresh.length !== state.items.length) {
        state.items = fresh;
        state.failures = [];
        disarm();
        render();
      }
    }, 600);
  });

  build();
  if (document.body) observer.observe(document.body, { childList: true, subtree: true });
})();
