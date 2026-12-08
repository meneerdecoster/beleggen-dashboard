// ===== Vermogen dashboard =====
// Leest data.json uit de privé repo meneerdecoster/beleggen-data via de GitHub Contents API.
// Schrijft NOOIT terug naar GitHub of Yahoo Finance: elke actie hier genereert een bericht
// dat je zelf kopieert en doorstuurt naar Claude, die de echte verwerking doet.

const CONFIG = {
  owner: "meneerdecoster",
  dataRepo: "beleggen-data",
  dataPath: "data.json",
  branch: "main",
  claudeUrl: "https://claude.ai/", // pas aan naar je eigen projectchat-link indien gewenst
  // Yahoo Finance's eigen quote-API staat geen rechtstreekse browseraanvragen toe (CORS),
  // dus deze gratis publieke CORS-proxy haalt de koers op. Enkel tickersymbolen gaan erdoor,
  // nooit je bedragen, aantallen of accountgegevens. Als deze proxy ooit offline is, valt de
  // pagina gewoon terug op de laatst gekende koers/waarde uit data.json.
  priceProxy: "https://api.allorigins.win/raw?url=",
  priceRefreshMs: 5 * 60 * 1000 // elke 5 min automatisch verversen
};

const ACCOUNT_LABELS = {
  "saxo": "Saxo",
  "traderepublic": "Trade Republic",
  "belfius": "Belfius",
  "medirect-zicht": "MeDirect Zicht",
  "medirect-spaar": "MeDirect Spaar",
  "medirect-limietorders": "MeDirect (limietorders)",
  "medirect": "MeDirect",
  "crelan": "Crelan"
};
const ASSET_LABELS = { cash: "Cash", bitcoin: "Bitcoin", etf: "ETF's", zilver: "Zilver" };
const ASSET_COLOR_VAR = { cash: "--c-cash", bitcoin: "--c-bitcoin", etf: "--c-etf", zilver: "--c-zilver" };

const fmtEUR = new Intl.NumberFormat('nl-BE', { style: 'currency', currency: 'EUR' });
const fmtPct = (v) => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(1).replace('.', ',') + '%';
const fmtSigned = (v) => (v >= 0 ? '+' : '−') + fmtEUR.format(Math.abs(v));
const fmtPctPlain = (v) => v.toFixed(1).replace('.', ',') + '%';
const fmtNum = (v, min = 2, max = 4) => v.toLocaleString('nl-BE', { minimumFractionDigits: min, maximumFractionDigits: max });
const fmtDate = (iso) => new Date(iso + "T00:00:00").toLocaleDateString('nl-BE', { day: '2-digit', month: 'short', year: 'numeric' });

let STATE = {
  data: null,
  pot: 'alles',
  route: 'overzicht',
  pending: loadPending(),
  privacy: false,
  livePrices: {}, // ticker -> { price, time, ok }
  pricesStatus: 'idle' // idle | loading | ok | error
};

// ---------- Live koersen ----------
async function fetchLivePrice(ticker) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}`;
  const res = await fetch(CONFIG.priceProxy + encodeURIComponent(url));
  if (!res.ok) throw new Error('proxy http ' + res.status);
  const json = await res.json();
  const result = json?.chart?.result?.[0];
  const price = result?.meta?.regularMarketPrice;
  if (typeof price !== 'number') throw new Error('geen koers in antwoord');
  return { price, time: result.meta.regularMarketTime ? result.meta.regularMarketTime * 1000 : Date.now() };
}

async function refreshLivePrices() {
  if (!STATE.data) return;
  const tickers = [...new Set((STATE.data.positions || []).map(p => p.ticker))];
  if (tickers.length === 0) return;
  STATE.pricesStatus = 'loading';
  const results = await Promise.allSettled(tickers.map(t => fetchLivePrice(t)));
  let anyOk = false;
  results.forEach((r, i) => {
    const ticker = tickers[i];
    if (r.status === 'fulfilled') {
      STATE.livePrices[ticker] = { ...r.value, ok: true };
      anyOk = true;
    } else {
      // behoud een eventueel eerder gelukte live koers; anders blijft hij gewoon afwezig
      if (!STATE.livePrices[ticker]) STATE.livePrices[ticker] = { ok: false };
    }
  });
  STATE.pricesStatus = anyOk ? 'ok' : 'error';
  render();
}

// ---------- Face ID (WebAuthn platform-authenticator) ----------
// Puur client-side toestelslot: er is geen server om de handtekening te verifiëren,
// maar dat hoeft ook niet. navigator.credentials.get() slaagt enkel als het juiste
// private sleutel-materiaal in de Secure Enclave van dít toestel wordt ontgrendeld met
// Face ID/Touch ID — dat kan een aanvaller zonder jouw gezicht/vinger niet vervalsen,
// ook al kent hij de rest van de code. Zonder geregistreerde Face ID blijft de pagina
// gewoon werken zoals vroeger (token-ontgrendeling, geen extra stap).
function b64urlToBuf(b64url) {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(b64url.length / 4) * 4, '=');
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}
function bufToB64url(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function webAuthnSupported() {
  return !!(window.PublicKeyCredential && navigator.credentials);
}
function getFaceIdCredId() {
  return localStorage.getItem('vermogen_faceid_cred');
}
function hasFaceId() {
  return webAuthnSupported() && !!getFaceIdCredId();
}
async function registerFaceId() {
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const userId = crypto.getRandomValues(new Uint8Array(16));
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge,
      rp: { name: 'Vermogen' },
      user: { id: userId, name: 'vermogen', displayName: 'Vermogen' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
      timeout: 60000
    }
  });
  if (!cred) throw new Error('geen credential');
  localStorage.setItem('vermogen_faceid_cred', bufToB64url(cred.rawId));
  return true;
}
async function verifyFaceId() {
  const credId = getFaceIdCredId();
  if (!credId) return false;
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  await navigator.credentials.get({
    publicKey: {
      challenge,
      allowCredentials: [{ id: b64urlToBuf(credId), type: 'public-key' }],
      userVerification: 'required',
      timeout: 60000
    }
  });
  return true; // gooit een exception als het faalt/geannuleerd wordt
}
function disableFaceId() {
  localStorage.removeItem('vermogen_faceid_cred');
}

async function maybeOfferFaceIdSetup() {
  if (!webAuthnSupported() || hasFaceId()) return;
  if (!confirm('Wil je deze pagina voortaan enkel met Face ID/Touch ID op dit toestel ontgrendelen? (Handig als je ze toevoegt aan je beginscherm.)')) return;
  try {
    await registerFaceId();
    toast('✓ Face ID ingesteld voor dit toestel');
  } catch (e) {
    alert('Instellen van Face ID is niet gelukt (geannuleerd of niet ondersteund).');
  }
}

document.getElementById('btnFaceId').addEventListener('click', async () => {
  closeMenu();
  if (hasFaceId()) {
    if (confirm('Face ID staat aan voor dit toestel. Uitzetten?')) { disableFaceId(); toast('Face ID uitgezet voor dit toestel'); updateChrome(); }
    return;
  }
  if (!webAuthnSupported()) { alert('Dit toestel/deze browser ondersteunt geen Face ID/Touch ID via het web.'); return; }
  try {
    await registerFaceId();
    toast('✓ Face ID ingesteld voor dit toestel');
  } catch (e) {
    alert('Instellen van Face ID is niet gelukt (geannuleerd of niet ondersteund).');
  }
});

async function runFaceIdGate() {
  if (!hasFaceId()) { document.getElementById('unlock').hidden = false; tryAutoUnlock(); return; }
  const gate = document.getElementById('faceidGate');
  const errEl = document.getElementById('faceidError');
  gate.hidden = false;
  async function attempt(auto) {
    errEl.textContent = '';
    if (!auto) document.getElementById('faceidUnlockBtn').textContent = 'Bezig…';
    try {
      await verifyFaceId();
      gate.hidden = true;
      document.getElementById('unlock').hidden = false;
      tryAutoUnlock();
    } catch (e) {
      errEl.textContent = 'Face ID mislukt of geannuleerd. Probeer opnieuw.';
    } finally {
      document.getElementById('faceidUnlockBtn').textContent = 'Ontgrendel met Face ID';
    }
  }
  document.getElementById('faceidUnlockBtn').addEventListener('click', () => attempt(false));
  attempt(true); // meteen proberen bij opstart (telt als gebruikersactie binnen "Toevoegen aan beginscherm"-launch)
}

// ---------- Token / unlock ----------
function getToken() {
  return localStorage.getItem('vermogen_token') || sessionStorage.getItem('vermogen_token');
}
function setToken(token, remember) {
  if (remember) { localStorage.setItem('vermogen_token', token); sessionStorage.removeItem('vermogen_token'); }
  else { sessionStorage.setItem('vermogen_token', token); localStorage.removeItem('vermogen_token'); }
}
function forgetToken() {
  localStorage.removeItem('vermogen_token');
  sessionStorage.removeItem('vermogen_token');
}

document.getElementById('pwToggle').addEventListener('click', () => {
  const inp = document.getElementById('tokenInput');
  inp.type = inp.type === 'password' ? 'text' : 'password';
});

document.getElementById('unlockBtn').addEventListener('click', async () => {
  const token = document.getElementById('tokenInput').value.trim();
  const remember = document.getElementById('rememberToken').checked;
  const errEl = document.getElementById('unlockError');
  errEl.textContent = '';
  if (!token) { errEl.textContent = 'Vul een token in.'; return; }
  document.getElementById('unlockBtn').textContent = 'Data ophalen…';
  try {
    const data = await fetchData(token);
    setToken(token, remember);
    STATE.data = data;
    showApp();
    maybeOfferFaceIdSetup();
  } catch (e) {
    if (e.status === 401) errEl.textContent = 'Dit token werkt niet (meer). Misschien verlopen?';
    else if (e.status === 404) errEl.textContent = `Het token heeft geen toegang tot de repo "${CONFIG.dataRepo}".`;
    else errEl.textContent = 'GitHub is niet bereikbaar. Probeer opnieuw.';
  } finally {
    document.getElementById('unlockBtn').textContent = 'Verbinden';
  }
});

async function fetchData(token) {
  const url = `https://api.github.com/repos/${CONFIG.owner}/${CONFIG.dataRepo}/contents/${CONFIG.dataPath}?ref=${CONFIG.branch}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' }
  });
  if (!res.ok) { const err = new Error('fetch failed'); err.status = res.status; throw err; }
  const json = await res.json();
  const decoded = decodeURIComponent(escape(atob(json.content.replace(/\n/g, ''))));
  const data = JSON.parse(decoded);
  data._sha = json.sha;
  return data;
}

