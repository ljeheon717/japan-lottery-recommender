// ── 상수 ──────────────────────────────────────────
const LOTTO = {
  loto6:    { name: 'ロト6',    max: 43, pick: 6 },
  loto7:    { name: 'ロト7',    max: 37, pick: 7 },
  miniloto: { name: 'ミニロト', max: 31, pick: 5 },
};
const MODES = [
  ['random',    '랜덤',        '아무 조건 없이 뽑아요'],
  ['frequency', '자주 나온 번호', '지금까지 많이 나온 번호를 더 잘 뽑아요'],
  ['saju',      '오행',        '오늘 일진에 맞는 번호대를 우선해요'],
  ['lucky',     '행운 번호',    '최근 3회 당첨 번호 중 하나를 섞어요. 다른 방식과 함께 고르면 가끔 들어가요'],
  ['unpopular', '남들이 덜 고르는 번호', '생일 번호와 연속 번호를 피해요. 당첨 시 나눌 사람이 적을 수 있어요'],
];
const HIST_KEY = 'lotteryHistory';   // 기존 저장 이력과 호환
const PREF_KEY = 'lotteryPrefs';
const MAX_EXCLUDED = 10;             // recommender.py와 같은 값

const $  = id => document.getElementById(id);
const $$ = sel => document.querySelectorAll(sel);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

// ── 상태 ──────────────────────────────────────────
function readStore(key) {
  try { return JSON.parse(localStorage.getItem(key)) || {}; } catch { return {}; }
}
function writeStore(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
}
const prefs = readStore(PREF_KEY);
let type  = LOTTO[prefs.type] ? prefs.type : 'loto6';
let count = [1, 3, 5, 10].includes(prefs.count) ? prefs.count : 1;
let modes = new Set((Array.isArray(prefs.modes) ? prefs.modes : []).filter(m => MODES.some(x => x[0] === m)));
if (!modes.size) modes.add('random');
let tab = 'generate';
let spread = prefs.spread === true;
const fixed = new Set();
const excluded = new Set();
const mine  = new Set();
const drawCache = {};
const winCache  = {};
const savePrefs = () => writeStore(PREF_KEY, { type, count, modes: [...modes], spread, listView });

// ── 공통 ──────────────────────────────────────────
let toastTimer;
function toast(text, undo) {
  const el = $('toast'), btn = el.querySelector('button');
  el.querySelector('span').textContent = text;
  btn.hidden = !undo;
  btn.onclick = () => { el.classList.remove('show'); undo(); };
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), undo ? 6000 : 2500);
}
const loading = text => `<div class="message"><span class="spinner"></span>${text}</div>`;
const ball = (n, cls = '') => `<span class="ball ${cls}">${Number(n)}</span>`;
const bonusBalls = list => `<span class="bonus-set" role="group" aria-label="보너스 번호"><span class="plus">+</span>${list.map(n => ball(n, 'bonus')).join('')}</span>`;
const press = (btn, on) => btn.setAttribute('aria-pressed', on);

async function api(url, options) {
  const res = await fetch(url, options);
  if (!res.ok) throw new Error(`서버 오류 ${res.status}`);
  return res.json();
}

function today() {
  const d = new Date();
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(v => String(v).padStart(2, '0')).join('-');
}

// 서버가 실시간 조회에 실패하면 오래된 샘플로 회차를 계산하므로, 지난 날짜의 회차는 쓰지 않는다
function validDraw(draw) {
  if (!draw || !draw.round || !draw.draw_date) return null;
  const age = (new Date(today()) - new Date(draw.draw_date)) / 86400000;
  return age <= 3 ? draw : null;
}

async function loadDraw(t) {
  if (!drawCache[t]) {
    try { drawCache[t] = validDraw((await api(`/api/draw/${t}`)).draw); } catch { /* 아래에서 안내 */ }
  }
  return drawCache[t] || null;
}

async function showDraw() {
  const t = type;
  $('draw-line').textContent = '다음 추첨 확인 중…';
  $('hist-round-input').value = '';
  const draw = await loadDraw(t);
  if (t !== type) return;
  $('draw-line').innerHTML = draw
    ? `다음 추첨 <b>${esc(draw.draw_date.slice(5).replace('-', '/'))} (${esc(draw.weekday)})</b> · 제${esc(draw.round)}회`
    : '다음 추첨 정보를 불러오지 못했어요';
  if (draw && !$('hist-round-input').value) $('hist-round-input').value = draw.round;
  updateMine();
}

