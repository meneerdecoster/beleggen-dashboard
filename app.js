// ===== Vermogen dashboard =====
// Leest EN schrijft data.json in de privé repo meneerdecoster/beleggen-data via de GitHub
// Contents API, met hetzelfde token dat je al invoert om data.json te lezen. Een aan-/verkoop,
// cash-mutatie of verplaatsing wordt dus meteen zelf weggeschreven — geen kopiëren/plakken meer.
// Enkel het Yahoo Finance-deel kan de browser niet zelf doen (geen CORS, geen login daar): dat
// komt in data.yahooPending terecht en wordt verwerkt door de scheduled task (zie app-topbar-
// statustekst en Historiek voor openstaande sync-items). Verwijderen en de handmatige
// "Momentopname toevoegen" lopen wél nog via het kopieer-naar-Claude-stappenplan.

const CONFIG = {
  owner: "meneerdecoster",
  dataRepo: "beleggen-data",
  dataPath: "data.json",
  branch: "main",
  claudeUrl: "https://claude.ai/", // pas aan naar je eigen projectchat-link indien gewenst
  // Yahoo Finance's eigen quote-API staat geen rechtstreekse browseraanvragen toe (CORS), en
  // gratis publieke CORS-proxy's bleken onbetrouwbaar. In plaats daarvan ververst een
  // scheduled task de koersen rechtstreeks in data.json (3x per werkdag); deze pagina haalt
  // gewoon periodiek het nieuwste data.json op, zodat je altijd de laatst geweten koersen ziet.
  dataRefreshMs: 5 * 60 * 1000 // elke 5 min automatisch data.json opnieuw ophalen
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
  pricesStatus: 'idle' // idle | loading | ok | error
};

// ---------- Koersen verversen (data.json opnieuw ophalen) ----------
// Yahoo Finance is niet rechtstreeks leesbaar in de browser (CORS). Automatisch: data.json
// opnieuw ophalen. Met de knop: zie refreshPricesLive() hieronder.
async function refreshFromGitHub() {
  if (!STATE.data) return;
  const token = getToken();
  if (!token) return;
  STATE.pricesStatus = 'loading';
  try {
    const data = await fetchData(token);
    STATE.data = data;
    STATE.pricesStatus = 'ok';
    reconcilePending();
  } catch (e) {
    STATE.pricesStatus = 'error';
  }
  render();
}

// Knop: live koersen laten ophalen. De app start de GitHub-workflow 'koersen' in de
// private data-repo (repository_dispatch, werkt met hetzelfde token als bewaren), die
// Yahoo Finance uitleest en data.json bijwerkt. Daarna data.json opnieuw ophalen tot
// meta.koersTijd verandert (meestal 20 à 40 seconden).
let livePriceBusy = false;
async function refreshPricesLive() {
  if (!STATE.data || livePriceBusy) return;
  const token = getToken();
  if (!token) return;
  livePriceBusy = true;
  STATE.pricesStatus = 'loading';
  render();
  const before = STATE.data.meta?.koersTijd || STATE.data._koersTijd || '';
  try {
    const res = await fetch(`https://api.github.com/repos/${CONFIG.owner}/${CONFIG.dataRepo}/dispatches`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ event_type: 'koersen' })
    });
    if (!res.ok) throw new Error('dispatch ' + res.status);
    const t0 = Date.now();
    while (Date.now() - t0 < 150000) {
      await new Promise(r => setTimeout(r, Date.now() - t0 < 6000 ? 6000 - (Date.now() - t0) : 2000));
      try {
        const data = await fetchData(token);
        if ((data.meta?.koersTijd || '') && data.meta.koersTijd !== before) {
          STATE.data = data;
          STATE.pricesStatus = 'ok';
          reconcilePending();
          render();
          return;
        }
      } catch (e) {}
    }
    throw new Error('timeout');
  } catch (e) {
    console.warn('Koersen verversen:', e);
    await refreshFromGitHub();
    toast(String(e.message).startsWith('dispatch') ? 'Live verversen niet toegelaten met dit token: nieuwste gegevens opgehaald.' : 'Koersen nog niet binnen. Probeer zo dadelijk opnieuw.');
  } finally {
    livePriceBusy = false;
    if (STATE.pricesStatus === 'loading') { STATE.pricesStatus = 'ok'; render(); }
  }
}

// Automatisch live verversen bij openen of terugkeren naar de app als de koersen ouder zijn dan 3 uur
const STALE_MS = 3 * 3600e3;
let lastAutoLive = 0;
function maybeAutoRefreshPrices() {
  if (!STATE.data || livePriceBusy || document.visibilityState !== 'visible') return;
  const kt = STATE.data._koersTijd || STATE.data.meta?.koersTijd;
  const age = kt ? Date.now() - new Date(kt).getTime() : Infinity;
  if (age < STALE_MS || Date.now() - lastAutoLive < 10 * 60e3) return;
  lastAutoLive = Date.now();
  refreshPricesLive();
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
  localStorage.removeItem('vermogen_cache');
  localStorage.removeItem('vermogen_plan_cache');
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
    showApp(false);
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
    cache: 'no-store', headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' }
  });
  if (!res.ok) { const err = new Error('fetch failed'); err.status = res.status; throw err; }
  const json = await res.json();
  const decoded = decodeURIComponent(escape(atob(json.content.replace(/\n/g, ''))));
  const data = JSON.parse(decoded);
  data._sha = json.sha;
  data._koersTijd = data.meta?.koersTijd || STATE.data?._koersTijd || null;
  saveCache(data);
  if (!data.meta?.koersTijd) {
    // tijdstip van de laatste koersupdate apart en niet-blokkerend ophalen
    fetchKoersTime(token).then(t => { if (t && STATE.data === data) { data._koersTijd = t; saveCache(data); render(); } });
  }
  return data;
}
// Tijdstip van de laatste koersupdate = datum van de laatste commit "Koersupdate …" op data.json
async function fetchKoersTime(token) {
  try {
    const url = `https://api.github.com/repos/${CONFIG.owner}/${CONFIG.dataRepo}/commits?path=${CONFIG.dataPath}&sha=${CONFIG.branch}&per_page=30`;
    const res = await fetch(url, { cache: 'no-store', headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } });
    if (!res.ok) return null;
    const c = (await res.json()).find(c => /koers/i.test(c.commit?.message || ''));
    return c ? (c.commit.committer?.date || c.commit.author?.date) : null;
  } catch (e) { return null; }
}
function fmtKoersTijd(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return null;
  const dag = d.toLocaleDateString('nl-BE', { day: 'numeric', month: 'short' }).replace('.', '');
  return `${dag} om ${String(d.getHours()).padStart(2, '0')}u${String(d.getMinutes()).padStart(2, '0')}`;
}

// ---------- Lokale cache: meteen tonen, op de achtergrond verversen ----------
function saveCache(data) {
  try { localStorage.setItem('vermogen_cache', JSON.stringify(data)); } catch (e) {}
}
function loadCache() {
  try { return JSON.parse(localStorage.getItem('vermogen_cache') || 'null'); } catch (e) { return null; }
}

async function tryAutoUnlock() {
  const token = getToken();
  if (!token) return;
  const cached = loadCache();
  if (cached) {
    // laatst gekende data meteen tonen; verse data komt binnen enkele tellen
    STATE.data = cached;
    showApp(true);
    return;
  }
  if (typeof ensurePlanning === 'function') ensurePlanning(); // parallel ophalen
  try {
    const data = await fetchData(token);
    STATE.data = data;
    showApp(false);
  } catch (e) {
    // token niet meer geldig -> toon ontgrendelscherm opnieuw
  }
}