async function tryAutoUnlock() {
  const token = getToken();
  if (!token) return;
  try {
    const data = await fetchData(token);
    STATE.data = data;
    showApp();
  } catch (e) {
    // token niet meer geldig -> toon ontgrendelscherm opnieuw
  }
}

function showApp() {
  document.getElementById('unlock').hidden = true;
  document.getElementById('app').hidden = false;
  render();
  refreshLivePrices();
  setInterval(refreshLivePrices, CONFIG.priceRefreshMs);
}

// ---------- Pending (localStorage) ----------
function loadPending() {
  try { return JSON.parse(localStorage.getItem('vermogen_pending') || '[]'); }
  catch { return []; }
}
function savePending() { localStorage.setItem('vermogen_pending', JSON.stringify(STATE.pending)); }
function addPending(req) { STATE.pending.push(req); savePending(); }
function removePending(id) { STATE.pending = STATE.pending.filter(p => p.id !== id); savePending(); }
function reconcilePending() {
  if (!STATE.data) return;
  const txIds = new Set((STATE.data.transactions || []).map(t => t.id));
  const still = [];
  for (const p of STATE.pending) {
    if (txIds.has(p.id) && p.type !== 'delete') { toast(`✓ ${p.id} is verwerkt`); }
    else if (p.type === 'delete' && !txIds.has(p.targetId)) { toast(`✓ Verwijdering van ${p.targetId} is verwerkt`); }
    else still.push(p);
  }
  STATE.pending = still;
  savePending();
}

// ---------- Berekeningen ----------
function genId() {
  const d = new Date();
  const ymd = d.toISOString().slice(0, 10).replace(/-/g, '');
  const rand = Math.random().toString(16).slice(2, 6).toUpperCase();
  return `TX-${ymd}-${rand}`;
}

function potMatches(pot) {
  if (STATE.pot === 'alles') return true;
  if (pot === 'gedeeld') return true;
  return pot === STATE.pot;
}

function getAccountsFlat() {
  // geeft lijst van {key, pot, label, amount}
  const out = [];
  for (const pot of ['mijn', 'gezin']) {
    const accts = (STATE.data.accounts && STATE.data.accounts[pot]) || {};
    for (const [key, amount] of Object.entries(accts)) {
      out.push({ key, pot, label: ACCOUNT_LABELS[key] || key, amount });
    }
  }
  return out;
}

function livePriceFor(position) {
  const live = STATE.livePrices[position.ticker];
  return live && live.ok ? live.price : null;
}
function currentValueFor(position) {
  const live = livePriceFor(position);
  return live != null ? position.shares * live : position.marketValue;
}

function computeTotals() {
  const accounts = getAccountsFlat().filter(a => potMatches(a.pot));
  const cashTotal = accounts.reduce((s, a) => s + a.amount, 0);
  const positions = (STATE.data.positions || []).filter(p => potMatches(p.pot))
    .map(p => ({ ...p, liveValue: currentValueFor(p), isLive: livePriceFor(p) != null }));
  const posTotal = positions.reduce((s, p) => s + p.liveValue, 0);
  const costTotal = positions.reduce((s, p) => s + p.totalCost, 0);
  const total = cashTotal + posTotal;
  const gain = posTotal - costTotal;
  const gainPct = costTotal > 0 ? (gain / costTotal) * 100 : 0;

  const byClass = { cash: cashTotal };
  for (const p of positions) byClass[p.assetClass] = (byClass[p.assetClass] || 0) + p.liveValue;

  return { accounts, positions, cashTotal, posTotal, total, gain, gainPct, byClass };
}

// ---------- Render ----------
function render() {
  if (!STATE.data) return;
  reconcilePending();
  renderPendingBanner();
  document.querySelectorAll('.tabs a').forEach(a => a.classList.toggle('active', a.dataset.route === STATE.route));
  document.getElementById('route-overzicht').hidden = STATE.route !== 'overzicht';
  document.getElementById('route-historiek').hidden = STATE.route !== 'historiek';
  if (STATE.route === 'overzicht') renderOverzicht();
  else renderHistoriek();
}