// ── 숫자판 ────────────────────────────────────────
function buildGrid(el, set, limit, onChange, blocked = new Set()) {
  el.innerHTML = Array.from({ length: LOTTO[type].max }, (_, i) =>
    `<button class="num-btn" data-n="${i + 1}">${i + 1}</button>`).join('');
  const paint = () => el.querySelectorAll('.num-btn').forEach(b => {
    const on = set.has(+b.dataset.n);
    press(b, on);
    b.disabled = !on && (set.size >= limit || blocked.has(+b.dataset.n));
  });
  el.onclick = e => {
    const b = e.target.closest('.num-btn');
    if (!b) return;
    const n = +b.dataset.n;
    set.has(n) ? set.delete(n) : set.add(n);
    paint(); onChange();
  };
  paint(); onChange();
  return paint;
}
const sorted = set => [...set].sort((a, b) => a - b);

let paintFixed, paintExcluded;
function updatePicks() {
  for (const [id, set] of [['fixed', fixed], ['excluded', excluded]]) {
    $(`${id}-summary`).textContent = set.size ? sorted(set).join(', ') : '없음';
    $(`${id}-clear`).hidden = !set.size;
  }
  // 한쪽에서 고른 번호는 다른 쪽에서 고를 수 없게
  paintFixed?.(); paintExcluded?.();
}
function updateMine() {
  const need = LOTTO[type].pick;
  $('hist-hint').textContent = `번호 ${need}개를 골라 주세요 (${mine.size}/${need})`;
  $('save-hist-btn').disabled = mine.size !== need || !(+$('hist-round-input').value >= 1);
}
function buildGrids() {
  const max = LOTTO[type].pick - 1;
  $('fixed-hint').textContent = `최대 ${max}개까지 고를 수 있어요. 고른 번호는 모든 세트에 들어가요.`;
  $('excluded-hint').textContent = `최대 ${MAX_EXCLUDED}개까지 고를 수 있어요. 고른 번호는 어느 세트에도 나오지 않아요.`;
  paintFixed = paintExcluded = null;
  paintFixed = buildGrid($('fixed-grid'), fixed, max, updatePicks, excluded);
  paintExcluded = buildGrid($('excluded-grid'), excluded, MAX_EXCLUDED, updatePicks, fixed);
  buildGrid($('hist-grid'), mine, LOTTO[type].pick, updateMine);
}
$('fixed-clear').onclick = () => { fixed.clear(); updatePicks(); };
$('excluded-clear').onclick = () => { excluded.clear(); updatePicks(); };
$('hist-round-input').oninput = updateMine;

// ── 종류 · 탭 · 세트 수 ───────────────────────────
function paintType() { $$('.type-btn').forEach(b => press(b, b.dataset.type === type)); }
$$('.type-btn').forEach(btn => btn.onclick = () => {
  if (btn.dataset.type === type) return;
  type = btn.dataset.type;
  fixed.clear(); excluded.clear(); mine.clear();
  $('generate-result').innerHTML = '';
  savePrefs(); paintType(); buildGrids(); showDraw(); openTab(tab);
});

