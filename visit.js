// Tells the host that the page was opened. Runs on its own after the page
// has loaded. Whatever goes wrong here, the page doesn't notice and the guest doesn't see it.
(function () {
  'use strict';

  var KEY = 'party.visit'; // { id, at, about, asked, ip }: this browser's random id, the last visit that was sent, and its address on the internet
  var ONE_VISIT = 10 * 60 * 1000; // the script uses the same
  // Says from which address it was asked, which a script at Google can't see. It gets no more than any site that is opened.
  var IP_SERVICE = 'https://api.ipify.org?format=json';
  var directions = document.currentScript.dataset.page === 'directions';
  var sending = false;
  var again = false;
  var tries = 0; // after a busy answer
  var retry = null;

  function read(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  /** Null when this browser keeps nothing: then there is no visit to tell, or every page load would look like someone new. */
  function visitor() {
    var mine = null;
    try { mine = JSON.parse(read(KEY)); } catch (e) { /* start over */ }
    if (mine && /^[0-9a-f]{32}$/.test(mine.id)) return mine;
    var id = Array.from(crypto.getRandomValues(new Uint8Array(16)), function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    return keep({ id: id, at: 0, about: '' });
  }
  function keep(mine) {
    try { localStorage.setItem(KEY, JSON.stringify(mine)); } catch (e) { return null; }
    return mine;
  }

  function first(names, ua) {
    for (var i = 0; i < names.length; i++) if (names[i][1].test(ua)) return names[i][0];
    return 'Other';
  }
  /** "iPhone, iOS 18.2" or "Android, Pixel 8, version 15": only what the browser says by itself. An iPhone never tells its model. */
  function device(ua) {
    var kind = first([['iPhone', /iPhone|iPod/], ['iPad', /iPad/], ['Android', /Android/], ['Windows', /Windows/], ['Mac', /Macintosh/]], ua);
    if (kind === 'iPhone' || kind === 'iPad') {
      var system = (/ OS (\d+(?:_\d+)?)/.exec(ua) || [])[1] || '';
      var safari = (/Version\/(\d+(?:\.\d+)?)/.exec(ua) || [])[1] || ''; // newer ones only keep this number up to date
      var version = parseInt(safari, 10) > parseInt(system, 10) ? safari : system.replace('_', '.');
      return Promise.resolve([kind, version && (kind === 'iPad' ? 'iPadOS ' : 'iOS ') + version]);
    }
    var told = navigator.userAgentData;
    if (told && told.getHighEntropyValues && told.platform === (kind === 'Mac' ? 'macOS' : kind)) {
      return Promise.race([told.getHighEntropyValues(['model', 'platformVersion']), new Promise(function (_, no) { setTimeout(no, 2000); })]).then(function (more) {
        var number = String(more.platformVersion || '').split('.');
        var main = parseInt(number[0], 10) || 0;
        if (kind === 'Mac') return [kind, main && 'macOS ' + main + '.' + (number[1] || 0)];
        if (kind === 'Windows') return [kind, main && 'version ' + (main >= 13 ? 11 : 10)]; // how Windows 11 reports itself
        return [kind, more.model, main && 'version ' + main];
      }).catch(function () { return [kind]; });
    }
    // Other Android browsers write it in the middle. "Android 10; K" is what Chrome says to everyone.
    var written = kind === 'Android' && /Android (\d+)[\d.]*; ?([^;)]+?)(?: Build\/[^;)]*)?[;)]/.exec(ua);
    if (!written || written[2] === 'K') return Promise.resolve([kind]);
    return Promise.resolve([kind, /^(wv|Mobile|Tablet|U|rv:.*|[a-z]{2}[-_][a-z]{2})$/i.test(written[2]) ? '' : written[2], 'version ' + written[1]]);
  }
  function deviceText(parts) {
    return parts.filter(Boolean).map(function (part) { return String(part).replace(/[^\p{L}\p{N} ._()+\/-]/gu, ' ').trim().slice(0, 40); }).filter(Boolean).join(', ');
  }
  /** In the page's own units. On a phone the short side first, so turning it makes no difference. */
  function screenSize(ua) {
    var size = [screen.width, screen.height];
    if (/iPhone|iPod|iPad|Android/.test(ua)) size.sort(function (a, b) { return a - b; });
    return size.join(' x ');
  }
  function browser(ua) {
    return first([
      ['Instagram', /Instagram/], ['Messenger', /Messenger|Orca-Android/], ['Facebook', /FBAN|FBAV|FB_IAB/], ['WhatsApp', /WhatsApp/],
      ['TikTok', /TikTok|musical_ly|BytedanceWebview/], ['Snapchat', /Snapchat/], ['Telegram', /Telegram/], ['LinkedIn', /LinkedInApp/],
      ['X', /Twitter/], ['WeChat', /MicroMessenger/], ['Line', /\bLine\//], ['Google app', /\bGSA\//],
      ['Samsung Internet', /SamsungBrowser/], ['Edge', /\bEdg(e|A|iOS)?\//], ['Opera', /\bOPR\/|OPiOS|\bOPT\//], ['Firefox', /Firefox|FxiOS/],
      ['DuckDuckGo', /DuckDuckGo|\bDdg\//], ['Chrome', /CriOS/], ['Inside an app', /; wv\)|iP(hone|ad|od)(?!.*Safari)/], ['Chrome', /Chrome/], ['Safari', /Safari/],
    ], ua);
  }
  /** Only the name of the site the guest came from, and never this one. */
  function cameFrom() {
    try {
      var host = new URL(document.referrer).host;
      return host === location.host ? '' : host;
    } catch (e) { return ''; }
  }
  function zone() {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { return ''; }
  }

  function recent(time) {
    var since = Date.now() - time;
    return since >= 0 && since < ONE_VISIT;
  }
  /** Asked once per visit, also with a second tab, a reload or a retry. The visit never waits for it: without an answer in time it goes without. */
  function ask() {
    try {
      var mine = visitor();
      if (!mine || recent(mine.asked) || (mine.asked && recent(mine.at))) return;
      keep(Object.assign({}, mine, { asked: Date.now(), ip: '' }));
      var stop = new AbortController();
      var timer = setTimeout(function () { stop.abort(); }, 5000);
      fetch(IP_SERVICE, { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', signal: stop.signal }).then(function (res) {
        return res.json();
      }).then(function (answer) {
        var now = visitor();
        if (now && now.id === mine.id && typeof answer.ip === 'string' && /^[0-9a-f.:]{2,45}$/i.test(answer.ip)) keep(Object.assign({}, now, { ip: answer.ip }));
      }).catch(function () { /* not worth a word */ }).then(function () { clearTimeout(timer); });
    } catch (e) { /* a blocker may throw at once */ }
  }
  function address() {
    var mine = visitor();
    return mine && (recent(mine.asked) || recent(mine.at)) ? mine.ip || '' : '';
  }

  function send(changed) {
    if (sending) {
      again = again || changed;
      return;
    }
    var mine = visitor();
    if (!mine) return;
    var token = directions ? '' : read('party.token') || '';
    var key = directions && /^#[0-9a-f]{64}$/.test(location.hash) ? location.hash.slice(1) : '';
    // What a visit can add: the other page, another guest's directions link, or a name. Only the start of a key is kept.
    var about = [directions ? 'directions' : 'invitation', key.slice(0, 8), token ? 'guest' : ''].join(' ');
    if (!changed && recent(mine.at) && mine.about.split('|').indexOf(about) !== -1) return;

    clearTimeout(retry);
    sending = true;
    var stop = new AbortController();
    var timer = setTimeout(function () { stop.abort(); }, 20000);
    device(navigator.userAgent).then(function (parts) { return fetch(window.PARTY_SCRIPT_URL, {
      method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, keepalive: true, signal: stop.signal,
      body: JSON.stringify({
        action: 'visit', id: mine.id, page: directions ? 'directions' : 'invitation', key: key, token: token,
        device: deviceText(parts), screen: screenSize(navigator.userAgent),
        browser: browser(navigator.userAgent), language: navigator.language || '', zone: zone(), from: cameFrom(), ip: address(),
      }),
    }); }).then(function (res) { return res.json(); }).then(function (answer) {
      // Only busy has no code: an older script says no with one, and that is an answer too.
      var busy = answer.ok === false && !answer.code;
      var now = visitor(); // another tab may have sent one meanwhile
      if (!now || now.id !== mine.id) return;
      if (busy) {
        // Nothing was written, so sending it again can't count twice. Forgotten here, so that a reload sends it too.
        keep(Object.assign({}, now, { about: now.about.split('|').filter(function (one) { return one !== about; }).join('|') }));
        if (tries < 4) retry = later(3000 * Math.pow(2, tries++) * (1 + Math.random()), changed); // 3 to 6 seconds, then 6 to 12, and so on
        else tries = 0;
        return;
      }
      tries = 0;
      var same = recent(now.at);
      keep(Object.assign({}, now, { at: same ? now.at : Date.now(), about: same ? now.about + '|' + about : about }));
    }).catch(function () { /* not worth a word */ }).then(function () {
      clearTimeout(timer);
      sending = false;
      if (!again) return;
      again = false;
      later(300, true);
    });
  }
  function later(wait, changed) {
    return setTimeout(function () { try { send(changed); } catch (e) { /* not worth a word */ } }, wait);
  }

  /** After an RSVP or a gift, so the host's list shows it. */
  window.partyVisit = function () { ask(); later(300, true); };
  // Spread out a little, because a link in a group chat is opened by many people at once.
  function start() { ask(); later(1000 + Math.random() * 2000, false); }
  if (document.readyState === 'complete') start(); else addEventListener('load', start);
  if (directions) addEventListener('hashchange', start);
  // Back to a tab that was left open: phones show it again without loading it.
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') start(); });
})();