function renderPendingBanner() {
  const el = document.getElementById('pendingBanner');
  if (STATE.pending.length === 0) { el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = `<span>◷</span><span>${STATE.pending.length} wijziging${STATE.pending.length > 1 ? 'en' : ''} wacht${STATE.pending.length > 1 ? 'en' : 't'} op verwerking door Claude · <a href="#/historiek">Bekijk</a></span>`;
}

function renderOverzicht() {
  const t = computeTotals();

  document.getElementById('heroLabel').textContent = 'Totaal vermogen' + (POT_SUFFIX[STATE.pot] || '');
  document.getElementById('heroAmount').innerHTML = formatMoneyBig(t.total);
  const pillClass = t.gain >= 0 ? 'gain' : 'loss';
  const blurCls = STATE.privacy ? 'num-blur' : '';
  document.getElementById('heroGain').innerHTML =
    `<span class="pill ${pillClass}"><span class="${blurCls}">${fmtSigned(t.gain)}</span>&nbsp;(${fmtPct(t.gainPct)})</span>
     <span class="hero-gain-label">ongerealiseerd op beleggingen</span>`;
  const anyLive = t.positions.some(p => p.isLive);
  let status, statusCls;
  if (STATE.pricesStatus === 'loading' && !anyLive) { status = 'Koersen laden…'; statusCls = 'is-loading'; }
  else if (anyLive) {
    const latest = Math.max(...t.positions.filter(p => p.isLive).map(p => STATE.livePrices[p.ticker].time));
    status = `Live koersen · ${new Date(latest).toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit' })}`; statusCls = 'is-live';
  } else {
    const bd = STATE.data.meta?.baselineDate;
    status = `Laatst gekende waarde${bd ? ' · ' + fmtDate(bd) : ''}`; statusCls = 'is-stale';
  }
  document.getElementById('heroStatus').innerHTML = `<span class="status-dot ${statusCls}"></span>${status}`;

  // allocatie
  const classes = Object.entries(t.byClass).filter(([, v]) => v > 0.004);
  const barEl = document.getElementById('allocBar');
  const legendEl = document.getElementById('allocLegend');
  barEl.innerHTML = ''; legendEl.innerHTML = '';
  const order = ['cash', 'bitcoin', 'etf', 'zilver'];
  classes.sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
  for (const [cls, val] of classes) {
    const pct = t.total > 0 ? (val / t.total) * 100 : 0;
    const colorVar = `var(${ASSET_COLOR_VAR[cls] || '--text-3'})`;
    const span = document.createElement('span');
    span.style.width = Math.max(pct, 1) + '%';
    span.style.background = colorVar;
    barEl.appendChild(span);
    const row = document.createElement('div');
    row.className = 'alloc-row';
    row.innerHTML = `<span class="alloc-dot" style="background:${colorVar}"></span>
      <span>${ASSET_LABELS[cls] || cls}</span>
      <span class="alloc-amt num ${STATE.privacy ? 'num-blur' : ''}">${fmtEUR.format(val)}</span>
      <span class="alloc-pct num">${fmtPctPlain(pct)}</span>`;
    legendEl.appendChild(row);
  }

  // posities
  const posEl = document.getElementById('positionsList');
  posEl.innerHTML = '';
  for (const p of t.positions) {
    const gain = p.liveValue - p.totalCost;
    const gainPct = p.totalCost > 0 ? (gain / p.totalCost) * 100 : 0;
    const colorVar = `var(${ASSET_COLOR_VAR[p.assetClass] || '--text-3'})`;
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = `<span class="row-dot" style="background:${colorVar}"></span>
      <div class="row-main">
        <div class="row-name">${p.name}</div>
        <div class="row-sub">${p.ticker} · ${fmtNum(p.shares, 0, 8)} st. · GAK ${fmtNum(p.avgCost)}${p.isLive ? ' · <span class="live-tag">live</span>' : ''}</div>
      </div>
      <div class="row-value">
        <div class="row-amount num ${STATE.privacy ? 'num-blur' : ''}">${fmtEUR.format(p.liveValue)}</div>
        <div class="row-gain ${gain >= 0 ? 'gain' : 'loss'}">${fmtPct(gainPct)}</div>
      </div>`;
    posEl.appendChild(row);
  }
  if (t.positions.length === 0) posEl.innerHTML = '<div class="row-sub">Geen beleggingen in deze weergave.</div>';

  // cash tabel
  renderCashTable(t);

  // recent
  const recentEl = document.getElementById('recentList');
  const recent = [...(STATE.data.transactions || [])].filter(txPotMatches).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 5);
  recentEl.innerHTML = recent.length ? '' : '<div class="row-sub">Nog geen transacties.</div>';
  for (const tx of recent) recentEl.appendChild(renderTxRow(tx, true));
}

function formatMoneyBig(total) {
  const parts = fmtEUR.formatToParts(total);
  let whole = '', cents = '';
  let seenDecimal = false;
  for (const part of parts) {
    if (part.type === 'decimal') { seenDecimal = true; continue; }
    if (seenDecimal && part.type === 'fraction') cents = part.value;
    else if (!seenDecimal) whole += part.value;
  }
  const blurClass = STATE.privacy ? 'num-blur' : '';
  return `<span class="${blurClass}">${whole}<span class="cents">,${cents}</span></span>`;
}

function renderCashTable(t) {
  const el = document.getElementById('cashTable');
  const showMijn = STATE.pot !== 'gezin';
  const showGezin = STATE.pot !== 'mijn';
  const accounts = ['saxo', 'traderepublic', 'belfius', 'medirect-group', 'crelan'];
  const mijnA = STATE.data.accounts.mijn || {};
  const gezinA = STATE.data.accounts.gezin || {};

  let head = '<thead><tr><th>Rekening</th>';
  if (showMijn) head += '<th>Mijn</th>';
  if (showGezin) head += '<th>Gezin</th>';
  head += '<th>Totaal</th></tr></thead>';

  function rowHtml(label, mijnVal, gezinVal, sub) {
    const total = (mijnVal || 0) + (gezinVal || 0);
    let r = `<tr${sub ? ' class="sub"' : ''}><td>${label}</td>`;
    if (showMijn) r += `<td class="num ${STATE.privacy ? 'num-blur' : ''}">${mijnVal != null ? fmtEUR.format(mijnVal) : '—'}</td>`;
    if (showGezin) r += `<td class="num ${STATE.privacy ? 'num-blur' : ''}">${gezinVal != null ? fmtEUR.format(gezinVal) : '—'}</td>`;
    r += `<td class="num ${STATE.privacy ? 'num-blur' : ''}">${fmtEUR.format(total)}</td></tr>`;
    return r;
  }

  let body = '<tbody>';
  body += rowHtml('Saxo', mijnA['saxo'], gezinA['saxo']);
  body += rowHtml('Trade Republic', mijnA['traderepublic'], gezinA['traderepublic']);
  body += rowHtml('Belfius', mijnA['belfius'], gezinA['belfius']);
  const medirectMijn = (mijnA['medirect-zicht'] || 0) + (mijnA['medirect-spaar'] || 0) + (mijnA['medirect-limietorders'] || 0);
  const medirectGezin = gezinA['medirect'] || 0;
  body += rowHtml('MeDirect', mijnA['medirect-zicht'] != null ? medirectMijn : null, gezinA['medirect'] != null ? medirectGezin : null);
  if (mijnA['medirect-zicht'] != null) body += rowHtml('Zicht', mijnA['medirect-zicht'], null, true);
  if (mijnA['medirect-spaar'] != null) body += rowHtml('Spaar', mijnA['medirect-spaar'], null, true);
  if (mijnA['medirect-limietorders'] != null) body += rowHtml('Gereserveerd voor limietorders', mijnA['medirect-limietorders'], null, true);
  if (gezinA['crelan'] != null) body += rowHtml('Crelan', null, gezinA['crelan']);
  body += '</tbody>';

  let foot = '<tfoot><tr><td>Totaal cash</td>';
  if (showMijn) foot += `<td class="num ${STATE.privacy ? 'num-blur' : ''}">${fmtEUR.format(Object.values(mijnA).reduce((s, v) => s + v, 0))}</td>`;
  if (showGezin) foot += `<td class="num ${STATE.privacy ? 'num-blur' : ''}">${fmtEUR.format(Object.values(gezinA).reduce((s, v) => s + v, 0))}</td>`;
  foot += `<td class="num ${STATE.privacy ? 'num-blur' : ''}">${fmtEUR.format(t.cashTotal)}</td></tr></tfoot>`;

  el.innerHTML = head + body + foot;
}

function txIcon(type) {
  if (type === 'transfer') return '⇄';
  if (type === 'cash') return '€';
  if (type === 'buy') return '↓';
  if (type === 'sell') return '↑';
  if (type === 'delete') return ICONS.trash;
  return '+';
}
function txDescription(tx) {
  if (tx.type === 'transfer') return `Verplaatsing: ${ACCOUNT_LABELS[tx.from?.account] || tx.from?.account} → ${ACCOUNT_LABELS[tx.to?.account] || tx.to?.account}`;
  if (tx.type === 'buy') return `Koop ${tx.quantity}× ${tx.position}`;
  if (tx.type === 'sell') return `Verkoop ${tx.quantity}× ${tx.position}`;
  if (tx.type === 'cash') return `${CASH_KINDS[tx.kind]?.label || 'Cash'} · ${ACCOUNT_LABELS[tx.account] || tx.account}`;
  return tx.note || tx.type;
}
function txAmountDisplay(tx) {
  if (tx.type === 'transfer') return null; // netto 0, geen winst/verlies-kleur
  if (tx.type === 'cash') return tx.amount;
  if (tx.type === 'buy') return -(tx.quantity * tx.price + (tx.fees || 0));
  if (tx.type === 'sell') return (tx.quantity * tx.price - (tx.fees || 0));
  return null;
}