function openTab(name) {
  tab = name;
  $$('.view').forEach(v => { v.hidden = v.id !== name; });
  $$('.tab').forEach(b => b.dataset.tab === name ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
  if (name === 'results') fetchResults(1);
  if (name === 'history') renderHistory();
}
$$('.tab').forEach(btn => btn.onclick = () => { openTab(btn.dataset.tab); window.scrollTo(0, 0); });

function paintCount() {
  $$('.count-btn').forEach(b => press(b, +b.dataset.count === count));
  $('generate-btn').textContent = `${count}세트 뽑기`;
  $('spread-btn').hidden = count === 1;
  press($('spread-btn'), spread);
}
$('spread-btn').onclick = () => { spread = !spread; savePrefs(); paintCount(); };
$$('.count-btn').forEach(btn => btn.onclick = () => { count = +btn.dataset.count; savePrefs(); paintCount(); });

// ── 뽑는 방식 ─────────────────────────────────────
$('mode-list').innerHTML = MODES.map(([id, name, desc]) =>
  `<button class="mode-btn" data-mode="${id}"><i aria-hidden="true">✓</i><span><b>${name}</b><small>${desc}</small></span></button>`).join('');
function paintModes() {
  $$('#mode-list .mode-btn').forEach(b => press(b, modes.has(b.dataset.mode)));
  $('mode-summary').textContent = MODES.filter(m => modes.has(m[0])).map(m => m[1]).join(' + ');
}
$$('#mode-list .mode-btn').forEach(btn => btn.onclick = () => {
  const m = btn.dataset.mode;
  if (m === 'random') modes = new Set(['random']);
  else if (modes.has(m)) modes.delete(m);
  else {
    modes.delete('random');
    modes.add(m);
  }
  if (!modes.size) modes.add('random');
  savePrefs(); paintModes();
});

// ── 번호 뽑기 ─────────────────────────────────────
function saveSet(t, round, numbers) {
  const data = readStore(HIST_KEY);
  const list = data[t] || (data[t] = []);
  const nums = [...numbers].sort((a, b) => a - b);
  if (list.some(e => +e.round === +round && e.numbers.join() === nums.join())) return 'dup';
  list.push({ round: +round, numbers: nums, saved: today() });
  return writeStore(HIST_KEY, data) ? 'ok' : 'fail';
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('번호를 복사했어요'); }
  catch { toast('복사하지 못했어요. 번호를 길게 눌러 복사해 주세요'); }
}

