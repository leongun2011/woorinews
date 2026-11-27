'use strict';

// ══════════════════════════════════════════════════════════
//  설정 (bank_news_scraper.py 동일)
// ══════════════════════════════════════════════════════════
const DEFAULT_KEYWORDS   = ["금융","은행","핀테크","디지털금융","글로벌금융","연준","국제금융","금융감독원"];
const MAX_RSS            = 300;
const SIMILARITY_THRESH  = 0.6;
const RECENT_COMPARE     = 30;
const MAX_WORKERS        = 2;   // 구글/빙 차단 방지: 동시 요청 최소화
const PAGE_SIZE          = 20;

// ★ Netlify Functions 자체 프록시 (외부 프록시 불필요 → 빠르고 안정적)
const RSS_ENDPOINT = '/api/rss?q=';

// iOS 15 이하 AbortSignal.timeout 폴리필
function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) return AbortSignal.timeout(ms);
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), ms);
  return ctrl.signal;
}

// ══════════════════════════════════════════════════════════
//  키워드 중요도 (bank_news_scraper.py 동일)
// ══════════════════════════════════════════════════════════
const SCORE_KEYWORDS = {
  6: ["검사","현장검사","종합검사","부문검사","특별검사","정기검사",
      "금융감독원","금감원","검사결과","검사착수","감독당국",
      "제재심의","조치","경영실태평가","적기시정조치",
      "은행제재","은행 제재","금융제재","제재조치",
      "금융사고","은행사고","내부통제","횡령사고","금융범죄"],
  5: ["파산","부도","파탄","뱅크런","금융위기","영업정지","영업취소",
      "기준금리","금리인상","금리인하","긴급조치","긴급",
      "제재","제재금","과징금","검찰","수사","구속","기소",
      "횡령","사기","불법","위반","리콜","해킹","정보유출","개인정보 유출"],
  4: ["인수합병","M&A","상장","IPO","유상증자","무상증자",
      "실적","영업이익","순이익","적자","흑자","손실",
      "배당","금리","환율","주가","코스피","코스닥","나스닥",
      "규제","법안","정책","개정","도입","시행","폐지",
      "인플레이션","경기침체","디폴트","구조조정","감원","희망퇴직"],
  3: ["협약","업무협약","MOU","투자","펀드","대출","금융",
      "은행","핀테크","디지털","블록체인","AI","인공지능",
      "혁신","성장","확대","강화","출시","개시","론칭",
      "파트너십","제휴","협력"],
  2: ["채용","인사","승진","임명","선임","취임","퇴임",
      "수상","표창","인증","행사","세미나","포럼","컨퍼런스",
      "캠페인","이벤트","봉사","기부","후원"],
};

function keywordScore(title) {
  for (const score of [6,5,4,3,2]) {
    for (const kw of SCORE_KEYWORDS[score]) {
      if (title.includes(kw)) return score;
    }
  }
  return 1;
}