function renderTxRow(tx, compact) {
  const row = document.createElement('div');
  row.className = 'row';
  const amt = txAmountDisplay(tx);
  row.innerHTML = `<span class="hist-icon">${txIcon(tx.type)}</span>
    <div class="row-main">
      <div class="row-name">${txDescription(tx)}</div>
      <div class="row-sub">${fmtDate(tx.date)}${tx.id ? ' · ' + tx.id : ''}</div>
    </div>
    ${amt != null ? `<div class="row-amount num ${STATE.privacy ? 'num-blur' : ''}">${fmtSigned(amt)}</div>` : ''}`;
  return row;
}


// ---------- Momentopnamen per pot ----------
// Bitcoin en zilver horen bij 'Mijn'.
function snapValue(s, pot = STATE.pot) {
  const mijn = (s.mijnEtf || 0) + (s.zilver || 0) + (s.bitcoin || 0) + (s.mijnCash || 0);
  const gezin = (s.gezinEtf || 0) + (s.gezinCash || 0);
  if (pot === 'mijn') return mijn;
  if (pot === 'gezin') return gezin;
  return typeof s.totaal === 'number' ? s.totaal : mijn + gezin;
}
function txPotMatches(tx) {
  if (STATE.pot === 'alles') return true;
  if (tx.type === 'transfer') return tx.from?.pot === STATE.pot || tx.to?.pot === STATE.pot;
  if (tx.type === 'delete') return true;
  return !tx.pot || tx.pot === STATE.pot;
}
const POT_SUFFIX = { alles: '', mijn: ' · Mijn', gezin: ' · Gezin' };

// ---------- Historiek-grafiek (vermogen per momentopname, volgens Alles/Mijn/Gezin) ----------
function niceTicks(lo, hi, n) {
  if (lo === hi) { lo -= 1; hi += 1; }
  const raw = (hi - lo) / (n - 1);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(st => st >= raw);
  const start = Math.floor(lo / step) * step, end = Math.ceil(hi / step) * step;
  const out = [];
  for (let v = start; v <= end + step / 2; v += step) out.push(v);
  return out;
}
const fmtCompactEUR = (v) => '€ ' + new Intl.NumberFormat('nl-BE', { notation: 'compact', maximumFractionDigits: 1 }).format(v);
const fmtShortDate = (iso) => {
  const d = new Date(iso + 'T00:00:00');
  return d.toLocaleDateString('nl-BE', { day: 'numeric', month: 'short' }) + " '" + String(d.getFullYear()).slice(2);
};