let refreshTimer = null;
function showApp(fromCache) {
  document.getElementById('unlock').hidden = true;
  document.getElementById('app').hidden = false;
  render();
  (fromCache ? refreshFromGitHub() : Promise.resolve()).then(maybeAutoRefreshPrices);
  if (typeof ensurePlanning === 'function') ensurePlanning();
  if (!refreshTimer) refreshTimer = setInterval(refreshFromGitHub, CONFIG.dataRefreshMs);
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
  const snapDates = new Set((STATE.data.snapshots || []).map(s => s.date));
  const still = [];
  for (const p of STATE.pending) {
    if (p.type === 'snapshot') {
      if (snapDates.has(p.date)) toast(`✓ Momentopname van ${fmtDate(p.date)} is toegevoegd`);
      else still.push(p);
    }
    else if (txIds.has(p.id) && p.type !== 'delete') { toast(`✓ ${p.id} is verwerkt`); }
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

function currentValueFor(position) {
  return position.marketValue;
}

function computeTotals() {
  const accounts = getAccountsFlat().filter(a => potMatches(a.pot));
  const cashTotal = accounts.reduce((s, a) => s + a.amount, 0);
  const positions = (STATE.data.positions || []).filter(p => potMatches(p.pot))
    .map(p => ({ ...p, liveValue: currentValueFor(p) }));
  const posTotal = positions.reduce((s, p) => s + p.liveValue, 0);
  const costTotal = positions.reduce((s, p) => s + p.totalCost, 0);
  const total = cashTotal + posTotal;
  const gain = posTotal - costTotal;
  const gainPct = costTotal > 0 ? (gain / costTotal) * 100 : 0;

  const byClass = { cash: cashTotal };
  for (const p of positions) byClass[p.assetClass] = (byClass[p.assetClass] || 0) + p.liveValue;

  return { accounts, positions, cashTotal, posTotal, total, gain, gainPct, byClass };
}

// ---------- Transacties rechtstreeks verwerken (data.json), Yahoo Finance via scheduled task ----------
function cloneData() { const c = JSON.parse(JSON.stringify(STATE.data)); c._sha = STATE.data._sha; return c; }

async function commitDataJson(data, message) {
  const token = getToken();
  if (!token) { const e = new Error('geen token'); e.status = 0; throw e; }
  const toSend = { ...data };
  const sha = toSend._sha;
  delete toSend._sha;
  const body = {
    message,
    content: btoa(unescape(encodeURIComponent(JSON.stringify(toSend, null, 2)))),
    sha, branch: CONFIG.branch
  };
  const url = `https://api.github.com/repos/${CONFIG.owner}/${CONFIG.dataRepo}/contents/${CONFIG.dataPath}`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!res.ok) { const e = new Error('commit failed'); e.status = res.status; throw e; }
  const json = await res.json();
  toSend._sha = json.content.sha;
  return toSend;
}

// Yahoo Finance wordt niet meer bijgehouden (sinds 9 dec 2026): de app is de enige bron.
function pushYahooPending() {}


function applyTransfer(data, req) {
  data.accounts[req.from.pot][req.from.account] -= req.amount;
  data.accounts[req.to.pot][req.to.account] += req.amount;
  data.transactions.push({ id: req.id, type: 'transfer', date: req.date, from: req.from, to: req.to, amount: req.amount, currency: 'EUR', note: req.note });
  if (req.from.pot !== req.to.pot) {
    const otherLabel = (p) => p === 'mijn' ? 'Mijn' : 'Gezin';
    pushYahooPending(data, { date: req.date, pot: req.from.pot, cashDelta: -req.amount, note: `Verplaatsing naar ${otherLabel(req.to.pot)}` });
    pushYahooPending(data, { date: req.date, pot: req.to.pot, cashDelta: req.amount, note: `Verplaatsing van ${otherLabel(req.from.pot)}` });
  }
}

function guessAssetClass(name) {
  if (/bitcoin/i.test(name || '')) return 'bitcoin';
  if (/zilver|silver/i.test(name || '')) return 'zilver';
  if (/bond|aggregate|obligat/i.test(name || '')) return 'bond';
  return 'etf';
}

function applyTrade(data, req) {
  const total = req.quantity * req.price + (req.type === 'buy' ? req.fees : -req.fees);
  let pos = req.positionId ? data.positions.find(p => p.id === req.positionId) : null;
  if (!pos) {
    pos = {
      id: 'pos-' + genId().toLowerCase(), name: req.position, ticker: req.ticker, isin: '',
      pot: req.pot, assetClass: guessAssetClass(req.position),
      shares: 0, avgCost: 0, totalCost: 0, marketValue: 0, price: req.price
    };
    data.positions.push(pos);
  }
  if (req.type === 'buy') {
    pos.totalCost = (pos.totalCost || 0) + req.quantity * req.price + req.fees;
    pos.shares = (pos.shares || 0) + req.quantity;
    pos.avgCost = pos.shares > 0 ? pos.totalCost / pos.shares : 0;
  } else {
    const costOut = pos.shares > 0 ? pos.avgCost * req.quantity : 0;
    pos.shares = Math.max(0, (pos.shares || 0) - req.quantity);
    pos.totalCost = Math.max(0, (pos.totalCost || 0) - costOut);
  }
  pos.price = req.price;
  pos.marketValue = pos.shares * req.price;
  data.accounts[req.pot][req.cashAccount] += (req.type === 'buy' ? -total : total);
  data.transactions.push({ id: req.id, type: req.type, date: req.date, positionId: pos.id, position: req.position, ticker: req.ticker, quantity: req.quantity, price: req.price, fees: req.fees, cashAccount: req.cashAccount, pot: req.pot, note: req.note });
  pushYahooPending(data, {
    date: req.date, pot: req.pot, ticker: req.ticker,
    sharesDelta: req.type === 'buy' ? req.quantity : -req.quantity,
    cashDelta: req.type === 'buy' ? -total : total,
    note: `${req.type === 'buy' ? 'Aankoop' : 'Verkoop'} ${req.quantity}× ${req.ticker} @ ${req.price}`
  });
}

function applyCash(data, req) {
  data.accounts[req.pot][req.account] += req.amount;
  data.transactions.push({ id: req.id, type: 'cash', kind: req.kind, date: req.date, account: req.account, pot: req.pot, amount: req.amount, currency: 'EUR', note: req.note });
  pushYahooPending(data, { date: req.date, pot: req.pot, cashDelta: req.amount, note: `${CASH_KINDS[req.kind].label} (${fmtSigned(req.amount)})` });
}

function applyReqToData(data, req) {
  if (req.type === 'transfer') applyTransfer(data, req);
  else if (req.type === 'buy' || req.type === 'sell') applyTrade(data, req);
  else if (req.type === 'cash') applyCash(data, req);
  else throw new Error('onbekend type: ' + req.type);
}

async function submitDirect(req, hostEl) {
  const root = hostEl || document.getElementById('step2');
  if (!hostEl) { document.getElementById('step1').hidden = true; root.hidden = false; }
  root.innerHTML = `<div class="claude-card"><div class="claude-card-body" style="text-align:center;padding:28px 16px">
    <p style="color:var(--text-2)">Bezig met verwerken…</p></div></div>`;

  const successHtml = () => `
    <div class="claude-card">
      <div class="claude-card-head"><span class="pill gain">✓ Verwerkt</span><span class="hist-sub">${req.id}</span></div>
      <div class="claude-card-body">
        <p style="color:var(--text-2);font-size:13px">data.json is meteen bijgewerkt. Yahoo Finance volgt automatisch bij de eerstvolgende koersupdate (09u01/12u01/18u01).</p>
        <button class="btn btn-primary btn-full" data-close>Sluiten</button>
      </div>
    </div>`;
  const failHtml = () => `
    <div class="claude-card">
      <div class="claude-card-head"><span class="pill loss">⚠ Mislukt</span><span class="hist-sub">${req.id}</span></div>
      <div class="claude-card-body">
        <p style="color:var(--text-2);font-size:13px">Automatisch verwerken is mislukt (netwerk of token). Probeer opnieuw, of stuur het bericht hieronder zelf naar Claude als back-up.</p>
        <button class="btn btn-primary btn-full" id="retryBtn">Opnieuw proberen</button>
        <details style="margin-top:10px"><summary>Toon bericht voor Claude (back-up)</summary><div class="claude-msg">${buildMessage(req).replace(/</g, '&lt;')}</div></details>
        <button class="btn btn-full" id="copyBtnFallback" style="margin-top:8px">⧉ Kopieer bericht</button>
        <button class="btn btn-full" style="margin-top:8px" data-close>Sluiten</button>
      </div>
    </div>`;

  async function attempt(retryOnConflict) {
    try {
      const data = cloneData();
      applyReqToData(data, req);
      const committed = await commitDataJson(data, `App: ${txDescription(req)} (${req.id})`);
      STATE.data = committed;
      saveCache(committed);
      reconcilePending();
      render();
      root.innerHTML = successHtml();
      root.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', closeDrawer));
      toast('✓ Verwerkt');
    } catch (e) {
      if (e.status === 409 && retryOnConflict) {
        try {
          STATE.data = await fetchData(getToken());
          return attempt(false);
        } catch (e2) { /* val door naar foutstate */ }
      }
      root.innerHTML = failHtml();
      root.querySelector('#retryBtn').addEventListener('click', () => submitDirect(req, hostEl));
      root.querySelector('#copyBtnFallback').addEventListener('click', () => {
        navigator.clipboard.writeText(buildMessage(req));
        addPending(req);
        renderPendingBanner();
        toast('Gekopieerd — plak dit in je Claude-chat');
      });
      root.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', closeDrawer));
    }
  }
  await attempt(true);
}

// ---------- Render ----------
function render() {
  if (!STATE.data) return;
  reconcilePending();
  renderPendingBanner();
  document.querySelectorAll('.tabs a, .tabbar-item').forEach(a => a.classList.toggle('active', a.dataset.route === STATE.route));
  if (!['overzicht', 'historiek', 'planning'].includes(STATE.route)) STATE.route = 'overzicht';
  const ov = document.getElementById('route-overzicht'), hi = document.getElementById('route-historiek'), pl = document.getElementById('route-planning');
  const wasHidden = ({ overzicht: ov, historiek: hi, planning: pl })[STATE.route].hidden;
  ov.hidden = STATE.route !== 'overzicht';
  hi.hidden = STATE.route !== 'historiek';
  pl.hidden = STATE.route !== 'planning';
  document.getElementById('potFilter').style.display = STATE.route === 'planning' ? 'none' : '';
  if (wasHidden) window.scrollTo(0, 0);
  if (STATE.route === 'overzicht') renderOverzicht();
  else if (STATE.route === 'planning') renderPlanning();
  else renderHistoriek();
}

function renderPendingBanner() {
  const el = document.getElementById('pendingBanner');
  if (STATE.pending.length === 0) { el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = `<span>◷</span><span>${STATE.pending.length} wijziging${STATE.pending.length > 1 ? 'en' : ''} wacht${STATE.pending.length > 1 ? 'en' : 't'} op verwerking door Claude · <a href="#/historiek">Bekijk</a></span>`;
}

const blurCls = () => STATE.privacy ? 'num-blur' : '';
const assetColor = (cls) => `var(${ASSET_COLOR_VAR[cls] || '--text-3'})`;

// ---------- Tijdreeks voor de grafieken ----------
const RANGES = [['1M', 'Maand'], ['3M', '3 maanden'], ['YTD', 'Dit jaar'], ['1J', '1 jaar'], ['MAX', 'Alles']];
const RANGE_LABEL = { '1M': 'afgelopen maand', '3M': 'afgelopen 3 maanden', 'YTD': 'dit jaar', '1J': 'afgelopen jaar', 'MAX': 'sinds start' };
STATE.range = { ov: 'YTD', hist: 'MAX' };
const isoToT = (iso) => new Date(iso + 'T00:00:00').getTime();
function rangeStart(key, tEnd) {
  const d = new Date(tEnd);
  if (key === '1M') d.setMonth(d.getMonth() - 1);
  else if (key === '3M') d.setMonth(d.getMonth() - 3);
  else if (key === 'YTD') return new Date(d.getFullYear(), 0, 1).getTime();
  else if (key === '1J') d.setFullYear(d.getFullYear() - 1);
  else return -Infinity;
  return d.getTime();
}
// punten binnen het bereik; het beginpunt wordt lineair geïnterpoleerd zodat de lijn exact op de startdatum begint
function sliceRange(all, key) {
  if (all.length < 2) return all;
  const tEnd = all[all.length - 1].t;
  const t0 = rangeStart(key, tEnd);
  if (t0 <= all[0].t) return all;
  const out = all.filter(p => p.t >= t0);
  const prev = [...all].reverse().find(p => p.t < t0);
  if (prev && (!out.length || out[0].t > t0)) {
    const next = out[0];
    const v = next ? prev.v + (next.v - prev.v) * (t0 - prev.t) / (next.t - prev.t) : prev.v;
    out.unshift({ t: t0, v, synthetic: true });
  }
  return out;
}
function seriesFor(pot, withNow, nowTotal) {
  const pts = [...(STATE.data.snapshots || [])].sort((a, b) => a.date.localeCompare(b.date))
    .map(s => ({ t: isoToT(s.date), v: snapValue(s, pot) }));
  if (withNow) {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const tNow = today.getTime();
    if (pts.length && pts[pts.length - 1].t >= tNow) pts[pts.length - 1] = { t: tNow, v: nowTotal, now: true };
    else pts.push({ t: tNow, v: nowTotal, now: true });
  }
  return pts;
}
const fmtShortT = (t) => { const d = new Date(t); return d.toLocaleDateString('nl-BE', { day: 'numeric', month: 'short' }) + " '" + String(d.getFullYear()).slice(2); };
const fmtChartDate = (t) => new Date(t).toLocaleDateString('nl-BE', { day: 'numeric', month: 'short', year: 'numeric' });

function renderRanges(el, which, onChange, allPts) {
  el.innerHTML = RANGES.map(([k, title]) => {
    const n = sliceRange(allPts, k).length;
    return `<button data-r="${k}" title="${title}" class="${STATE.range[which] === k ? 'active' : ''}" ${n < 2 ? 'disabled' : ''}>${k === 'MAX' ? 'Max' : k}</button>`;
  }).join('');
  el.querySelectorAll('button').forEach(b => b.addEventListener('click', () => { STATE.range[which] = b.dataset.r; onChange(); }));
}

// Lijngrafiek met "scrubben": vinger/muis over de grafiek toont waarde + datum in de koptekst (zoals in een bank-app).
function renderLineChart(wrap, pts, { onScrub, onLeave, height = 180 } = {}) {
  if (pts.length < 2) { wrap.innerHTML = '<div class="chart-empty">Nog te weinig gegevens voor een grafiek in deze periode.</div>'; return; }
  const W = Math.max(wrap.clientWidth, 260), H = height;
  const pad = { t: 22, r: 20, b: 26, l: 20 };
  const t0 = pts[0].t, t1 = pts[pts.length - 1].t;
  const vals = pts.map(p => p.v);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const span = (hi - lo) || Math.max(1, hi * 0.01);
  lo -= span * 0.12; hi += span * 0.12;
  const X = (t) => pad.l + (t1 === t0 ? 0.5 : (t - t0) / (t1 - t0)) * (W - pad.l - pad.r);
  const Y = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b);
  const P = pts.map((p, i) => ({ ...p, x: X(p.t), y: Y(p.v), i }));
  const line = P.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const base = H - pad.b;
  const gid = 'g' + Math.random().toString(36).slice(2, 7);
  let svg = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Evolutie van ${fmtChartDate(t0)} tot ${fmtChartDate(t1)}">
    <defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="chart-grad-top"/><stop offset="1" class="chart-grad-bottom"/></linearGradient></defs>`;
  // stippellijn op startwaarde = referentie voor winst/verlies in deze periode
  svg += `<line class="chart-base" x1="${pad.l}" x2="${W - pad.r}" y1="${P[0].y}" y2="${P[0].y}"/>`;
  svg += `<path d="${line} L${P[P.length - 1].x.toFixed(1)},${base} L${P[0].x.toFixed(1)},${base} Z" fill="url(#${gid})"/>`;
  svg += `<path class="chart-line" d="${line}"/>`;
  svg += `<text class="chart-axis-label" x="${pad.l}" y="${H - 6}" text-anchor="start">${fmtShortT(t0)}</text>`;
  svg += `<text class="chart-axis-label" x="${W - pad.r}" y="${H - 6}" text-anchor="end">${P[P.length - 1].now ? 'Nu' : fmtShortT(t1)}</text>`;
  svg += `<line class="chart-crosshair" x1="0" x2="0" y1="${pad.t - 4}" y2="${base}"/>`;
  svg += `<text class="chart-scrub-label" x="0" y="${pad.t - 10}" text-anchor="middle"></text>`;
  for (const p of P) if (!p.synthetic && P.length <= 40) svg += `<circle class="chart-dot" cx="${p.x}" cy="${p.y}" r="3.5"/>`;
  svg += `<circle class="chart-dot is-active" cx="${P[P.length - 1].x}" cy="${P[P.length - 1].y}" r="5.5"/>`;
  svg += `</svg>`;
  wrap.innerHTML = svg;
  const svgEl = wrap.querySelector('svg'), cross = svgEl.querySelector('.chart-crosshair'),
    lab = svgEl.querySelector('.chart-scrub-label'), act = svgEl.querySelector('.chart-dot.is-active');
  const last = P[P.length - 1];
  function show(clientX) {
    const r = svgEl.getBoundingClientRect();
    const mx = (clientX - r.left) * (W / r.width);
    let best = P[0];
    for (const p of P) if (Math.abs(p.x - mx) < Math.abs(best.x - mx)) best = p;
    cross.setAttribute('x1', best.x); cross.setAttribute('x2', best.x); cross.style.opacity = 1;
    lab.textContent = best.now ? 'Nu' : fmtChartDate(best.t);
    lab.setAttribute('x', Math.min(Math.max(best.x, 40), W - 40)); lab.style.opacity = 1;
    act.setAttribute('cx', best.x); act.setAttribute('cy', best.y);
    onScrub && onScrub(best, P[0]);
  }
  function hide() {
    cross.style.opacity = 0; lab.style.opacity = 0;
    act.setAttribute('cx', last.x); act.setAttribute('cy', last.y);
    onLeave && onLeave();
  }
  svgEl.addEventListener('pointermove', e => show(e.clientX));
  svgEl.addEventListener('pointerdown', e => show(e.clientX));
  svgEl.addEventListener('pointerleave', hide);
  svgEl.addEventListener('pointerup', e => { if (e.pointerType !== 'mouse') hide(); });
  svgEl.addEventListener('pointercancel', hide);
}

// Eigen inleg = stortingen min opnames (geld dat van buiten je vermogen komt of eruit gaat).
// Rendement = verandering van het vermogen min die inleg. Rendement-% volgens Modified Dietz
// (inleg tijdsgewogen), zoals Parqet/Getquin het rendement los van stortingen tonen.
function inlegFlows(t0, t1, pot = STATE.pot) {
  return (STATE.data.transactions || []).filter(x => x.type === 'cash' && (x.kind === 'storting' || x.kind === 'opname')
    && (pot === 'alles' || x.pot === pot))
    .map(x => ({ t: isoToT(x.date), a: x.amount }))
    .filter(f => f.t > t0 && f.t <= t1);
}
function returnSplit(v0, v1, t0, t1, pot) {
  const flows = inlegFlows(t0, t1, pot);
  const inleg = flows.reduce((a, f) => a + f.a, 0);
  const rend = v1 - v0 - inleg;
  const span = Math.max(1, t1 - t0);
  const denom = v0 + flows.reduce((a, f) => a + f.a * (t1 - f.t) / span, 0);
  return { inleg, rend, pct: denom > 0 ? rend / denom * 100 : 0 };
}
function splitLine(r) {
  const cls = r.rend >= 0 ? 'gain' : 'loss';
  const e = v => (v >= 0 ? '+' : '−') + '€' + Math.round(Math.abs(v)).toLocaleString('nl-BE');
  return `<div class="hero-split"><span>Rendement <b class="${cls}"><span class="${blurCls()}">${e(r.rend)}</span> (${fmtPct(r.pct)})</b></span><span>Inleg <b><span class="${blurCls()}">${e(r.inleg)}</span></b></span></div>`;
}

function gainLine(diff, base, suffix) {
  const pct = base ? (diff / base) * 100 : 0;
  const cls = diff >= 0 ? 'gain' : 'loss';
  return `<span class="${cls}">${diff >= 0 ? '▲' : '▼'} <span class="${blurCls()}">${fmtEUR.format(Math.abs(diff))}</span> (${fmtPctPlain(Math.abs(pct))})</span><span class="muted">${suffix}</span>`;
}

// ---------- Overzicht ----------
function renderOverzicht() {
  const t = computeTotals();
  const potSuffix = POT_SUFFIX[STATE.pot] || '';
  document.getElementById('heroLabel').textContent = 'Totaal vermogen' + potSuffix;

  // status/verversen
  let status, statusCls;
  if (STATE.pricesStatus === 'loading') { status = 'Koersen verversen…'; statusCls = ''; }
  else if (STATE.pricesStatus === 'error') { status = 'Verversen mislukt'; statusCls = 'is-stale'; }
  else {
    const bd = STATE.data.meta?.baselineDate;
    const kt = STATE.data._koersTijd && fmtKoersTijd(STATE.data._koersTijd);
    status = kt ? `Koersen ${kt}` : `Koersen van ${bd ? fmtShortDate(bd) : '—'}`;
    const age = STATE.data._koersTijd ? Date.now() - new Date(STATE.data._koersTijd).getTime() : Infinity;
    statusCls = age < 3 * 3600e3 ? 'is-live' : 'is-stale';
  }
  document.getElementById('heroStatus').innerHTML = `<button class="hero-status" id="btnRefreshPrices" title="Koersen verversen"><span class="status-dot ${statusCls}"></span>${status}
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg></button>`;

  // grafiek + bedrag
  const all = seriesFor(STATE.pot, true, t.total);
  const amountEl = document.getElementById('heroAmount'), gainEl = document.getElementById('heroGain');
  function drawOv() {
    const pts = sliceRange(all, STATE.range.ov);
    const first = pts[0];
    const setHead = (p) => {
      amountEl.innerHTML = formatMoneyBig(p.v);
      gainEl.innerHTML = pts.length >= 2
        ? gainLine(p.v - first.v, first.v, p.now ? RANGE_LABEL[STATE.range.ov] : 'op ' + fmtChartDate(p.t))
        : '';
      const splitEl = document.getElementById('heroSplit');
      if (splitEl) splitEl.innerHTML = pts.length >= 2 ? splitLine(returnSplit(first.v, p.v, first.t, p.now ? Date.now() : p.t)) : '';
    };
    setHead(pts[pts.length - 1] || { v: t.total, now: true });
    renderLineChart(document.getElementById('ovChart'), pts, { onScrub: (p) => setHead(p), onLeave: () => setHead(pts[pts.length - 1]) });
    renderRanges(document.getElementById('ovRanges'), 'ov', drawOv, all);
  }
  if (sliceRange(all, STATE.range.ov).length < 2) STATE.range.ov = 'MAX';
  drawOv();

  // KPI's
  const pct = (v) => t.total > 0 ? fmtPctPlain(v / t.total * 100) + ' van totaal' : '';
  const lastSnap = [...(STATE.data.snapshots || [])].sort((a, b) => a.date.localeCompare(b.date)).filter(s => isoToT(s.date) < new Date().setHours(0, 0, 0, 0)).pop();
  const sinceSnap = lastSnap ? t.total - snapValue(lastSnap) : null;
  const kpis = [
    { label: 'Belegd', dot: '--c-etf', value: fmtEUR.format(t.posTotal), blur: true, sub: pct(t.posTotal) },
    { label: 'Cash', dot: '--c-cash', value: fmtEUR.format(t.cashTotal), blur: true, sub: pct(t.cashTotal) },
    { label: 'Sinds start', value: fmtSigned(t.gain), blur: true, cls: t.gain >= 0 ? 'gain' : 'loss', sub: fmtPct(t.gainPct) },
    lastSnap
      ? { label: `Sinds ${fmtShortDate(lastSnap.date)}`, value: fmtSigned(sinceSnap), blur: true, cls: sinceSnap >= 0 ? 'gain' : 'loss', sub: fmtPct(snapValue(lastSnap) ? sinceSnap / snapValue(lastSnap) * 100 : 0) }
      : { label: 'Posities', value: String(t.positions.length), sub: 'in deze weergave' },
  ];
  document.getElementById('kpis').innerHTML = kpis.map(k => `<div class="kpi">
      <div class="kpi-label">${k.dot ? `<span class="kpi-dot" style="background:var(${k.dot})"></span>` : ''}${k.label}</div>
      <div class="kpi-value num ${k.cls || ''}"><span class="${k.blur ? blurCls() : ''}">${k.value}</span></div>
      <div class="kpi-sub">${k.sub}</div></div>`).join('');

  renderAllocation(t);

  // posities
  const posEl = document.getElementById('positionsList');
  document.getElementById('posCount').textContent = t.positions.length || '';
  const sorted = [...t.positions].sort((a, b) => b.liveValue - a.liveValue);
  const posRow = p => {
    const gain = p.liveValue - p.totalCost;
    const gainPct = p.totalCost > 0 ? (gain / p.totalCost) * 100 : 0;
    const potTxt = '';
    return `<div class="row">
      <span class="avatar" style="background:${assetColor(p.assetClass)}">${positionGlyph(p)}</span>
      <div class="row-main">
        <div class="row-name">${shortName(p.name)}</div>
        <div class="row-sub">${fmtNum(p.shares, 0, 8)} st. · GAK ${fmtNum(p.avgCost)}${potTxt}</div>
      </div>
      <div class="row-value">
        <div class="row-amount num"><span class="${blurCls()}">${fmtEUR.format(p.liveValue)}</span></div>
        <div class="row-gain ${gain >= 0 ? 'gain' : 'loss'}"><span class="${blurCls()}">${gain >= 0 ? '+' : '−'}€${Math.round(Math.abs(gain)).toLocaleString('nl-BE')}</span> · ${fmtPct(gainPct)}</div>
      </div></div>`;
  };
  if (!sorted.length) posEl.innerHTML = '<div class="empty">Geen beleggingen in deze weergave.</div>';
  else if (STATE.pot !== 'alles') posEl.innerHTML = sorted.map(posRow).join('');
  else posEl.innerHTML = [['mijn', 'Mich'], ['gezin', 'Gezin']].map(([pot, lbl]) => {
    const g = sorted.filter(p => (p.pot === 'gezin' ? 'gezin' : 'mijn') === pot);
    if (!g.length) return '';
    const tot = g.reduce((a, p) => a + p.liveValue, 0);
    return `<div class="pos-group"><span>${lbl}</span><span class="num ${blurCls()}">${fmtEUR.format(tot)}</span></div>` + g.map(posRow).join('');
  }).join('');

  renderCashList(t);

  // recent
  const recentEl = document.getElementById('recentList');
  const recent = [...(STATE.data.transactions || [])].filter(txPotMatches).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 5);
  recentEl.innerHTML = recent.length ? '' : '<div class="empty">Nog geen transacties.</div>';
  for (const tx of recent) recentEl.appendChild(renderTxRow(tx, true));
}

// vriendelijke namen voor de positiekeuze
function posLabel(p) {
  if (p.assetClass === 'bitcoin') return 'Bitcoin';
  if (p.assetClass === 'zilver') return 'Zilver';
  const kind = /bond|aggregate|obligat/i.test(p.name) ? 'Obligaties' : 'Aandelen';
  return `${kind} ${p.pot === 'gezin' ? 'Gezin' : 'Mich'}`;
}
function posOrder(p) {
  const l = posLabel(p);
  return ['Aandelen Mich', 'Aandelen Gezin', 'Obligaties Mich', 'Obligaties Gezin', 'Bitcoin', 'Zilver'].indexOf(l) + 1 || 99;
}
const shortName = (n) => n.replace(/\s*UCITS\s*ETF.*$/i, '').replace(/\s*\((Acc|Dist)\)\s*$/i, '').replace(/\s+ETP$/i, '').trim();
function positionGlyph(p) {
  if (p.assetClass === 'bitcoin') return '₿';
  if (p.assetClass === 'zilver') return 'Ag';
  if (/bond|aggregate|obligat/i.test(p.name)) return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 4 6v6c0 4.5 3.4 8.2 8 9 4.6-.8 8-4.5 8-9V6z"/></svg>';
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z"/></svg>';
}

function formatMoneyBig(total) {
  const parts = fmtEUR.formatToParts(total);
  let whole = '', cents = '', seenDecimal = false;
  for (const part of parts) {
    if (part.type === 'decimal') { seenDecimal = true; continue; }
    if (seenDecimal && part.type === 'fraction') cents = part.value;
    else if (!seenDecimal) whole += part.value;
  }
  return `<span class="${blurCls()}">${whole}<span class="cents">,${cents}</span></span>`;
}

// ---------- Verdeling als donut ----------
function renderAllocation(t) {
  const el = document.getElementById('alloc');
  const order = ['cash', 'etf', 'bitcoin', 'zilver'];
  const classes = Object.entries(t.byClass).filter(([, v]) => v > 0.004).sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
  if (!classes.length || t.total <= 0) { el.innerHTML = '<div class="empty">Niets om te tonen.</div>'; return; }
  const R = 70, C = 2 * Math.PI * R, GAP = classes.length > 1 ? 3 : 0;
  let acc = 0, segs = '';
  classes.forEach(([cls, val], i) => {
    const frac = val / t.total;
    const len = Math.max(frac * C - GAP, 1.5);
    segs += `<circle class="donut-seg" data-i="${i}" r="${R}" cx="90" cy="90" stroke="${assetColor(cls)}"
      stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}" stroke-dashoffset="${(-acc * C - GAP / 2).toFixed(2)}"/>`;
    acc += frac;
  });
  const compact = new Intl.NumberFormat('nl-BE', { notation: 'compact', maximumFractionDigits: 1 }).format(t.total);
  el.innerHTML = `<div class="donut"><svg viewBox="0 0 180 180">${segs}</svg>
      <div class="donut-center"><div class="donut-center-label" id="dcLabel">${classes.length} klassen</div><div class="donut-center-value" id="dcValue"><span class="${blurCls()}">€ ${compact}</span></div></div></div>
    <div class="legend">${classes.map(([cls, val], i) => `<button class="legend-row" data-i="${i}">
      <span class="legend-dot" style="background:${assetColor(cls)}"></span><span>${ASSET_LABELS[cls] || cls}</span>
      <span class="legend-amt num"><span class="${blurCls()}">${fmtEUR.format(val)}</span></span>
      <span class="legend-pct num">${fmtPctPlain(val / t.total * 100)}</span></button>`).join('')}</div>`;
  const donut = el.querySelector('.donut');
  const dcL = el.querySelector('#dcLabel'), dcV = el.querySelector('#dcValue');
  const focus = (i) => {
    donut.classList.toggle('has-focus', i != null);
    el.querySelectorAll('.donut-seg,.legend-row').forEach(n => n.classList.toggle('is-focus', i != null && n.dataset.i == i));
    if (i == null) { dcL.textContent = `${classes.length} klassen`; dcV.innerHTML = `<span class="${blurCls()}">€ ${compact}</span>`; return; }
    const [cls, val] = classes[i];
    dcL.textContent = ASSET_LABELS[cls] || cls; dcV.textContent = fmtPctPlain(val / t.total * 100);
  };
  el.querySelectorAll('.donut-seg,.legend-row').forEach(n => {
    n.addEventListener('pointerenter', () => focus(+n.dataset.i));
    n.addEventListener('pointerleave', () => focus(null));
    n.addEventListener('click', () => focus(donut.classList.contains('has-focus') && n.classList.contains('is-focus') ? null : +n.dataset.i));
  });
}

