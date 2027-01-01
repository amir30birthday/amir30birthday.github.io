// The page behind "Copy the directions link". It stands alone: it neither reads nor changes what the invitation keeps in this
// browser, which may belong to another guest.
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var HEADINGS = { transit: 'By subway', driving: 'By car', steps: 'At the building' };
  var GONE = "This link doesn't work any more.";
  var UNREACHABLE = "I couldn't reach the party server. Check your connection and try again.";
  var turn = 0;

  function make(tag, className, text) {
    var el = document.createElement(tag);
    if (className) el.className = className;
    if (text) el.textContent = text;
    return el;
  }

  function show(part) {
    ['loading', 'problem', 'way'].forEach(function (id) { $(id).hidden = id !== part; });
  }

  function problem(text, gone) {
    $('problem-text').textContent = text;
    $('retry').hidden = gone;
    $('invitation').hidden = !gone;
    show('problem');
  }

  function load() {
    var mine = ++turn; // an answer for an older link is ignored
    var key = location.hash.slice(1);
    if (!/^[0-9a-f]{64}$/.test(key)) return problem(GONE, true);
    show('loading');
    var stop = new AbortController();
    var timer = setTimeout(function () { stop.abort(); }, 30000);
    // text/plain, because Apps Script can't answer the question browsers ask first for anything else.
    fetch(window.PARTY_SCRIPT_URL, {
      method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action: 'way', key: key }), signal: stop.signal,
    }).then(function (res) { return res.json(); }).then(function (data) {
      if (mine !== turn) return;
      if (data.ok === true) return fill(data);
      problem(data.code === 'bad_link' ? GONE : UNREACHABLE, data.code === 'bad_link');
    }).catch(function (err) {
      console.error('Directions', err);
      if (mine === turn) problem(UNREACHABLE, false);
    }).finally(function () { clearTimeout(timer); });
  }

  function dayText(text) {
    var iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
    if (!iso) return text;
    var day = new Date(+iso[1], +iso[2] - 1, +iso[3]);
    return day.toLocaleDateString('en-CA', { weekday: 'long' }) + ', ' + day.toLocaleDateString('en-CA', { month: 'long', day: 'numeric' });
  }

  /** A Google Maps search for the address. Google gets it only when someone taps the link. */
  function mapLink(address) {
    var place = address.replace(/\s+/g, ' ').trim() + (/north york|toronto/i.test(address) ? '' : ', North York, ON');
    return 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(place);
  }

  function fill(data) {
    $('date').textContent = dayText(data.date);
    $('time').textContent = data.time;
    $('time-note').textContent = data.timeNote;
    $('time-note').hidden = !data.timeNote;
    $('address').textContent = data.address;
    $('map').hidden = !data.address;
    $('map').href = mapLink(data.address);
    showDirections(data.directions || {}, '');
    show('way');
  }

  /** With two ways to get here, the visitor picks one and sees only that. */
  function showDirections(data, picked) {
    var body = $('directions');
    body.textContent = '';
    var ways = ['transit', 'driving'].filter(function (name) { return data[name]; });
    var way = ways.length === 1 ? ways[0] : picked;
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
          showDirections(data, name);
          document.querySelector('[data-way="' + name + '"]').focus({ preventScroll: true }); // it was just redrawn
        });
      });
    }
    ways.concat('steps').forEach(function (name) {
      if (!data[name] || (name !== 'steps' && name !== way)) return;
      var section = body.appendChild(make('section', 'way'));
      section.dataset.section = name;
      section.appendChild(make('h2', '', HEADINGS[name]));
      var list = section.appendChild(make('ol'));
      data[name].forEach(function (step, i) {
        var item = list.appendChild(make('li'));
        var text = item.appendChild(make('p'));
        text.appendChild(make('span', 'step-number', String(i + 1)));
        text.appendChild(make('span', '', step.en));
        var src = data.photos[step.photo];
        if (!src) return;
        var img = item.appendChild(make('span', 'step-photo')).appendChild(make('img'));
        img.alt = 'Photo for step ' + (i + 1);
        img.src = src;
      });
    });
  }

  $('retry').addEventListener('click', load);
  addEventListener('hashchange', load);
  load();
})();