function renderSnapshotChart() {
  const wrap = document.getElementById('snapshotChart');
  const head = document.getElementById('snapshotChartHead');
  const snaps = [...(STATE.data.snapshots || [])].sort((a, b) => a.date.localeCompare(b.date))
    .map(x => ({ ...x, v: snapValue(x) }));
  const blur = STATE.privacy ? 'num-blur' : '';
  document.getElementById('chartTitle').textContent = 'Evolutie' + (POT_SUFFIX[STATE.pot] || '');
  if (snaps.length < 2) {
    head.innerHTML = '';
    wrap.innerHTML = '<div class="chart-empty">Vanaf twee momentopnamen verschijnt hier de evolutie.</div>';
    return;
  }
  const first = snaps[0], last = snaps[snaps.length - 1];
  const diff = last.v - first.v;
  const diffPct = first.v ? (diff / first.v) * 100 : 0;
  head.innerHTML = `<div class="chart-head-amount num ${blur}">${fmtEUR.format(last.v)}</div>
    <div class="chart-head-meta"><span class="pill ${diff >= 0 ? 'gain' : 'loss'}"><span class="${blur}">${fmtSigned(diff)}</span>&nbsp;(${fmtPct(diffPct)})</span>
    <span>sinds ${fmtDate(first.date)}</span></div>`;

  const W = Math.max(wrap.clientWidth, 260), H = 200;
  const pad = { t: 10, r: 8, b: 26, l: 56 };
  const ts = snaps.map(x => new Date(x.date + 'T00:00:00').getTime());
  const t0 = ts[0], t1 = ts[ts.length - 1];
  const vals = snaps.map(x => x.v);
  const ticks = niceTicks(Math.min(...vals), Math.max(...vals), 4);
  const lo = ticks[0], hi = ticks[ticks.length - 1];
  const X = (t) => pad.l + (t1 === t0 ? 0.5 : (t - t0) / (t1 - t0)) * (W - pad.l - pad.r);
  const Y = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b);
  const pts = snaps.map((x, i) => ({ x: X(ts[i]), y: Y(x.v), s: x, i }));

  let svg = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Evolutie vermogen van ${fmtDate(first.date)} tot ${fmtDate(last.date)}">
    <defs><linearGradient id="chartAreaGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" class="chart-grad-top"/><stop offset="1" class="chart-grad-bottom"/></linearGradient></defs>`;
  for (const v of ticks) {
    const y = Y(v);
    svg += `<line class="chart-grid-line" x1="${pad.l}" x2="${W - pad.r}" y1="${y}" y2="${y}"/>`;
    svg += `<text class="chart-axis-label ${blur}" x="${pad.l - 8}" y="${y + 4}" text-anchor="end">${fmtCompactEUR(v)}</text>`;
  }
  // x-labels: eerste, laatste en tussenliggende als er plaats is
  const labelIdx = [0];
  for (let i = 1; i < pts.length - 1; i++) {
    if (pts[i].x - pts[labelIdx[labelIdx.length - 1]].x > 80 && pts[pts.length - 1].x - pts[i].x > 80) labelIdx.push(i);
  }
  labelIdx.push(pts.length - 1);
  for (const i of labelIdx) {
    const anchor = i === 0 ? 'start' : i === pts.length - 1 ? 'end' : 'middle';
    svg += `<text class="chart-axis-label" x="${pts[i].x}" y="${H - 6}" text-anchor="${anchor}">${fmtShortDate(pts[i].s.date)}</text>`;
  }
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const base = H - pad.b;
  svg += `<path class="chart-area" d="${line} L${pts[pts.length - 1].x.toFixed(1)},${base} L${pts[0].x.toFixed(1)},${base} Z"/>`;
  svg += `<path class="chart-line" d="${line}"/>`;
  svg += `<line class="chart-crosshair" id="chartCross" x1="0" x2="0" y1="${pad.t}" y2="${base}"/>`;
  if (pts.length <= 36) for (const p of pts) svg += `<circle class="chart-dot" data-i="${p.i}" cx="${p.x}" cy="${p.y}" r="4"/>`;
  svg += `<circle class="chart-dot is-active" id="chartActive" cx="0" cy="0" r="5" style="opacity:0"/>`;
  svg += `<rect class="chart-hit" x="${pad.l}" y="0" width="${W - pad.l - pad.r}" height="${H}" fill="transparent"/>`;
  svg += `</svg><div class="chart-tooltip" id="chartTip"></div>`;
  wrap.innerHTML = svg;

  const svgEl = wrap.querySelector('svg');
  const cross = wrap.querySelector('#chartCross');
  const act = wrap.querySelector('#chartActive');
  const tip = wrap.querySelector('#chartTip');
  function show(clientX) {
    const r = svgEl.getBoundingClientRect();
    const mx = (clientX - r.left) * (W / r.width);
    let best = pts[0];
    for (const p of pts) if (Math.abs(p.x - mx) < Math.abs(best.x - mx)) best = p;
    cross.setAttribute('x1', best.x); cross.setAttribute('x2', best.x); cross.style.opacity = 1;
    act.setAttribute('cx', best.x); act.setAttribute('cy', best.y); act.style.opacity = 1;
    const prev = best.i > 0 ? snaps[best.i - 1] : null;
    const ch = prev ? best.s.v - prev.v : null;
    tip.innerHTML = `<div class="ttl-date">${fmtDate(best.s.date)}</div>
      <div class="ttl-val num ${blur}">${fmtEUR.format(best.s.v)}</div>
      ${prev ? `<div class="ttl-chg ${ch >= 0 ? 'gain' : 'loss'}"><span class="${blur}">${fmtSigned(ch)}</span> t.o.v. vorige</div>` : ''}`;
    const tw = tip.offsetWidth || 140;
    const left = Math.min(Math.max(best.x * (r.width / W), tw / 2), r.width - tw / 2);
    tip.style.left = left + 'px';
    tip.style.top = (best.y * (r.height / H)) + 'px';
    tip.style.opacity = 1;
  }
  function hide() { cross.style.opacity = 0; act.style.opacity = 0; tip.style.opacity = 0; }
  svgEl.addEventListener('pointermove', (e) => show(e.clientX));
  svgEl.addEventListener('pointerdown', (e) => show(e.clientX));
  svgEl.addEventListener('pointerleave', hide);
}

// ---------- Historiek ----------
let histFilterType = 'alles';
function renderSnapshotTable() {
  const el = document.getElementById('snapshotTable');
  const snaps = [...(STATE.data.snapshots || [])].sort((a, b) => a.date.localeCompare(b.date));
  if (snaps.length === 0) { el.innerHTML = '<tbody><tr><td class="row-sub">Nog geen momentopnamen.</td></tr></tbody>'; return; }
  const COLS = {
    alles: [['Mijn ETF\'s', 'mijnEtf'], ['Gezin ETF\'s', 'gezinEtf'], ['Zilver', 'zilver'], ['Bitcoin', 'bitcoin'], ['Mijn cash', 'mijnCash'], ['Gezin cash', 'gezinCash']],
    mijn: [['ETF\'s', 'mijnEtf'], ['Zilver', 'zilver'], ['Bitcoin', 'bitcoin'], ['Cash', 'mijnCash']],
    gezin: [['ETF\'s', 'gezinEtf'], ['Cash', 'gezinCash']],
  }[STATE.pot] || [];
  const base = snapValue(snaps[0]);
  const blur = STATE.privacy ? 'num-blur' : '';
  let html = `<thead><tr><th>Datum</th>${COLS.map(c => `<th>${c[0]}</th>`).join('')}<th>Totaal</th><th>Groei</th></tr></thead><tbody>`;
  for (const s of [...snaps].reverse()) {
    const v = snapValue(s);
    const g = base ? (v / base - 1) * 100 : 0;
    html += `<tr><td>${fmtShortDate(s.date)}</td>
      ${COLS.map(c => `<td class="num ${blur}">${fmtEUR.format(s[c[1]] || 0)}</td>`).join('')}
      <td class="num ${blur}" style="font-weight:600">${fmtEUR.format(v)}</td>
      <td><span class="pill ${g >= 0 ? 'gain' : 'loss'}">${fmtPct(g)}</span></td></tr>`;
  }
  el.innerHTML = html + '</tbody>';
}

function renderHistoriek() {
  renderSnapshotChart();
  renderSnapshotTable();
  const filtersEl = document.getElementById('histFilters');
  const types = [['alles', 'Alles'], ['transfer', 'Verplaatsing'], ['buy', 'Koop'], ['sell', 'Verkoop'], ['cash', 'Rente / cash']];
  filtersEl.innerHTML = types.map(([key, label]) =>
    `<button class="filter-chip ${histFilterType === key ? 'active' : ''}" data-type="${key}">${label}</button>`
  ).join('');
  filtersEl.querySelectorAll('.filter-chip').forEach(btn => btn.addEventListener('click', () => {
    histFilterType = btn.dataset.type; renderHistoriek();
  }));

  const listEl = document.getElementById('histList');
  listEl.innerHTML = '';

  // openstaande verzoeken bovenaan
  for (const p of STATE.pending.filter(txPotMatches)) {
    const div = document.createElement('div');
    div.className = 'hist-row is-pending';
    div.innerHTML = `<span class="hist-date">${fmtDate(p.date || new Date().toISOString().slice(0,10))}</span>
      <span class="hist-icon">${p.type === 'delete' ? ICONS.trash : txIcon(p.type)}</span>
      <div><div class="row-name">${p.type === 'delete' ? 'Verwijdering: ' + p.targetId : txDescription(p)}</div>
        <div class="hist-sub">${fmtDate(p.date || new Date().toISOString().slice(0,10))} · ${p.id}</div></div>
      <span class="pill pending">Wacht op Claude</span>
      <button class="icon-btn icon-btn-sm" data-undo="${p.id}" title="Ongedaan maken" aria-label="Ongedaan maken">${ICONS.undo}</button>`;
    listEl.appendChild(div);
  }
  listEl.querySelectorAll('[data-undo]').forEach(btn => btn.addEventListener('click', () => {
    removePending(btn.dataset.undo);
    toast('Verzoek ongedaan gemaakt');
    renderHistoriek();
  }));

  let txs = [...(STATE.data.transactions || [])];
  txs = txs.filter(txPotMatches);
  if (histFilterType !== 'alles') txs = txs.filter(t => t.type === histFilterType);
  txs.sort((a, b) => b.date.localeCompare(a.date));

  if (txs.length === 0 && !STATE.pending.some(txPotMatches)) {
    listEl.innerHTML += '<div class="row-sub" style="padding:16px 0">Nog geen transacties.</div>';
    return;
  }

  let lastMonth = '';
  for (const tx of txs) {
    const month = new Date(tx.date + 'T00:00:00').toLocaleDateString('nl-BE', { month: 'long', year: 'numeric' });
    if (month !== lastMonth) {
      const h = document.createElement('div');
      h.className = 'hist-month';
      h.textContent = month.charAt(0).toUpperCase() + month.slice(1);
      listEl.appendChild(h);
      lastMonth = month;
    }
    const pendingDelete = STATE.pending.find(p => p.type === 'delete' && p.targetId === tx.id);
    const row = document.createElement('div');
    row.className = 'hist-row' + (pendingDelete ? ' is-deleted' : '');
    const amt = txAmountDisplay(tx);
    row.innerHTML = `<span class="hist-date">${fmtDate(tx.date)}</span>
      <span class="hist-icon">${txIcon(tx.type)}</span>
      <div class="row-main"><div class="row-name">${txDescription(tx)}</div><div class="hist-sub">${fmtDate(tx.date)} · ${tx.id}</div></div>
      <div class="hist-amt num ${STATE.privacy ? 'num-blur' : ''}">${amt != null ? fmtSigned(amt) : ''}</div>
      ${pendingDelete ? '<span class="pill pending" title="Verwijdering wacht op Claude">◷</span>' : `<button class="icon-btn icon-btn-sm icon-btn-ghost" data-del="${tx.id}" title="Verwijderen" aria-label="Verwijderen">${ICONS.trash}</button>`}`;
    listEl.appendChild(row);
    if (!pendingDelete) {
      row.querySelector('[data-del]')?.addEventListener('click', () => showDeleteConfirm(row, tx));
    }
  }
}

function showDeleteConfirm(row, tx) {
  const confirmEl = document.createElement('div');
  confirmEl.className = 'del-confirm';
  confirmEl.innerHTML = `<span>Deze transactie laten verwijderen?</span>
    <span>
      <button class="btn btn-sm" data-cancel>Annuleer</button>
      <button class="btn btn-sm btn-danger" data-confirm>Verwijderverzoek maken</button>
    </span>`;
  row.replaceWith(confirmEl);
  confirmEl.querySelector('[data-cancel]').addEventListener('click', () => renderHistoriek());
  confirmEl.querySelector('[data-confirm]').addEventListener('click', () => {
    openDeleteDrawer(tx);
  });
}

// ---------- Drawers ----------
const overlayEl = document.getElementById('overlay');
const drawerEl = document.getElementById('drawer');

function closeDrawer() {
  overlayEl.classList.remove('open');
  drawerEl.classList.remove('open');
  setTimeout(() => { drawerEl.innerHTML = ''; }, 220);
}
overlayEl.addEventListener('click', closeDrawer);

function openDrawer(html) {
  drawerEl.innerHTML = html;
  overlayEl.classList.add('open');
  drawerEl.classList.add('open');
  drawerEl.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', closeDrawer));
}

function openTransferDrawer() {
  const accounts = getAccountsFlat();
  const options = accounts.map(a => `<option value="${a.pot}:${a.key}">${a.label} · ${a.pot === 'mijn' ? 'Mijn' : 'Gezin'} (${fmtEUR.format(a.amount)})</option>`).join('');
  openDrawer(`
    <div class="drawer-head"><strong>Cash verplaatsen</strong><button class="icon-btn" data-close>✕</button></div>
    <div class="drawer-body">
      <div class="drawer-steps" id="stepIndicator">1 Invullen — 2 Doorgeven aan Claude</div>
      <div id="step1">
        <div class="field"><label>Van</label><select id="fFrom">${options}</select></div>
        <div class="field"><label>Naar</label><select id="fTo">${options}</select></div>
        <div class="field"><label>Bedrag (€)</label><input type="number" step="0.01" id="fAmount" class="amount-input" placeholder="0,00">
          <div class="chips">
            <button class="chip" data-pct="25">25%</button>
            <button class="chip" data-pct="50">50%</button>
            <button class="chip" data-pct="100">Alles</button>
          </div>
        </div>
        <div class="field"><label>Datum</label><input type="date" id="fDate"></div>
        <div class="field"><label>Notitie (optioneel)</label><input type="text" id="fNote"></div>
        <div id="preview" class="preview-card" hidden></div>
        <div id="fErr" class="err"></div>
        <button class="btn btn-primary btn-full" id="fNext" disabled>Volgende</button>
      </div>
      <div id="step2" hidden></div>
    </div>
  `);
  const fFrom = document.getElementById('fFrom'), fTo = document.getElementById('fTo'),
    fAmount = document.getElementById('fAmount'), fDate = document.getElementById('fDate'),
    fNote = document.getElementById('fNote'), fErr = document.getElementById('fErr'),
    fNext = document.getElementById('fNext'), preview = document.getElementById('preview');
  fDate.value = new Date().toISOString().slice(0, 10);
  if (accounts.length > 1) fTo.selectedIndex = 1;

  function validate() {
    fErr.textContent = '';
    const amt = parseFloat(fAmount.value);
    const [fp, fk] = fFrom.value.split(':');
    const [tp, tk] = fTo.value.split(':');
    let ok = true;
    if (!amt || amt <= 0) { ok = false; }
    if (fFrom.value === fTo.value) { fErr.textContent = 'Van en Naar zijn gelijk.'; ok = false; }
    const fromAcct = accounts.find(a => a.pot === fp && a.key === fk);
    if (ok && fromAcct && amt > fromAcct.amount) { fErr.textContent = 'Bedrag is groter dan het beschikbare saldo.'; ok = false; }
    fNext.disabled = !ok;
    if (ok) {
      const toAcct = accounts.find(a => a.pot === tp && a.key === tk);
      preview.hidden = false;
      preview.innerHTML = `<div><span>${fromAcct.label}</span><span>${fmtEUR.format(fromAcct.amount)} → ${fmtEUR.format(fromAcct.amount - amt)}</span></div>
        <div><span>${toAcct.label}</span><span>${fmtEUR.format(toAcct.amount)} → ${fmtEUR.format(toAcct.amount + amt)}</span></div>`;
    } else preview.hidden = true;
  }
  [fFrom, fTo, fAmount].forEach(el => el.addEventListener('input', validate));
  drawerEl.querySelectorAll('[data-pct]').forEach(btn => btn.addEventListener('click', () => {
    const [fp, fk] = fFrom.value.split(':');
    const fromAcct = accounts.find(a => a.pot === fp && a.key === fk);
    const pct = parseInt(btn.dataset.pct, 10) / 100;
    fAmount.value = (fromAcct.amount * pct).toFixed(2);
    validate();
  }));
  validate();

  fNext.addEventListener('click', () => {
    const [fp, fk] = fFrom.value.split(':');
    const [tp, tk] = fTo.value.split(':');
    const fromAcct = accounts.find(a => a.pot === fp && a.key === fk);
    const toAcct = accounts.find(a => a.pot === tp && a.key === tk);
    const amt = parseFloat(fAmount.value);
    const req = {
      id: genId(), type: 'transfer', date: fDate.value,
      from: { account: fk, pot: fp }, to: { account: tk, pot: tp },
      amount: amt, currency: 'EUR', note: fNote.value || null,
      _preview: { fromLabel: fromAcct.label, toLabel: toAcct.label, fromAfter: fromAcct.amount - amt, toAfter: toAcct.amount + amt }
    };
    showClaudeStep(req);
  });
}

function openLogDrawer() {
  const positions = STATE.data.positions || [];
  const accounts = getAccountsFlat();
  const posOptions = positions.map(p => `<option value="${p.id}">${p.name} (${p.ticker})</option>`).join('') + '<option value="__new">+ Nieuwe positie</option>';
  const acctOptions = accounts.map(a => `<option value="${a.pot}:${a.key}">${a.label} · ${a.pot === 'mijn' ? 'Mijn' : 'Gezin'}</option>`).join('');
  openDrawer(`
    <div class="drawer-head"><strong>Transactie loggen</strong><button class="icon-btn" data-close>✕</button></div>
    <div class="drawer-body">
      <div class="drawer-steps">1 Invullen — 2 Doorgeven aan Claude</div>
      <div id="step1">
        <div class="segmented2" id="buySell"><button class="active" data-t="buy">Koop</button><button data-t="sell">Verkoop</button><button data-t="cash">Rente / cash</button></div>
        <div class="field"><label>Positie</label><select id="lPos">${posOptions}</select></div>
        <div id="newPosFields" hidden>
          <div class="field"><label>Naam</label><input type="text" id="lNewName"></div>
          <div class="field"><label>Ticker</label><input type="text" id="lNewTicker"></div>
        </div>
        <div class="field"><label>Aantal</label><input type="number" id="lQty"></div>
        <div class="field"><label>Koers per stuk (€)</label><input type="number" step="0.0001" id="lPrice"></div>
        <div class="field"><label>Kosten (€)</label><input type="number" step="0.01" id="lFees" value="0"></div>
        <div class="field"><label>Rekening (cash)</label><select id="lAcct">${acctOptions}</select></div>
        <div class="field"><label>Datum</label><input type="date" id="lDate"></div>
        <div class="field"><label>Notitie (optioneel)</label><input type="text" id="lNote"></div>
        <div id="lCalc" class="preview-card">Totaal: —</div>
        <div id="lErr" class="err"></div>
        <button class="btn btn-primary btn-full" id="lNext" disabled>Volgende</button>
      </div>
    </div>
  `);
  let txType = 'buy';
  drawerEl.querySelectorAll('#buySell button').forEach(b => b.addEventListener('click', () => {
    drawerEl.querySelectorAll('#buySell button').forEach(x => x.classList.remove('active'));
    if (b.dataset.t === 'cash') { openCashDrawer(); return; }
    b.classList.add('active'); txType = b.dataset.t; validate();
  }));
  const lPos = document.getElementById('lPos'), newPosFields = document.getElementById('newPosFields'),
    lQty = document.getElementById('lQty'), lPrice = document.getElementById('lPrice'), lFees = document.getElementById('lFees'),
    lAcct = document.getElementById('lAcct'), lDate = document.getElementById('lDate'), lNote = document.getElementById('lNote'),
    lCalc = document.getElementById('lCalc'), lErr = document.getElementById('lErr'), lNext = document.getElementById('lNext');
  lDate.value = new Date().toISOString().slice(0, 10);
  lPos.addEventListener('change', () => { newPosFields.hidden = lPos.value !== '__new'; validate(); });

  function validate() {
    lErr.textContent = '';
    const qty = parseFloat(lQty.value), price = parseFloat(lPrice.value), fees = parseFloat(lFees.value || 0);
    let ok = qty > 0 && price > 0;
    if (ok) {
      const total = qty * price + (txType === 'buy' ? fees : -fees);
      lCalc.innerHTML = `Totaal: <strong>${fmtEUR.format(total)}</strong> (${qty} × ${price} ${txType === 'buy' ? '+' : '−'} kosten)`;
    } else lCalc.textContent = 'Totaal: —';
    lNext.disabled = !ok;
  }
  [lQty, lPrice, lFees].forEach(el => el.addEventListener('input', validate));
  validate();

  lNext.addEventListener('click', () => {
    const qty = parseFloat(lQty.value), price = parseFloat(lPrice.value), fees = parseFloat(lFees.value || 0);
    const [ap, ak] = lAcct.value.split(':');
    const posName = lPos.value === '__new' ? document.getElementById('lNewName').value : (positions.find(p => p.id === lPos.value)?.name);
    const posTicker = lPos.value === '__new' ? document.getElementById('lNewTicker').value : (positions.find(p => p.id === lPos.value)?.ticker);
    const req = {
      id: genId(), type: txType, date: lDate.value,
      position: posName, ticker: posTicker, quantity: qty, price, fees,
      cashAccount: ak, pot: ap, note: lNote.value || null
    };
    showClaudeStep(req);
  });
}

const CASH_KINDS = {
  rente: { label: 'Rente', sign: 1 },
  dividend: { label: 'Dividend', sign: 1 },
  storting: { label: 'Storting', sign: 1 },
  opname: { label: 'Opname', sign: -1 },
  kosten: { label: 'Kosten', sign: -1 },
};
function openCashDrawer() {
  const accounts = getAccountsFlat();
  const options = accounts.map(a => `<option value="${a.pot}:${a.key}">${a.label} · ${a.pot === 'mijn' ? 'Mijn' : 'Gezin'} (${fmtEUR.format(a.amount)})</option>`).join('');
  openDrawer(`
    <div class="drawer-head"><strong>Transactie loggen</strong><button class="icon-btn" data-close>✕</button></div>
    <div class="drawer-body">
      <div class="drawer-steps">1 Invullen — 2 Doorgeven aan Claude</div>
      <div id="step1">
        <div class="segmented2" id="txSwitch"><button data-t="buy">Koop</button><button data-t="sell">Verkoop</button><button class="active" data-t="cash">Rente / cash</button></div>
        <div class="field"><label>Soort</label>
          <div class="chips" id="cKind">${Object.entries(CASH_KINDS).map(([k, v], i) => `<button class="chip ${i === 0 ? 'chip-active' : ''}" data-k="${k}">${v.label}</button>`).join('')}</div>
        </div>
        <div class="field"><label>Rekening</label><select id="cAcct">${options}</select></div>
        <div class="field"><label>Bedrag (€)</label><input type="number" step="0.01" inputmode="decimal" id="cAmount" class="amount-input" placeholder="0,00"></div>
        <div class="field"><label>Datum</label><input type="date" id="cDate"></div>
        <div class="field"><label>Notitie (optioneel)</label><input type="text" id="cNote" placeholder="bv. rente november"></div>
        <div id="cPreview" class="preview-card" hidden></div>
        <div id="cErr" class="err"></div>
        <button class="btn btn-primary btn-full" id="cNext" disabled>Volgende</button>
      </div>
      <div id="step2" hidden></div>
    </div>
  `);
  drawerEl.querySelectorAll('#txSwitch button').forEach(b => b.addEventListener('click', () => {
    if (b.dataset.t === 'cash') return;
    openLogDrawer();
    drawerEl.querySelector(`#buySell button[data-t="${b.dataset.t}"]`)?.click();
  }));
  let kind = 'rente';
  const cAcct = document.getElementById('cAcct'), cAmount = document.getElementById('cAmount'), cDate = document.getElementById('cDate'),
    cNote = document.getElementById('cNote'), cPreview = document.getElementById('cPreview'), cErr = document.getElementById('cErr'),
    cNext = document.getElementById('cNext');
  cDate.value = new Date().toISOString().slice(0, 10);
  const tr = accounts.findIndex(a => a.key === 'traderepublic' && a.pot === 'mijn');
  if (tr >= 0) cAcct.selectedIndex = tr;
  drawerEl.querySelectorAll('#cKind .chip').forEach(c => c.addEventListener('click', () => {
    drawerEl.querySelectorAll('#cKind .chip').forEach(x => x.classList.remove('chip-active'));
    c.classList.add('chip-active'); kind = c.dataset.k; validate();
  }));
  function current() { const [p, k] = cAcct.value.split(':'); return accounts.find(a => a.pot === p && a.key === k); }
  function validate() {
    cErr.textContent = '';
    const amt = parseFloat(cAmount.value);
    const acct = current();
    let ok = amt > 0;
    const signed = ok ? amt * CASH_KINDS[kind].sign : 0;
    if (ok && acct.amount + signed < 0) { cErr.textContent = 'Saldo zou negatief worden.'; ok = false; }
    cNext.disabled = !ok;
    cPreview.hidden = !ok;
    if (ok) cPreview.innerHTML = `<div><span>${acct.label} · ${acct.pot === 'mijn' ? 'Mijn' : 'Gezin'}</span><span>${fmtEUR.format(acct.amount)} → <strong>${fmtEUR.format(acct.amount + signed)}</strong></span></div>`;
  }
  [cAcct, cAmount].forEach(el => el.addEventListener('input', validate));
  validate();
  cNext.addEventListener('click', () => {
    const acct = current();
    const amt = parseFloat(cAmount.value) * CASH_KINDS[kind].sign;
    showClaudeStep({
      id: genId(), type: 'cash', kind, date: cDate.value, account: acct.key, pot: acct.pot,
      amount: amt, currency: 'EUR', note: cNote.value || null,
      _preview: { label: acct.label, before: acct.amount, after: acct.amount + amt }
    });
  });
}

