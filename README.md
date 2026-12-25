# Humble Choice Bulk Key Extractor

A Violentmonkey userscript for the redesigned Humble library. Open a Humble Choice month, click **Copy N keys**, and every **Steam** key on that page is on your clipboard — labelled where you already own the game on Steam, with unrevealed Steam keys revealed only after you confirm. Items without a Steam badge (GOG, Epic, IGN Plus, Boot.dev, …) are hidden and left alone.

## Install

1. Install [Violentmonkey](https://violentmonkey.github.io/).
2. Install the script — either from **Greasy Fork**: <https://greasyfork.org/en/scripts/612974-humble-choice-bulk-key-extractor>, or directly from GitHub: <https://raw.githubusercontent.com/zebz213/humble-keys-copier/main/humble-choice-bulk-key-extractor.user.js> (Violentmonkey opens its install page, click **Install**). Or download `humble-choice-bulk-key-extractor.user.js` and use Dashboard → **+** → **Install from file**.
3. Go to <https://www.humblebundle.com/home/library> and open the month (e.g. **November 2026 Humble Choice**).
4. First time you open the panel, Violentmonkey asks permission to talk to `store.steampowered.com` — that's the title→appid lookups and the Steam tab hand-off. Deny it and copying still works, just without ownership labels. The script asks for no cookie permission.

## Updates

The metadata carries `@updateURL`/`@downloadURL` pointing at `main` on GitHub, so installing from the GitHub link above once is all that's needed: Violentmonkey checks that URL on its normal update schedule (or **Check for updates** in the dashboard) and updates when `@version` increases. To publish a new version, bump `@version`, commit and push to `main` — no reinstall required.

The [Greasy Fork listing](https://greasyfork.org/en/scripts/612974-humble-choice-bulk-key-extractor) mirrors this repo through Greasy Fork's **automatic source sync** from the same raw `main` URL, so a push also updates the Greasy Fork version (no separate upload).

## Use

The **Bulk Extractor** trigger floats exactly where an inline button would sit: right-aligned under Humble's **How to Redeem Keys** link, above the game list, styled with the same classes as the card's **Steam** button (purple fill, same height and radius). To give it room, the list is pushed down by exactly the shortfall, so the space above and below the button equals the gap between two cards. It is mounted as a sibling of Humble's app root rather than inside it — injecting markup into their React tree before hydration causes React #418 and the node gets discarded. The button only exists on pages that actually list keys — open a purchase or a Choice month and it appears; the library home has no key cards, so nothing is drawn. If the list renders after first paint, the trigger appears with it.

| Button | Does |
| --- | --- |
| **Copy N keys** | Puts the keys on the clipboard. Formats: `Name: KEY`, `KEY only`, or TSV (name, platform, key). |
| **Redeem N Steam keys** | Queues the keys and opens Steam's redeem page, where the script activates them four at a time with a result per key. |

- **Only Steam keys are extracted.** Humble marks every Steam key with an `aria-label="Steam"` platform badge; the script reads that badge and hides everything else (GOG, Epic, IGN Plus, Boot.dev, …) from the list. Hidden items are never revealed, copied or redeemed; the status line and hint show how many were hidden.
- Cards whose game you already own on Steam are dimmed and tagged **already owned**, and are left out of both buttons. Untick **Skip owned** to include them anyway.
- **Redeem reveals automatically:** if any Steam key is still covered, clicking **Redeem** reveals those first (non-Steam items are untouched) and opens the Steam tab in one step. **Copy** keeps its two-click confirmation — the first click **arms** the button ("Reveal 1 & copy 9"), the second click reveals and copies. Revealing is one-way — Humble stops offering a gift link for that item afterwards.
- Gift links (`Copy Gift Link`) and keyless items (`Redeem`/`Link`/`Claim`, which activate on your linked account) are listed but never copied.

The panel opens **beside the Bulk Extractor button** in the free gutter to its right, so it doesn't cover the key cards; if the window is too narrow it tucks in under the button instead. Its colours are read from Humble's own CSS tokens (`--card`, `--foreground`, `--border`, `--primary`, …) at runtime, so it follows the site's current theme.

## Redeeming

**Redeem N Steam keys** reveals anything still unrevealed, writes the keys to a short-lived queue in userscript storage, and opens Steam's *Activate a Product* page. The same script runs there, reads the queue into memory and clears the stored copy straight away, shows a panel with the queued keys, and activates them through Steam's own `/account/ajaxregisterkey` endpoint — up to 4 requests in flight with a 150 ms stagger between starts, about as fast as Augmented Steam's bulk-activate (which fires every key at once) — with a result per key. Each row then shows *activated* or Steam's reason — already owned, invalid, used on another account, and so on.

All of that runs first-party on `store.steampowered.com`: the browser attaches your Steam session itself and the script reads the CSRF token (`g_sessionID`) from the page. The script never reads, copies or forwards Steam cookies.

Steam's hourly limits still apply: 10 failed / 50 successful activations per hour — pacing only changes wall-clock time, not that quota. If Steam returns the rate-limit code (53), the script stops starting new requests, lets in-flight ones finish, leaves unstarted rows `queued`, and reports how many were not attempted. After a successful run the Steam tab refreshes the ownership cache, so activated games show as owned next time.

The **Steam page** link in the footer triggers the same hand-off manually at any time.

## Steam ownership check

Runs when you open the panel, from a local cache; results are cached for 6 hours.

The cache is filled by a Steam tab, never by the Humble tab. Click **Sync** and the script opens `store.steampowered.com/account/registerkey?hbkc=sync`; a marker in userscript storage also survives Steam's login redirect. That tab fetches `store.steampowered.com/dynamicstore/userdata` with a same-origin `fetch`, stores `rgOwnedApps` in userscript storage, and closes itself if the script opened it. The Humble panel polls the cache and applies the labels as soon as it lands. A fresh install starts as **Steam: not synced**; one click fixes it. Ownership also refreshes in the background whenever a redeem tab runs, so activating a batch keeps the cache current.

**No cookies:** Violentmonkey on Chrome (MV3) does not send Steam's cookies on `GM_xmlhttpRequest`, and reading them with `GM_cookie` was brittle (extra permission, header rewriting through DNR rules, HTTP-only and partitioned cookies, different behaviour per browser). The script no longer requests `GM_cookie` or touches cookies at all: authenticated Steam work only runs on the Steam tab, where the browser's own first-party session is enough. If that tab is signed out, Steam returns an empty library and the script reports **not signed in on the Steam tab** without overwriting the cache.

- `store.steampowered.com/dynamicstore/userdata` — the list of appids you own (fetched on the Steam tab, never from Humble).
- `store.steampowered.com/api/storesearch` — maps a Humble title to an appid (cached permanently per title).
- `store.steampowered.com/api/appdetails` — used for DLC titles.
- `store.steampowered.com/search/suggest` — fallback name lookup.
- `steamcommunity.com/actions/SearchApps/<term>` — last-resort name lookup on separate infrastructure. Store search hides some older apps (app 304240 *Resident Evil* never appears in `/api/storesearch`, but the search-box autocomplete returns it), so both are tried for each title variant.

**Spelling:** Steam is en-US, Humble mixes en-GB — *Theatre of Idols* vs *Theater of Idols*. Steam search returns nothing for the British form, so the script maps common variants (theatre/theater, colour/color, armour/armor, defence/defense, centre/center, …) both in the search query and when comparing names.

**Flaky lookups:** Steam rate-limits bursts, and a month needs ~20 lookups. A 429/5xx or network error is now retried with backoff and is **never** cached as "no such game" — a failed title simply retries on the next check. A third source, `steamcommunity.com/actions/SearchApps`, is tried last; it uses a different index and rate limit, and it also knows some apps the store search hides.

**Delisted apps:** some titles cannot be found by *any* Steam name lookup — app 32400 *STAR WARS Dark Forces (Classic, 1995)* is hidden from store search, autocomplete and community search, and the full app-list API now 404s. Titles no Steam lookup can find are labelled **unlisted** (amber) and are still copied normally — the label only says Steam search does not know the name, usually because the app is delisted. It is not applied when the lookup itself failed (rate limit, network), since then we do not know either way.

Rows without an ownership label carry a small **appid** link: click it, paste the store appid once, and it is verified through `appdetails` and remembered per title. The prompt pre-fills whatever appid the script resolved, which doubles as a diagnostic.

**Editions and blind spots:** titles are also tried without colon subtitles and without decoration words (*HD Remaster*, *Apocalypse Edition*, *Definitive Edition*, *Gold*, …), parenthetical qualifiers like `(Classic, 1995)` are ignored, and a match is accepted when one name is the other plus decoration only. That covers *Resident Evil 0 HD Remaster* → *Resident Evil 0* and *Dead Rising 3* → *Dead Rising 3 Apocalypse Edition*.

**DLC:** a title like *Mafia: The Old Country - Padrino Pack* never appears in Steam search. The base/suffix split accepts a dash (either kind) or, failing that, peels the last two or three words, because Humble is inconsistent about the separator. For those, the script resolves the base game, walks its `dlc` list through `api/appdetails`, and matches the DLC's own name — or the Humble suffix after `" - "`, since DLC names often drop the base title (*Umbrella Corps - Upgrade Pack* → *Upgrade Pack/エージェントゴーストパック*). Ownership is then checked against the **DLC's** appid, so owning the base game doesn't mark its DLC as owned (and vice versa).

Matching is deliberately strict: a title is only labelled **already owned** when the Steam name matches it exactly (after punctuation/case/`the` normalisation) or nearly so (token overlap ≥ 0.9). A wrong match would hide a key you actually need, so anything ambiguous stays unlabelled and is still copied.

The ownership check itself writes nothing to Steam: it is two GETs and a few store lookups.

## Why no Steam API login?

Steam has no API that can activate keys. The Web API needs an API key, `IPlayerService/GetOwnedGames` only works for a public profile (and misses DLC and many packages), and there is no redeem endpoint. Steam OpenID proves who you are to a third-party site but does not produce a session that can activate keys. Automating the login form instead would mean handling your Steam password, email codes and captchas inside the script — worse than using the session the browser already has. Running the work on Steam's own page is the only clean path, so that is what the script does. The cost is one self-closing Steam tab when you click **Sync** (at most once per 6 hours).

## Key handling and a compromised PC

- **Redeem does not copy keys to the clipboard.** They travel through userscript storage only until the Steam tab loads them; that stored queue is cleared the moment the Steam tab reads it into memory, and an abandoned queue expires after 10 minutes. Re-clicking **Redeem** on the Humble page rebuilds the queue from the page at any time. Clipboard copy happens only when you press a **Copy** button, or as a fallback if the Steam popup was blocked (with a toast saying so).
- **No Steam credentials are stored or read:** no password, cookies, API key or session id. The CSRF token (`g_sessionID`) is read from the Steam page in memory and never persisted.
- **Limit:** against malware already running on the machine, no browser script can protect keys while they are displayed or being sent, or clipboard contents after you copy them. Reduce that exposure with a dedicated browser profile for key handling, Steam Guard Mobile Authenticator, OS/browser hardening, and by turning off clipboard history / clipboard cloud sync on shared or risky machines.

## Requirements

- You must be signed in to Steam in the same browser, with the script allowed to reach `store.steampowered.com` (one `@connect` permission, used for title lookups) and to run on `store.steampowered.com/account/registerkey*` for the redeem and sync tab. No cookie permission is requested.

## Caveats

- Targets the November 2026 redesign. The old `/home/keys` page and `/api/v1` endpoints are gone (301/404).
- Only what's on the page counts. Filters like **Hide revealed** change what gets copied.
- Only items with a Steam platform badge are extracted; non-Steam items are hidden from the list (the status line and hint show how many).
- Ownership labels need a synced Steam library; if the cache is empty the panel says **Steam: not synced** and click **Sync** opens the Steam tab that fills it. If you are signed out there, the panel says so and simply skips the labels.
- Humble's UI is still changing. If the panel says "No key cards found", run `tools/humble-library-probe.user.js` on the page and **Copy report** — it captures the current markup and any reveal request.

## Tests

`test/fixtures/group.html` is a real capture of a November 2026 Choice page with the keys replaced by fakes, and `test/fixtures/redeem.html` is a capture of Steam's activation page with the session and account details faked. Steam is stubbed throughout.

```bash
npm install jsdom
NODE_PATH=/path/to/node_modules node test/run.js
```

128 checks: unlisted labelling, trigger gating (absent without keys), appid pinning, parenthetical matching, DLC separators, 429 retry, failed-lookup recovery, suggest fallback, edition-suffix matching, mounting outside the React tree, label, Steam-button styling, gap-centred placement maths with list padding and link clearance (including late rendering), panel anchoring beside the trigger, card discovery, non-game rejection, title/key extraction, all copy formats, gift and keyless exclusion, owned detection and labels, skip-owned on/off, Steam-only extraction (non-Steam rows hidden, never revealed/copied/redeemed, platform-badge fallback), redeem auto-revealing covered Steam keys on the first click, no-cookie guarantees, Humble Sync hand-off and popup-blocked error, Steam sync tab success/not-signed-in, the Steam-tab queue and per-key results, queue cleared from storage on load, redeem leaving the clipboard untouched (with clipboard fallback only when the popup is blocked), browser-speed concurrency capped at four with ordered starts, early stop on rate-limit code 53, ownership cache refresh from the redeem tab, arm/confirm before revealing via Copy, reveal re-read, en-GB/en-US title matching, and DLC resolution through the base game.

## Layout

```
humble-choice-bulk-key-extractor.user.js   the script
test/fixtures/group.html                   captured Humble page (keys faked)
test/fixtures/redeem.html                  captured Steam redeem page (session faked)
test/run.js                                jsdom checks
tools/humble-library-probe.user.js         read-only diagnostic if the site changes
legacy/                                    pre-redesign harness + v2 of the script
```