// ---------- Cash per rekening ----------
const BANK_MONO = { saxo: 'S', traderepublic: 'TR', belfius: 'B', medirect: 'MD', crelan: 'C' };
function renderCashList(t) {
  const el = document.getElementById('cashList');
  const mijnA = STATE.data.accounts.mijn || {}, gezinA = STATE.data.accounts.gezin || {};
  const showMijn = STATE.pot !== 'gezin', showGezin = STATE.pot !== 'mijn';
  const md = ['medirect-zicht', 'medirect-spaar', 'medirect-limietorders'];
  const banks = [
    { key: 'saxo', label: 'Saxo', mijn: mijnA.saxo, gezin: gezinA.saxo },
    { key: 'traderepublic', label: 'Trade Republic', mijn: mijnA.traderepublic, gezin: gezinA.traderepublic },
    { key: 'belfius', label: 'Belfius', mijn: mijnA.belfius, gezin: gezinA.belfius },
    { key: 'medirect', label: 'MeDirect', mijn: md.some(k => mijnA[k] != null) ? md.reduce((s, k) => s + (mijnA[k] || 0), 0) : undefined, gezin: gezinA.medirect,
      detail: [['Zicht', mijnA['medirect-zicht']], ['Spaar', mijnA['medirect-spaar']], ['Limietorders', mijnA['medirect-limietorders']]].filter(d => d[1] != null && STATE.pot === 'mijn') },
    { key: 'crelan', label: 'Crelan', mijn: mijnA.crelan, gezin: gezinA.crelan },
  ].map(b => ({ ...b, total: (showMijn ? b.mijn || 0 : 0) + (showGezin ? b.gezin || 0 : 0),
    present: (showMijn && b.mijn != null) || (showGezin && b.gezin != null) }))
   .filter(b => b.present).sort((a, b) => b.total - a.total);
  document.getElementById('cashCount').textContent = banks.length || '';
  const bl = blurCls();
  el.innerHTML = banks.map(b => {
    const parts = [];
    if (STATE.pot === 'alles') {
      if (b.mijn != null) parts.push(`<span class="nw">Mijn <span class="${bl}">${fmtEUR.format(b.mijn)}</span></span>`);
      if (b.gezin != null) parts.push(`<span class="nw">Gezin <span class="${bl}">${fmtEUR.format(b.gezin)}</span></span>`);
    }
    let sub = parts.join(' · ') || (STATE.pot === 'gezin' ? 'Gezin' : 'Mijn');
    if (b.detail?.length) sub += '<br>' + b.detail.map(([l, v]) => `<span class="nw">${l} <span class="${bl}">${fmtEUR.format(v)}</span></span>`).join(' · ');
    return `<div class="row"><span class="avatar avatar-neutral">${BANK_MONO[b.key] || b.label[0]}</span>
      <div class="row-main"><div class="row-name">${b.label}</div><div class="row-sub wrap">${sub}</div></div>
      <div class="row-value"><div class="row-amount num"><span class="${bl}">${fmtEUR.format(b.total)}</span></div>
      <div class="row-sub">${t.cashTotal > 0 ? fmtPctPlain(b.total / t.cashTotal * 100) : ''}</div></div></div>`;
  }).join('') + `<div class="row-total"><span>Totaal cash</span><span class="num"><span class="${bl}">${fmtEUR.format(t.cashTotal)}</span></span></div>`;
}