function openDeleteDrawer(tx) {
  const impact = txType => '';
  openDrawer(`
    <div class="drawer-head"><strong>Transactie verwijderen</strong><button class="icon-btn" data-close>✕</button></div>
    <div class="drawer-body">
      <p>Je staat op het punt een verwijderverzoek te maken voor:</p>
      <div class="preview-card"><div><span>${txDescription(tx)}</span><span>${fmtDate(tx.date)}</span></div><div><span>ID</span><span>${tx.id}</span></div></div>
      <div id="claudeStepHost"></div>
    </div>
  `);
  const req = { id: genId(), type: 'delete', date: new Date().toISOString().slice(0, 10), targetId: tx.id, targetDescription: txDescription(tx) };
  showClaudeStep(req, document.getElementById('claudeStepHost'));
}

function buildMessage(req) {
  let human = '', jsonObj = {};
  if (req.type === 'transfer') {
    human = `[Vermogen-dashboard] Graag verwerken in data.json en Yahoo Finance
ID: ${req.id}
Type: cash-verplaatsing
Datum: ${req.date}
Van: ${req._preview.fromLabel}
Naar: ${req._preview.toLabel}
Bedrag: ${fmtEUR.format(req.amount)}
Notitie: ${req.note || '—'}
Verwacht na verwerking: ${req._preview.fromLabel} ${fmtEUR.format(req._preview.fromAfter)} · ${req._preview.toLabel} ${fmtEUR.format(req._preview.toAfter)}`;
    jsonObj = { id: req.id, type: 'transfer', date: req.date, from: req.from, to: req.to, amount: req.amount, currency: 'EUR', note: req.note };
  } else if (req.type === 'buy' || req.type === 'sell') {
    const total = req.quantity * req.price + (req.type === 'buy' ? req.fees : -req.fees);
    human = `[Vermogen-dashboard] Graag verwerken in data.json en Yahoo Finance
ID: ${req.id}
Type: ${req.type === 'buy' ? 'aankoop' : 'verkoop'}
Datum: ${req.date}
Positie: ${req.position} (${req.ticker})
Aantal: ${req.quantity}
Koers: ${req.price}
Kosten: ${fmtEUR.format(req.fees)}
Rekening: ${ACCOUNT_LABELS[req.cashAccount] || req.cashAccount} (${req.pot})
Notitie: ${req.note || '—'}
Totaalbedrag: ${fmtEUR.format(total)}`;
    jsonObj = { id: req.id, type: req.type, date: req.date, position: req.position, ticker: req.ticker, quantity: req.quantity, price: req.price, fees: req.fees, cashAccount: req.cashAccount, pot: req.pot, note: req.note };
  } else if (req.type === 'cash') {
    const potName = req.pot === 'mijn' ? 'Mijn' : 'Gezin';
    human = `[Vermogen-dashboard] Graag verwerken in data.json en Yahoo Finance
ID: ${req.id}
Type: ${CASH_KINDS[req.kind].label.toLowerCase()} (cash ${req.amount >= 0 ? 'erbij' : 'eraf'})
Datum: ${req.date}
Rekening: ${req._preview.label} (${req.pot})
Bedrag: ${fmtSigned(req.amount)}
Notitie: ${req.note || '—'}
Verwacht na verwerking: ${req._preview.label} ${fmtEUR.format(req._preview.after)}
Yahoo Finance: cash aanpassen in portefeuille '${potName} cash' (${fmtSigned(req.amount)})`;
    jsonObj = { id: req.id, type: 'cash', kind: req.kind, date: req.date, account: req.account, pot: req.pot, amount: req.amount, currency: 'EUR', note: req.note };
  } else if (req.type === 'delete') {
    human = `[Vermogen-dashboard] Graag transactie verwijderen
ID: ${req.id}
Type: verwijdering
Te verwijderen transactie: ${req.targetId} (${req.targetDescription})`;
    jsonObj = { id: req.id, type: 'delete', targetId: req.targetId, date: req.date };
  }
  return `${human}\n\nJSON:\n${JSON.stringify(jsonObj)}`;
}