// ══════════════════════════════════════════════════════════
//  유틸
// ══════════════════════════════════════════════════════════
function cleanText(t) {
  return t.replace(/<[^>]+>/g,'')
    .replace(/&nbsp;/g,' ').replace(/&amp;/g,'&')
    .replace(/&lt;/g,'<').replace(/&gt;/g,'>')
    .replace(/&quot;/g,'"').replace(/&#[0-9]+;/g,' ')
    .replace(/\s{2,}/g,' ').trim();
}

function parseDate(str) {
  if (!str) return new Date();
  const d = new Date(str);
  return isNaN(d) ? new Date() : d;
}

function formatDate(d) {
  const p = n => String(n).padStart(2,'0');
  return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 유사도 (SequenceMatcher 근사)
function isSimilar(t1, t2) {
  const a = t1.replace(/\s/g,'').toLowerCase();
  const b = t2.replace(/\s/g,'').toLowerCase();
  const longer  = a.length >= b.length ? a : b;
  const shorter = a.length >= b.length ? b : a;
  if (!longer.length) return true;
  let matches = 0;
  const used  = new Array(longer.length).fill(false);
  for (let i = 0; i < shorter.length; i++) {
    const idx = longer.indexOf(shorter[i]);
    if (idx !== -1 && !used[idx]) { matches++; used[idx] = true; }
  }
  return (matches / longer.length) > SIMILARITY_THRESH;
}

function deduplicate(list) {
  const unique = [], seen = [];
  for (const n of list) {
    if (seen.includes(n.title)) continue;
    if (seen.slice(-RECENT_COMPARE).some(t => isSimilar(n.title, t))) continue;
    unique.push(n);
    seen.push(n.title);
  }
  return unique;
}

// ══════════════════════════════════════════════════════════
//  RSS 수집
// ══════════════════════════════════════════════════════════
let rssFailCount = 0;

async function fetchRSS(keyword, attempt = 0) {
  try {
    const url  = RSS_ENDPOINT + encodeURIComponent(keyword);
    const resp = await fetch(url, { signal: timeoutSignal(20000) });
    if (!resp.ok) {
      if (attempt < 1) { await sleep(800 + Math.random() * 700); return fetchRSS(keyword, attempt + 1); }
      rssFailCount++;
      return [];
    }
    const text = await resp.text();
    const xml  = new DOMParser().parseFromString(text, 'text/xml');
    const items = Array.from(xml.querySelectorAll('item')).slice(0, MAX_RSS);
    return items.map(item => {
      const title = cleanText(item.querySelector('title')?.textContent || '');
      return {
        title,
        link:  item.querySelector('link')?.textContent?.trim() || '#',
        date:  parseDate(item.querySelector('pubDate')?.textContent),
        score: keywordScore(title),
      };
    }).filter(n => n.title);
  } catch {
    if (attempt < 1) { await sleep(800 + Math.random() * 700); return fetchRSS(keyword, attempt + 1); }
    rssFailCount++;
    return [];
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function collectNews(searchTerm, onProgress) {
  const keywords = searchTerm ? [searchTerm] : DEFAULT_KEYWORDS;
  const results  = [];
  let   done     = 0;
  let   next     = 0;
  rssFailCount   = 0;

  // ★ 워커 MAX_WORKERS개가 키워드를 하나씩 가져감 (요청 사이 약간의 랜덤 간격)
  async function worker() {
    while (next < keywords.length) {
      const kw = keywords[next++];
      const items = await fetchRSS(kw);
      results.push(...items);
      done++;
      onProgress(done / keywords.length);
      if (next < keywords.length) await sleep(250 + Math.random() * 350);
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_WORKERS, keywords.length) }, worker));

  let all = results;
  if (searchTerm) {
    const norm = searchTerm.replace(/\s/g,'').toLowerCase();
    all = all.filter(n => n.title.replace(/\s/g,'').toLowerCase().includes(norm));
  }
  all.sort((a,b) => b.date - a.date);
  return deduplicate(all);
}

// ══════════════════════════════════════════════════════════
//  UI 상태
// ══════════════════════════════════════════════════════════
let allNews      = [];
let activeFilter = new Set();
let currentPage  = 1;
let isLoading    = false;
let pollFailCount= 0;

const $searchInput  = document.getElementById('search_term');
const $searchBtn    = document.getElementById('search-btn');
const $progressWrap = document.getElementById('progress-wrap');
const $progressBar  = document.getElementById('progress-bar');
const $progressPct  = document.getElementById('progress-pct');
const $filterBar    = document.getElementById('filter-bar');
const $filterCount  = document.getElementById('filter-count');
const $newsList     = document.getElementById('news-list');
const $pagination   = document.getElementById('pagination');
const $emptyState   = document.getElementById('empty-state');
const $toast        = document.getElementById('toast');

// 검색 이벤트
$searchBtn.addEventListener('click', startSearch);
$searchInput.addEventListener('keydown', e => { if (e.key === 'Enter') startSearch(); });

// 필터 이벤트
document.querySelectorAll('.filter-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const score = parseInt(btn.dataset.score);
    if (score === 0) {
      activeFilter = new Set();
      document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
    } else {
      document.querySelector('.filter-btn[data-score="0"]').classList.remove('active');
      if (activeFilter.has(score)) {
        activeFilter.delete(score);
        btn.classList.remove('active');
      } else {
        activeFilter.add(score);
        btn.classList.add('active');
      }
      if (activeFilter.size === 0) {
        document.querySelector('.filter-btn[data-score="0"]').classList.add('active');
      }
    }
    currentPage = 1;
    applyFilter();
  });
});