function txIcon(type) {
  if (type === 'transfer') return '⇄';
  if (type === 'cash') return '€';
  if (type === 'buy') return '↓';
  if (type === 'sell') return '↑';
  if (type === 'delete') return ICONS.trash;
  if (type === 'snapshot') return '◷';
  return '+';
}
function txDescription(tx) {
  if (tx.type === 'transfer') return `Verplaatsing: ${ACCOUNT_LABELS[tx.from?.account] || tx.from?.account} → ${ACCOUNT_LABELS[tx.to?.account] || tx.to?.account}`;
  if (tx.type === 'buy') return `Koop ${tx.quantity}× ${tx.position}`;
  if (tx.type === 'sell') return `Verkoop ${tx.quantity}× ${tx.position}`;
  if (tx.type === 'cash') return `${CASH_KINDS[tx.kind]?.label || 'Cash'} · ${ACCOUNT_LABELS[tx.account] || tx.account}`;
  if (tx.type === 'snapshot') return `Momentopname toevoegen${tx.note ? ' · ' + tx.note : ''}`;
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
      <div class="row-sub">${fmtDate(tx.date)}</div>
    </div>
    ${amt != null ? `<div class="row-amount num ${amt >= 0 ? 'gain' : ''}"><span class="${blurCls()}">${fmtSigned(amt)}</span></div>` : ''}`;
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
  if (tx.type === 'delete' || tx.type === 'snapshot') return true;
  return !tx.pot || tx.pot === STATE.pot;
}
const POT_SUFFIX = { alles: '', mijn: ' · Mijn', gezin: ' · Gezin' };

// ---------- Historiek-grafiek (momentopnamen, volgens Alles/Mijn/Gezin) ----------
const fmtCompactEUR = (v) => '€ ' + new Intl.NumberFormat('nl-BE', { notation: 'compact', maximumFractionDigits: 1 }).format(v);
const fmtShortDate = (iso) => {
  const d = new Date(iso + 'T00:00:00');
  return d.toLocaleDateString('nl-BE', { day: 'numeric', month: 'short' }) + " '" + String(d.getFullYear()).slice(2);
};

function renderSnapshotChart() {
  document.getElementById('chartTitle').textContent = 'Momentopnamen' + (POT_SUFFIX[STATE.pot] || '');
  const all = seriesFor(STATE.pot, false);
  const amountEl = document.getElementById('histAmount'), gainEl = document.getElementById('histGain');
  function draw() {
    const pts = sliceRange(all, STATE.range.hist);
    const first = pts[0], last = pts[pts.length - 1];
    const setHead = (p, isLast) => {
      if (!p) { amountEl.textContent = '—'; gainEl.innerHTML = ''; return; }
      amountEl.innerHTML = formatMoneyBig(p.v);
      gainEl.innerHTML = pts.length >= 2 ? gainLine(p.v - first.v, first.v, (isLast ? 'op ' : 'op ') + fmtChartDate(p.t)) : '';
    };
    setHead(last, true);
    renderLineChart(document.getElementById('snapshotChart'), pts, { onScrub: (p) => setHead(p), onLeave: () => setHead(last, true) });
    renderRanges(document.getElementById('histRanges'), 'hist', draw, all);
  }
  if (sliceRange(all, STATE.range.hist).length < 2) STATE.range.hist = 'MAX';
  draw();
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
  const snapsAll = [...(STATE.data.snapshots || [])].sort((a, b) => a.date.localeCompare(b.date));
  const metaEl = document.getElementById('histMeta');
  if (metaEl) {
    const last = snapsAll[snapsAll.length - 1];
    const n = new Date(); const next = new Date(n.getFullYear(), n.getMonth() + 1, 1);
    const fmt = d => d.toLocaleDateString('nl-BE', { day: 'numeric', month: 'short', year: 'numeric' });
    metaEl.textContent = (last ? `Laatste momentopname: ${fmt(new Date(last.date + 'T00:00:00'))}` : 'Nog geen momentopname') + ` · volgende: ${fmt(next)}`;
  }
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

function openDrawer(html, compact = false) {
  drawerEl.classList.toggle('drawer-compact', compact);
  drawerEl.innerHTML = html;
  overlayEl.classList.add('open');
  drawerEl.classList.add('open');
  drawerEl.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', closeDrawer));
}

function openActionSheet() {
  const opt = (id, icon, title, sub) => `<button class="sheet-option" data-act="${id}"><span class="avatar">${icon}</span>
    <span><div class="sheet-option-title">${title}</div><div class="sheet-option-sub">${sub}</div></span></button>`;
  openDrawer(`
    <div class="drawer-head"><strong>Nieuw</strong><button class="icon-btn" data-close aria-label="Sluiten">✕</button></div>
    <div class="drawer-body"><div class="sheet-options">
      ${opt('trade', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17l6-6 4 4 8-8"/><path d="M14 7h7v7"/></svg>', 'Aan- of verkoop', 'ETF, bitcoin, zilver…')}
      ${opt('cash', '€', 'Rente of cash bij/af', 'Rente, dividend, storting, opname, kosten')}
      ${opt('transfer', '⇄', 'Cash verplaatsen', 'Tussen rekeningen of tussen Mijn en Gezin')}
      ${opt('snapshot', '◷', 'Momentopname toevoegen', 'Handmatige extra meting voor Historiek')}
    </div></div>`, true);
  drawerEl.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', () => {
    const a = b.dataset.act;
    if (a === 'trade') openLogDrawer();
    else if (a === 'cash') openCashDrawer();
    else if (a === 'snapshot') openSnapshotDrawer();
    else openTransferDrawer();
  }));
}

function openSnapshotDrawer() {
  const today = new Date().toISOString().slice(0, 10);
  openDrawer(`
    <div class="drawer-head"><strong>Momentopname toevoegen</strong><button class="icon-btn" data-close>✕</button></div>
    <div class="drawer-body">
      <p style="color:var(--text-2);font-size:13px;margin:0 0 12px">Claude leest dan de live standen op Yahoo Finance af en voegt een extra meetpunt toe aan Historiek, los van de automatische op de 1e van de maand.</p>
      <div class="field"><label>Datum</label><input type="date" id="sDate" value="${today}" max="${today}"></div>
      <div class="field"><label>Notitie (optioneel)</label><input type="text" id="sNote" placeholder="bv. na storting"></div>
      <button class="btn btn-primary btn-full" id="sNext">Volgende</button>
    </div>`, true);
  document.getElementById('sNext').addEventListener('click', () => {
    const date = document.getElementById('sDate').value || today;
    const note = document.getElementById('sNote').value.trim();
    const req = { id: genId('snap'), type: 'snapshot', date, note };
    addPending(req);
    showClaudeStep(req, drawerEl.querySelector('.drawer-body'));
  });
}

function openTransferDrawer() {
  const accounts = getAccountsFlat();
  const options = accounts.map(a => `<option value="${a.pot}:${a.key}">${a.label} · ${a.pot === 'mijn' ? 'Mijn' : 'Gezin'} (${fmtEUR.format(a.amount)})</option>`).join('');
  openDrawer(`
    <div class="drawer-head"><strong>Cash verplaatsen</strong><button class="icon-btn" data-close>✕</button></div>
    <div class="drawer-body">
      <div class="drawer-steps" id="stepIndicator">1 Invullen — 2 Verwerken</div>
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
    submitDirect(req);
  });
}


