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

  function newId() {
    var bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
  }

  // Some private browsing modes block storage; the page then works for this visit only.
  var memory = {};
  var store = {
    get: function (key) { try { return localStorage.getItem('party.' + key) || memory[key]; } catch (e) { return memory[key]; } },
    set: function (key, value) { memory[key] = value; try { localStorage.setItem('party.' + key, value); } catch (e) { /* memory only */ } },
    remove: function (key) { delete memory[key]; try { localStorage.removeItem('party.' + key); } catch (e) { /* memory only */ } },
  };

  // ---- Pages ----

  // What we know about this guest: none (no RSVP), loading, error (couldn't check), yes or no.
  var guest = store.get('token') ? 'loading' : 'none';
  var saved = null; // the last confirmed RSVP, when there is one
  var editing = false; // a "no" guest who wants to change it
  var shown = '';
  var partyName = '';
  var infoFailed = false;
  var promising = false; // the promise form is open
  var sendingPromise = false;
  var sendingRsvp = false;
  var finished = false; // chose "Finish anyway"
  var sendingGift = false; // the pick stays put meanwhile, so a failure is always about the gift on screen
  var unsent = { rsvp: false, gift: false, promise: false }; // sent, but not confirmed; every other page says so

  var PAGES = {
    invitation: { focus: 'party-name', title: '', colour: '#ffd13b' },
    wait: { focus: 'wait-title', title: 'RSVP', colour: '#dcf4f2' },
    rsvp: { focus: 'rsvp-title', title: 'RSVP', colour: '#dcf4f2' },
    details: { focus: 'details-title', title: 'Details', colour: '#dcf4f2' },
    gift: { focus: 'gift-title', title: 'The gifts', colour: '#0b6272' },
    locked: { focus: 'locked-title', title: 'The gifts', colour: '#dcf4f2' },
    done: { focus: 'done-title', title: 'All set', colour: '#dcf4f2' },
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
    if (before !== page) finished = false;
    if (page === 'rsvp' && before !== 'rsvp') openForm();

    Object.keys(PAGES).forEach(function (name) { $('page-' + name).hidden = name !== page; });
    document.body.dataset.page = page;
    document.querySelector('meta[name="theme-color"]').content = PAGES[page].colour;
    document.title = [PAGES[page].title, partyName || "You're invited!"].filter(Boolean).join(' \u00b7 ');

    var known = guest === 'yes' || waiting; // the details page also handles "still checking"
    $('nav-rsvp').textContent = guest === 'yes' ? 'Details' : 'RSVP';
    $('nav-rsvp').hash = known ? 'details' : 'rsvp';
    $('hero-cta').textContent = guest === 'yes' ? 'See the details' : guest === 'none' ? 'RSVP' : 'See my RSVP';
    $('hero-cta').hash = known ? 'details' : 'rsvp';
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
    $('promise-unsent').hidden = !unsent.promise || page === 'gift' || page === 'done' || (page === 'rsvp' && declined)
      || (guest !== 'yes' && guest !== 'no');
    $('promise-unsent-back').hash = guest === 'no' ? 'rsvp' : 'gift';

    $('declined').hidden = !declined;
    $('rsvp-form').hidden = declined;
    $('rsvp-when').hidden = declined || !$('rsvp-when').textContent;
    $('rsvp-title').textContent = declined ? 'Next time!' : 'Are you coming?';
    $('rsvp-cancel').hidden = !saved;

    document.querySelectorAll('input[name="gift"]').forEach(function (input) { input.disabled = sendingGift; });
    $('gift-open').hidden = guest !== 'yes' || !picked();

    showPromise();
    showDone();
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
      ['detail-time', 'detail-time-note', 'detail-address', 'etransfer'].forEach(function (id) { $(id).textContent = ''; });
      showGifts(null);
      dropDirections();
    }
    render();
  }

  // ---- Public info ----

  var partyDate = '';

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
    var evening = text;
    $('countdown').textContent = '';
    if (iso) {
      var day = new Date(+iso[1], +iso[2] - 1, +iso[3]);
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
  var keptPick = ''; // while the cards are off the page

  /** Puts the gifts on the page, or takes them off with null. */
  function showGifts(data) {
    var text = data ? JSON.stringify(data) : '';
    if (text === giftsShown) return;
    var pick = picked() || keptPick;
    giftsShown = text;
    gifts = data ? data.list : [];
    keptPick = data ? '' : pick;
    $('gift-message').textContent = data ? data.message : '';
    $('gift-keepsake').textContent = data ? data.keepsake : '';
    if (!data) $('gift-thanks').textContent = '';
    document.querySelectorAll('.gift-card').forEach(function (card) { card.remove(); });
    gifts.forEach(function (gift) { $('gift-cards').appendChild(giftCard(gift)); });
    if (pick && $('gift-' + pick)) $('gift-' + pick).checked = true;
    showPick();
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

  function showPick() {
    var gift = picked();
    $('gift-open').hidden = guest !== 'yes' || !gift;
    $('picked').textContent = gift ? giftName(gift) : '';
  }

  $('gift-cards').addEventListener('change', function () {
    $('gift-thanks').textContent = '';
    $('gift-error').textContent = '';
    showPick();
    $('gift-open').scrollIntoView({ block: 'nearest', behavior: calm ? 'auto' : 'smooth' });
  });

  function money(n) {
    return '$' + n.toLocaleString('en-CA', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 });
  }

  // ---- RSVP ----

  var form = $('rsvp-form');
  var GONE = "Your RSVP isn't on the list any more. Please RSVP again first.";

  function showDetails(data) {
    var rsvp = data.rsvp;
    $('details-lead').textContent = 'See you ' + (rsvp.plusOne === 'yes' ? 'and your +1 ' : '') + 'there, ' + rsvp.firstName + '!';
    $('detail-time').textContent = data.details.time;
    $('detail-time-note').textContent = data.details.timeNote;
    $('detail-time-note').hidden = !data.details.timeNote;
    $('detail-address').textContent = data.details.address;
    $('etransfer').textContent = data.details.etransfer;
    $('copy').hidden = data.details.etransfer.indexOf('@') === -1;
    showGifts(data.details.gifts);
    setGuest('yes', rsvp);
  }

  /** goneMessage: what to tell the guest if their RSVP turns out to be deleted. quiet: leave the page as it is meanwhile. */
  function loadDetails(goneMessage, quiet) {
    if (!quiet) setGuest('loading');
    return call({ action: 'details', token: store.get('token') }).then(showDetails).catch(function (err) {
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

  /** The name is only asked, kept and sent with "Yes, with a +1". */
  function askPlusOne() {
    var choice = chosen();
    var bringing = !!choice && choice.plusOne === 'yes';
    $('plus-one-group').hidden = !bringing;
    if (!bringing) $('plus-one-name').value = '';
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
    $('note').value = saved.note;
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
      return call({
        action: 'rsvp', token: store.get('token') || '', requestId: store.get('request'),
        firstName: $('first-name').value, lastName: $('last-name').value,
        response: choice.response, plusOne: choice.plusOne, plusOneName: $('plus-one-name').value, note: $('note').value,
      }).then(function (data) {
        sendingRsvp = false; // before the page is drawn again
        store.set('token', data.token);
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

  // ---- Gift ----

  // Gifts sent but not confirmed yet: { 'bike:4000': request id }, by gift and cents. Kept across reloads, so sending the
  // same one again reuses the id and cannot count twice. Once confirmed, the next one like it is a new gift.
  function pendingGifts() {
    try { return JSON.parse(store.get('gifts')) || {}; } catch (e) { return {}; }
  }
  function setPending(key, id) {
    var all = pendingGifts();
    if (id) all[key] = id; else delete all[key];
    store.set('gifts', JSON.stringify(all));
  }

  /** "$1,250.50" becomes "1250.50". */
  function plainAmount(typed) {
    return typed.replace(/[$\s]/g, '').replace(/,(?=\d{3}(\D|$))/g, '').replace(',', '.');
  }
  function giftKey(gift, amount) { return gift + ':' + Math.round(Number(amount) * 100); }

  // Confirmed gifts from this device, for the summary at the end: [{ id, gift, cents }].
  function givenGifts() {
    try { return JSON.parse(store.get('given')) || []; } catch (e) { return []; }
  }

  $('gift-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var error = $('gift-error');
    var gift = picked();
    var typed = $('amount').value;
    var amount = plainAmount(typed);
    if (!gift) return;
    error.textContent = '';
    $('gift-thanks').textContent = '';
    if (!/^\d+(\.\d{1,2})?$/.test(amount) || !(Number(amount) > 0)) {
      error.textContent = 'Enter an amount above 0, like 25 or 25.50.';
      return $('amount').focus();
    }
    submitting($('gift-submit'), 'Adding\u2026', function () {
      unsent.gift = false;
      sendingGift = true;
      render();
      var key = giftKey(gift, amount);
      var id = pendingGifts()[key];
      var fresh = !id;
      id = id || newId();
      setPending(key, id);
      return call({ action: 'gift', token: store.get('token'), gift: gift, amount: amount, requestId: id })
        .then(function (data) {
          setPending(key, null);
          store.set('given', JSON.stringify(givenGifts().concat({ id: id, gift: gift, cents: Math.round(Number(amount) * 100) })));
          if (guest === 'yes') $('gift-thanks').textContent = data.repeat
            ? 'Thank you! ' + data.gift + ': your ' + money(Number(amount)) + ' was already counted. Sent another one? Pick it and add it again.'
            : 'Thank you! ' + data.gift + ': ' + money(Number(amount)) + ' is in. Want to give more? Just pick again.';
          // Ready for another one, unless the guest has already started on it.
          if ((picked() || keptPick) === gift && $('amount').value === typed) {
            if (picked()) $('gift-' + gift).checked = false;
            keptPick = '';
            $('amount').value = '';
            showPick();
          }
          celebrate(gift);
        })
        .catch(function (err) {
          // Refused the first time it was sent, so it can't have been saved: nothing is left to confirm.
          if (fresh && err.code && err.code !== 'server') setPending(key, null);
          if (err.code === 'unknown_guest' || err.code === 'declined') {
            return loadDetails(GONE).then(function () {
              if (guest === 'none' || guest === 'no') location.hash = 'rsvp';
            });
          }
          var unsure = !err.code || err.code === 'server';
          error.textContent = err.message + (unsure
            ? ' Your gift may have been saved. Adding the same amount again is safe: it will only count once.' : '');
          // A refused amount or gift was never sent on its way, so there is nothing to confirm.
          if (err.code !== 'bad_amount' && err.code !== 'bad_gift') notConfirmed('gift');
        })
        .finally(function () { sendingGift = false; render(); });
    });
  });

  /** The picked gift hops, confetti flies, and the thank-you comes into view. */
  function celebrate(gift) {
    if (!$('gift-' + gift)) return;
    var photo = $('gift-' + gift).parentNode.querySelector('.gift-photo');
    photo.classList.remove('hop');
    void photo.offsetWidth; // restarts the animation for a second gift
    photo.classList.add('hop');
    confetti();
    if (shown !== 'gift') return;
    $('gift-thanks').focus({ preventScroll: true }); // reads it out, and closes the phone keyboard
    $('gift-thanks').scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
  }

  $('copy').addEventListener('click', function () {
    navigator.clipboard.writeText($('etransfer').textContent).then(function () {
      $('copy').textContent = 'Copied';
      setTimeout(function () { $('copy').textContent = 'Copy'; }, 2000);
    }).catch(function () { getSelection().selectAllChildren($('etransfer')); });
  });

  // ---- Promise ----

  /** Anyone who has answered can make one: after a yes under the gifts, after a no on the "Next time!" page. */
  function showPromise() {
    var answered = !!saved && (guest === 'yes' || guest === 'no');
    var promise = (answered && saved.promise) || '';
    var place = $(guest === 'no' ? 'promise-after-no' : 'promise-after-gifts');
    if (answered && $('promise').parentNode !== place) place.appendChild($('promise'));
    $('promise').hidden = !answered;
    $('promise-optional').textContent = guest === 'no' ? 'Optional.' : 'Optional, and separate from the gifts.';
    $('promise-open').hidden = !answered || promising || !!promise;
    $('promise-optional').hidden = promising || !!promise;
    $('promise-form').hidden = !answered || !promising;
    $('promise-done').hidden = !promise || promising;
    $('promise-text').textContent = promise;
  }

  function openPromise() {
    promising = true;
    $('promise-input').value = saved.promise || '';
    $('promise-error').textContent = '';
    render();
    $('promise-input').focus();
  }
  $('promise-open').addEventListener('click', openPromise);
  $('promise-change').addEventListener('click', openPromise);

  $('promise-cancel').addEventListener('click', function () {
    if ($('promise-submit').disabled) return; // on its way already
    if (unsent.promise) {
      // It may have been saved after all, so show what the Sheet says.
      submitting($('promise-submit'), 'Checking\u2026', function () {
        return loadDetails('', true).then(function () {
          unsent.promise = promising = false;
          render();
        });
      });
      return;
    }
    promising = false;
    render();
    $(saved.promise ? 'promise-change' : 'promise-open').focus({ preventScroll: true });
  });

  $('promise-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var input = $('promise-input');
    var error = $('promise-error');
    error.textContent = '';
    if (!input.value.trim()) { error.textContent = 'Please write your promise first.'; return input.focus(); }
    submitting($('promise-submit'), 'Sending\u2026', function () {
      unsent.promise = false;
      sendingPromise = input.readOnly = true;
      render();
      return call({ action: 'promise', token: store.get('token'), promise: input.value }).then(function (data) {
        promising = false;
        sendingPromise = false;
        if (saved) saved.promise = data.promise;
        render();
        $('promise-done').focus({ preventScroll: true }); // does nothing when the guest is on another page
      }).catch(function (err) {
        sendingPromise = false;
        if (err.code === 'unknown_guest') {
          // What they wrote stays in the form, for after the new RSVP.
          return loadDetails(GONE).then(function () { if (guest === 'none') location.hash = 'rsvp'; });
        }
        error.textContent = err.message + (!err.code || err.code === 'server' ? ' Sending it again is safe.' : '');
        notConfirmed('promise');
      }).finally(function () { input.readOnly = false; });
    });
  });

  // ---- The end ----

  /** What the guest typed but didn't send, or sent without an answer. */
  function looseEnds() {
    var out = [];
    var pending = Object.keys(pendingGifts());
    if (sendingRsvp) out.push('Your RSVP is still sending.');
    else if (unsent.rsvp) out.push("Your RSVP isn't confirmed. Sending it again is safe.");
    if (sendingGift) out.push('Your gift is still sending.');
    else {
      pending.forEach(function (key) {
        var parts = key.split(':');
        out.push(giftName(parts[0]) + ': your ' + money(parts[1] / 100) + " isn't confirmed. Adding it again is safe, it only counts once.");
      });
      // An amount that waits for an answer is in the list already.
      var typed = $('amount').value.trim();
      if (typed && pending.indexOf(giftKey(picked(), plainAmount(typed))) === -1) out.push('The amount you typed (' + typed + ") isn't added yet.");
    }
    var promise = $('promise-input').value.trim();
    if (sendingPromise) out.push('Your promise is still sending.');
    else if (unsent.promise) out.push("Your promise isn't confirmed. Sending it again is safe.");
    else if (promising && promise && promise !== saved.promise) out.push("The promise you wrote isn't sent yet.");
    return out;
  }

  /** Only shows what is known here. Nothing is sent or stored. */
  function showDone() {
    var list = $('done-loose');
    var summary = $('done-summary');
    list.textContent = summary.textContent = '';
    if (shown !== 'done') return;
    var loose = looseEnds();
    var ask = loose.length > 0 && !finished;
    var rsvpOpen = sendingRsvp || unsent.rsvp; // then what is known about the RSVP may be out of date
    loose.forEach(function (text) { list.appendChild(make('li', '', text)); });
    list.hidden = !loose.length;
    $('done-ask').hidden = !ask;
    $('done-end').hidden = ask;
    $('done-back').hash = rsvpOpen ? 'rsvp' : 'gift';
    $('done-title').textContent = ask || rsvpOpen ? 'Almost done' : "You're all set!";
    $('done-lead').textContent = ask ? 'One more look before you go:'
      : (rsvpOpen ? '' : 'See you there, ' + saved.firstName + '! ') + (loose.length ? 'This is still open:' : 'Everything listed here is saved.');
    if (ask) return;
    var add = function (label, lines) {
      if (!lines.length) return;
      summary.appendChild(make('dt', '', label));
      lines.forEach(function (line) { summary.appendChild(make('dd', '', line)); });
    };
    add('Date', partyDate ? [partyDate] : []);
    add(rsvpOpen ? 'Last confirmed RSVP' : 'Your RSVP', ['Yes, ' + saved.firstName + ' ' + saved.lastName + (saved.plusOneName ? ' and ' + saved.plusOneName : '')]);
    add('Gifts sent from this device', givenGifts().map(function (g) { return giftName(g.gift) + ': ' + money(g.cents / 100); }));
    add('Your promise', saved.promise ? [saved.promise] : []);
  }

  $('done-anyway').addEventListener('click', function () {
    finished = true;
    render();
    scrollTo(0, 0);
    $('done-title').focus({ preventScroll: true });
  });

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
  loadInfo();
  if (guest === 'loading') loadDetails();
})();