// ── ⓘ 중요도 설명 팝업 ─────────────────────────────────
function openScoreInfoPopup() {
  const overlay = document.getElementById('score-info-overlay');
  if (!overlay) return;
  overlay.style.display = 'flex';
  document.body.style.overflow = 'hidden';
}
function closeScoreInfoPopup() {
  const overlay = document.getElementById('score-info-overlay');
  if (!overlay) return;
  overlay.style.display = 'none';
  document.body.style.overflow = '';
}

// ★ iOS Safari는 button에 click 버블링이 안 됨 → 직접 바인딩
// filter-bar가 나중에 나타나므로 MutationObserver로 버튼 생성 감지
(function bindScoreInfoEvents() {
  function attachBtn() {
    const btn     = document.getElementById('score-info-btn');
    const closeBtn = document.getElementById('score-info-close');
    const overlay  = document.getElementById('score-info-overlay');
    if (!btn || btn._scoreBound) return;
    btn._scoreBound = true;

    // ★ iOS 대응: cursor:pointer + onclick 직접 할당
    btn.style.cursor = 'pointer';
    btn.onclick = function(e) { e.stopPropagation(); openScoreInfoPopup(); };

    if (closeBtn) closeBtn.onclick = closeScoreInfoPopup;
    if (overlay)  overlay.onclick  = function(e) { if (e.target === overlay) closeScoreInfoPopup(); };
  }

  // 즉시 시도 (이미 DOM에 있으면 바로 바인딩)
  attachBtn();

  // filter-bar가 display:none→block 될 때를 감지
  const observer = new MutationObserver(attachBtn);
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });

  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeScoreInfoPopup(); });
})();

function showToast(msg) {
  $toast.textContent = msg;
  $toast.classList.add('show');
  setTimeout(() => $toast.classList.remove('show'), 2800);
}

function setProgress(pct, label) {
  const p = Math.min(100, Math.round(pct * 100));
  $progressBar.style.width = p + '%';
  $progressPct.textContent = p + '%';
}

// ── 뉴스 수집 시작 ────────────────────────────────────────
async function startSearch() {
  if (isLoading) return;
  isLoading    = true;
  allNews      = [];
  activeFilter = new Set();
  currentPage  = 1;

  $searchBtn.disabled    = true;
  $searchBtn.textContent = '수집 중...';
  $emptyState.style.display  = 'none';
  $filterBar.style.display   = 'none';
  $newsList.innerHTML        = '';
  $pagination.innerHTML      = '';
  $filterCount.textContent   = '';
  $progressWrap.style.display = 'block';
  $progressPct.style.display  = 'inline';
  setProgress(0.03);

  document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
  document.querySelector('.filter-btn[data-score="0"]').classList.add('active');

  const term = $searchInput.value.trim();

  try {
    const results = await collectNews(term, pct => {
      setProgress(0.05 + pct * 0.9);
    });

    setProgress(1);
    await new Promise(r => setTimeout(r, 400));
    $progressWrap.style.display = 'none';
    $progressPct.style.display  = 'none';

    allNews = results;

    if (!allNews.length) {
      showToast(rssFailCount > 0 ? '뉴스 서버 응답이 불안정합니다. 잠시 후 다시 시도해 주세요' : '검색 결과가 없습니다');
      $emptyState.style.display = 'block';
    } else {
      $filterBar.style.display = 'block';
      applyFilter();
    }
  } catch {
    $progressWrap.style.display = 'none';
    showToast('수집 중 오류가 발생했습니다');
    $emptyState.style.display = 'block';
  }

  isLoading = false;
  $searchBtn.disabled    = false;
  $searchBtn.textContent = '뉴스 수집 시작';
}

// ── 필터 적용 ─────────────────────────────────────────────
function setFilter(score) {
  activeFilter = new Set();
  document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
  document.querySelector('.filter-btn[data-score="0"]').classList.add('active');
  applyFilter();
}

