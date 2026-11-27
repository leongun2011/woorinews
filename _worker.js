// Cloudflare Pages Advanced Mode worker
// 뉴스 RSS 프록시: 구글 뉴스 → (차단 시) 빙 뉴스 → (실패 시) 만료 캐시
// 차단 완화: 엣지 캐시, 요청 중복 합치기, 재시도 간격, 브라우저 유사 헤더

const UA_LIST = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
];

const FRESH_TTL = 900;     // 15분: 신선한 캐시 (이 안에서는 외부 요청 안 함)
const STALE_TTL = 86400;   // 24시간: 막혔을 때 대신 보여줄 옛 캐시
const CORS = { 'Access-Control-Allow-Origin': '*' };

const inflight = new Map(); // 같은 키워드 동시 요청 합치기

const sleep = ms => new Promise(r => setTimeout(r, ms));
const pick = arr => arr[Math.floor(Math.random() * arr.length)];

function xmlResponse(xml, state, source) {
  return new Response(xml, {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
      'X-Cache-State': state,    // fresh | live | stale
      'X-Source': source || '',  // google | bing
      ...CORS,
    },
  });
}

function browserHeaders(referer) {
  return {
    'User-Agent': pick(UA_LIST),
    'Accept': 'application/rss+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5',
    'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.6,en;q=0.4',
    'Cache-Control': 'no-cache',
    ...(referer ? { 'Referer': referer } : {}),
  };
}

async function tryFetch(url, referer, tries) {
  for (let i = 0; i < tries; i++) {
    try {
      const resp = await fetch(url, { headers: browserHeaders(referer), redirect: 'follow' });
      if (resp.ok) {
        const xml = await resp.text();
        if (xml.includes('<item>')) return xml;
      } else if (resp.status === 429 || resp.status === 403) {
        // 명확한 차단이면 같은 곳에 반복해서 두드리지 않음
        return null;
      }
    } catch (e) { /* 다음 시도 */ }
    await sleep(400 * (i + 1) + Math.random() * 300);
  }
  return null;
}

async function fetchNews(keyword) {
  const q = encodeURIComponent(keyword);

  const google = await tryFetch(
    `https://news.google.com/rss/search?q=${q}&hl=ko&gl=KR&ceid=KR:ko`,
    'https://news.google.com/', 2);
  if (google) return { xml: google, source: 'google' };

  const bing = await tryFetch(
    `https://www.bing.com/news/search?q=${q}&format=rss&setlang=ko&cc=KR`,
    'https://www.bing.com/news', 2);
  if (bing) return { xml: bing, source: 'bing' };

  return null;
}

async function handleRss(request, ctx, keyword) {
  const cache = caches.default;
  const cacheKey = new Request(`https://woorinews-cache.internal/rss?q=${encodeURIComponent(keyword)}`);

  let staleXml = null, staleSource = '';
  const cached = await cache.match(cacheKey);
  if (cached) {
    const age = (Date.now() - Number(cached.headers.get('X-Saved-At') || 0)) / 1000;
    const xml = await cached.text();
    const src = cached.headers.get('X-Source') || '';
    if (age < FRESH_TTL) return xmlResponse(xml, 'fresh', src);
    staleXml = xml; staleSource = src;
  }

  let p = inflight.get(keyword);
  if (!p) {
    p = fetchNews(keyword).finally(() => inflight.delete(keyword));
    inflight.set(keyword, p);
  }
  const result = await p;

  if (result) {
    ctx.waitUntil(cache.put(cacheKey, new Response(result.xml, {
      headers: {
        'Content-Type': 'application/xml; charset=utf-8',
        'Cache-Control': `public, max-age=${STALE_TTL}`,
        'X-Saved-At': String(Date.now()),
        'X-Source': result.source,
      },
    })));
    return xmlResponse(result.xml, 'live', result.source);
  }

  if (staleXml) return xmlResponse(staleXml, 'stale', staleSource);

  return new Response(JSON.stringify({ error: '뉴스 소스 응답 없음(구글/빙 모두 실패)' }), {
    status: 502,
    headers: { 'Content-Type': 'application/json', ...CORS },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/api/rss') {
      if (request.method === 'OPTIONS') {
        return new Response(null, { headers: { ...CORS, 'Access-Control-Allow-Methods': 'GET' } });
      }
      const keyword = (url.searchParams.get('q') || '').trim().slice(0, 100);
      if (!keyword) {
        return new Response(JSON.stringify({ error: 'q 파라미터 필요' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json', ...CORS },
        });
      }
      return handleRss(request, ctx, keyword);
    }

    return env.ASSETS.fetch(request);
  },
};