// ---------- Transactie uit PDF/screenshot halen (lokaal, niets wordt verstuurd) ----------
function loadScriptOnce(src) {
  return new Promise((res, rej) => {
    if (document.querySelector(`script[src="${src}"]`)) return res();
    const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('laden mislukt'));
    document.head.appendChild(s);
  });
}
async function extractDocText(file, onStatus) {
  if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
    onStatus('PDF lezen…');
    const pdfjs = await import('https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs';
    const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
    let out = '';
    for (let i = 1; i <= Math.min(doc.numPages, 4); i++) {
      const tc = await (await doc.getPage(i)).getTextContent();
      // regels reconstrueren op basis van y-positie
      const rows = {};
      tc.items.forEach(it => { const y = Math.round(it.transform[5]); (rows[y] = rows[y] || []).push(it); });
      Object.keys(rows).sort((a, b) => b - a).forEach(y => {
        out += rows[y].sort((a, b) => a.transform[4] - b.transform[4]).map(it => it.str).join(' ') + '\n';
      });
    }
    if (out.replace(/\s/g, '').length > 30) return out;
    throw new Error('Deze PDF bevat geen leesbare tekst (scan). Neem er een screenshot van.');
  }
  onStatus('Screenshot lezen… (eerste keer even geduld)');
  await loadScriptOnce('https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js');
  const worker = await Tesseract.createWorker('nld');
  try { const r = await worker.recognize(file); return r.data.text; }
  finally { worker.terminate(); }
}
function parseNum(s) {
  if (s == null) return null;
  s = String(s).replace(/[€\s]|EUR/gi, '').replace(/[Oo](?=\d)|(?<=\d)[Oo]/g, '0');
  if (!/\d/.test(s)) return null;
  const lc = s.lastIndexOf(','), ld = s.lastIndexOf('.');
  if (lc > -1 && ld > -1) s = lc > ld ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (lc > -1) s = /,\d{3}$/.test(s) && (s.match(/,/g) || []).length > 1 ? s.replace(/,/g, '') : s.replace(/\./g, '').replace(',', '.');
  else if (ld > -1 && (s.match(/\./g) || []).length > 1) s = s.replace(/\./g, '');
  else if (ld > -1 && /^\d{1,3}\.\d{3}$/.test(s)) s = s.replace('.', ''); // 9.968 → 9968 (BE-duizendtal)
  const v = parseFloat(s.replace(/[^\d.\-]/g, ''));
  return isFinite(v) ? v : null;
}
const NUM = '[-−]?€?\\s?\\d[\\d.,]*';
function findAfter(text, labels) {
  for (const l of labels) {
    const m = text.match(new RegExp('(?:' + l + ')[^\\n\\d€-]{0,40}(' + NUM + ')(?![\\d.,]*\\s?%)', 'i'));
    if (m) { const v = parseNum(m[1].replace('−', '-')); return v == null ? null : Math.abs(v); }
  }
  return null;
}
const MAANDEN = { jan: 1, feb: 2, mrt: 3, maa: 3, mar: 3, apr: 4, mei: 5, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, okt: 10, oct: 10, nov: 11, dec: 12 };
function parseTradeText(text) {
  const t = text.replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\b([A-Z])\$(?=\d{6})/g, '$1S').replace(/\b([A-Z]{2})O(?=\d)/g, '$1' + '0');
  const r = { raw: t };
  if (/\b(verkoop|verkocht|verkopen|sell|sold|vente)\b/i.test(t)) r.type = 'sell';
  else if (/\b(koop|aankoop|gekocht|buy|bought|achat)\b/i.test(t)) r.type = 'buy';
  // alle datums verzamelen en de vroegste nemen (een rapport-/afdrukdatum ligt altijd later)
  const dates = [];
  for (const m of t.matchAll(/\b(20\d{2})-(\d{2})-(\d{2})\b/g)) dates.push(`${m[1]}-${m[2]}-${m[3]}`);
  for (const m of t.matchAll(/\b(\d{1,2})[\/.\-](\d{1,2})[\/.\-](20\d{2})\b/g)) dates.push(`${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`);
  for (const m of t.matchAll(/\b(\d{1,2})[\s\-.\/]([a-z]{3})[a-z]*\.?[\s\-.\/](20\d{2})\b/gi)) { const mo = MAANDEN[m[2].toLowerCase()]; if (mo) dates.push(`${m[3]}-${String(mo).padStart(2, '0')}-${m[1].padStart(2, '0')}`); }
  const valid = dates.filter(x => !isNaN(new Date(x)));
  if (valid.length) r.date = valid.sort()[0];
  const isin = t.match(/\b([A-Z]{2}[A-Z0-9]{9}\d)\b/); if (isin) r.isin = isin[1];
  const qx = t.match(/(\d[\d.,]*)\s*(?:[x×]|@)\s*€?\s*(\d[\d.,]*)/i);
  if (qx) { r.qty = parseNum(qx[1]); r.price = parseNum(qx[2]); }
  r.qty = findAfter(t, ['totale hoeveelheid', 'hoeveelheid', 'aantal', 'quantity', 'stuks', 'quantité']) ?? r.qty;
  if (r.qty == null) { const m = t.match(/\b(?:aankoop|verkoop|koop|buy|sell|bought|sold)\s+(\d[\d.,]*)\s+(?:st\.?\s+|stuks\s+)?[A-Za-z]/i); if (m) r.qty = parseNum(m[1]); }
  r.price = findAfter(t, ['koers', 'prijs per', 'uitvoeringsprijs', 'price', 'cours']) ?? r.price;
  // bedragen waarvan het label op dezelfde regel staat (PDF)
  const lTotal = findAfter(t, ['totaal', 'nettobedrag', 'netto bedrag', 'te betalen', 'total', 'montant net']);
  const lGross = findAfter(t, ['aandeelbedrag', 'brutobedrag', 'bruto bedrag', 'waarde transactie']);
  const lCosts = findAfter(t, ['totale kosten', 'kosten totaal', 'total costs']);
  const comm = findAfter(t, ['commissie', 'makelaarsloon', 'commission', 'transactiekosten']);
  const tob = findAfter(t, ['beurstaks[^\\n]*?%?', 'taks op beursverrichtingen', 'tob\\b', 'stock exchange tax']);
  if (/saxo/i.test(t) || /klant-?id/i.test(t) || /aandeelbedrag|boekingsbedrag/i.test(t)) r.broker = 'saxo';
  else if (/trade ?republic/i.test(t)) r.broker = 'traderepublic';
  else if (/medirect/i.test(t) || (/naam rekening/i.test(t) && /account number/i.test(t))) r.broker = 'medirect';
  else if (/crelan/i.test(t)) r.broker = 'crelan'; else if (/belfius/i.test(t)) r.broker = 'belfius';
  if (r.broker === 'medirect') { if (/\bgezin\b/i.test(t)) r.pot = 'gezin'; else if (/\bbeleggingen\b/i.test(t)) r.pot = 'mijn'; }
  if (['saxo', 'traderepublic', 'belfius'].includes(r.broker)) r.pot = 'mijn';
  const acc = t.match(/\b(\d[\d ]{8,}\d)\b/g);
  const accNo = (acc || []).map(a => a.replace(/\s/g, '')).find(a => a.length >= 10 && a.length <= 20);
  r.hint = [r.broker || '', accNo ? accNo.slice(-4) : ''].join('|');

  // alle bedragen in de tekst (labels en waarden staan in screenshots vaak in aparte blokken)
  const amounts = [...new Set([...t.matchAll(/€\s?-?(\d[\d.,]*\d|\d)|-?(\d[\d.,]*\d|\d)\s?(?:€|EUR)\b/g)].map(m => parseNum(m[1] || m[2])).filter(v => v > 0))];
  const near = (a, b, tol) => Math.abs(a - b) <= tol;
  if (r.price > 0) for (let i = amounts.length - 1; i >= 0; i--) if (Math.abs(amounts[i] - r.price) < 1e-9) amounts.splice(i, 1);
  const sign = r.type === 'sell' ? -1 : 1;
  let gross = lGross, total = lTotal, fees = lCosts ?? ((comm != null || tob != null) ? Math.abs(comm || 0) + Math.abs(tob || 0) : null);
  if (r.qty > 0 && r.price > 0 && gross == null) {
    const G = r.qty * r.price;
    gross = amounts.find(a => near(a, G, Math.max(0.05, G * 0.003))) ?? null;
    if (gross == null && total == null) gross = G;
  }
  if (gross != null && total == null && fees == null) {
    const others = amounts.filter(a => !near(a, gross, 0.005));
    const big = others.filter(a => a > gross * 0.5 && a < gross * 1.5);
    if (big.length) total = big.sort((a, b) => Math.abs(a - gross) - Math.abs(b - gross))[0];
    else {
      const small = others.filter(a => a < gross * 0.05);
      if (small.length) {
        const mx = Math.max(...small), rest = small.filter(a => a !== mx).reduce((x, y) => x + y, 0);
        fees = small.length > 1 && near(mx, rest, 0.011) ? mx : small.reduce((x, y) => x + y, 0);
      }
    }
  }
  if (total == null && gross == null && amounts.length) total = Math.max(...amounts);
  if (gross != null && total == null && fees == null) { total = gross; fees = 0; }
  if (total != null) total = Math.abs(total);
  if (gross != null && total != null && fees == null) fees = Math.round(sign * (total - gross) * 100) / 100;
  if (gross != null && fees != null && total == null) total = Math.round((gross + sign * fees) * 100) / 100;
  if (fees != null && fees < 0) { gross = total; fees = 0; } // getoonde koers afgerond → kosten zitten al in het totaal
  if (r.qty > 0 && gross > 0) { const p = +(gross / r.qty).toFixed(6); if (!(r.price > 0) || Math.abs(p - r.price) > 1e-9) r.priceDerived = true; r.price = p; }
  else if (r.qty > 0 && total > 0 && !(r.price > 0)) { r.price = +((total - sign * (fees || 0)) / r.qty).toFixed(6); r.priceDerived = true; }
  r.total = total; r.fees = fees == null ? null : Math.round(fees * 100) / 100;
  if (r.qty > 0 && r.price > 0 && r.total > 0) {
    const calc = r.qty * r.price + sign * (r.fees || 0);
    r.mismatch = Math.abs(calc - r.total) > 0.05 ? calc : null;
  }
  r.text = t.toLowerCase();
  return r;
}
function matchPosition(r, positions) {
  const cands = positions.filter(p =>
    (r.isin && p.isin && p.isin === r.isin) ||
    (p.name && r.text && r.text.includes(p.name.toLowerCase().split(' ').slice(0, 3).join(' '))));
  const byKeyword = () => positions.filter(p => {
    const c = p.assetClass, n = (p.name || '').toLowerCase();
    if (/acwi/.test(r.text)) return /acwi/.test(n);
    if (/aggregate|bond|obligat/.test(r.text)) return /bond|aggregate/.test(n);
    if (/bitcoin/.test(r.text)) return c === 'bitcoin';
    if (/silver|zilver/.test(r.text)) return c === 'zilver';
    return false;
  });
  const list = cands.length ? cands : byKeyword();
  return list;
}
function docHintMap() { try { return JSON.parse(localStorage.getItem('vermogen_dochints') || '{}'); } catch (e) { return {}; } }
function saveDocHint(hint, acct) { if (!hint || hint === '||') return; const m = docHintMap(); m[hint] = acct; try { localStorage.setItem('vermogen_dochints', JSON.stringify(m)); } catch (e) {} }