function toggleFilter(score) {
  document.querySelector('.filter-btn[data-score="0"]').classList.remove('active');
  if (activeFilter.has(score)) {
    activeFilter.delete(score);
    document.querySelector(`.filter-btn[data-score="${score}"]`).classList.remove('active');
  } else {
    activeFilter.add(score);
    document.querySelector(`.filter-btn[data-score="${score}"]`).classList.add('active');
  }
  if (activeFilter.size === 0) {
    document.querySelector('.filter-btn[data-score="0"]').classList.add('active');
  }
  currentPage = 1;
  applyFilter();
}

function applyFilter() {
  const filtered = activeFilter.size === 0
    ? allNews
    : allNews.filter(n => activeFilter.has(n.score));
  $filterCount.textContent = `${filtered.length}건`;
  renderNews(filtered, currentPage);
}

// ── 뉴스 렌더링 ──────────────────────────────────────────
function renderNews(list, page) {
  const total      = list.length;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const p          = Math.min(page, totalPages);
  const start      = (p - 1) * PAGE_SIZE;
  const slice      = list.slice(start, start + PAGE_SIZE);

  $newsList.innerHTML = '';

  if (!slice.length) {
    $newsList.innerHTML = "<p class='no-result'>해당 조건의 뉴스가 없습니다.</p>";
    $pagination.innerHTML = '';
    return;
  }

  slice.forEach((item, i) => {
    const div   = document.createElement('div');
    div.className = 'news-item';
    const stars = renderStars(item.score);
    div.innerHTML = `
      <a href="${encodeURI(item.link||'#')}" target="_blank" rel="noopener noreferrer">${escapeHTML(item.title)}</a>
      ${stars ? `<div class="news-score" title="중요도 ${item.score}/5">${stars}</div>` : ''}
      <div class="news-meta">${escapeHTML(typeof item.date === 'string' ? item.date : formatDate(item.date))}</div>
    `;
    $newsList.appendChild(div);
    setTimeout(() => div.classList.add('show'), 70 * i);
  });

  displayPagination(p, totalPages, list);
  if (page > 1) window.scrollTo({ top: 0, behavior: 'smooth' });
}