$('generate-btn').onclick = async () => {
  const el = $('generate-result'), btn = $('generate-btn'), t = type;
  btn.disabled = true;
  el.innerHTML = loading('번호를 뽑고 있어요');
  el.scrollIntoView({ block: 'start' });
  try {
    const data = await api(`/api/generate/${t}/${count}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modes: [...modes], fixed: sorted(fixed), excluded: sorted(excluded), spread }),
    });
    if (t !== type) return;
    renderSets(el, t, data.results, validDraw(data.draw));
    el.scrollIntoView({ block: 'start' });
  } catch {
    if (t === type) el.innerHTML = '<div class="message"><b>번호를 뽑지 못했어요</b>인터넷 연결을 확인하고 다시 눌러 주세요.</div>';
  } finally {
    btn.disabled = false;
  }
};

function renderSets(el, t, sets, draw) {
  el.innerHTML = `
    <div class="result-head">
      <h2>${LOTTO[t].name} 추천 번호</h2>
      ${draw && sets.length > 1 ? '<button class="act-btn" data-all>모두 저장</button>' : ''}
    </div>
    ${draw ? '' : '<p class="warn">회차 정보를 불러오지 못해 지금은 저장할 수 없어요. 복사는 할 수 있어요.</p>'}
    ${sets.map((s, i) => `
      <article class="panel">
        <div class="balls">${s.numbers.map(n => ball(n)).join('')}</div>
        <div class="actions" ${draw ? '' : 'style="grid-template-columns:1fr"'}>
          ${draw ? `<button class="act-btn" data-save="${i}">저장</button>` : ''}
          <button class="act-btn" data-copy="${i}">복사</button>
        </div>
        ${s.reason?.length ? `<details class="why"><summary>왜 이 번호인가요?</summary><ul>${s.reason.map(r => `<li>${esc(r)}</li>`).join('')}</ul></details>` : ''}
      </article>`).join('')}`;

  const save = b => {
    const r = saveSet(t, draw.round, sets[+b.dataset.save].numbers);
    if (r === 'fail') return false;
    b.textContent = '저장됨'; b.disabled = true;
    return true;
  };
  const report = ok => toast(ok ? '‘내 번호’에 저장했어요' : '이 브라우저에는 저장할 수 없어요');
  el.querySelectorAll('[data-save]').forEach(b => b.onclick = () => report(save(b)));
  el.querySelectorAll('[data-copy]').forEach(b => b.onclick = () => copyText(sets[+b.dataset.copy].numbers.join(', ')));
  const all = el.querySelector('[data-all]');
  if (all) all.onclick = () => {
    const ok = [...el.querySelectorAll('[data-save]:not(:disabled)')].every(save);
    if (ok) { all.textContent = '모두 저장됨'; all.disabled = true; }
    report(ok);
  };
}

// ── 당첨 번호 ─────────────────────────────────────
let resultsReq = 0;
let winRows = [], winPage = 0, winMore = false, winSample = false;
let listView = prefs.listView !== false;   // true: 일람표, false: 크게 보기

function paintResults() {
  $$('.view-btn').forEach(b => press(b, (b.dataset.view === 'list') === listView));
  if (!winRows.length) return;
  const warn = winSample
    ? '<p class="warn">실시간 조회에 실패해 예시 데이터를 보여 드려요. 실제 당첨 확인에는 쓰지 마세요.</p>' : '';
  const { pick } = LOTTO[type];
  const body = listView ? `
    <table class="win-table">
      <thead><tr><th scope="col">회차</th><th scope="col">추첨일</th><th scope="col" colspan="${pick}">당첨 번호</th><th scope="col" colspan="${winRows[0].bonus.length || 1}">보너스</th></tr></thead>
      <tbody>${winRows.map(r => `<tr><th scope="row">${esc(r.round)}</th><td class="date">${esc(String(r.date).replace(/^20(\d\d)-(\d\d)-(\d\d)$/, '$1.$2.$3'))}</td>${
        r.numbers.map(n => `<td>${Number(n)}</td>`).join('')}${r.bonus.map(n => `<td class="b">${Number(n)}</td>`).join('')}</tr>`).join('')}</tbody>
    </table>` : '<p class="hint">+ 뒤의 테두리 번호는 보너스 번호예요.</p>' + winRows.map(r => `
      <article class="panel">
        <div class="row-head"><b>제${esc(r.round)}회</b><span>${esc(r.date)}</span></div>
        <div class="balls">${r.numbers.map(n => ball(n)).join('')}${bonusBalls(r.bonus)}</div>
      </article>`).join('');
  $('results-result').innerHTML = warn + body;
  $('more-btn').hidden = !winMore;
}
$$('.view-btn').forEach(b => b.onclick = () => { listView = b.dataset.view === 'list'; savePrefs(); paintResults(); });

async function fetchResults(page) {
  const el = $('results-result'), more = $('more-btn'), req = ++resultsReq;
  if (page === 1) {
    winRows = []; more.hidden = true;
    paintResults();
    el.innerHTML = loading('당첨 번호를 불러오고 있어요');
  }
  more.disabled = true; more.textContent = page > 1 ? '불러오는 중…' : '이전 회차 더 보기';
  try {
    const data = await api(`/api/results/${type}?page=${page}&per_page=50`);
    if (req !== resultsReq) return;
    // 뒤쪽 페이지가 실패하면 서버가 예시 데이터를 주므로 목록에 섞지 않는다
    if (!data.results?.length || (page > 1 && data.source === 'sample')) throw new Error('empty');
    const seen = new Set(winRows.map(r => String(r.round)));
    winRows = winRows.concat(data.results.filter(r => !seen.has(String(r.round))));
    winPage = page; winMore = data.total_pages > page; winSample = data.source === 'sample';
    paintResults();
  } catch {
    if (req !== resultsReq) return;
    if (page > 1) toast('이전 회차를 불러오지 못했어요');
    else {
      el.innerHTML = '<div class="message"><b>당첨 번호를 불러오지 못했어요</b><button class="act-btn">다시 시도</button></div>';
      el.querySelector('button').onclick = () => fetchResults(1);
    }
  } finally {
    if (req === resultsReq) { more.disabled = false; more.textContent = '이전 회차 더 보기'; }
  }
}
$('more-btn').onclick = () => fetchResults(winPage + 1);

// ── 내 번호 ───────────────────────────────────────
async function fetchWinData(t) {
  if (winCache[t]) return winCache[t];
  const map = {};
  for (let page = 1; page <= 2; page++) {
    try {
      const data = await api(`/api/results/${t}?page=${page}&per_page=50`);
      if (data.source === 'sample') break;          // 예시 데이터로 당첨 판정하지 않음
      data.results.forEach(r => { map[String(r.round)] = { numbers: r.numbers, bonus: r.bonus || [] }; });
      if (data.results.length < 50) break;
    } catch { break; }
  }
  if (Object.keys(map).length) {
    winCache[t] = map;
    setTimeout(() => delete winCache[t], 5 * 60000); // 새 추첨 결과가 반영되도록
  }
  return map;
}

// 일본 로또 등수 판정
function prizeRank(t, hit, bonus) {
  if (t === 'loto6') return hit === 6 ? 1 : hit === 5 ? (bonus ? 2 : 3) : hit === 4 ? 4 : hit === 3 ? 5 : 0;
  if (t === 'loto7') {
    // 1등 7개 / 2등 6개+보너스 / 3등 6개 / 4등 5개 / 5등 4개 / 6등 3개+보너스
    return hit === 7 ? 1 : hit === 6 ? (bonus ? 2 : 3) : hit === 5 ? 4 : hit === 4 ? 5 : hit === 3 && bonus ? 6 : 0;
  }
  return hit === 5 ? 1 : hit === 4 ? (bonus ? 2 : 3) : hit === 3 ? 4 : 0;
}

async function renderHistory() {
  const t = type, el = $('history-list');
  const list = readStore(HIST_KEY)[t] || [];
  if (!list.length) {
    el.innerHTML = `<div class="message"><b>저장한 ${LOTTO[t].name} 번호가 없어요</b>번호를 뽑아 저장하면 추첨 뒤 당첨 여부를 알려 드려요.<br><button class="act-btn">번호 뽑으러 가기</button></div>`;
    el.querySelector('button').onclick = () => openTab('generate');
    return;
  }
  if (!winCache[t]) el.innerHTML = loading('당첨 여부를 확인하고 있어요');
  const wins = await fetchWinData(t);
  if (t !== type) return;
  const latest = Math.max(0, ...Object.keys(wins).map(Number));
  const items = readStore(HIST_KEY)[t] || [];

  el.innerHTML = items.map((e, i) => ({ e, i })).reverse().map(({ e, i }) => {
    const win = wins[String(e.round)];
    let status, cls = '', balls = e.numbers.map(n => ball(n)).join(''), extra = '';
    if (win) {
      const hit = e.numbers.filter(n => win.numbers.includes(n)).length;
      const bonus = e.numbers.filter(n => win.bonus.includes(n)).length;
      const rank = prizeRank(t, hit, bonus);
      status = rank ? `${rank}등 당첨 · ${hit}개 일치` : `낙첨 · ${hit}개 일치`;
      cls = rank ? 'win' : '';
      balls = e.numbers.map(n => ball(n, win.numbers.includes(n) ? 'hit' : win.bonus.includes(n) ? 'bonus' : 'miss')).join('');
      extra = `<p class="balls-label">당첨 번호</p><div class="balls">${win.numbers.map(n => ball(n, e.numbers.includes(n) ? 'hit' : '')).join('')}
        ${bonusBalls(win.bonus)}</div>`;
    } else {
      status = !latest ? '당첨 번호를 불러오지 못했어요' : e.round > latest ? '추첨 대기 중' : '최근 100회 이전이라 확인할 수 없어요';
    }
    return `<article class="panel">
      <div class="row-head"><b>제${esc(e.round)}회</b><button class="del-btn" data-i="${i}" aria-label="제${esc(e.round)}회 번호 삭제">삭제</button></div>
      <div class="balls">${balls}</div>${extra}
      <p class="status ${cls}" style="margin-top:12px">${status}</p>
    </article>`;
  }).join('');

  el.querySelectorAll('.del-btn').forEach(b => b.onclick = () => {
    const data = readStore(HIST_KEY), i = +b.dataset.i;
    const [gone] = data[t].splice(i, 1);
    writeStore(HIST_KEY, data);
    renderHistory();
    toast('삭제했어요', () => {
      const d = readStore(HIST_KEY);
      (d[t] || (d[t] = [])).splice(i, 0, gone);
      writeStore(HIST_KEY, d);
      renderHistory();
    });
  });
}

$('save-hist-btn').onclick = () => {
  const r = saveSet(type, +$('hist-round-input').value, sorted(mine));
  if (r !== 'ok') return toast(r === 'dup' ? '이미 저장한 번호예요' : '이 브라우저에는 저장할 수 없어요');
  mine.clear(); buildGrids();
  $('add-box').open = false;
  toast('저장했어요');
  renderHistory();
};

// ── 시작 ──────────────────────────────────────────
paintType(); paintCount(); paintModes(); buildGrids(); showDraw(); openTab('generate');