function showClaudeStep(req, hostEl) {
  const msg = buildMessage(req);
  const html = `
    <div class="claude-card">
      <div class="claude-card-head"><span class="pill pending">◷ Wacht op Claude</span><span class="hist-sub">${req.id}</span></div>
      <div class="claude-card-body">
        <strong>Klaar om door te geven</strong>
        <p style="color:var(--text-2);font-size:13px">Er is nog niets gewijzigd. Claude past data.json en Yahoo Finance aan; daarna zie je het hier na vernieuwen.</p>
        <details open><summary>Toon volledig bericht</summary><div class="claude-msg">${msg.replace(/</g, '&lt;')}</div></details>
        <button class="btn btn-primary btn-full" id="copyBtn">⧉ Kopieer bericht voor Claude</button>
        <div style="display:flex;gap:8px;margin-top:8px">
          <a class="btn" style="flex:1;text-align:center;text-decoration:none" href="${CONFIG.claudeUrl}" target="_blank" rel="noopener">Open Claude ↗</a>
          <button class="btn" style="flex:1" data-close>Sluiten</button>
        </div>
      </div>
    </div>`;
  if (hostEl) { hostEl.innerHTML = html; }
  else { document.getElementById('step1').hidden = true; const s2 = document.getElementById('step2'); s2.hidden = false; s2.innerHTML = html; }
  const root = hostEl || document.getElementById('step2');
  root.querySelector('#copyBtn').addEventListener('click', () => {
    navigator.clipboard.writeText(msg).then(() => {
      const btn = root.querySelector('#copyBtn');
      const old = btn.textContent;
      btn.textContent = '✓ Gekopieerd';
      setTimeout(() => btn.textContent = old, 2000);
    });
    addPending(req);
    renderPendingBanner();
  });
  root.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', closeDrawer));
}