function openLogDrawer() {
  const positions = STATE.data.positions || [];
  const accounts = getAccountsFlat();
  const ordered = [...positions].sort((a, b) => posOrder(a) - posOrder(b));
  const posChoices = ordered.map(p => `<button type="button" class="choice" data-id="${p.id}">
      <span class="choice-dot" style="background:${assetColor(p.assetClass)}"></span><span>${posLabel(p)}</span></button>`).join('');
  const acctOptions = accounts.map(a => `<option value="${a.pot}:${a.key}">${a.label} · ${a.pot === 'mijn' ? 'Mijn' : 'Gezin'}</option>`).join('');
  openDrawer(`
    <div class="drawer-head"><strong>Transactie loggen</strong><button class="icon-btn" data-close>✕</button></div>
    <div class="drawer-body">
      <div id="step1">
        <label class="btn btn-full doc-btn" for="lDoc">📄 Uit PDF of screenshot</label>
        <input type="file" id="lDoc" accept="image/*,application/pdf" multiple hidden>
        <div id="lDocStatus" class="doc-status" hidden></div>
        <div class="segmented2" id="buySell"><button class="active" data-t="buy">Koop</button><button data-t="sell">Verkoop</button><button data-t="cash">Cash</button></div>
        <div class="field"><label>Positie</label>
          <div class="choices" id="lPosChoices">${posChoices}</div>
          <input type="hidden" id="lPos" value="${ordered[0]?.id || '__new'}">
          <div class="choice-info" id="lPosInfo"></div>
          <button type="button" class="link-btn" id="lNewPosBtn">+ Andere/nieuwe positie</button>
        </div>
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
      <div id="step2" hidden></div>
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
  function selectPos(id) {
    lPos.value = id;
    drawerEl.querySelectorAll('#lPosChoices .choice').forEach(c => c.classList.toggle('active', c.dataset.id === id));
    newPosFields.hidden = id !== '__new';
    document.getElementById('lNewPosBtn').hidden = id === '__new';
    const p = positions.find(x => x.id === id);
    const info = document.getElementById('lPosInfo');
    if (p) {
      const price = p.price;
      info.innerHTML = `${p.name} · ${p.ticker}<br>In bezit: ${fmtNum(p.shares, 0, 8)} st. · GAK ${fmtNum(p.avgCost)}${price ? ' · koers ' + fmtNum(price) : ''}`;
      lPrice.placeholder = price ? String(price) : '';
      // rekening mee laten volgen met de pot van de positie
      const [ap] = lAcct.value.split(':');
      if (ap !== p.pot) { const i = accounts.findIndex(a => a.pot === p.pot); if (i >= 0) lAcct.selectedIndex = i; }
    } else info.textContent = '';
    validate();
  }
  drawerEl.querySelectorAll('#lPosChoices .choice').forEach(c => c.addEventListener('click', () => selectPos(c.dataset.id)));
  document.getElementById('lNewPosBtn').addEventListener('click', () => selectPos('__new'));
  setTimeout(() => selectPos(lPos.value), 0);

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

  let docHint = null;
  const docStatus = document.getElementById('lDocStatus');
  const mark = (el) => { el.classList.add('doc-filled'); };
  document.getElementById('lDoc').addEventListener('change', async (ev) => {
    const files = [...ev.target.files]; ev.target.value = '';
    if (!files.length) return;
    docStatus.hidden = false; docStatus.className = 'doc-status';
    drawerEl.querySelectorAll('.doc-filled').forEach(e => e.classList.remove('doc-filled'));
    try {
      let text = '';
      for (const [i, f] of files.entries()) text += '\n' + await extractDocText(f, (m) => { docStatus.textContent = m + (files.length > 1 ? ` (${i + 1}/${files.length})` : ''); });
      const r = parseTradeText(text);
      const notes = [];
      if (r.type) { const b = drawerEl.querySelector(`#buySell [data-t="${r.type}"]`); b.click(); mark(b); }
      else notes.push('koop of verkoop');
      if (r.qty > 0) { lQty.value = r.qty; mark(lQty); } else notes.push('aantal');
      if (r.price > 0) { lPrice.value = r.price; mark(lPrice); } else notes.push('koers');
      if (r.fees != null) { lFees.value = r.fees; mark(lFees); }
      if (r.date) { lDate.value = r.date; mark(lDate); } else notes.push('datum');
      docHint = r.hint;
      const remembered = docHintMap()[r.hint];
      const matches = matchPosition(r, positions);
      let pos = null;
      if (remembered && remembered.pos) pos = matches.find(p => p.id === remembered.pos) || null;
      if (!pos && matches.length === 1) pos = matches[0];
      if (!pos && matches.length > 1 && r.pot) pos = matches.find(p => p.pot === r.pot) || null;
      if (pos) { selectPos(pos.id); mark(drawerEl.querySelector(`#lPosChoices [data-id="${pos.id}"]`)); }
      else notes.push(matches.length > 1 ? 'Mich of Gezin' : 'positie');
      if (remembered && remembered.acct && [...lAcct.options].some(o => o.value === remembered.acct)) { lAcct.value = remembered.acct; mark(lAcct); }
      else if (r.broker) {
        const pref = r.broker === 'medirect' && (pos ? pos.pot : r.pot) === 'mijn' ? 'mijn:medirect-zicht' : null;
        const o = [...lAcct.options].find(o => o.value === pref) || [...lAcct.options].find(o => o.value.includes(r.broker) && (!pos || o.value.startsWith(pos.pot + ':')));
        if (o) { lAcct.value = o.value; mark(lAcct); }
      }
      if (!(remembered && remembered.acct)) notes.push('rekening (cash) controleren');
      validate();
      let msg = '✓ Ingevuld uit document. Controleer alles vóór je bevestigt.';
      if (r.priceDerived) msg += ' Koers berekend uit totaal ÷ aantal.';
      if (notes.length) msg += ' Zelf invullen/nakijken: ' + notes.join(', ') + '.';
      if (r.mismatch) { msg += ` ⚠ Aantal × koers ± kosten (${fmtEUR.format(r.mismatch)}) ≠ totaal op document (${fmtEUR.format(r.total)}).`; docStatus.classList.add('warn'); }
      docStatus.textContent = msg;
    } catch (e) {
      docStatus.classList.add('warn');
      docStatus.textContent = 'Kon het document niet lezen: ' + (e.message || e) + ' Vul het manueel in.';
    }
  });

  lNext.addEventListener('click', () => {
    const qty = parseFloat(lQty.value), price = parseFloat(lPrice.value), fees = parseFloat(lFees.value || 0);
    const [ap, ak] = lAcct.value.split(':');
    const posName = lPos.value === '__new' ? document.getElementById('lNewName').value : (positions.find(p => p.id === lPos.value)?.name);
    const posTicker = lPos.value === '__new' ? document.getElementById('lNewTicker').value : (positions.find(p => p.id === lPos.value)?.ticker);
    const req = {
      id: genId(), type: txType, date: lDate.value,
      position: posName, ticker: posTicker, quantity: qty, price, fees,
      positionId: lPos.value === '__new' ? null : lPos.value,
      positionLabel: lPos.value === '__new' ? 'Nieuwe positie' : posLabel(positions.find(p => p.id === lPos.value)),
      cashAccount: ak, pot: ap, note: lNote.value || null
    };
    if (docHint) saveDocHint(docHint, { pos: lPos.value, acct: lAcct.value });
    submitDirect(req);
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
      <div class="drawer-steps">1 Invullen — 2 Verwerken</div>
      <div id="step1">
        <div class="segmented2" id="txSwitch"><button data-t="buy">Koop</button><button data-t="sell">Verkoop</button><button class="active" data-t="cash">Cash</button></div>
        <div class="field"><label>Soort</label>
          <div class="chips" id="cKind">${Object.entries(CASH_KINDS).map(([k, v], i) => `<button class="chip ${i === 0 ? 'chip-active' : ''}" data-k="${k}">${v.label}</button>`).join('')}</div>
          <div class="field-hint">Storting en opname tellen als eigen inleg (bv. loon dat binnenkomt), niet als rendement.</div>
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
    submitDirect({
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
Positie: ${req.positionLabel ? req.positionLabel + ' — ' : ''}${req.position} (${req.ticker})
Aantal: ${req.quantity}
Koers: ${req.price}
Kosten: ${fmtEUR.format(req.fees)}
Rekening: ${ACCOUNT_LABELS[req.cashAccount] || req.cashAccount} (${req.pot})
Notitie: ${req.note || '—'}
Totaalbedrag: ${fmtEUR.format(total)}`;
    jsonObj = { id: req.id, type: req.type, date: req.date, positionId: req.positionId || null, position: req.position, ticker: req.ticker, quantity: req.quantity, price: req.price, fees: req.fees, cashAccount: req.cashAccount, pot: req.pot, note: req.note };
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
  } else if (req.type === 'snapshot') {
    human = `[Vermogen-dashboard] Graag momentopname toevoegen aan Historiek
ID: ${req.id}
Type: handmatige momentopname
Datum: ${req.date}
Notitie: ${req.note || '—'}

Gelieve de live standen af te lezen op Yahoo Finance (Mijn ETF's, Gezin ETF's, Zilver, Bitcoin, Mijn cash, Gezin cash) en op basis daarvan een nieuw item toevoegen aan de 'snapshots'-array in data.json voor datum ${req.date} (mijnEtf, gezinEtf, zilver, bitcoin, mijnCash, gezinCash, totaal, groeiPct t.o.v. vorige meting, note). Verzin nooit cijfers — als Yahoo Finance niet bereikbaar is, laat dit gewoon weten.`;
    jsonObj = { id: req.id, type: 'snapshot', date: req.date, note: req.note };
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
document.getElementById('btnLog').addEventListener('click', openActionSheet);
document.getElementById('btnPlus').addEventListener('click', openActionSheet);
window.addEventListener('scroll', () => document.querySelector('.topbar').classList.toggle('is-scrolled', window.scrollY > 4), { passive: true });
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
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { checkForUpdate(); maybeAutoRefreshPrices(); } });

// ---------- Omlaag trekken om te verversen ----------
(function pullToRefresh() {
  const ind = document.createElement('div');
  ind.className = 'ptr'; ind.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>';
  document.body.appendChild(ind);
  let y0 = null, dy = 0;
  const TH = 80;
  const active = () => !document.getElementById('app').hidden && document.getElementById('drawer')?.classList.contains('open') !== true;
  window.addEventListener('touchstart', e => { y0 = (window.scrollY <= 0 && active() && e.touches.length === 1) ? e.touches[0].clientY : null; dy = 0; }, { passive: true });
  window.addEventListener('touchmove', e => {
    if (y0 == null) return;
    dy = e.touches[0].clientY - y0;
    if (dy <= 0 || window.scrollY > 0) { ind.style.opacity = 0; ind.style.transform = ''; return; }
    const d = Math.min(dy, 130) * 0.6;
    ind.style.opacity = Math.min(1, dy / TH);
    ind.style.transform = `translate(-50%, ${d}px) rotate(${dy * 2.2}deg)`;
    ind.classList.toggle('ready', dy > TH);
  }, { passive: true });
  window.addEventListener('touchend', () => {
    if (y0 != null && dy > TH && !livePriceBusy) {
      ind.classList.add('spin');
      refreshPricesLive().finally(() => { ind.classList.remove('spin', 'ready'); ind.style.opacity = 0; ind.style.transform = ''; });
      if (location.hash.startsWith('#/historiek') || location.hash.startsWith('#/planning')) { /* koersen gelden overal */ }
    } else { ind.style.opacity = 0; ind.style.transform = ''; ind.classList.remove('ready'); }
    y0 = null; dy = 0;
  }, { passive: true });
})();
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
  let rT, lastW = innerWidth;
  window.addEventListener('resize', () => { clearTimeout(rT); rT = setTimeout(() => { if (innerWidth !== lastW && STATE.data) { lastW = innerWidth; render(); } }, 150); });
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('#btnRefreshPrices');
    if (!b) return;
    b.classList.add('is-spinning');
    try { await refreshPricesLive(); } finally { document.getElementById('btnRefreshPrices')?.classList.remove('is-spinning'); }
  });
  STATE.route = location.hash.replace('#/', '') || 'overzicht';
  runFaceIdGate();
})();
