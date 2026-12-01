/* Portfolio engine: holdings from the ledger, prices, allocation, XIRR, projection.
 * Works in the browser (window.Portfolio) and in Node (module.exports).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Portfolio = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DAY = 86400000;
  var UNIT_EPS = 0.01;   // residual units below this count as a closed holding

  function parseDate(s) {
    var p = String(s).split('-');
    return Date.UTC(+p[0], (+p[1] || 1) - 1, +p[2] || 1);
  }
  function todayStr(d) {
    d = d || new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  /* Whole months from a to b, like DATEDIF(a, b, "M"). */
  function monthsBetween(a, b) {
    var x = String(a).split('-').map(Number), y = String(b).split('-').map(Number);
    var m = (y[0] - x[0]) * 12 + (y[1] - x[1]);
    if ((y[2] || 1) < (x[2] || 1)) m -= 1;
    return Math.max(0, m);
  }

  /* XIRR as Sheets and Excel define it: sum of a / (1+r)^((t - t0)/365) = 0. */
  function xirr(flows) {
    var f = flows.filter(function (x) { return x.a && isFinite(x.a); });
    if (f.length < 2) return null;
    var pos = false, neg = false, t0 = Infinity;
    f.forEach(function (x) { if (x.a > 0) pos = true; else neg = true; if (x.t < t0) t0 = x.t; });
    if (!pos || !neg) return null;
    var ys = f.map(function (x) { return (x.t - t0) / DAY / 365; });
    function npv(r) { var s = 0; for (var i = 0; i < f.length; i++) s += f[i].a / Math.pow(1 + r, ys[i]); return s; }
    function dnpv(r) { var s = 0; for (var i = 0; i < f.length; i++) s -= ys[i] * f[i].a / Math.pow(1 + r, ys[i] + 1); return s; }
    var r = 0.1, i, v, dv, nr;
    for (i = 0; i < 60; i++) {
      v = npv(r); dv = dnpv(r);
      if (!isFinite(v) || !isFinite(dv) || dv === 0) break;
      nr = r - v / dv;
      if (!(nr > -0.999999)) break;
      if (Math.abs(nr - r) < 1e-10) return nr;
      r = nr;
    }
    var lo = -0.9999, hi = 10, flo = npv(lo), fhi = npv(hi);
    if (!isFinite(flo) || !isFinite(fhi) || flo * fhi > 0) return null;
    for (i = 0; i < 200; i++) {
      var mid = (lo + hi) / 2, fm = npv(mid);
      if (flo * fm <= 0) { hi = mid; fhi = fm; } else { lo = mid; flo = fm; }
      if (hi - lo < 1e-10) break;
    }
    return (lo + hi) / 2;
  }

  /* Price of one unit in rupees, from the prices file. A fund the price job has not
   * seen yet falls back to the price typed in with its last transaction. */
  function priceOf(inst, prices) {
    prices = prices || {};
    var p = inst.price, live = null;
    if (p && p.type === 'amfi') {
      var m = (prices.mf || {})[p.isin];
      if (m && m.nav > 0) live = { price: +m.nav, date: m.date || null, source: 'AMFI' };
    } else if (p && p.type === 'quote') {
      var q = (prices.quotes || {})[p.symbol];
      if (q && q.price > 0) {
        var cur = q.currency || p.currency || 'USD', f = cur === 'INR' ? { rate: 1 } : (prices.fx || {})[cur + 'INR'];
        if (f && f.rate > 0) live = { price: q.price * (p.scale || 1) * f.rate, date: q.date || null, source: p.symbol, native: q.price * (p.scale || 1), currency: cur, fx: +f.rate };
      }
    }
    if (live) return live;
    if (inst.manualPrice > 0) return { price: +inst.manualPrice, date: inst.manualPriceDate || null, source: 'manual' };
    return null;
  }

  /* EPF / PPF balance today: last known balance, plus contributions since,
   * plus (optionally) interest estimated at the account's rate. */
  function accountValue(acc, today) {
    var base = +acc.balance || 0;
    if (!acc.asOf) return { value: base, base: base, contributions: 0, interest: 0, months: 0 };
    var m = monthsBetween(acc.asOf, today), monthly = +acc.monthly || 0, contrib = monthly * m, interest = 0;
    if (acc.accrue && acc.rate > 0 && m > 0) {
      var rm = Math.pow(1 + acc.rate, 1 / 12) - 1;
      interest = base * (Math.pow(1 + rm, m) - 1);
      for (var k = 1; k <= m; k++) interest += monthly * (Math.pow(1 + rm, m - k) - 1);
    }
    return { value: base + contrib + interest, base: base, contributions: contrib, interest: interest, months: m };
  }

  function emptyScope(id, name) {
    return { id: id, name: name, classes: { epf: 0, debt: 0, equity: 0 }, buckets: {}, holdings: [], accounts: [],
             total: 0, cash: 0, flows: { all: [], equity: [], debt: [], epf: [] }, bucketFlows: {}, byYear: {}, missingPrices: [] };
  }

  function compute(data, prices, today) {
    today = today || todayStr();
    var tNow = parseDate(today);
    var inst = {}; (data.instruments || []).forEach(function (i) { inst[i.id] = i; });
    var people = data.people || [];
    var scopes = { family: emptyScope('family', 'Family') };
    people.forEach(function (p) { scopes[p.id] = emptyScope(p.id, p.name); });
    var pos = {};   // person|instrument -> position
    /* EPF accounts whose ledger starts part-way (xirr: false): their entries are kept, but left out of returns until the history is complete. */
    var noXirr = {}; (data.accounts || []).forEach(function (a) { if (a.ledgerInstrument && a.xirr === false) noXirr[a.person + '|' + a.ledgerInstrument] = true; });

    (data.transactions || []).forEach(function (tx) {
      var date = tx[0], person = tx[1], id = tx[2], type = tx[3], units = +tx[4] || 0, amount = +tx[6] || 0;
      var i = inst[id]; if (!i || !scopes[person]) return;
      var key = person + '|' + id;
      var p = pos[key] || (pos[key] = { person: person, id: id, units: 0, net: 0, flows: [], first: date, last: date, count: 0 });
      if (Math.abs(p.units) < UNIT_EPS && type !== 'sell') p.opened = date;
      p.units += type === 'sell' ? -units : units;
      p.net += amount; p.count++; if (date > p.last) p.last = date; if (date < p.first) p.first = date;
      var t = parseDate(date), fl = { t: t, a: amount }, year = date.slice(0, 4);
      p.flows.push(fl);
      [scopes[person], scopes.family].forEach(function (s) {
        s.byYear[year] = (s.byYear[year] || 0) - amount;
        if (noXirr[key]) return;
        s.flows.all.push(fl);
        (s.flows[i.class] || (s.flows[i.class] = [])).push(fl);
        if (i.bucket) (s.bucketFlows[i.bucket] || (s.bucketFlows[i.bucket] = [])).push(fl);
      });
    });

    var latestPrice = null;
    Object.keys(pos).forEach(function (key) {
      var p = pos[key], i = inst[p.id];
      if (i.class === 'epf' || Math.abs(p.units) < UNIT_EPS) { p.closed = i.class !== 'epf'; return; }
      var pr = priceOf(i, prices);
      p.priceInfo = pr; p.price = pr ? pr.price : null; p.value = pr ? pr.price * p.units : 0;
      if (pr && pr.date && (!latestPrice || pr.date > latestPrice)) latestPrice = pr.date;
      var h = { person: p.person, id: p.id, name: i.name, class: i.class, bucket: i.bucket || null, units: p.units,
                price: p.price, priceDate: pr ? pr.date : null, priceSource: pr ? pr.source : null, native: pr ? pr.native : null,
                value: p.value, invested: -p.net, gain: p.value + p.net, first: p.opened || p.first, since: p.first,
                xirr: pr ? xirr(p.flows.concat([{ t: tNow, a: p.value }])) : null };
      scopes[p.person].holdings.push(h);
      if (!pr) { scopes[p.person].missingPrices.push(i.name); if (scopes.family.missingPrices.indexOf(i.name) < 0) scopes.family.missingPrices.push(i.name); }
    });

    /* Closed positions: money in and out of funds no longer held. */
    var closed = [];
    Object.keys(pos).forEach(function (key) {
      var p = pos[key]; if (!p.closed) return;
      closed.push({ person: p.person, id: p.id, name: inst[p.id].name, class: inst[p.id].class, gain: p.net,
                    first: p.first, last: p.last, xirr: xirr(p.flows) });
    });

    /* Family holdings: the same fund held by both people becomes one line. */
    var fam = {};
    people.forEach(function (pp) {
      scopes[pp.id].holdings.forEach(function (h) {
        var f = fam[h.id];
        if (!f) { f = fam[h.id] = Object.assign({}, h, { person: 'family', flows: [] }); f.units = 0; f.value = 0; f.invested = 0; f.gain = 0; }
        f.units += h.units; f.value += h.value; f.invested += h.invested; f.gain += h.gain; if (h.first < f.first) f.first = h.first; if (h.since < f.since) f.since = h.since;
        f.flows = f.flows.concat(pos[pp.id + '|' + h.id].flows);
      });
    });
    Object.keys(fam).forEach(function (id) {
      var f = fam[id];
      f.xirr = f.price ? xirr(f.flows.concat([{ t: tNow, a: f.value }])) : null;
      delete f.flows; scopes.family.holdings.push(f);
    });

    /* Cash: the other assets (outside the funds and EPF/PPF). The family counts them all; a person, those marked as theirs. */
    (data.otherAssets || []).forEach(function (a) {
      var v = +a.value || 0; scopes.family.cash += v;
      if (a.person && scopes[a.person]) scopes[a.person].cash += v;
    });

    /* EPF and PPF accounts. */
    (data.accounts || []).forEach(function (a) {
      var v = accountValue(a, today), s = scopes[a.person]; if (!s) return;
      var hasLedger = !!(a.ledgerInstrument && a.xirr !== false && pos[a.person + '|' + a.ledgerInstrument]);
      var row = Object.assign({}, a, v, { inXirr: hasLedger });
      s.accounts.push(row); scopes.family.accounts.push(row);
    });

    Object.keys(scopes).forEach(function (sid) {
      var s = scopes[sid];
      s.holdings.forEach(function (h) {
        s.classes[h.class] = (s.classes[h.class] || 0) + h.value;
        if (h.bucket) s.buckets[h.bucket] = (s.buckets[h.bucket] || 0) + h.value;
      });
      var epfInXirr = 0;
      s.accounts.forEach(function (a) { s.classes.epf += a.value; if (a.inXirr) epfInXirr += a.value; });
      s.epf = s.accounts.filter(function (a) { return a.kind === 'EPF'; }).reduce(function (t, a) { return t + a.value; }, 0);
      s.ppf = s.accounts.filter(function (a) { return a.kind !== 'EPF'; }).reduce(function (t, a) { return t + a.value; }, 0);
      s.total = s.classes.epf + s.classes.debt + s.classes.equity;
      s.holdings.sort(function (a, b) { return b.value - a.value; });
      var term = function (v) { return [{ t: tNow, a: v }]; };
      /* Value that has matching cash flows in the ledger (PPF, and EPF without ledger rows, are left out). */
      s.trackedValue = s.classes.equity + s.classes.debt + epfInXirr;
      s.invested = -s.flows.all.reduce(function (t, f) { return t + f.a; }, 0);
      s.profit = s.trackedValue - s.invested;
      s.xirr = {
        all: xirr(s.flows.all.concat(term(s.trackedValue))),
        equity: xirr(s.flows.equity.concat(term(s.classes.equity))),
        debt: xirr(s.flows.debt.concat(term(s.classes.debt))),
        epf: epfInXirr > 0 ? xirr(s.flows.epf.concat(term(epfInXirr))) : null,
        debtAndEpf: xirr(s.flows.debt.concat(s.flows.epf, term(s.classes.debt + epfInXirr)))
      };
      s.bucketXirr = {};
      Object.keys(s.bucketFlows).forEach(function (b) {
        if (s.buckets[b] > 0) s.bucketXirr[b] = xirr(s.bucketFlows[b].concat(term(s.buckets[b])));
      });
      var er = (data.settings || {}).expectedReturns || {};
      s.expectedReturn = s.total > 0
        ? (s.epf * (er.epf || 0) + s.ppf * (er.ppf || 0) + s.classes.debt * (er.debt || 0) + s.classes.equity * (er.equity || 0)) / s.total
        : null;
      delete s.flows; delete s.bucketFlows;
    });

    /* Monthly investment, split the way the sheet does it: EPF is fixed, and each
     * person's own investment is divided between debt and equity by their targets. */
    var monthly = { family: { self: 0, epf: 0, debt: 0, equity: 0, total: 0, buckets: {} } };
    people.forEach(function (pp) {
      var t = ((data.targets || {})[pp.id]) || {}, c = t.classes || {}, self = +pp.monthlySelf || 0;
      var epf = (data.accounts || []).filter(function (a) { return a.person === pp.id; })
        .reduce(function (s, a) { return s + (a.monthlyCounted !== undefined ? +a.monthlyCounted : (+a.monthly || 0)); }, 0);
      var den = (c.debt || 0) + (c.equity || 0);
      var debt = den > 0 ? self * (c.debt || 0) / den : 0, equity = self - debt, b = {};
      Object.keys(t.equity || {}).forEach(function (k) { b[k] = equity * t.equity[k]; });
      monthly[pp.id] = { self: self, epf: epf, debt: debt, equity: equity, total: self + epf, buckets: b };
      var f = monthly.family; f.self += self; f.epf += epf; f.debt += debt; f.equity += equity; f.total += self + epf;
      Object.keys(b).forEach(function (k) { f.buckets[k] = (f.buckets[k] || 0) + b[k]; });
    });

    var other = (data.otherAssets || []).reduce(function (t, a) { return t + (+a.value || 0); }, 0);
    var otherDebt = (data.otherAssets || []).filter(function (a) { return a.planAs === 'debt'; })
      .reduce(function (t, a) { return t + (+a.value || 0); }, 0);
    var otherEquity = (data.otherAssets || []).filter(function (a) { return a.planAs === 'equity'; })
      .reduce(function (t, a) { return t + (+a.value || 0); }, 0);
    var F = scopes.family, fxr = ((prices || {}).fx || {}).USDINR;

    /* RSU vests still to come, at today's price. */
    var vests = (data.vests || []).filter(function (v) { return v.date >= today; }).map(function (v) {
      var i = inst[v.instrument], pr = i ? priceOf(i, prices) : null;
      return { date: v.date, shares: +v.shares, instrument: v.instrument, value: pr ? pr.price * v.shares : null };
    }).sort(function (a, b) { return a.date < b.date ? -1 : 1; });

    return {
      today: today, scopes: scopes, closed: closed, monthly: monthly, vests: vests,
      otherAssets: other, netWorth: F.total + other, liquidNetWorth: F.total + other - F.classes.epf,
      usdInr: fxr && fxr.rate > 0 ? +fxr.rate : null, latestPrice: latestPrice, pricesUpdated: (prices || {}).updated || null,
      /* What the retirement plan takes as "current investments". */
      planInputs: { equity: F.classes.equity + otherEquity, debt: F.classes.debt + otherDebt, taxFree: F.ppf, epf: F.epf }
    };
  }

  /* When does the portfolio cross a target that itself grows every year? Monthly steps.
   * o.years sets how far the path runs: it continues past the crossing up to that horizon,
   * and further if the crossing comes later. */
  function project(o) {
    var v = +o.start, target = +o.target, c = +o.monthly || 0;
    var mr = Math.pow(1 + o.returnRate, 1 / 12) - 1, mg = Math.pow(1 + (o.targetGrowth || 0), 1 / 12) - 1;
    var mstep = +o.stepUp || 0, smonth = o.stepMonth || 4, d = String(o.today).split('-').map(Number), y = d[0], m = d[1];   // contributions rise each April by default
    var vests = {};
    (o.vests || []).forEach(function (x) { if (x.value) { var k = x.date.slice(0, 7); vests[k] = (vests[k] || 0) + x.value; } });
    var horizon = Math.max(0, Math.round((+o.years || 0) * 12));
    var path = [{ year: y, month: m, value: v, target: target, monthly: c }], n = 0, cross = v >= target ? 0 : null;
    while ((cross === null || n < horizon) && n < 720) {
      m++; if (m > 12) { m = 1; y++; }
      if (mstep && m === smonth) c *= 1 + mstep;
      n++;
      v = v * (1 + mr) + c + (vests[y + '-' + String(m).padStart(2, '0')] || 0);
      target = target * (1 + mg);
      path.push({ year: y, month: m, value: v, target: target, monthly: c });
      if (cross === null && v >= target) cross = n;
    }
    var at = path[cross === null ? path.length - 1 : cross];
    path = path.slice(0, Math.max(horizon, cross === null ? horizon : cross) + 1);
    return { reached: cross !== null, months: cross === null ? n : cross, crossIndex: cross,
             year: at.year, month: at.month, value: at.value, target: at.target, path: path, end: path[path.length - 1] };
  }

  /* Month-end values for the past `months` months, then today, for the whole family.
   * Funds: units held at each month end (from the ledger) times a NAV estimated from the ledger's own prices,
   * between the nearest priced entries either side (growing at a steady rate), with today's price at the end.
   * EPF/PPF: today's balance rolled back month by month, taking off each month's contribution (the ledger's
   * EPF entries where the account's full history is there, its usual monthly amount otherwise) and the interest
   * at the account's rate. Other assets (cash) are held at today's value. */
  function history(data, prices, today, months) {
    today = today || todayStr();
    var inst = {}; (data.instruments || []).forEach(function (i) { inst[i.id] = i; });
    var tNow = parseDate(today), DAY = 86400000;
    /* Price points per fund: every priced ledger entry, and today's price. Stocks use month-end closes instead
     * (their ledger purchases are at vest cost), or failing those, only the ledger's sales. */
    var pts = {}, mon = (prices && prices.monthly) || {};
    function stockCloses(i) {
      var q = i.price, c = q && q.type === 'quote' ? mon[q.symbol] : null, fx = mon.USDINR || {}, cur = q && (q.currency || 'USD');
      if (!c) return null;
      return Object.keys(c).map(function (k) {
        var r = cur === 'INR' ? 1 : fx[k]; if (!(r > 0)) return null;
        var y = +k.slice(0, 4), m = +k.slice(5, 7);
        return Date.UTC(y, m, 0) < tNow ? { t: Date.UTC(y, m, 0), p: c[k] * (q.scale || 1) * r } : null;   // finished months only
      }).filter(Boolean);
    }
    var closes = {};
    Object.keys(inst).forEach(function (id) { var c = stockCloses(inst[id]); if (c && c.length) { pts[id] = c; closes[id] = true; } });
    (data.transactions || []).forEach(function (t) {
      var i = inst[t[2]]; if (!(+t[5] > 0) || !i || closes[t[2]]) return;
      if (i.price && i.price.type === 'quote' && t[3] !== 'sell') return;
      (pts[t[2]] || (pts[t[2]] = [])).push({ t: parseDate(t[0]), p: +t[5] });
    });
    Object.keys(inst).forEach(function (id) {
      var pr = inst[id].class !== 'epf' ? priceOf(inst[id], prices) : null;
      if (pr) (pts[id] || (pts[id] = [])).push({ t: tNow, p: pr.price });
    });
    Object.keys(pts).forEach(function (id) { pts[id].sort(function (a, b) { return a.t - b.t; }); });
    function navAt(id, t) {
      var a = pts[id]; if (!a || !a.length) return 0;
      if (t <= a[0].t) return a[0].p;
      if (t >= a[a.length - 1].t) return a[a.length - 1].p;
      var lo = 0, hi = a.length - 1;
      while (hi - lo > 1) { var mid = (lo + hi) >> 1; if (a[mid].t <= t) lo = mid; else hi = mid; }
      var x = a[lo], y = a[hi]; if (y.t === x.t) return y.p;
      return x.p * Math.pow(y.p / x.p, (t - x.t) / (y.t - x.t));
    }
    /* Month ends, oldest first */
    var d = today.split('-').map(Number), ends = [];
    for (var k = months; k >= 1; k--) {
      var y = d[0], m = d[1] - k; while (m < 1) { m += 12; y--; }
      var last = new Date(Date.UTC(y, m, 0)).getUTCDate();
      ends.push({ year: y, month: m, date: y + '-' + String(m).padStart(2, '0') + '-' + String(last).padStart(2, '0') });
    }
    /* Funds */
    var tx = (data.transactions || []).filter(function (t) { return inst[t[2]] && inst[t[2]].class !== 'epf'; }).sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });
    var units = {}, j = 0;
    ends.forEach(function (e) {
      while (j < tx.length && tx[j][0] <= e.date) { var t = tx[j++], u = +t[4] || 0; units[t[2]] = (units[t[2]] || 0) + (t[3] === 'sell' ? -u : u); }
      var te = parseDate(e.date), v = 0;
      Object.keys(units).forEach(function (id) { if (Math.abs(units[id]) > UNIT_EPS) v += units[id] * navAt(id, te); });
      e.funds = v;
    });
    /* EPF and PPF, rolled back from today */
    var contrib = {};   // person|instrument|yyyy-mm -> amount
    (data.transactions || []).forEach(function (t) { if (inst[t[2]] && inst[t[2]].class === 'epf') { var key = t[1] + '|' + t[2] + '|' + t[0].slice(0, 7); contrib[key] = (contrib[key] || 0) - (+t[6] || 0); } });
    ends.forEach(function (e) { e.epf = 0; });
    (data.accounts || []).forEach(function (a) {
      var v = accountValue(a, today).value, rm = a.rate > 0 ? Math.pow(1 + +a.rate, 1 / 12) - 1 : 0;
      var useLedger = a.ledgerInstrument && a.xirr !== false, y = d[0], m = d[1];
      for (var k = ends.length - 1; k >= 0; k--) {
        /* from the end of month k+1 (or today) back to the end of month k: take off that month's contribution, then its interest */
        var c = useLedger ? (contrib[a.person + '|' + a.ledgerInstrument + '|' + y + '-' + String(m).padStart(2, '0')] || 0) : (+a.monthly || 0);
        v = Math.max(0, (v - c) / (1 + rm));
        ends[k].epf += v;
        m--; if (m < 1) { m = 12; y--; }
      }
    });
    var cash = (data.otherAssets || []).reduce(function (t, a) { return t + (+a.value || 0); }, 0);
    ends.forEach(function (e) { e.cash = cash; e.value = e.funds + e.epf + e.cash; });
    return ends;
  }

  return { compute: compute, xirr: xirr, project: project, history: history, priceOf: priceOf, accountValue: accountValue,
           monthsBetween: monthsBetween, parseDate: parseDate, todayStr: todayStr };
});