// ---------- Iconen ----------
const ICONS = {
  eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>',
  eyeOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10.6 5.1A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-2.2 3.2M6.6 6.6C3.7 8.4 2 12 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><path d="m3 3 18 18"/></svg>',
  moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>',
  sun: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
  lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>',
  undo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/></svg>',
};

function updateChrome() {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  document.getElementById('btnTheme').innerHTML = (isDark ? ICONS.sun : ICONS.moon) + (isDark ? 'Licht thema' : 'Donker thema');
  document.getElementById('btnFaceId').innerHTML = ICONS.lock + (hasFaceId() ? 'Face ID uitzetten' : 'Face ID aanzetten');
  const pb = document.getElementById('btnPrivacy');
  pb.innerHTML = STATE.privacy ? ICONS.eyeOff : ICONS.eye;
  pb.setAttribute('aria-pressed', STATE.privacy ? 'true' : 'false');
  pb.classList.toggle('is-on', STATE.privacy);
  pb.title = STATE.privacy ? 'Bedragen tonen (H)' : 'Bedragen verbergen (H)';
}

// ---------- Toast ----------
function toast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<span>${msg}</span>`;
  document.getElementById('toastWrap').appendChild(el);
  setTimeout(() => el.remove(), 6000);
}

// ---------- Routing / events ----------
window.addEventListener('hashchange', () => {
  STATE.route = location.hash.replace('#/', '') || 'overzicht';
  render();
});
document.getElementById('potFilter').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-pot]');
  if (!btn) return;
  document.querySelectorAll('#potFilter button').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  STATE.pot = btn.dataset.pot;
  render();
});
document.getElementById('btnTransfer').addEventListener('click', openTransferDrawer);
document.getElementById('btnTransferMobile').addEventListener('click', openTransferDrawer);
document.getElementById('btnLog').addEventListener('click', openLogDrawer);
document.getElementById('btnLogMobile').addEventListener('click', openLogDrawer);
function togglePrivacy() {
  STATE.privacy = !STATE.privacy;
  localStorage.setItem('vermogen_privacy', STATE.privacy ? '1' : '0');
  updateChrome(); render();
}
document.getElementById('btnPrivacy').addEventListener('click', togglePrivacy);
document.getElementById('btnTheme').addEventListener('click', () => {
  const root = document.documentElement;
  const cur = root.getAttribute('data-theme');
  const next = cur === 'dark' ? 'light' : 'dark';
  root.setAttribute('data-theme', next);
  localStorage.setItem('vermogen_theme', next);
  closeMenu(); updateChrome();
  if (STATE.route === 'historiek' && STATE.data) renderSnapshotChart();
});
const menuPop = document.getElementById('menuPop');
const menuBtn = document.getElementById('btnMenu');
function closeMenu() { menuPop.hidden = true; menuBtn.setAttribute('aria-expanded', 'false'); }
menuBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const open = menuPop.hidden;
  menuPop.hidden = !open;
  menuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) updateChrome();
});
document.addEventListener('click', (e) => { if (!menuPop.hidden && !e.target.closest('.menu-wrap')) closeMenu(); });
document.getElementById('btnForget').addEventListener('click', () => {
  closeMenu();
  if (confirm('Afmelden op dit toestel? Je moet daarna opnieuw je GitHub-token ingeven.')) { forgetToken(); location.reload(); }
});
window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  if (e.key === 'h' || e.key === 'H') togglePrivacy();
  if (e.key === 'v' || e.key === 'V') openTransferDrawer();
  if (e.key === 'l' || e.key === 'L') openLogDrawer();
  if (e.key === 'Escape') { closeDrawer(); closeMenu(); }
});

// ---------- Automatisch bijwerken ----------
// iOS houdt de beginscherm-app in het geheugen en toont dan een oude index.html.
// Bij openen/terugkeren kijken we of er een nieuwere versie online staat; zo ja, cache verversen en herladen.
const APP_VERSION = document.querySelector('meta[name="app-version"]')?.content;
async function checkForUpdate() {
  if (!APP_VERSION) return;
  try {
    const html = await fetch(location.pathname + '?check=' + Date.now(), { cache: 'no-store' }).then(r => r.text());
    const latest = html.match(/name="app-version" content="([^"]+)"/)?.[1];
    if (!latest || latest === APP_VERSION) return;
    if (sessionStorage.getItem('vermogen_update_try') === latest) return; // geen eindeloze lus
    sessionStorage.setItem('vermogen_update_try', latest);
    // ververs de cache van de pagina zelf en herlaad op hetzelfde adres (zonder ?v=…)
    await fetch(location.pathname, { cache: 'reload' });
    location.reload();
  } catch (e) { /* offline: gewoon verder */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkForUpdate(); });
window.addEventListener('pageshow', (e) => { if (e.persisted) checkForUpdate(); });

// init
(function init() {
  if (location.search) history.replaceState(null, '', location.pathname + location.hash); // adres altijd proper houden
  checkForUpdate();
  const savedTheme = localStorage.getItem('vermogen_theme');
  if (savedTheme) document.documentElement.setAttribute('data-theme', savedTheme);
  STATE.privacy = localStorage.getItem('vermogen_privacy') === '1';
  updateChrome();
  // hoogte van de (sticky) topbar doorgeven aan CSS, voor sticky maandkoppen in de historiek
  const topbar = document.querySelector('.topbar');
  new ResizeObserver(() => document.documentElement.style.setProperty('--topbar-h', topbar.offsetHeight + 'px')).observe(topbar);
  let rT; window.addEventListener('resize', () => { clearTimeout(rT); rT = setTimeout(() => { if (STATE.route === 'historiek' && STATE.data) renderSnapshotChart(); }, 120); });
  document.getElementById('btnRefreshPrices').addEventListener('click', async (e) => {
    const b = e.currentTarget; b.classList.add('is-spinning');
    try { await refreshLivePrices(); } finally { b.classList.remove('is-spinning'); }
  });
  STATE.route = location.hash.replace('#/', '') || 'overzicht';
  runFaceIdGate();
})();
