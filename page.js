(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var UNREACHABLE = "I couldn't reach the party server. Check your connection and try again. If it keeps happening, let me know.";
  var UNREADABLE = "The party server isn't answering properly. Please try again later, or let me know.";

  // ---- Talking to the script ----

  /** Resolves only with a confirmed answer. Anything else rejects with a message guests can read. */
  function call(body) {
    var url = window.PARTY_SCRIPT_URL;
    if (!url) return Promise.reject(new Error("This page isn't connected yet. Please check back soon."));
    var stop = new AbortController();
    var timer = setTimeout(function () { stop.abort(); }, 30000);
    // text/plain keeps this a "simple" request: Apps Script cannot answer a CORS preflight.
    var options = body
      ? { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body) }
      : {};
    options.signal = stop.signal;
    return fetch(url, options)
      .then(function (res) {
        return res.json().catch(function (cause) {
          // A page instead of data usually means the script's access settings are wrong (docs/GO_LIVE.md).
          console.error('Party script: unreadable answer, status ' + res.status, cause);
          throw new Error(cause instanceof SyntaxError ? UNREADABLE : UNREACHABLE);
        });
      }, function (cause) {
        console.error('Party script: no answer', cause);
        throw new Error(UNREACHABLE);
      })
      .then(function (data) {
        if (data && data.ok === true) return data;
        var err = new Error((data && data.message) || UNREADABLE);
        err.code = data && data.code;
        err.rsvp = data && data.rsvp;
        throw err;
      })
      .finally(function () { clearTimeout(timer); });
  }

  /** Tells visit.js, which does the rest by itself. */
  function changedRsvpOrGift() { if (window.partyVisit) window.partyVisit(); }

  function newId() {
    var bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
  }

  // Some private browsing modes block storage; the page then works for this visit only. Memory holds only what storage
  // refused: anything else could be out of date, because another tab may have changed it.
  var memory = {};
  var store = {
    get: function (key) { try { return memory[key] || localStorage.getItem('party.' + key); } catch (e) { return memory[key]; } },
    set: function (key, value) { delete memory[key]; try { localStorage.setItem('party.' + key, value); } catch (e) { memory[key] = value; } },
    remove: function (key) { delete memory[key]; try { localStorage.removeItem('party.' + key); } catch (e) { /* memory only */ } },
  };

  // ---- Pages ----

  // What we know about this guest: none (no RSVP), loading, error (couldn't check), yes or no.
  var guest = store.get('token') ? 'loading' : 'none';
  var saved = null; // the last confirmed RSVP, when there is one
  var details = null; // the private details, only after a yes
  var wayLink = ''; // to way.html, with a key that only opens the way there. Empty with a script that doesn't know it
  var editing = false; // a "no" guest who wants to change it
  var shown = '';
  var partyName = '';
  var infoFailed = false;
  var sendingPromise = false;
  var sendingRsvp = false;
  var sendingGift = false;
  var unsent = { rsvp: false, gift: false, promise: false }; // sent, but not confirmed; every other page says so

  var PAGES = {
    invitation: { focus: 'party-name', title: '', colour: '#ffd13b' },
    wait: { focus: 'wait-title', title: 'RSVP', colour: '#dcf4f2' },
    rsvp: { focus: 'rsvp-title', title: 'RSVP', colour: '#dcf4f2' },
    details: { focus: 'details-title', title: 'Details', colour: '#dcf4f2' },
    gift: { focus: 'gift-title', title: 'The gifts', colour: '#0b6272' },
    locked: { focus: 'locked-title', title: 'The gifts', colour: '#dcf4f2' },
    done: { focus: 'done-title', title: 'Summary', colour: '#dcf4f2' },
  };

  function wanted() {
    var name = location.hash.slice(1).toLowerCase();
    return ['rsvp', 'details', 'gift', 'done'].indexOf(name) === -1 ? 'invitation' : name;
  }

  /** Puts the page on screen that fits the address and what we know about the guest. */
  function render() {
    var want = wanted();
    var waiting = guest === 'loading' || guest === 'error';
    // Replacing keeps the back button from bouncing between the two. The address change calls render again.
    if ((want === 'details' || want === 'done') && !waiting && guest !== 'yes') return location.replace('#rsvp');
    var page = waiting && want !== 'invitation' ? 'wait' : want === 'gift' && guest !== 'yes' ? 'locked' : want;
    var before = shown;
    shown = page;
    if (page === 'rsvp' && before !== 'rsvp') openForm();

    Object.keys(PAGES).forEach(function (name) { $('page-' + name).hidden = name !== page; });
    document.body.dataset.page = page;
    document.querySelector('meta[name="theme-color"]').content = PAGES[page].colour;
    document.title = [PAGES[page].title, partyName || "You're invited!"].filter(Boolean).join(' \u00b7 ');

    var known = guest === 'yes' || waiting; // the details page also handles "still checking"
    $('nav-rsvp').textContent = guest === 'yes' ? 'Details' : 'RSVP';
    $('nav-rsvp').hash = known ? 'details' : 'rsvp';
    document.querySelectorAll('[data-nav]').forEach(function (link) {
      var current = link.dataset.nav === (want === 'details' ? 'rsvp' : want);
      if (current) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
    });

    $('wait-title').textContent = guest === 'error' ? 'Hmm, no answer' : 'Finding your RSVP\u2026';
    $('wait-error').hidden = guest !== 'error';
    $('nav-lock').hidden = guest !== 'none' && guest !== 'no' && !unlocking;
    // One message at a time: these pages already show their own.
    $('load-error').hidden = !infoFailed || (guest === 'error' && page !== 'invitation');

    $('rsvp-unsent').hidden = !unsent.rsvp || page === 'rsvp' || page === 'done';
    var declined = guest === 'no' && !editing;
    // The last page lists what isn't confirmed itself.
    $('gift-unsent').hidden = !unsent.gift || page === 'gift' || page === 'done' || guest !== 'yes';
    $('promise-unsent').hidden = !unsent.promise || page === 'gift' || page === 'done' || guest !== 'yes';

    $('declined').hidden = !declined;
    $('rsvp-form').hidden = declined;
    $('rsvp-when').hidden = declined || !$('rsvp-when').textContent;
    $('rsvp-title').textContent = declined ? 'Next time!' : 'Are you coming?';
    $('rsvp-cancel').hidden = !saved;

    // What is on its way stays put, so a failure is always about what is on screen.
    var sending = sendingGift || sendingPromise;
    document.querySelectorAll('input[name="gift"]').forEach(function (input) { input.disabled = sending; });
    $('sent-from').readOnly = $('promise-input').readOnly = sending;

    if (change && page !== 'gift' && !sendingGift) endChange();
    showProgress();
    fillPromise();
    showDone();
    $('calendar-add').hidden = guest !== 'yes' || !details || !partyDay;
    if ($('calendar-add').hidden) foldCalendar(false);
    $('way-copy').hidden = guest !== 'yes' || !wayLink;
    $('map-link').hidden = guest !== 'yes' || !$('map-link').hasAttribute('href');
    $('take-along').hidden = $('map-link').hidden && $('calendar-add').hidden && $('way-copy').hidden;
    if (page === 'details') loadDirections();
    if (before !== page) leavePhoto();

    if (before && before !== page) {
      scrollTo(0, 0);
      $(PAGES[page].focus).focus({ preventScroll: true });
    }
  }

  /** The page it was sent from shows the reason itself. Anywhere else, a notice appears at the top. */
  function notConfirmed(what) {
    unsent[what] = true;
    render();
    if (!$(what + '-unsent').hidden) scrollTo(0, 0);
  }

  function setGuest(state, rsvp) {
    guest = state;
    saved = rsvp || null;
    if (state !== 'yes') {
      // Takes the private details off the page.
      details = null;
      wayLink = $('way-link').textContent = '';
      $('way-link').hidden = true;
      $('map-link').removeAttribute('href');
      ['detail-time', 'detail-time-note', 'detail-address', 'etransfer'].forEach(function (id) { $(id).textContent = ''; });
      showGifts(null);
      dropDirections();
    }
    render();
  }

  // ---- Public info ----

  var partyDate = '';
  var partyDay = ''; // like 2027-01-30, or empty when the Sheet has another kind of text

  function loadInfo() {
    infoFailed = false;
    render();
    return call().then(function (data) {
      var info = data.info;
      if (info.partyName) {
        $('party-name').textContent = info.partyName;
        $('party-name').classList.toggle('long', info.partyName.length > 22 || /\S{10}/.test(info.partyName));
        partyName = info.partyName;
        render();
      }
      showDate(info.date, info.timeOfDay, info.area);
      render();
    }).catch(function (err) {
      $('party-date').classList.remove('loading');
      $('load-error-text').textContent = err.message;
      infoFailed = true;
      render();
    });
  }

  /** Before a yes: the date, the time of day and the area. Never anything more exact. */
  function showDate(text, timeOfDay, area) {
    var iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
    partyDate = text;
    partyDay = '';
    var evening = text;
    $('countdown').textContent = '';
    if (iso) {
      var day = new Date(+iso[1], +iso[2] - 1, +iso[3]);
      if (day.getDate() === +iso[3]) partyDay = iso[1] + '-' + iso[2].padStart(2, '0') + '-' + iso[3].padStart(2, '0');
      var weekday = day.toLocaleDateString('en-CA', { weekday: 'long' });
      var rest = ', ' + day.toLocaleDateString('en-CA', { month: 'long', day: 'numeric' });
      partyDate = weekday + rest;
      evening = weekday + (timeOfDay ? ' ' + timeOfDay : '') + rest;
      var days = Math.round((day - new Date().setHours(0, 0, 0, 0)) / 864e5);
      if (days === 0) $('countdown').textContent = "It's today!";
      if (days > 0) $('countdown').textContent = days === 1 ? 'One more sleep' : days + ' days to go';
    }
    $('party-date').classList.remove('loading');
    $('party-date').textContent = evening;
    $('party-area').textContent = area;
    $('party-area').hidden = !area;
    $('rsvp-when').textContent = [evening, area].filter(Boolean).join(' \u00b7 ');
    $('detail-date').textContent = partyDate;
  }

  // ---- Gift cards ----

  var gifts = []; // from the script, only after a yes
  var giftsShown = '';

  /** Puts the gifts on the page, or takes them off with null. */
  function showGifts(data) {
    var text = data ? JSON.stringify(data) : '';
    if (text === giftsShown) return;
    giftsShown = text;
    gifts = data ? data.list : [];
    $('gift-message').textContent = data ? data.message : '';
    $('gift-keepsake').textContent = data ? data.keepsake : '';
    document.querySelectorAll('.gift-card').forEach(function (card) { card.remove(); });
    gifts.forEach(function (gift) { $('gift-cards').appendChild(giftCard(gift)); });
  }

  function giftCard(gift) {
    var card = make('div', 'gift-card');
    card.innerHTML = '<input type="radio" name="gift"><span class="gift-ring" aria-hidden="true"></span>'
      + '<span class="gift-photo"><img><svg hidden aria-hidden="true"><use href="#present"/></svg></span>'
      + '<button type="button" class="gift-zoom" aria-label="Zoom in on the photo"><svg aria-hidden="true"><use href="#zoom"/></svg></button>'
      + '<div class="gift-text"><label></label><p></p></div>';
    var find = function (selector) { return card.querySelector(selector); };
    var input = find('input');
    input.id = find('label').htmlFor = 'gift-' + gift.id;
    input.value = find('button').dataset.zoom = gift.id;
    find('label').id = 'name-' + gift.id;
    find('p').id = 'note-' + gift.id;
    input.setAttribute('aria-labelledby', 'name-' + gift.id);
    input.setAttribute('aria-describedby', 'note-' + gift.id);
    find('button').setAttribute('aria-describedby', 'name-' + gift.id);
    find('label').textContent = gift.name;
    find('p').textContent = gift.note;
    find('p').hidden = !gift.note;
    var img = find('img');
    img.alt = gift.name;
    img.addEventListener('error', function () { // a missing photo becomes a drawn present
      img.hidden = true;
      img.nextElementSibling.removeAttribute('hidden');
      find('button').hidden = true;
    });
    img.src = gift.id + '.jpg';
    find('button').addEventListener('click', function () { openPhoto(img, find('button')); });
    return card;
  }

  function giftName(id) {
    var gift = gifts.find(function (g) { return g.id === id; });
    return gift ? gift.name : 'Gift';
  }

  function picked() {
    var input = document.querySelector('input[name="gift"]:checked');
    return input ? input.value : '';
  }

  $('gift-cards').addEventListener('change', function () {
    $('pick-error').textContent = '';
    $('gift-entry').scrollIntoView({ block: 'nearest', behavior: calm ? 'auto' : 'smooth' });
  });

  // ---- RSVP ----

  var form = $('rsvp-form');
  var GONE = "Your RSVP isn't on the list any more. Please RSVP again first.";

  function showDetails(data) {
    var rsvp = data.rsvp;
    details = data.details;
    // After the #, so the web host never gets to see the key.
    wayLink = /^[0-9a-f]{64}$/.test(data.wayKey) ? new URL('way.html', PAGE).href + '#' + data.wayKey : '';
    $('details-lead').textContent = 'See you ' + (rsvp.plusOne === 'yes' ? 'and your +1 ' : '') + 'there, ' + rsvp.firstName + '!';
    $('detail-time').textContent = data.details.time;
    $('detail-time-note').textContent = data.details.timeNote;
    $('detail-time-note').hidden = !data.details.timeNote;
    $('detail-address').textContent = data.details.address;
    if (data.details.address) $('map-link').href = mapLink(data.details.address); else $('map-link').removeAttribute('href');
    $('etransfer').textContent = data.details.etransfer;
    $('copy').hidden = data.details.etransfer.indexOf('@') === -1;
    showGifts(data.details.gifts);
    setGuest('yes', rsvp);
    restorePending();
  }

  /** goneMessage: what to tell the guest if their RSVP turns out to be deleted. quiet: leave the page as it is meanwhile. */
  function loadDetails(goneMessage, quiet) {
    if (!quiet) setGuest('loading');
    return callForRsvp({ action: 'details', token: store.get('token') }).then(showDetails).catch(function (err) {
      if (err.code === 'declined') return setGuest('no', err.rsvp);
      if (err.code === 'unknown_guest') {
        store.remove('token');
        store.remove('given');
        rsvpMessage = goneMessage || ''; // before the status changes, so a form opening right then shows it
        return setGuest('none');
      }
      document.querySelectorAll('[data-guest-error]').forEach(function (p) { p.textContent = err.message; });
      setGuest('error');
    });
  }

  // ---- The link to take along ----

  var PAGE = location.href.split(/[?#]/)[0];

  function copyWay() {
    return Promise.resolve().then(function () { return navigator.clipboard.writeText(wayLink); }).then(function () {
      $('way-copy').textContent = 'Copied';
      setTimeout(function () { $('way-copy').textContent = 'Copy the directions link'; }, 2000);
    }).catch(function () { // shown instead, ready to copy by hand
      $('way-link').textContent = wayLink;
      $('way-link').hidden = false;
      getSelection().selectAllChildren($('way-link'));
    });
  }
  $('way-copy').addEventListener('click', function () {
    // Phones have a share sheet, with Copy in it. On a computer it only gets in the way.
    if (!navigator.share || !matchMedia('(pointer: coarse)').matches) return copyWay();
    navigator.share({ url: wayLink }).catch(function (err) {
      if (err.name !== 'AbortError') return copyWay(); // the guest just closed it
    });
  });

  /** A Google Maps search for the address. Google gets it only when someone taps the link. */
  function mapLink(address) {
    var place = address.replace(/\s+/g, ' ').trim() + (/north york|toronto/i.test(address) ? '' : ', North York, ON');
    return 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(place);
  }

  // ---- Calendar file ----

  // Toronto's clock, spelled out, so a phone in any time zone puts the party at the right moment.
  var TORONTO = [
    'BEGIN:VTIMEZONE', 'TZID:America/Toronto',
    'BEGIN:DAYLIGHT', 'DTSTART:20070311T020000', 'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU', 'TZOFFSETFROM:-0500', 'TZOFFSETTO:-0400', 'TZNAME:EDT', 'END:DAYLIGHT',
    'BEGIN:STANDARD', 'DTSTART:20071104T020000', 'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU', 'TZOFFSETFROM:-0400', 'TZOFFSETTO:-0500', 'TZNAME:EST', 'END:STANDARD',
    'END:VTIMEZONE',
  ];

  /** "3:15 PM", "3.15 p.m." or "15:15" becomes "151500". Empty when it isn't clearly one time: "3:15" alone could be either. */
  function clockTime(text) {
    var t = /^\s*(\d{1,2})(?:[:.](\d\d))?\s*(?:([ap])\.?\s?m\.?)?\s*$/i.exec(text);
    if (!t) return '';
    var hour = +t[1];
    var minute = t[2] || '00';
    if (t[3]) {
      if (hour < 1 || hour > 12) return '';
      hour = hour % 12 + (/p/i.test(t[3]) ? 12 : 0);
    } else if (!t[2] || hour < 13) return '';
    return hour > 23 || +minute > 59 ? '' : String(hour).padStart(2, '0') + minute + '00';
  }

  function calendarText(text) {
    return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim()
      .replace(/[\\;,]/g, '\\$&').replace(/\n/g, '\\n');
  }

  /** A line holds at most 75 bytes. The rest goes on the next one, after a space, never in the middle of a character. */
  function foldLine(line) {
    var out = '';
    var used = 0;
    Array.from(line).forEach(function (character) {
      var size = new TextEncoder().encode(character).length;
      if (used + size > 75) {
        out += '\r\n ';
        used = 1;
      }
      out += character;
      used += size;
    });
    return out + '\r\n';
  }

  /** What the event says: the way there in short, and the link with every step and photo. */
  function calendarAbout(time) {
    var short = directions.data && directions.data.summary;
    return [time ? '' : details.time, details.timeNote, short, (wayLink ? 'Photos and every step: ' : '') + (wayLink || PAGE)].filter(Boolean).join('\n\n');
  }

  /** The party as a calendar file, made on this device from the details on the page. */
  function calendarFile() {
    var day = partyDay.replace(/-/g, '');
    var next = new Date(Date.parse(partyDay) + 864e5).toISOString().slice(0, 10).replace(/-/g, '');
    var time = clockTime(details.time);
    return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Party page//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH'].concat(time ? TORONTO : [], [
      'BEGIN:VEVENT',
      'UID:party-' + location.host.replace(/[^\w.-]/g, '-'), // always the same, so a second tap is the same event
      'DTSTAMP:' + new Date().toISOString().replace(/[-:]|\.\d+/g, ''),
      time ? 'DTSTART;TZID=America/Toronto:' + day + 'T' + time : 'DTSTART;VALUE=DATE:' + day,
      time ? 'DTEND;TZID=America/Toronto:' + next + 'T000000' : 'DTEND;VALUE=DATE:' + next,
      'SUMMARY:' + calendarText(partyName || 'Party'),
      'LOCATION:' + calendarText(details.address),
      'DESCRIPTION:' + calendarText(calendarAbout(time)),
      'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:' + calendarText(partyName || 'Party'), 'TRIGGER:-PT3H', 'END:VALARM',
      'END:VEVENT', 'END:VCALENDAR',
    ]).map(foldLine).join('');
  }

  /** The same event, filled in on Google's own page. Google gets it only when the guest taps the link. */
  function googleLink() {
    var day = partyDay.replace(/-/g, '');
    var next = new Date(Date.parse(partyDay) + 864e5).toISOString().slice(0, 10).replace(/-/g, '');
    var time = clockTime(details.time);
    return 'https://calendar.google.com/calendar/render?' + new URLSearchParams({
      action: 'TEMPLATE', text: partyName || 'Party', ctz: 'America/Toronto',
      dates: time ? day + 'T' + time + '/' + next + 'T000000' : day + '/' + next,
      location: details.address,
      details: calendarAbout(time),
    });
  }

  function foldCalendar(open) {
    $('calendar-choices').hidden = !open;
    $('calendar-add').setAttribute('aria-expanded', String(open));
    if (open) $('calendar-google').href = googleLink(); else $('calendar-google').removeAttribute('href');
  }
  $('calendar-add').addEventListener('click', function () {
    if (guest === 'yes' && details && partyDay) foldCalendar($('calendar-choices').hidden);
  });

  // Made again on the way out: the directions may have arrived after the choices opened.
  $('calendar-google').addEventListener('click', function () { this.href = googleLink(); });

  // An iPhone hands the file to Apple's calendar, never to the Outlook app.
  var iPhone = /iP(hone|ad|od)/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  $('calendar-file').textContent = iPhone ? 'Apple Calendar' : /Android/.test(navigator.userAgent) ? 'Another calendar' : 'Apple or Outlook';
  $('calendar-file').addEventListener('click', function () {
    $('calendar-error').textContent = '';
    try {
      var file = calendarFile();
      var link = make('a');
      // Browsers inside iPhone apps don't save blob links, but do take data links (WebKit bug 216918).
      link.href = iPhone ? 'data:text/calendar;charset=utf-8,' + encodeURIComponent(file)
        : URL.createObjectURL(new Blob([file], { type: 'text/calendar;charset=utf-8' }));
      link.download = 'party.ics';
      link.hidden = true;
      document.body.appendChild(link);
      link.click();
      link.remove();
      if (!iPhone) setTimeout(function () { URL.revokeObjectURL(link.href); }, 60000);
    } catch (err) { // a browser that blocks it without an error can't be noticed
      console.error('Calendar file', err);
      $('calendar-error').textContent = 'Your browser blocked the calendar file. A screenshot works too.';
    }
  });

  // ---- Directions ----

  var HEADINGS = { transit: 'By subway', driving: 'By car', steps: 'At the building' };
  var photo = { opener: null, step: false, goingBack: false }; // the open photo; see the viewer below
  var directions = { state: 'none', data: null, turn: 0 }; // none, loading, error or done

  function setDirections(state, data) {
    directions = { state: state, data: data || null, turn: directions.turn + 1 };
    $('directions-loading').hidden = state !== 'loading';
    $('directions-error').hidden = state !== 'error';
    showDirections();
  }

  /** Takes them off the page. An answer still on its way is ignored when it lands. */
  function dropDirections() {
    if (photo.opener && photo.opener.closest('#directions')) leavePhoto();
    setDirections('none');
  }

  function loadDirections() {
    if (guest !== 'yes' || directions.state !== 'none') return;
    setDirections('loading');
    var turn = directions.turn;
    call({ action: 'directions', token: store.get('token') }).then(function (data) {
      if (turn === directions.turn) setDirections('done', data.directions);
    }).catch(function (err) {
      if (turn !== directions.turn) return;
      if (err.code === 'unknown_guest' || err.code === 'declined') return loadDetails(GONE);
      setDirections('error');
    });
  }
  $('directions-retry').addEventListener('click', function () {
    directions.state = 'none';
    loadDirections();
  });

  function make(tag, className, text) {
    var el = document.createElement(tag);
    if (className) el.className = className;
    if (text) el.textContent = text;
    return el;
  }

  function showDirections() {
    var data = directions.data;
    var body = $('directions-body');
    body.textContent = '';
    $('directions').hidden = !data || !(data.steps || data.transit || data.driving);
    if ($('directions').hidden) return;

    // Two ways to get here: the guest picks one and sees only that. With one, it is simply shown.
    var ways = ['transit', 'driving'].filter(function (name) { return data[name]; });
    var way = ways.length === 1 ? ways[0] : store.get('way');
    if (ways.length > 1) {
      body.appendChild(make('p', 'directions-ask', 'How are you coming?')).id = 'directions-ask';
      var choice = body.appendChild(make('div', 'switch'));
      choice.setAttribute('role', 'group');
      choice.setAttribute('aria-labelledby', 'directions-ask');
      ways.forEach(function (name) {
        var button = choice.appendChild(make('button', '', HEADINGS[name]));
        button.type = 'button';
        button.dataset.way = name;
        button.setAttribute('aria-pressed', name === way);
        button.addEventListener('click', function () {
          store.set('way', name);
          showDirections();
          document.querySelector('[data-way="' + name + '"]').focus({ preventScroll: true }); // it was just redrawn
        });
      });
    }
    ways.concat('steps').forEach(function (name) {
      if (!data[name] || (name !== 'steps' && name !== way)) return;
      var section = body.appendChild(make('section', 'way'));
      section.dataset.section = name;
      section.appendChild(make('h4', '', HEADINGS[name]));
      var list = section.appendChild(make('ol'));
      data[name].forEach(function (step, i) {
        var number = String(i + 1);
        var item = list.appendChild(make('li'));
        var text = item.appendChild(make('p'));
        text.appendChild(make('span', 'step-number', number));
        text.appendChild(make('span', '', step.en));
        var src = data.photos[step.photo];
        if (!src) return;
        var button = item.appendChild(make('button', 'step-photo'));
        button.type = 'button';
        button.setAttribute('aria-label', 'Enlarge the photo for step ' + number);
        var img = button.appendChild(make('img'));
        img.alt = 'Photo for step ' + number;
        img.src = src;
        button.addEventListener('click', function () {
          openPhoto(img, button);
        });
      });
    });
  }


  // ---- Photo viewer ----

  // Opening adds a step to the history, so the phone's back button closes the photo instead of leaving the page.
  var view = $('photo-view');
  var stage = $('photo-stage');
  var large = $('photo-large');

  function openPhoto(img, opener) {
    // Just closed, and the browser is still stepping back: open right after, or that step would close this one.
    if (photo.goingBack) return addEventListener('popstate', function () { openPhoto(img, opener); }, { once: true });
    if (view.open || !img.naturalWidth) return;
    large.src = img.src;
    large.alt = img.alt;
    view.setAttribute('aria-label', img.alt);
    photo.opener = opener;
    photo.width = img.naturalWidth;
    photo.height = img.naturalHeight;
    history.pushState(null, '');
    photo.step = true;
    view.showModal();
    fitPhoto();
  }

  /** Closes without a step back, for when the guest has already moved on. */
  function leavePhoto() {
    photo.step = false;
    if (view.open) view.close();
  }

  view.addEventListener('close', function () {
    large.removeAttribute('src'); // may be a private one
    fingers = {};
    if (photo.opener && photo.opener.isConnected) photo.opener.focus({ preventScroll: true });
    photo.opener = null;
    if (!photo.step) return;
    photo.step = false;
    photo.goingBack = true;
    history.back();
  });
  addEventListener('popstate', function () {
    photo.goingBack = false;
    leavePhoto();
  });
  $('photo-close').addEventListener('click', function () { view.close(); });

  /** Whole photo on screen, never larger than it really is. Zoom stops at 1.5 times its real size, before it turns to mush. */
  function fitPhoto() {
    photo.fit = Math.min(stage.clientWidth / photo.width, stage.clientHeight / photo.height, 1);
    photo.max = 1.5;
    photo.scale = photo.fit;
    photo.x = photo.y = 0;
    drawPhoto();
  }

  function drawPhoto() {
    // x and y are how far the photo's middle is from the middle of the screen. Its edges can't come inside.
    var roomX = Math.max(0, (photo.width * photo.scale - stage.clientWidth) / 2);
    var roomY = Math.max(0, (photo.height * photo.scale - stage.clientHeight) / 2);
    photo.x = Math.max(-roomX, Math.min(roomX, photo.x));
    photo.y = Math.max(-roomY, Math.min(roomY, photo.y));
    large.style.width = photo.width * photo.scale + 'px';
    large.style.transform = 'translate(-50%, -50%) translate(' + photo.x + 'px, ' + photo.y + 'px)';
    stage.classList.toggle('zoomed', photo.scale > photo.fit * 1.01);
    $('photo-out').setAttribute('aria-disabled', photo.scale <= photo.fit * 1.01);
    $('photo-in').setAttribute('aria-disabled', photo.scale >= photo.max * 0.99);
  }

  /** Zooms while keeping the spot under the finger or pointer in place. at: a point on the screen, or none for the middle. */
  function zoomPhoto(scale, at) {
    var box = stage.getBoundingClientRect();
    var px = at ? at.x - box.left - box.width / 2 : 0;
    var py = at ? at.y - box.top - box.height / 2 : 0;
    var next = Math.max(photo.fit, Math.min(photo.max, scale));
    photo.x = px - (px - photo.x) * next / photo.scale;
    photo.y = py - (py - photo.y) * next / photo.scale;
    photo.scale = next;
    drawPhoto();
  }
  function toggleZoom(at) { zoomPhoto(photo.scale > photo.fit * 1.01 ? photo.fit : photo.fit * 2.5, at); }

  $('photo-in').addEventListener('click', function () { zoomPhoto(photo.scale * 1.5); });
  $('photo-out').addEventListener('click', function () { zoomPhoto(photo.scale / 1.5); });
  view.addEventListener('keydown', function (e) {
    var move = { ArrowLeft: [60, 0], ArrowRight: [-60, 0], ArrowUp: [0, 60], ArrowDown: [0, -60] }[e.key];
    if (e.key === '+' || e.key === '=') zoomPhoto(photo.scale * 1.5);
    else if (e.key === '-') zoomPhoto(photo.scale / 1.5);
    else if (move) { photo.x += move[0]; photo.y += move[1]; drawPhoto(); }
    else return;
    e.preventDefault();
  });
  stage.addEventListener('wheel', function (e) {
    e.preventDefault();
    zoomPhoto(photo.scale * Math.exp(-e.deltaY / 400), { x: e.clientX, y: e.clientY });
  }, { passive: false });
  addEventListener('resize', function () { if (view.open) fitPhoto(); });

  var fingers = {}; // pointers on the photo, by id
  var press = null; // where a tap or click started
  var lastTap = 0;

  /** The middle of the fingers, and how far apart they are. */
  function grip() {
    var all = Object.keys(fingers).map(function (id) { return fingers[id]; });
    var b = all[1] || all[0];
    return { x: (all[0].x + b.x) / 2, y: (all[0].y + b.y) / 2, gap: Math.hypot(all[0].x - b.x, all[0].y - b.y) };
  }
  stage.addEventListener('pointerdown', function (e) {
    stage.setPointerCapture(e.pointerId);
    fingers[e.pointerId] = { x: e.clientX, y: e.clientY };
    press = Object.keys(fingers).length === 1 ? { x: e.clientX, y: e.clientY } : null;
  });
  stage.addEventListener('pointermove', function (e) {
    if (!fingers[e.pointerId]) return;
    var from = grip();
    fingers[e.pointerId] = { x: e.clientX, y: e.clientY };
    var to = grip();
    if (press && Math.hypot(to.x - press.x, to.y - press.y) > 8) press = null; // a drag, not a tap
    photo.x += to.x - from.x;
    photo.y += to.y - from.y;
    if (from.gap && to.gap) zoomPhoto(photo.scale * to.gap / from.gap, to); else drawPhoto();
  });
  function lift(e) {
    delete fingers[e.pointerId];
    if (e.type !== 'pointerup' || !press) return;
    // A click zooms at once. On a touch screen it takes a double tap.
    var second = e.timeStamp - lastTap < 350;
    lastTap = second ? 0 : e.timeStamp;
    if (e.pointerType === 'mouse' ? e.button === 0 : second) toggleZoom(press);
    press = null;
  }
  stage.addEventListener('pointerup', lift);
  stage.addEventListener('pointercancel', lift);

  // One question on the page, two answers in the Sheet: "Coming?" and "Bringing a +1?".
  var CHOICES = {
    'yes': { response: 'yes', plusOne: 'no' },
    'plus-one': { response: 'yes', plusOne: 'yes' },
    'no': { response: 'no', plusOne: '' },
  };

  function chosen() {
    var input = form.querySelector('input[name="response"]:checked');
    return input && CHOICES[input.value];
  }

  function choose(rsvp) {
    var value = rsvp.response === 'yes' && rsvp.plusOne === 'yes' ? 'plus-one' : rsvp.response;
    form.querySelectorAll('input[name="response"]').forEach(function (input) { input.checked = input.value === value; });
    askPlusOne();
  }

  /** The +1's name is only asked, kept and sent with "Yes, with a +1". A note makes no sense with a no: it is hidden, not lost. */
  function askPlusOne() {
    var choice = chosen();
    var bringing = !!choice && choice.plusOne === 'yes';
    $('plus-one-group').hidden = !bringing;
    if (!bringing) $('plus-one-name').value = '';
    $('note-group').hidden = !!choice && choice.response === 'no';
  }
  form.querySelector('.choices').addEventListener('change', askPlusOne);

  var rsvpMessage = ''; // shown once, the next time the form opens

  function openForm() {
    // Still sending, or not confirmed: leave what the guest typed, and the reason, as they are.
    if ($('rsvp-submit').disabled || unsent.rsvp) editing = true;
    else { editing = false; fillForm(); }
    if (rsvpMessage) $('rsvp-error').textContent = rsvpMessage;
    rsvpMessage = '';
  }

  function fillForm() {
    $('rsvp-error').textContent = '';
    if (!saved) return;
    choose(saved);
    $('first-name').value = saved.firstName;
    $('last-name').value = saved.lastName;
    $('plus-one-name').value = saved.plusOneName;
    // A no is saved without a note, so what was typed before it stays for a change of mind.
    if (saved.note || saved.response === 'yes') $('note').value = saved.note;
  }

  /** Runs one request at a time and shows it on the button. */
  function submitting(button, label, work) {
    if (button.disabled) return;
    var before = button.textContent;
    button.disabled = true;
    button.textContent = label;
    work().finally(function () { button.disabled = false; button.textContent = before; });
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var error = $('rsvp-error');
    var choice = chosen();
    error.textContent = '';
    if (!choice) { error.textContent = 'Are you coming? Pick one of the three.'; return form.querySelector('input').focus(); }
    if (!$('first-name').value.trim()) { error.textContent = 'Please enter your first name.'; return $('first-name').focus(); }
    if (!$('last-name').value.trim()) { error.textContent = 'Please enter your last name.'; return $('last-name').focus(); }
    if (choice.plusOne === 'yes' && !$('plus-one-name').value.trim()) {
      error.textContent = "Please enter your +1's name.";
      return $('plus-one-name').focus();
    }
    submitting($('rsvp-submit'), 'Sending\u2026', function () {
      unsent.rsvp = false;
      sendingRsvp = true;
      if (!store.get('request')) store.set('request', newId());
      return callForRsvp({
        action: 'rsvp', token: store.get('token') || '', requestId: store.get('request'),
        firstName: $('first-name').value, lastName: $('last-name').value,
        response: choice.response, plusOne: choice.plusOne, plusOneName: $('plus-one-name').value,
        note: choice.response === 'no' ? '' : $('note').value,
      }).then(function (data) {
        sendingRsvp = false; // before the page is drawn again
        store.set('token', data.token);
        changedRsvpOrGift();
        if (data.rsvp.response === 'no') {
          editing = false;
          setGuest('no', data.rsvp);
          scrollTo(0, 0);
          $('rsvp-title').focus({ preventScroll: true });
        } else {
          if (guest !== 'yes') unlock();
          showDetails(data);
          // Only if the guest is still here: they may have moved on while it was sending.
          if (wanted() === 'rsvp') location.hash = 'details';
          confetti();
        }
      }).catch(function (err) {
        sendingRsvp = false;
        error.textContent = err.message;
        notConfirmed('rsvp');
      });
    });
  });

  /** The lock next to "Gifts" springs open and fades. */
  var unlocking = false;
  function unlock() {
    if (calm) return;
    unlocking = true;
    $('nav-lock').classList.add('unlocking');
    setTimeout(function () {
      unlocking = false;
      $('nav-lock').classList.remove('unlocking');
      render();
    }, 1800);
  }

  $('rsvp-edit').addEventListener('click', function () {
    editing = true;
    fillForm();
    render();
    $('rsvp-title').focus({ preventScroll: true });
  });
  $('rsvp-cancel').addEventListener('click', function () {
    if (unsent.rsvp) {
      // The change may have been saved after all, so show what the Sheet says.
      unsent.rsvp = false;
      location.hash = 'details'; // moves on to the RSVP page if the answer turns out to be no
      loadDetails();
      return;
    }
    if (guest === 'yes') { location.hash = 'details'; return; }
    editing = false;
    render();
    $('rsvp-title').focus({ preventScroll: true });
  });
  document.querySelectorAll('[data-retry]').forEach(function (button) {
    button.addEventListener('click', function () {
      if (infoFailed) loadInfo();
      if (guest === 'error') loadDetails();
    });
  });

  // ---- Gift and promise: one form, one button ----

  // The gift sent last but not confirmed yet: { 'bike:sam@home': request id }, by gift and the email it is paid from. Kept across reloads and shared
  // by all tabs, so sending the same one again reuses the id and cannot count twice. Going back to one sent before that gets
  // a new id: under its old one the script would take it for a late copy, and the Sheet would keep the other gift.
  function pendingGifts() {
    try { return JSON.parse(store.get('gifts')) || {}; } catch (e) { return {}; }
  }

  function giftKey(gift, email) { return gift + ':' + email.trim(); }

  // The confirmed gift from this device: [{ id, gift, email }]. One per guest: an older version of this page kept more, and
  // the newest counts. That one also kept an amount and no email.
  function given() {
    try { return (JSON.parse(store.get('given')) || []).slice(-1)[0]; } catch (e) { return undefined; }
  }
  /** The gift step is done once the Sheet confirmed a gift from this device. The script doesn't say who gave. */
  function hasGiven() { return !!given(); }
  function givenLine() { return giftName(given().gift); }

  /** An older version of this page asked for an amount. One that was sent without an answer goes along when it is sent again. */
  function fromOlderPage() {
    var old = /^(\w+):(\d+)$/.exec(Object.keys(pendingGifts())[0] || '');
    var kept = {};
    try { kept = JSON.parse(store.get('draft')) || {}; } catch (e) { /* nothing kept */ }
    if (!old && (!kept.amount || 'email' in kept)) return;
    delete kept.amount; // typed there, never sent
    kept.email = '';
    if (old) {
      var id = pendingGifts()[old[0]];
      var sent = {};
      sent[giftKey(old[1], '')] = id;
      store.set('gifts', JSON.stringify(sent));
      kept.gift = kept.gift || old[1];
      if (kept.gift === old[1]) kept.id = id;
      kept.amount = String(old[2] / 100);
    }
    keepDraft(kept);
  }

  // While a guest changes a confirmed gift: the request id of each gift and email tried, so a resend counts once. Only in
  // this tab and only while the gifts page is open. The old gift stays confirmed until the new one is.
  var change = null;

  function showProgress() {
    var done = hasGiven();
    $('progress').textContent = guest !== 'yes' ? '' : done ? "You're all set!" : 'Thanks for the RSVP!';
    $('curious').hidden = done;
    $('nav-todo').hidden = guest !== 'yes' || done || unlocking;

    var yes = guest === 'yes';
    var cta = $('hero-cta');
    cta.classList.toggle('waiting', guest === 'loading');
    cta.textContent = yes ? (done ? 'See the details' : 'Next stop: my wish list') : guest === 'none' ? 'RSVP' : 'See my RSVP';
    cta.hash = yes ? (done ? 'details' : 'gift') : guest === 'none' || guest === 'no' ? 'rsvp' : 'details';
    $('hero-details').hidden = !yes || done;
    $('welcome').hidden = !yes;
    $('welcome').textContent = yes ? 'Welcome back, ' + saved.firstName + '!' + (sendingRsvp || unsent.rsvp ? '' : ' Your RSVP is saved.') : '';
    $('to-gift').hidden = done;
    if (done) $('stamp').removeAttribute('hidden'); else $('stamp').setAttribute('hidden', '');
    ['gift-message', 'gift-cards', 'gift-entry', 'gift-keepsake'].forEach(function (id) { $(id).hidden = done && !change; });
    $('gift-given').hidden = !done || !!change;
    $('gift-lines').textContent = done && yes ? givenLine() : '';
    $('change-cancel').hidden = !change || sendingGift || sendingPromise;
  }

  var GIFT_AGAIN = "Your gift isn't confirmed yet. Press Finish to send it again. It only counts once.";

  // ---- The form ----

  // What was typed but not confirmed is one draft on this device: { id, gift, email, promise }. Every open tab shows that same
  // draft. The id belongs to this gift and email and is what the script counts, so two tabs can't count one gift twice.
  var NOT_SENT = "This isn't sent yet. Press Finish to send it.";
  var formId = ''; // the id of the gift in this tab's form
  var formKey = '';

  function draft() {
    var kept = {};
    try { kept = JSON.parse(store.get('draft')) || {}; } catch (e) { /* nothing kept */ }
    return hasGiven() ? { promise: kept.promise } : kept;
  }
  function keepDraft(now) {
    if (now.gift || now.email || now.promise) store.set('draft', JSON.stringify(now)); else store.remove('draft');
  }
  /** With the gift in, nothing else about gifts is left to do. Also tidies up after an older version of this page. */
  function dropLeftovers() {
    if (!hasGiven()) return;
    keepDraft(draft());
    store.remove('gifts');
    store.set('given', JSON.stringify([given()]));
    if (!change) unsent.gift = false;
  }

  function fillGift(gift, email, id) {
    document.querySelectorAll('input[name="gift"]').forEach(function (input) { input.checked = input.value === gift; });
    if ($('sent-from').value !== email) $('sent-from').value = email;
    formId = id;
    formKey = id ? giftKey(gift, email) : '';
  }

  $('gift-change').addEventListener('click', function () {
    var now = given();
    if (!now || $('finish').disabled) return;
    change = {};
    fillGift(now.gift, now.email || '', now.id);
    render();
    scrollTo(0, 0);
    var input = picked() ? $('gift-' + now.gift) : document.querySelector('input[name="gift"]');
    if (input) input.focus({ preventScroll: true });
  });
  /** Forgets the change. Sends nothing. */
  function endChange() {
    change = null;
    unsent.gift = false;
    fillGift('', '', '');
    ['pick-error', 'gift-error', 'finish-error'].forEach(function (id) { $(id).textContent = ''; });
  }
  function backToGiven() {
    if (change) endChange();
    render();
    if (shown !== 'gift') return;
    scrollTo(0, 0);
    $('gift-in').focus({ preventScroll: true });
  }
  $('change-cancel').addEventListener('click', backToGiven);

  /** From the form to the draft, whenever the guest changes something. */
  function saveDraft() {
    var gift = picked();
    var email = $('sent-from').value;
    var promise = $('promise-input').value;
    var key = gift || email ? giftKey(gift, email) : '';
    if (key !== formKey) formId = key && ((change || pendingGifts())[key] || newId());
    formKey = key;
    if (change) change[key] = formId;
    var now = { promise: promise.trim() === promiseFilled ? '' : promise };
    if (!hasGiven()) { now.id = formId; now.gift = gift; now.email = email; now.amount = draft().amount; }
    keepDraft(now);
    if (!change && !store.get('draft')) $('finish-error').textContent = '';
  }
  function formChanged() {
    saveDraft();
    showProgress();
  }
  $('gift-form').addEventListener('input', formChanged);

  /** From the draft to the form: after a reload, a confirmation, or a change in another tab. Never sends anything. */
  function showDraft() {
    dropLeftovers();
    if (guest !== 'yes') return;
    var kept = draft();
    if (kept.promise && kept.promise.trim() === promiseFilled) { // saved after all
      store.set('promise', promiseFilled);
      kept.promise = '';
      keepDraft(kept);
    }
    var before = formId + $('promise-input').value;
    if (!change) fillGift(kept.gift || '', kept.email || '', kept.id || '');
    var promise = kept.promise || promiseFilled;
    if ($('promise-input').value !== promise) $('promise-input').value = promise;
    var unsure = pendingGifts();
    if (before !== formId + $('promise-input').value) {
      ['pick-error', 'gift-error', 'finish-error'].forEach(function (id) { $(id).textContent = ''; });
      if (!sendingGift && !sendingPromise && (formId || kept.promise)) $('finish-error').textContent = unsure[formKey] ? GIFT_AGAIN : NOT_SENT;
    }
    if (!formId && !kept.promise && !unsent.promise) $('finish-error').textContent = ''; // nothing left to send
    render();
  }

  /** With an empty form, a gift that was never confirmed is filled in again, ready to resend. */
  function restorePending() {
    var kept = draft();
    var key = Object.keys(pendingGifts())[0];
    if (key && !hasGiven() && !kept.gift && !kept.email) {
      var colon = key.indexOf(':');
      keepDraft({ id: pendingGifts()[key], gift: key.slice(0, colon), email: key.slice(colon + 1), amount: kept.amount, promise: kept.promise });
    }
    showDraft();
  }
  $('done-back').addEventListener('click', restorePending);

  // Another tab changed something.
  addEventListener('storage', function (e) {
    if (guest !== 'yes' || !/^party\.(draft|gifts|given|promise)$/.test(e.key)) return;
    if (e.key === 'party.promise' && e.newValue !== null) { // empty when it was taken away
      promiseConfirmed(e.newValue);
      unsent.promise = false;
    }
    if (!sendingGift && !sendingPromise) showDraft(); // otherwise once that is done
  });

  // The promise box opens from its tag, or from "Change my promise" once there is a saved one. Folding it keeps what was typed,
  // and a line says what Finish will send. Leaving the page folds it, unless the promise isn't confirmed.
  var boxOpen = false;
  function showBox() {
    if (shown !== 'gift' && !sendingPromise && !unsent.promise) boxOpen = false;
    var typed = $('promise-input').value.trim();
    var waiting = !boxOpen && typed && typed !== promiseFilled;
    $('special').parentNode.hidden = !!promiseFilled;
    $('special').setAttribute('aria-expanded', boxOpen);
    $('promise-saved').hidden = !promiseFilled || boxOpen;
    $('promise-text').textContent = promiseFilled;
    $('promise-waiting').hidden = !waiting;
    $('promise-waiting').textContent = waiting ? 'Finish will send: \u201c' + typed + '\u201d' : '';
    $('promise-box').hidden = !boxOpen;
    $('promise-cancel').hidden = !promiseFilled || sendingPromise || sendingGift;
  }
  function toggleBox() {
    boxOpen = !boxOpen;
    showBox();
    if (boxOpen) $('promise-input').focus();
  }
  $('special').addEventListener('click', toggleBox);
  $('promise-change').addEventListener('click', toggleBox);
  $('promise-cancel').addEventListener('click', function () {
    var unsure = unsent.promise;
    unsent.promise = boxOpen = false;
    $('promise-input').value = promiseFilled;
    saveDraft();
    render();
    $('promise-in').focus();
    if (unsure) loadDetails('', true); // the change may be in the Sheet after all: show what it says
  });

  /** The saved promise goes in the box, unless the guest has typed something else. */
  var promiseFilled = '';
  function fillPromise() {
    if (guest !== 'yes') return;
    var input = $('promise-input');
    var untouched = input.value === promiseFilled;
    promiseFilled = saved.promise || '';
    if (untouched) input.value = promiseFilled;
    showBox();
  }

  /** Resolves once the Sheet confirmed the gift. */
  function sendGift(gift, email) {
    var key = giftKey(gift, email);
    var before = change || pendingGifts();
    var id = pendingGifts()[key] || formId;
    var changing = !!change;
    var sent = {};
    sent[key] = id;
    var confirmed = function () {
      store.set('given', JSON.stringify([{ id: id, gift: gift, email: email }]));
      changedRsvpOrGift();
      change = null;
      showDraft();
    };
    if (changing) change = sent; else store.set('gifts', JSON.stringify(sent));
    return call({ action: 'gift', token: store.get('token'), gift: gift, email: email, olderAmount: draft().amount, requestId: id }).then(confirmed, function (err) {
      // Only a script from before the email asks for an amount. It saved nothing, and the guest can't do anything about it.
      if (err.code === 'bad_amount') err = new Error(UNREADABLE);
      // Refused, so this one wasn't saved: what was unconfirmed before it, if anything, still is.
      var unsure = err.code && err.code !== 'server' ? before : sent;
      if (changing) {
        if (change) change = unsure;
        throw err;
      }
      if (hasGiven()) return showDraft(); // another tab heard that the gift is in
      store.set('gifts', JSON.stringify(unsure));
      throw err;
    });
  }

  // An RSVP and a promise can cross each other. An answer that was asked for before the latest promise was confirmed may
  // hold the older one, so the confirmed one stays.
  var promisesSaved = 0;
  function callForRsvp(body) {
    var before = promisesSaved;
    var keep = function (answer) {
      if (answer.rsvp && before !== promisesSaved) answer.rsvp.promise = promiseFilled;
      return answer;
    };
    return call(body).then(keep, function (err) { throw keep(err); });
  }

  function savePromise(promise) {
    return call({ action: 'promise', token: store.get('token'), promise: promise }).then(function (data) {
      promiseConfirmed(data.promise);
      store.set('promise', data.promise); // tells the other tabs
      showDraft();
    });
  }
  function promiseConfirmed(text) {
    if (saved) saved.promise = text;
    if ($('promise-input').value === promiseFilled) $('promise-input').value = text;
    promiseFilled = text;
    promisesSaved++;
    boxOpen = false;
  }

  $('gift-form').addEventListener('submit', function (e) {
    e.preventDefault();
    if ($('finish').disabled) return;
    ['pick-error', 'gift-error', 'finish-error'].forEach(function (id) { $(id).textContent = ''; });
    var promise = $('promise-input').value.trim();
    // An open box that was emptied takes the promise away. Folded, it can't: nobody would see it happen.
    var remove = !promise && boxOpen && (!!promiseFilled || unsent.promise);
    // Another tab may have moved on without this one hearing of it. A gift confirmed there is not sent again, and a changed
    // one is shown first.
    var before = formId;
    showDraft();
    if (formId && formId !== before) return;
    if (promise) promise = $('promise-input').value.trim();
    if (remove) $('promise-input').value = '';
    var email = $('sent-from').value.trim();
    var gift = picked();
    var changing = !!change;
    // Back at the old gift after a lost reply is sent again: the Sheet may have the other one as the newest.
    var same = changing && !unsent.gift && formKey === giftKey(given().gift, given().email || '');
    if (hasGiven() && (!changing || same)) {
      gift = ''; // only the promise is left, or nothing at all
    } else if (!gift) {
      $('pick-error').textContent = 'Please pick a gift.';
      return document.querySelector('input[name="gift"]').focus();
    } else if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) { // the script checks the same
      $('gift-error').textContent = 'Please check the email address.';
      return $('sent-from').focus();
    }
    // Sent again when unsure, even if it is back to the old text: the Sheet may have the other one.
    var send = remove || (!!promise && (promise !== saved.promise || unsent.promise));
    var giftError, promiseError;

    submitting($('finish'), 'Sending\u2026', function () {
      unsent.gift = false;
      if (send) unsent.promise = false;
      sendingGift = !!gift;
      sendingPromise = send;
      render();
      return (gift ? sendGift(gift, email) : Promise.resolve()).catch(function (err) { giftError = err; }).then(function () {
        sendingGift = false;
        render();
        // The guest has something to put right first.
        if (giftError && ['unknown_guest', 'declined', 'bad_email', 'bad_gift'].indexOf(giftError.code) !== -1) return;
        if (send) return savePromise(promise).catch(function (err) { promiseError = err; });
      }).then(function () {
        sendingPromise = false;
        return finishUp(gift, send, giftError, promiseError, changing, remove);
      });
    });
  });

  /** On to the summary when everything is confirmed. Otherwise the guest stays, and hears which part isn't. */
  function finishUp(gift, sentPromise, giftError, promiseError, changing, removing) {
    if (removing && promiseError) $('promise-input').value = ''; // so Finish tries the same again
    var code = (giftError && giftError.code) || (promiseError && promiseError.code);
    if (code === 'unknown_guest' || code === 'declined') {
      return loadDetails(GONE).then(function () { // what they typed stays, for after the new RSVP
        if (guest === 'none' || guest === 'no') location.hash = 'rsvp';
      });
    }
    if (giftError && changing && !change) giftError = gift = null; // left the page: the old gift stands, and nothing is said
    if (giftError && (code === 'bad_email' || code === 'bad_gift')) {
      $('gift-error').textContent = giftError.message;
      render();
      $('sent-from').focus(); // does nothing when the guest is on another page
      return;
    }
    if (!giftError && !promiseError) {
      boxOpen = false;
      showDraft();
      render();
      if (changing) backToGiven();
      else if (wanted() === 'gift' && guest === 'yes') location.hash = 'done';
      if (gift) confetti();
      return;
    }
    $('finish-error').textContent = (giftError && promiseError
      ? "Your gift and your promise aren't confirmed yet. Press Finish to send them again. The gift only counts once."
      : giftError ? (sentPromise && !removing ? 'Your promise is saved. ' : '') + GIFT_AGAIN
        : (gift ? 'Your gift is in. ' : '') + (removing ? "I couldn't remove your promise yet. Press Finish to try again."
          : "Your promise isn't confirmed yet. Press Finish to send it again."))
      + ' ' + (giftError || promiseError).message;
    if (giftError) notConfirmed('gift');
    if (promiseError) {
      boxOpen = true;
      notConfirmed('promise');
    }
    if (shown === 'gift') $('finish-error').scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
  }

  $('copy').addEventListener('click', function () {
    navigator.clipboard.writeText($('etransfer').textContent).then(function () {
      $('copy').textContent = 'Copied';
      setTimeout(function () { $('copy').textContent = 'Copy'; }, 2000);
    }).catch(function () { getSelection().selectAllChildren($('etransfer')); });
  });

  // ---- The end ----

  /** What is on its way, unconfirmed, or typed but not sent. */
  function looseEnds() {
    var out = [];
    if (sendingRsvp) out.push('Your RSVP is still sending.');
    else if (unsent.rsvp) out.push("Your RSVP isn't confirmed. Sending it again is safe.");
    var typed = $('sent-from').value.trim();
    var key = giftKey(picked(), typed);
    if (sendingGift && !change) out.push('Your gift is still sending.'); // during a change the confirmed one stands
    else if (!change && typed && !pendingGifts()[key]) out.push('The email you typed (' + typed + ") isn't sent yet.");
    var promise = $('promise-input').value.trim();
    if (sendingPromise) out.push('Your promise is still sending.');
    else if (unsent.promise) out.push("Your promise isn't confirmed. Sending it again is safe.");
    else if (promise && promise !== saved.promise) out.push("The promise you wrote isn't sent yet.");
    return out;
  }

  /** Only shows what is known here. Nothing is sent or stored. */
  function showDone() {
    var list = $('done-loose');
    var summary = $('done-summary');
    list.textContent = summary.textContent = '';
    if (shown !== 'done') return;
    var given = hasGiven();
    var rsvpOpen = sendingRsvp || unsent.rsvp;
    var loose = looseEnds();
    var unsure = sendingGift ? [] : Object.keys(pendingGifts());
    var complete = given && !loose.length;
    var toCome = !given && !unsure.length && !sendingGift;
    if (toCome && rsvpOpen) loose.push('My wish list is the next stop.');
    loose.forEach(function (text) { list.appendChild(make('li', '', text)); });
    unsure.forEach(function (key) {
      list.appendChild(make('li', '', giftName(key.split(':')[0]) + ": this isn't confirmed, but it may have reached me. Send it again, it only counts once."));
    });
    list.hidden = !list.children.length;
    $('done-back').hidden = complete;
    $('done-back').hash = rsvpOpen ? 'rsvp' : 'gift';
    $('done-back').textContent = rsvpOpen ? 'Back to my RSVP' : toCome && !loose.length ? 'Take a look' : 'Back to the gifts';
    $('done-end').hidden = !complete;
    $('done-title').textContent = complete ? "You're all set!" : toCome && !loose.length ? 'One more stop' : 'Almost done';
    $('done-lead').textContent = complete ? 'See you there, ' + saved.firstName + '! Everything listed here is saved.'
      : rsvpOpen ? 'This is still open:'
        : (given ? 'Your RSVP and your gift are saved. ' : 'Your RSVP is saved. ')
          + (toCome && !loose.length ? 'Curious about the gift? I made it easy for you.' : 'This is still open:');
    if (!complete) return;
    var add = function (label, lines) {
      if (!lines.length) return;
      summary.appendChild(make('dt', '', label));
      lines.forEach(function (line) { summary.appendChild(make('dd', '', line)); });
    };
    add('Date', partyDate ? [partyDate] : []);
    add('Your RSVP', ['Yes, ' + saved.firstName + ' ' + saved.lastName + (saved.plusOneName ? ' and ' + saved.plusOneName : '')]);
    add('Your gift', [givenLine()]);
    add('Your promise', saved.promise ? [saved.promise] : []);
  }

  // ---- Confetti ----

  function confetti() {
    if (calm) return;
    var canvas = document.createElement('canvas');
    canvas.className = 'confetti';
    canvas.width = innerWidth;
    canvas.height = innerHeight;
    document.body.appendChild(canvas);
    var ctx = canvas.getContext('2d');
    var colours = ['#ffd13b', '#ff6f52', '#2f74c0', '#fff', '#ff8fab'];
    var bits = Array.from({ length: 130 }, function (_, i) {
      var left = i % 2;
      return {
        x: left ? 0 : innerWidth, y: innerHeight * 0.75,
        vx: (left ? 1 : -1) * (0.15 + Math.random() * 0.75) * Math.min(innerWidth, 900) / 45, vy: -9 - Math.random() * 13,
        size: 6 + Math.random() * 8, turn: Math.random() * 6, colour: colours[i % colours.length],
      };
    });
    var last = performance.now();
    var end = last + 3200;
    requestAnimationFrame(function step(now) {
      var dt = Math.min(3, Math.max(0, (now - last) / 16.7));
      last = now;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.globalAlpha = Math.min(1, Math.max(0, (end - now) / 700));
      bits.forEach(function (b) {
        b.vy += 0.38 * dt; b.vx *= Math.pow(0.985, dt); b.x += b.vx * dt; b.y += b.vy * dt; b.turn += 0.12 * dt;
        ctx.save();
        ctx.translate(b.x, b.y);
        ctx.rotate(b.turn);
        ctx.fillStyle = b.colour;
        ctx.fillRect(-b.size / 2, -b.size / 4 * Math.abs(Math.cos(b.turn)), b.size, b.size / 2 * Math.abs(Math.cos(b.turn)) + 1);
        ctx.restore();
      });
      if (now < end) requestAnimationFrame(step); else canvas.remove();
    });
  }

  // ---- Start ----

  history.scrollRestoration = 'manual';
  addEventListener('hashchange', render);
  if (!hasGiven()) fromOlderPage();
  dropLeftovers(); // before a deleted RSVP can bring them back
  loadInfo();
  if (guest === 'loading') loadDetails();
})();