function goPage(page) {
  currentPage = page;
  const filtered = activeFilter.size === 0
    ? allNews
    : allNews.filter(n => activeFilter.has(n.score));
  renderNews(filtered, page);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function displayPagination(page, totalPages, list) {
  $pagination.innerHTML = '';
  if (totalPages <= 1) return;

  const mk = (label, disabled, onClick) => {
    const btn = document.createElement('button');
    btn.textContent = label;
    btn.disabled    = disabled;
    btn.onclick     = onClick;
    $pagination.appendChild(btn);
  };

  mk('◀◀ 맨앞', page <= 1,          () => goPage(1));
  mk('◀ 이전',  page <= 1,          () => goPage(page - 1));

  const info = document.createElement('span');
  info.textContent = ` ${page} / ${totalPages} `;
  $pagination.appendChild(info);

  mk('다음 ▶',  page >= totalPages, () => goPage(page + 1));
  mk('맨뒤 ▶▶', page >= totalPages, () => goPage(totalPages));
}

function escapeHTML(str) {
  return (str||'').replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#039;');
}

function renderStars(score) {
  if (!score || score < 1) return '';
  const s = Math.min(6, Math.max(1, parseInt(score)));
  if (s === 6) return '★★★★★★';
  return '★'.repeat(s) + '☆'.repeat(5 - s);
}

// ── PWA 설치 배너 ─────────────────────────────────────────
(function () {
  const ua           = navigator.userAgent || '';
  const isIOS        = /iphone|ipad|ipod/i.test(ua);
  const isSafari     = /safari/i.test(ua) && !/crios|fxios|chrome/i.test(ua);
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches
                    || window.navigator.standalone === true;
  // 카카오 인앱브라우저 감지 (다양한 UA 패턴 대응)
  const isKakao      = /kakaotalk|kakaobrowser/i.test(ua)
                    || ua.toLowerCase().includes('kakao');
  // Brave 브라우저 감지 (navigator.brave API 우선, UA 폴백)
  const isBrave      = !!(navigator.brave) || /brave/i.test(ua);

  // 이미 설치된 앱 모드면 표시 안 함
  if (isStandalone) return;

  // ── 카카오 인앱브라우저 감지 ─────────────────────────────
  if (isKakao) {
    const currentUrl = location.href;
    const banner = document.createElement('div');
    banner.id = 'kakao-banner';
    banner.style.cssText = `
      position:fixed; bottom:0; left:0; right:0; z-index:99999;
      background:linear-gradient(135deg,#1a3a5c,#1e4a78);
      color:#fff; padding:16px;
      box-shadow:0 -4px 20px rgba(0,0,0,0.3);
      font-family:'Noto Sans KR',sans-serif;
    `;

    if (isIOS) {
      banner.innerHTML = `
        <div style="display:flex;align-items:center;gap:12px;">
          <img src="icon-192.png" style="width:44px;height:44px;border-radius:10px;flex-shrink:0;">
          <div style="flex:1;min-width:0;">
            <div style="font-weight:700;font-size:0.92em;margin-bottom:4px;">Safari에서 열어주세요</div>
            <div style="font-size:0.76em;color:rgba(255,255,255,0.8);line-height:1.6;">
              앱 설치는 Safari에서만 가능해요.<br>
              우측 하단 <b style="color:#f39c12;">⋯ → Safari로 열기</b> 후<br>
              하단 <b style="color:#f39c12;">공유 □↑ → 홈 화면에 추가</b>를 눌러주세요.
            </div>
          </div>
          <button id="kakao-x" style="flex-shrink:0;background:rgba(255,255,255,0.15);color:#fff;
            border:none;border-radius:50%;width:30px;height:30px;font-size:0.82em;
            cursor:pointer;align-self:flex-start;">✕</button>
        </div>
      `;
      document.body.appendChild(banner);
      document.getElementById('kakao-x').addEventListener('click', () => banner.remove());
    } else {
      const braveIntent  = 'intent://' + currentUrl.replace(/https?:\/\//, '') + '#Intent;scheme=https;package=com.brave.browser;end';
      const chromeIntent = 'intent://' + currentUrl.replace(/https?:\/\//, '') + '#Intent;scheme=https;package=com.android.chrome;end';

      function openBrave() {
        location.href = braveIntent;
        setTimeout(() => { location.href = chromeIntent; }, 1500);
      }

      // ★ 페이지 로드 즉시 Brave 자동 실행 시도 (미설치 시 아무 일도 안 일어남)
      setTimeout(() => { location.href = braveIntent; }, 300);

      banner.innerHTML = `
        <div style="display:flex;align-items:center;gap:12px;">
          <img src="icon-192.png" style="width:44px;height:44px;border-radius:10px;flex-shrink:0;">
          <div style="flex:1;min-width:0;">
            <div style="font-weight:700;font-size:0.92em;margin-bottom:4px;">브라우저에서 열기</div>
            <div style="font-size:0.76em;color:rgba(255,255,255,0.8);line-height:1.5;">Brave가 설치돼 있으면 자동으로 열립니다.<br>아래 버튼으로 직접 선택할 수도 있어요.</div>
          </div>
          <button id="kakao-x" style="flex-shrink:0;background:rgba(255,255,255,0.15);color:#fff;
            border:none;border-radius:50%;width:30px;height:30px;font-size:0.82em;
            cursor:pointer;align-self:flex-start;">✕</button>
        </div>
        <div style="display:flex;gap:8px;margin-top:12px;">
          <button id="open-brave" style="flex:1;height:40px;background:#fb542b;color:#fff;
            border:none;border-radius:8px;font-weight:700;font-size:0.84em;font-family:inherit;cursor:pointer;">
            🦁 Brave로 열기
          </button>
          <button id="open-chrome" style="flex:1;height:40px;background:#4285f4;color:#fff;
            border:none;border-radius:8px;font-weight:700;font-size:0.84em;font-family:inherit;cursor:pointer;">
            Chrome으로 열기
          </button>
        </div>
      `;
      document.body.appendChild(banner);
      document.getElementById('kakao-x').addEventListener('click', () => banner.remove());
      document.getElementById('open-brave').addEventListener('click', openBrave);
      document.getElementById('open-chrome').addEventListener('click', () => { location.href = chromeIntent; });
    }
    return;
  }

  let deferredPrompt = null;

  function buildBanner(type) {
    const old = document.getElementById('pwa-banner');
    if (old) old.remove();

    const b = document.createElement('div');
    b.id = 'pwa-banner';

    if (type === 'android') {
      b.innerHTML = `
        <div class="pwa-inner" style="flex-direction:column;align-items:stretch;gap:10px;">
          <div style="display:flex;align-items:center;gap:10px;">
            <img src="icon-192.png" class="pwa-icon" alt="">
            <div class="pwa-text">
              <strong>앱 설치 — 브라우저를 선택해주세요</strong>
              <span>앱스 서랍에 바로가기가 생성됩니다</span>
            </div>
            <button class="pwa-x" id="pwa-x" style="flex-shrink:0;">✕</button>
          </div>
          <div style="display:flex;gap:8px;">
            <button id="pwa-brave" style="flex:1;height:42px;background:#fb542b;color:#fff;border:none;border-radius:10px;font-weight:700;font-size:0.88em;font-family:inherit;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:6px;">
              🦁 Brave로 설치
            </button>
            <button id="pwa-chrome" style="flex:1;height:42px;background:#4285f4;color:#fff;border:none;border-radius:10px;font-weight:700;font-size:0.88em;font-family:inherit;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:6px;">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="white"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 14H9V8h2v8zm4 0h-2V8h2v8z"/></svg>
              Chrome으로 설치
            </button>
          </div>
        </div>`;
    } else {
      // iOS (Safari & Chrome 모두)
      b.innerHTML = `
        <div class="pwa-inner">
          <img src="icon-192.png" class="pwa-icon" alt="">
          <div class="pwa-text">
            <strong>홈 화면에 추가하기</strong>
            <span>${isSafari
              ? '하단 <b>공유 □↑</b> 버튼 → <b>홈 화면에 추가</b>'
              : '브라우저 메뉴 → <b>홈 화면에 추가</b>'
            }</span>
          </div>
          <button class="pwa-x" id="pwa-x">✕</button>
        </div>
        ${isSafari ? '<div class="pwa-arrow">▼</div>' : ''}`;
    }

    document.body.appendChild(b);
    // 두 프레임 뒤에 show → CSS 트랜지션 확실히 발동
    requestAnimationFrame(() => requestAnimationFrame(() => b.classList.add('show')));

    document.getElementById('pwa-x').addEventListener('click', () => {
      b.classList.remove('show');
      setTimeout(() => b.remove(), 400);
    });

    // ── Brave / Chrome 선택 버튼 이벤트 ──────────────────
    async function doInstall(preferBrave) {
      if (!deferredPrompt) {
        // deferredPrompt 없음 → 해당 브라우저로 페이지 열어서 설치 유도
        const currentUrl = location.href;
        if (preferBrave) {
          location.href = 'intent://' + currentUrl.replace(/https?:\/\//, '') +
            '#Intent;scheme=https;package=com.brave.browser;end';
        } else {
          location.href = 'intent://' + currentUrl.replace(/https?:\/\//, '') +
            '#Intent;scheme=https;package=com.android.chrome;end';
        }
        return;
      }
      try {
        await deferredPrompt.prompt();
        await deferredPrompt.userChoice;
        b.classList.remove('show');
        setTimeout(() => b.remove(), 400);
        deferredPrompt = null;
      } catch (err) {
        console.warn('PWA install prompt error:', err);
      }
    }

    const braveBtn  = document.getElementById('pwa-brave');
    const chromeBtn = document.getElementById('pwa-chrome');
    if (braveBtn)  braveBtn.addEventListener('click',  () => doInstall(true));
    if (chromeBtn) chromeBtn.addEventListener('click', () => doInstall(false));
  }

  // ── 24시간 스누즈 공통 유틸 ────────────────────────────
  const BANNER_KEY    = 'pwa_banner_closed';
  const BANNER_EXPIRE = 24 * 60 * 60 * 1000;
  function isBannerSnoozed() {
    try { const ts = localStorage.getItem(BANNER_KEY); return ts && (Date.now() - parseInt(ts)) < BANNER_EXPIRE; } catch { return false; }
  }
  function snoozeBanner() {
    try { localStorage.setItem(BANNER_KEY, Date.now()); } catch {}
  }
  function attachSnoozeToX(delay = 100) {
    setTimeout(() => {
      const xBtn = document.getElementById('pwa-x');
      if (xBtn) xBtn.addEventListener('click', snoozeBanner, { once: true });
    }, delay);
  }

  // Android/Chrome → beforeinstallprompt 대기 (24시간 스누즈 적용)
  // ★ Brave가 감지되면 PWA 설치 프롬프트를 Brave 우선으로 처리
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    deferredPrompt = e;
    if (isBannerSnoozed()) return;
    buildBanner('android');
    attachSnoozeToX();
  });

  // ★ Brave 브라우저에서 직접 접속한 경우 → 헤더 설치버튼 즉시 노출
  if (isBrave) {
    const $b = document.getElementById('install-btn');
    if ($b) $b.style.display = 'block';
  }

  // iOS 분기
  if (isIOS) {
    if (!isSafari) {
      // ★ Safari 아닌 iOS 브라우저 → Safari 유도 배너 (24시간 스누즈)
      if (!isBannerSnoozed()) {
        setTimeout(() => {
          const b = document.createElement('div');
          b.id = 'ios-safari-banner';
          b.style.cssText = "position:fixed;bottom:0;left:0;right:0;z-index:99999;background:linear-gradient(135deg,#1a3a5c,#1e4a78);color:#fff;padding:16px;box-shadow:0 -4px 20px rgba(0,0,0,0.3);font-family:'Noto Sans KR',sans-serif;";
          b.innerHTML = `
            <div style="display:flex;align-items:center;gap:12px;">
              <img src="icon-192.png" style="width:44px;height:44px;border-radius:10px;flex-shrink:0;">
              <div style="flex:1;min-width:0;">
                <div style="font-weight:700;font-size:0.92em;margin-bottom:4px;">📱 홈 화면 추가는 Safari에서만 가능해요</div>
                <div style="font-size:0.76em;color:rgba(255,255,255,0.8);line-height:1.6;">
                  지금 브라우저에서는 홈 화면에 추가할 수 없어요.<br>
                  <b style="color:#f39c12;">Safari</b>로 열어주세요.<br>
                  하단 <b style="color:#f39c12;">공유 □↑ → 홈 화면에 추가</b>를 눌러주세요.
                </div>
              </div>
              <button id="ios-safari-x" style="flex-shrink:0;background:rgba(255,255,255,0.15);color:#fff;border:none;border-radius:50%;width:30px;height:30px;font-size:0.82em;cursor:pointer;align-self:flex-start;">✕</button>
            </div>
          `;
          document.body.appendChild(b);
          document.getElementById('ios-safari-x').addEventListener('click', () => { snoozeBanner(); b.remove(); });
        }, 800);
      }
    } else {
      // ★ Safari → 24시간 스누즈 적용한 PWA 배너
      if (!isBannerSnoozed()) {
        setTimeout(() => { buildBanner('ios'); attachSnoozeToX(); }, 800);
      }
    }
  }

  // 헤더 설치 버튼 (iOS Safari 또는 Android일 때만 표시)
  const $btn = document.getElementById('install-btn');
  if ($btn) {
    if (!isIOS || isSafari) $btn.style.display = 'block';
    $btn.addEventListener('click', async () => {
      if (deferredPrompt) {
        // beforeinstallprompt 받아둔 경우 → 즉시 시스템 설치 다이얼로그
        try {
          await deferredPrompt.prompt();
          await deferredPrompt.userChoice;
          deferredPrompt = null;
        } catch (err) {
          console.warn('PWA install error:', err);
        }
      } else if (isIOS && isSafari) {
        buildBanner('ios');
      } else if (!isIOS) {
        // deferredPrompt 없으면 배너로 안내
        buildBanner('android');
        attachSnoozeToX();
      }
    });
  }
})();

// ── 서비스 워커 등록 ──────────────────────────────────────
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
