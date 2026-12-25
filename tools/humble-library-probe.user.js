// ==UserScript==
// @name         Humble Library Probe
// @namespace    https://violentmonkey.github.io/
// @version      1.0.0
// @description  Read-only diagnostic for the redesigned Humble library. Captures the reveal request and row markup so a working keys script can be built against reality instead of guesses.
// @author       zebz213
// @match        https://www.humblebundle.com/home/library
// @match        https://www.humblebundle.com/home/library/*
// @grant        GM_setClipboard
// @run-at       document-start
// @noframes
// ==/UserScript==

/*
 * It never clicks anything and never reads cookies. It only:
 *   - wraps the page's fetch/XHR to record same-origin requests (method, path,
 *     body, status, JSON *shape* — values are replaced by type/length)
 *   - describes the rendered library rows: tags, classes, data-testid,
 *     aria-labels and button texts, with keys/emails redacted
 *
 * Workflow: open your library, click "Reveal" on ONE item, then press
 * "Copy report" and paste the JSON back. That gives the exact endpoint plus
 * the markup needed for a reliable reveal-all + copy script.
 */

(function () {
  'use strict';

  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const MAX_REQUESTS = 40;
  const MAX_BODY = 1200;

  const requests = [];
  const errors = [];

  /* ---------------- redaction ---------------- */

  const KEY_RE = /\b[A-Z0-9]{4,6}(?:-[A-Z0-9]{4,6}){2,5}\b/g;
  const LONG_RE = /\b[A-Za-z0-9]{24,}\b/g;
  const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

  function redact(value) {
    if (value == null) return '';
    return String(value).replace(EMAIL_RE, '<email>').replace(KEY_RE, '<key>').replace(LONG_RE, '<long>');
  }

  function truncate(value, limit) {
    const text = typeof value === 'string' ? value : describeBody(value);
    if (!text) return '';
    return text.length > limit ? text.slice(0, limit) + '…(' + text.length + ' chars)' : text;
  }

  function describeBody(body) {
    if (!body) return '';
    if (typeof body === 'string') return redact(body);
    if (body instanceof URLSearchParams) return redact(body.toString());
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      const parts = [];
      body.forEach((value, key) => parts.push(key + '=' + (typeof value === 'string' ? value : '<file>')));
      return redact(parts.join('&'));
    }
    try {
      return redact(JSON.stringify(body));
    } catch (err) {
      return '<unserialisable body>';
    }
  }

  /* Values are replaced by type/length so a revealed key is never in the report. */
  function skeleton(value, depth) {
    const level = depth || 0;
    if (level > 5) return '<deep>';
    if (value === null) return 'null';
    if (Array.isArray(value)) {
      const head = value.slice(0, 3).map((item) => skeleton(item, level + 1));
      return { __array: value.length, items: head };
    }
    if (typeof value === 'object') {
      const out = {};
      for (const key of Object.keys(value).slice(0, 40)) out[key] = skeleton(value[key], level + 1);
      return out;
    }
    if (typeof value === 'string') {
      return value.length <= 3 ? value : '<string:' + value.length + '>';
    }
    return '<' + typeof value + '>';
  }

  function absolute(url) {
    try {
      return new URL(String(url), location.href).href.replace(location.origin, '');
    } catch (err) {
      return String(url).slice(0, 300);
    }
  }

  function interesting(url) {
    if (!url) return false;
    if (/\.(js|css|png|jpe?g|svg|woff2?|gif|webp|ico)(\?|$)/i.test(url)) return false;
    if (/^\/(_next|static)\//.test(url)) return false;
    return true;
  }

  function push(entry) {
    if (!interesting(entry.url)) return;
    requests.push(entry);
    if (requests.length > MAX_REQUESTS) requests.shift();
    render();
  }

  function headersObject(headers) {
    const out = {};
    if (!headers) return out;
    try {
      if (typeof headers.forEach === 'function' && !Array.isArray(headers)) {
        headers.forEach((value, key) => {
          if (!/cookie|authorization/i.test(key)) out[key] = '<redacted>';
        });
      } else if (Array.isArray(headers)) {
        for (const [key, value] of headers) if (!/cookie|authorization/i.test(key)) out[key] = String(value).slice(0, 60);
      } else {
        for (const [key, value] of Object.entries(headers)) if (!/cookie|authorization/i.test(key)) out[key] = String(value).slice(0, 60);
      }
    } catch (err) {
      /* ignore */
    }
    return out;
  }

  /* ---------------- network capture ---------------- */

  const originalFetch = W.fetch;
  if (typeof originalFetch === 'function') {
    W.fetch = function (input, init) {
      const options = init || {};
      const entry = {
        kind: 'fetch',
        method: String(options.method || (input && input.method) || 'GET').toUpperCase(),
        url: absolute(typeof input === 'string' ? input : input && input.url),
        headers: headersObject(options.headers),
        body: truncate(options.body, MAX_BODY),
        at: new Date().toISOString(),
      };

      const result = originalFetch.apply(this, arguments);
      result
        .then((response) => {
          entry.status = response.status;
          entry.contentType = response.headers && response.headers.get ? response.headers.get('content-type') : '';
          if (/json/i.test(entry.contentType || '')) {
            response
              .clone()
              .json()
              .then((json) => {
                entry.responseShape = skeleton(json);
              })
              .catch(() => {});
          }
        })
        .catch((error) => {
          entry.error = String(error && error.message ? error.message : error);
        });
      push(entry);
      return result;
    };
  }

  const XHR = W.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const originalOpen = XHR.prototype.open;
    const originalSend = XHR.prototype.send;

    XHR.prototype.open = function (method, url) {
      this.__hbProbe = { kind: 'xhr', method: String(method).toUpperCase(), url: absolute(url), at: new Date().toISOString() };
      return originalOpen.apply(this, arguments);
    };

    XHR.prototype.send = function (body) {
      const entry = this.__hbProbe;
      if (entry) {
        entry.body = truncate(body, MAX_BODY);
        this.addEventListener('load', () => {
          entry.status = this.status;
          entry.contentType = this.getResponseHeader('content-type') || '';
          if (/json/i.test(entry.contentType) && this.responseType !== 'blob') {
            try {
              entry.responseShape = skeleton(JSON.parse(this.responseText));
            } catch (err) {
              /* not JSON */
            }
          }
        });
        push(entry);
      }
      return originalSend.apply(this, arguments);
    };
  }

  W.addEventListener('error', (event) => {
    errors.push(redact(String(event.message || event.error || 'error')).slice(0, 300));
  });

  /* ---------------- DOM description ---------------- */

  function describeElement(node) {
    if (!node || node.nodeType !== 1) return null;
    const attrs = {};
    for (const name of ['class', 'data-testid', 'aria-label', 'role', 'href', 'id']) {
      const value = node.getAttribute && node.getAttribute(name);
      if (value) attrs[name] = redact(value).slice(0, 160);
    }
    return {
      tag: node.tagName.toLowerCase(),
      attrs,
      text: redact((node.innerText || node.textContent || '').trim()).slice(0, 180),
    };
  }

  function isVisible(node) {
    if (!node || !node.getBoundingClientRect) return false;
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function collectRows() {
    const rows = [];
    const seen = new Set();
    const nodes = document.querySelectorAll('a[href*="/home/library/"], [data-testid*="library"], li, article');

    for (const node of Array.from(nodes)) {
      if (rows.length >= 4) break;
      const text = node.innerText || '';
      if (!text || text.length < 12) continue;
      if (seen.has(node)) continue;
      if (node.querySelectorAll('a[href*="/home/library/"]').length > 4) continue;
      seen.add(node);

      const revealButton = Array.from(node.querySelectorAll('button, a')).find((el) =>
        /^(reveal|redeem|claim|link)$/i.test((el.innerText || el.getAttribute('aria-label') || '').trim()),
      );

      rows.push({
        element: describeElement(node),
        hasRevealControl: Boolean(revealButton),
        revealControl: revealButton ? describeElement(revealButton) : null,
        html: redact(node.outerHTML || '').slice(0, 1400),
      });
    }
    return rows;
  }

  function collectControls() {
    const texts = new Set();
    for (const node of Array.from(document.querySelectorAll('button, [role="button"], a'))) {
      const text = (node.innerText || node.getAttribute('aria-label') || '').trim();
      if (!text || text.length > 40) continue;
      if (!isVisible(node)) continue;
      texts.add(redact(text));
      if (texts.size >= 60) break;
    }
    return Array.from(texts);
  }

  function collectTabs() {
    const tabs = new Set();
    for (const node of Array.from(document.querySelectorAll('[role="tab"], [data-testid*="tab"]'))) {
      const text = (node.innerText || '').trim();
      if (text) tabs.add(redact(text));
    }
    return Array.from(tabs);
  }

  function collectStorage() {
    const out = [];
    try {
      for (const key of Object.keys(localStorage)) {
        const value = localStorage.getItem(key) || '';
        out.push({ key: redact(key).slice(0, 120), size: value.length });
        if (out.length >= 40) break;
      }
    } catch (err) {
      /* ignore */
    }
    return out;
  }

  function buildReport() {
    return {
      generatedAt: new Date().toISOString(),
      page: { href: location.href, title: document.title },
      tabs: collectTabs(),
      controls: collectControls(),
      rows: collectRows(),
      dataTestIds: Array.from(new Set(Array.from(document.querySelectorAll('[data-testid]')).map((n) => n.getAttribute('data-testid')))).slice(0, 40),
      requests,
      localStorage: collectStorage(),
      errors: errors.slice(0, 10),
      note: 'Values in requests are replaced by type/length; the page HTML is redacted for keys and emails.',
    };
  }

  /* ---------------- UI ---------------- */

  let panel;
  let listEl;
  let statusEl;
  let toastEl;

  async function copyReport() {
    const text = JSON.stringify(buildReport(), null, 2);
    try {
      if (typeof GM_setClipboard === 'function') {
        GM_setClipboard(text, 'text');
        flash('Report copied');
        return;
      }
    } catch (err) {
      /* fall through */
    }
    try {
      await navigator.clipboard.writeText(text);
      flash('Report copied');
    } catch (err) {
      flash('Copy blocked — open the console and run copy(__hbProbeReport())', 'error');
      W.__hbProbeReport = buildReport;
    }
  }

  function flash(message, kind) {
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.className = 'toast' + (kind ? ' ' + kind : '');
    toastEl.hidden = false;
    setTimeout(() => {
      toastEl.hidden = true;
    }, 2400);
  }

  function render() {
    if (!listEl) return;
    statusEl.textContent = requests.length + ' request' + (requests.length === 1 ? '' : 's') + ' captured';
    listEl.textContent = '';
    for (const entry of requests.slice(-10).reverse()) {
      const row = document.createElement('div');
      row.className = 'req';
      row.textContent = entry.method + ' ' + entry.url + (entry.status ? ' → ' + entry.status : '');
      listEl.appendChild(row);
    }
    if (!requests.length) {
      const row = document.createElement('div');
      row.className = 'req muted';
      row.textContent = 'Nothing yet. Click Reveal on one item.';
      listEl.appendChild(row);
    }
  }

  function build() {
    const host = document.createElement('div');
    host.id = 'hb-probe-host';
    (document.body || document.documentElement).appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      * { box-sizing: border-box; }
      .pill, .panel { font: 13px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
      .pill { position: fixed; right: 16px; bottom: 16px; z-index: 2147483000; padding: 9px 14px;
        border: 0; border-radius: 999px; background: #1f6feb; color: #fff; font-weight: 600; cursor: pointer;
        box-shadow: 0 6px 20px rgba(0,0,0,.35); }
      .panel { position: fixed; right: 16px; bottom: 64px; z-index: 2147483000; width: 420px;
        max-width: calc(100vw - 32px); background: #14181d; color: #e6edf3; border: 1px solid #2b333c;
        border-radius: 12px; box-shadow: 0 18px 48px rgba(0,0,0,.55); overflow: hidden; }
      header { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px;
        padding: 12px 12px 10px 14px; border-bottom: 1px solid #232a32; }
      strong { font-size: 14px; display: block; }
      .status { color: #8b949e; font-size: 11.5px; }
      .close { border: 0; background: transparent; color: #8b949e; font-size: 20px; cursor: pointer; }
      .body { padding: 10px 14px; }
      .req { font: 11.5px/1.5 ui-monospace, monospace; color: #c9d1d9; padding: 3px 0; word-break: break-all; }
      .req.muted { color: #8b949e; font-family: inherit; }
      footer { display: flex; gap: 8px; padding: 10px 14px; border-top: 1px solid #232a32; background: #10151a; }
      button.copy { padding: 7px 12px; border-radius: 7px; border: 1px solid #2ea043; background: #238636;
        color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
      button.clear { padding: 7px 12px; border-radius: 7px; border: 1px solid #2b333c; background: #21262d;
        color: #e6edf3; font: inherit; cursor: pointer; }
      .hint { color: #8b949e; font-size: 11.5px; margin-top: 8px; }
      .toast { position: absolute; left: 50%; bottom: 58px; transform: translateX(-50%); background: #238636;
        color: #fff; padding: 7px 12px; border-radius: 8px; font-size: 12px; font-weight: 600; }
      .toast.error { background: #b62324; }
      [hidden] { display: none !important; }
    `;

    const pill = document.createElement('button');
    pill.className = 'pill';
    pill.type = 'button';
    pill.textContent = '🔎 HB probe';

    statusEl = document.createElement('span');
    statusEl.className = 'status';
    statusEl.textContent = '0 requests captured';

    const close = document.createElement('button');
    close.className = 'close';
    close.type = 'button';
    close.textContent = '×';

    const head = document.createElement('header');
    const title = document.createElement('div');
    const strong = document.createElement('strong');
    strong.textContent = 'Humble library probe';
    title.append(strong, statusEl);
    head.append(title, close);

    listEl = document.createElement('div');
    const body = document.createElement('div');
    body.className = 'body';
    const hint = document.createElement('div');
    hint.className = 'hint';
    hint.textContent = 'Click Reveal on one item, then Copy report. Nothing is clicked for you and keys are redacted.';
    body.append(listEl, hint);

    const copy = document.createElement('button');
    copy.className = 'copy';
    copy.type = 'button';
    copy.textContent = 'Copy report';

    const clear = document.createElement('button');
    clear.className = 'clear';
    clear.type = 'button';
    clear.textContent = 'Clear';

    const foot = document.createElement('footer');
    foot.append(copy, clear);

    toastEl = document.createElement('div');
    toastEl.className = 'toast';
    toastEl.hidden = true;

    panel = document.createElement('div');
    panel.className = 'panel';
    panel.hidden = true;
    panel.append(head, body, foot, toastEl);

    shadow.append(style, pill, panel);

    pill.addEventListener('click', () => {
      panel.hidden = !panel.hidden;
      render();
    });
    close.addEventListener('click', () => {
      panel.hidden = true;
    });
    copy.addEventListener('click', copyReport);
    clear.addEventListener('click', () => {
      requests.length = 0;
      render();
    });

    render();
  }

  W.__hbProbeReport = buildReport;

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build);
  else build();
})();
