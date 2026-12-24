// ============================================================
// 바오지 대시보드 - 로그인 보호 Worker (2026-07-21)
// ============================================================
// [중요] 이 사이트는 원래 Cloudflare Pages로 배포했지만, Cloudflare가
// 최근 Pages를 "Workers + 정적 자산(Assets)" 방식으로 통합/이관하면서
// 실제 대시보드에서는 "Workers" 프로젝트로 보이는 상태로 바뀌어 있었습니다
// (라이브로 화면을 보면서 확인함 - baoji-dashboard.****.workers.dev 로
// 서빙되고 있고, "정적 자산만 있는 Worker"라 대시보드에서 바로 변수/바인딩을
// 추가할 수 없는 상태였음). 그래서 처음에 만들어드렸던
// functions/_middleware.js + functions/login.js + functions/logout.js
// (Cloudflare Pages Functions 방식)는 이 프로젝트 구조에는 맞지 않아
// 이 파일 하나로 합쳐서 다시 만들었습니다. 이 파일이 이제 "메인 Worker
// 스크립트" 역할을 하고, 정적 파일(index.html, data_admin.xlsx 등)은
// env.ASSETS 를 통해 이 스크립트가 필요할 때 직접 가져다 서빙합니다.
//
// 기존 functions/ 폴더는 이제 사용하지 않습니다(삭제해도 됨, 남겨둬도
// wrangler.jsonc에서 참조하지 않으면 무시됩니다).

import { pbkdf2Hash, createSession, verifySession, parseCookie } from './crypto.js';

const SESSION_MAX_AGE_SEC = 60 * 60 * 24 * 30; // 30일

// [2026-07-21 변경] 세션 서명용 비밀키를 Cloudflare 대시보드의 "Variables and secrets"
// (env.SESSION_SECRET)가 아니라, KV(dashboard-users)의 특수 키 "__session_secret__"에서
// 읽어오도록 바꿨습니다.
// 이유: GitHub에 새 커밋을 push할 때마다 Cloudflare의 Git 연동 빌드(npx wrangler deploy)가
// 실행되는데, 이 과정에서 대시보드에 등록해둔 SESSION_SECRET이 알 수 없는 이유로 반복적으로
// 초기화(삭제)되는 현상이 실제로 두 번 확인됐습니다(로그인 계정은 멀쩡한데 로그인만 안 되는
// 증상으로 나타남). 반면 KV(dashboard-users)에 저장한 계정 정보는 코드를 아무리 재배포해도
// 한 번도 지워진 적이 없었으므로, 같은 KV 저장소에 비밀키도 같이 넣어서 이 문제를 근본적으로
// 피했습니다. 이제부터는 git push를 아무리 반복해도 로그인이 깨지지 않습니다.
const SESSION_SECRET_KV_KEY = '__session_secret__';

async function getSessionSecret(env) {
  const secret = await env.USERS.get(SESSION_SECRET_KV_KEY);
  if (!secret) {
    throw new Error('SESSION_SECRET_NOT_SET_IN_KV');
  }
  return secret;
}

// [2026-07-27 추가] 대시보드 내장 AI 질의응답 기능(/api/gemini-key)에 쓰는 Gemini API 키.
// 처음엔 Cloudflare Pages Functions(functions/api/ask-ai.js) 방식으로 만들었지만, 이
// 프로젝트는 실제로는 "정적 자산이 있는 Worker" 구조라 functions/ 폴더가 인식되지
// 않습니다(위 2026-07-21 주석 참고). 그래서 이 파일(worker.js) 안으로 합쳤습니다.
// 키 저장 위치도 SESSION_SECRET과 같은 이유로 Cloudflare "Variables and secrets"가
// 아니라 KV(dashboard-users)에 "__gemini_api_key__" 라는 이름으로 저장합니다 - git push
// 때마다 Variables/secrets 값이 알 수 없는 이유로 초기화되는 현상이 실제로 있었기
// 때문에, 이미 재배포에도 지워지지 않는 것이 확인된 KV를 그대로 재사용합니다.
// [2026-07-27 추가 변경] 실제 Gemini 호출(모델명/프롬프트 구성/행 개수 제한 등)은 이제
// 이 파일이 아니라 브라우저(기간검색 변경 버전.html)에서 처리함 - 이 Worker는 로그인
// 확인 후 키 값만 건네주는 역할만 남음. 자세한 이유는 아래 /api/gemini-key 라우트 주석 참고.
const GEMINI_KEY_KV_KEY = '__gemini_api_key__';

async function getGeminiKey(env) {
  const key = await env.USERS.get(GEMINI_KEY_KV_KEY);
  if (!key) {
    throw new Error('GEMINI_KEY_NOT_SET_IN_KV');
  }
  return key;
}

// [2026-07-29 추가, 2026-07-30 데이터 소스를 "프로모션일정" 탭으로 변경]
// 프로모션 일정(타임라인+겹침경고) 기능용. 구글시트("프로모션일정" 탭 - 담당자가
// 직접 프로모션명/시작일/종료일/대상채널/대상 품목·카테고리/비고를 입력하는 시트,
// 링크 있는 사람 모두 보기 권한)의 CSV 내보내기 URL을 서버(이 Worker)가 대신
// 가져와서 브라우저에 그대로 돌려줍니다. 브라우저가 docs.google.com을 직접
// fetch()하면 크로스오리진(CORS) 정책 때문에 배포 후 예고 없이 막힐 수 있어서,
// 이미 검증된 "서버가 대신 가져와서 같은 출처(same-origin)로 돌려주는" 방식
// (/api/gemini-key와 동일한 패턴)을 그대로 재사용했습니다. 시트 자체가 "링크
// 있는 사람 모두" 권한이라 이 호출엔 별도 인증이 필요 없지만, 라우트 자체는
// 로그인 세션 확인 이후에만 실행되도록 아래 fetch() 안에 배치했습니다.
// [중요] 이 URL은 매번 실시간으로 그대로 가져오기만 하므로(캐시 없음), 담당자가
// 구글시트의 "프로모션일정" 탭 내용을 수정하면 별도 재배포(GitHub push) 없이도
// 대시보드를 새로고침하는 즉시 반영됩니다 - gid(탭 번호) 자체가 바뀌지 않는 한
// 이 파일을 다시 건드릴 필요가 없습니다.
const PROMO_SHEET_CSV_URL =
  'https://docs.google.com/spreadsheets/d/1SmqBjPWhjFIPdMM1iuLAjzDJFO7mAsaOvu9DEhXR-8o/export?format=csv&gid=1535595105';

// [2026-07-30 추가] 프로모션별 SKU 상세 목록("프로모션상세" 탭). 프로모션일정 탭과는
// "프로모션명"(텍스트) 기준으로 매칭함 - 두 탭에 같은 프로모션명을 각각 입력해두면
// 대시보드가 알아서 연결함. 위와 동일한 same-origin 프록시 패턴.
const PROMO_DETAIL_CSV_URL =
  'https://docs.google.com/spreadsheets/d/1SmqBjPWhjFIPdMM1iuLAjzDJFO7mAsaOvu9DEhXR-8o/export?format=csv&gid=1620417368';

// [2026-07-30 추가, 같은 날 카카오톡 "나에게 쓰기" 방식으로 구조 변경] 프로모션 일정 화면의
// "공유 메모" - 로그인한 누구든 같은 내용을 보고 쓰는 팀 공유 메모. 구글시트가 아니라
// KV(dashboard-users, 이미 계정/세션비밀키/Gemini키를 저장하고 있는 그 저장소)에 저장함 - 새
// KV 네임스페이스를 Cloudflare에서 따로 만들 필요 없이 지금 있는 바인딩만으로 되고, 재배포해도
// 안 지워지는 것도 이미 확인된 저장소라 재사용함. 브라우저 localStorage와 달리 이건 "그
// 컴퓨터에만"이 아니라 로그인한 모든 사람이 같은 내용을 봄.
// [구조 변경] 처음엔 텍스트 하나를 통째로 덮어쓰는 방식이었으나, 사용자가 "카톡 나에게 쓰기처럼
// 한 번 쓴 메모는 남기고 새로 쓴 내용이 쌓이면서 각각 시간이 남게" 요청함 - 그래서 KV에는 이제
// 문자열 하나가 아니라 { entries: [{text, author, ts}, ...] } 형태의 배열을 저장하고, 저장할
// 때마다 기존 걸 지우지 않고 새 항목을 맨 뒤에 추가(append)함. 무한정 쌓이는 것을 막기 위해
// PROMO_MEMO_MAX_ENTRIES를 넘으면 가장 오래된 것부터 자동으로 버림(대화 스크롤 부담/KV 값
// 크기 방지 목적 - 완전한 보관이 필요하면 사용자가 "메모장으로 내보내기" 버튼으로 그때그때
// txt 파일로 백업하면 됨).
const PROMO_MEMO_KV_KEY = '__promo_memo__';

// [2026-12-24 추가] 쿠팡 로켓그로스 판매·재고 자동 연결. 회사 NAS(스몰 서버)가 품번별로 정리한 자료를
// POST /api/growth 로 보내면 KV에 넣어 두고, 로그인한 대시보드가 GET /api/growth 로 받아 data.xlsx와 합침.
// 보내는 쪽 확인 = KV의 "__growth_key__" 값과 같은 비밀키 (이 키가 없으면 받지 않음).
const GROWTH_KV_KEY = '__growth__';
const GROWTH_KEY_KV_KEY = '__growth_key__';
const GROWTH_MAX_BYTES = 2000000;
const PROMO_MEMO_MAX_LEN = 1000; // 메모 한 건당 최대 글자수
const PROMO_MEMO_MAX_ENTRIES = 300; // 이 개수를 넘으면 오래된 항목부터 자동 삭제

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 로그인 처리(POST)
    if (url.pathname === '/login' && request.method === 'POST') {
      return handleLogin(request, env);
    }

    // 로그아웃
    if (url.pathname === '/logout') {
      return handleLogout(url);
    }

    // 로그인 화면 자체는 인증 없이 통과(정적 파일 그대로 서빙)
    // [중요] /login.html 이라는 "확장자 있는" 경로로 그대로 ASSETS.fetch()를
    // 호출하면, Cloudflare 정적 자산의 기본 html_handling 규칙(auto-trailing-slash)
    // 때문에 "이 파일은 확장자 없이 불러야 하는 게 정식 경로"라며 307로
    // "/login"으로 리다이렉트해버립니다. 그런데 "/login"으로 다시 들어오면
    // 아래 세션 체크 로직에서 "로그인 안 됨 -> /login.html로 리다이렉트"가
    // 실행되어, /login.html <-> /login 사이를 영원히 왔다갔다하는 무한
    // 리다이렉트가 발생합니다(2026-07-21 실제로 이 문제 발생 확인).
    // 그래서 GET /login과 GET /login.html을 둘 다 여기서 받아서, 항상
    // "확장자 없는" /login 경로로 ASSETS에 요청해야 리다이렉트 없이 200으로
    // 바로 서빙됩니다.
    if ((url.pathname === '/login' || url.pathname === '/login.html') && request.method === 'GET') {
      const assetUrl = new URL(request.url);
      assetUrl.pathname = '/login';
      return env.ASSETS.fetch(new Request(assetUrl.toString(), request));
    }

    // 실제 데이터 파일 이름으로의 직접 접근은 항상 차단
    if (url.pathname === '/data_admin.xlsx' || url.pathname === '/data_general.xlsx') {
      return new Response('Not Found', { status: 404 });
    }

    // [2026-12-24] 그로스 자료 받기: 로그인 대신 비밀키로 확인 (사람이 아니라 NAS가 보냄)
    if (url.pathname === '/api/growth' && request.method === 'POST') {
      return handleGrowthPost(request, env);
    }

    // ---- 여기부터는 로그인 여부를 반드시 확인 ----
    let sessionSecret;
    try {
      sessionSecret = await getSessionSecret(env);
    } catch (e) {
      return new Response(
        '서버 설정 오류: 세션 비밀키가 아직 설정되지 않았습니다. Cloudflare 대시보드의 dashboard-users(KV)에 "__session_secret__" 키를 추가해주세요.',
        { status: 500 }
      );
    }

    const cookieHeader = request.headers.get('Cookie');
    const token = parseCookie(cookieHeader, 'session');
    const session = await verifySession(token, sessionSecret);

    if (!session) {
      return Response.redirect(url.origin + '/login', 302);
    }

    // data.xlsx 요청이면 권한에 맞는 실제 파일로 내부적으로 바꿔서 서빙
    if (url.pathname === '/data.xlsx') {
      const target = new URL(request.url);
      target.pathname = session.r === 'admin' ? '/data_admin.xlsx' : '/data_general.xlsx';
      return env.ASSETS.fetch(new Request(target.toString(), request));
    }

    // [2026-07-27 변경] 대시보드 내장 AI 질의응답: 처음엔 이 Worker가 Gemini를 대신
    // 호출해주는 완전 프록시(/api/ask-ai, POST)로 만들었으나, Cloudflare Worker의
    // 발신 IP가 Gemini 무료 API의 "위치 미지원"(400 FAILED_PRECONDITION) 오류를
    // 계속 유발함(실제로 재현 확인 - 한국에서 쓰는 것과 무관, Cloudflare 인프라 자체
    // 문제). 그래서 브라우저(사용자의 실제 한국 IP)가 Gemini를 직접 호출하는 방식으로
    // 바꾸고, 이 Worker는 로그인 확인 후 키 값만 건네주는 역할만 함 - 그래서
    // 데이터/프롬프트를 만드는 로직은 기간검색 변경 버전.html(클라이언트) 쪽으로 옮겼음.
    // 키가 로그인한 브라우저의 페이지 소스/네트워크탭에 노출되긴 하지만, 이미 로그인
    // 게이트가 있고 무료 등급 키라 과금 위험이 없어서(초과 시 그냥 요청이 막힐 뿐) 이
    // 정도 노출은 감수하기로 함.
    if (url.pathname === '/api/gemini-key' && request.method === 'GET') {
      return handleGeminiKeyRequest(env);
    }

    // [2026-07-29 추가] 프로모션 일정 달력용 구글시트 CSV 프록시
    if (url.pathname === '/api/promo-schedule' && request.method === 'GET') {
      return handlePromoScheduleRequest();
    }

    // [2026-07-30 추가] 프로모션별 SKU 상세 목록 구글시트 CSV 프록시
    if (url.pathname === '/api/promo-detail' && request.method === 'GET') {
      return handlePromoDetailRequest();
    }

    // [2026-07-30 추가] 프로모션 일정 화면 공유 메모 - 읽기/쓰기
    if (url.pathname === '/api/promo-memo' && request.method === 'GET') {
      return handlePromoMemoGet(env);
    }
    if (url.pathname === '/api/promo-memo' && request.method === 'POST') {
      return handlePromoMemoPost(request, env, session);
    }

    // [2026-12-24] 그로스 자료 주기 (로그인한 사람만)
    if (url.pathname === '/api/growth' && request.method === 'GET') {
      const raw = await env.USERS.get(GROWTH_KV_KEY);
      return new Response(raw || 'null', { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    }

    // [2026-12-14 추가] 재고표 엑셀에 상품 사진 넣기용 이미지 프록시. 사진 서버(cafe24 등)가
    // 다른 사이트에서 사진 내용을 읽는 것(CORS)을 막고 있어서, 이 Worker가 대신 가져와 같은 출처로 돌려줌.
    // 정해진 사진 서버 주소만 허용(아무 주소나 가져오는 통로가 되지 않게).
    if (url.pathname === '/api/img' && request.method === 'GET') {
      return handleImgProxy(url);
    }

    // 그 외 나머지(index.html 등)는 정적 자산 그대로 서빙
    return env.ASSETS.fetch(request);
  },
};

async function sha256Bytes(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

// 자료 모양 확인: { v:1, salesTo:'YYYY-MM-DD', invAt:'YYYY-MM-DD HH:MM', rows:[[날짜숫자, 상품코드, 0|1, 수량]], stock:{상품코드:수량} }
function growthValid(g) {
  return !!g && g.v === 1 && /^\d{4}-\d{2}-\d{2}$/.test(g.salesTo) && /^\d{4}-\d{2}-\d{2}/.test(g.invAt)
    && Array.isArray(g.rows) && g.rows.length > 0
    && g.rows.every((r) => Array.isArray(r) && r.length === 4 && r[0] > 20000000 && r[0] < 21000000 && typeof r[1] === 'string' && (r[2] === 0 || r[2] === 1) && Number.isFinite(r[3]))
    && !!g.stock && typeof g.stock === 'object' && !Array.isArray(g.stock) && Object.values(g.stock).every((v) => Number.isFinite(v));
}

async function handleGrowthPost(request, env) {
  const want = ((await env.USERS.get(GROWTH_KEY_KV_KEY)) || '').trim();
  const got = (request.headers.get('Authorization') || '').replace(/^Bearer /, '').trim();
  if (want.length < 32 || !got) return jsonError('허용되지 않은 요청입니다.', 401);
  const [a, b] = await Promise.all([sha256Bytes(want), sha256Bytes(got)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  if (diff) return jsonError('허용되지 않은 요청입니다.', 401);
  const text = await request.text();
  if (text.length > GROWTH_MAX_BYTES) return jsonError('자료가 너무 큽니다.', 413);
  let g;
  try {
    g = JSON.parse(text);
  } catch (e) {
    return jsonError('요청 형식이 올바르지 않습니다.', 400);
  }
  if (!growthValid(g)) return jsonError('자료 모양이 올바르지 않습니다.', 400);
  await env.USERS.put(GROWTH_KV_KEY, JSON.stringify({ v: 1, salesTo: g.salesTo, invAt: g.invAt, rows: g.rows, stock: g.stock, unlinked: g.unlinked || 0, at: Date.now() }));
  return aiJson({ ok: true, rows: g.rows.length });
}

const IMG_PROXY_HOSTS = ['ecimg.cafe24img.com', 'idoogenkorea.cafe24.com', 'image.coupangcdn.com'];
async function handleImgProxy(url) {
  let target;
  try {
    target = new URL(url.searchParams.get('u') || '');
  } catch (e) {
    return new Response('bad url', { status: 400 });
  }
  if (!/^https?:$/.test(target.protocol) || !IMG_PROXY_HOSTS.includes(target.hostname)) {
    return new Response('host not allowed', { status: 400 });
  }
  try {
    const res = await fetch(target.toString(), { cf: { cacheEverything: true, cacheTtl: 86400 } });
    const ct = res.headers.get('Content-Type') || '';
    if (!res.ok || !ct.startsWith('image/')) {
      return new Response('image fetch failed', { status: 502 });
    }
    return new Response(res.body, {
      status: 200,
      headers: { 'Content-Type': ct, 'Cache-Control': 'private, max-age=86400' },
    });
  } catch (e) {
    return new Response('image fetch error', { status: 502 });
  }
}

async function handleLogin(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonError('요청 형식이 올바르지 않습니다.', 400);
  }

  const username = String(body.username || '').trim().toLowerCase();
  const password = String(body.password || '');

  if (!username || !password) {
    return jsonError('아이디와 비밀번호를 입력하세요.', 400);
  }

  // "__session_secret__"는 세션 서명용 비밀키 저장 전용 키이므로, 혹시라도 같은 이름의
  // 아이디로 로그인을 시도하는 경우를 대비해 항상 차단합니다.
  // [2026-12-24] 사용자 계정이 아닌 저장 키("__"로 시작하는 것)는 모두 막음
  if (username === SESSION_SECRET_KV_KEY || username.startsWith('__')) {
    return jsonError('아이디 또는 비밀번호가 올바르지 않습니다.', 401);
  }

  let sessionSecret;
  try {
    sessionSecret = await getSessionSecret(env);
  } catch (e) {
    return jsonError(
      '서버 설정 오류: 세션 비밀키가 아직 설정되지 않았습니다. 관리자에게 문의하세요.',
      500
    );
  }

  const raw = await env.USERS.get(username);
  if (!raw) {
    return jsonError('아이디 또는 비밀번호가 올바르지 않습니다.', 401);
  }

  let rec;
  try {
    rec = JSON.parse(raw);
  } catch (e) {
    return jsonError('사용자 설정 오류입니다. 관리자에게 문의하세요.', 500);
  }

  const computed = await pbkdf2Hash(password, rec.salt);
  if (computed.hash !== rec.hash) {
    return jsonError('아이디 또는 비밀번호가 올바르지 않습니다.', 401);
  }

  const exp = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SEC;
  const token = await createSession({ u: username, r: rec.role, exp }, sessionSecret);

  const headers = new Headers({ 'Content-Type': 'application/json' });
  headers.append(
    'Set-Cookie',
    `session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE_SEC}`
  );

  return new Response(JSON.stringify({ ok: true, role: rec.role }), { headers });
}

function handleLogout(url) {
  const headers = new Headers();
  headers.append('Set-Cookie', 'session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0');
  headers.append('Location', url.origin + '/login');
  return new Response(null, { status: 302, headers });
}

function jsonError(message, status) {
  return new Response(JSON.stringify({ ok: false, message }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// [2026-07-27 변경] 로그인 확인이 끝난 뒤에만 도달하는 라우트이므로, 여기서는
// KV에 저장된 Gemini 키를 그대로 꺼내서 돌려주기만 함 - 실제 Gemini 호출과 프롬프트
// 구성은 브라우저(기간검색 변경 버전.html의 askAI())에서 함(이유는 위 라우팅 주석 참고).
async function handleGeminiKeyRequest(env) {
  try {
    const key = await getGeminiKey(env);
    return aiJson({ key });
  } catch (e) {
    return aiJson(
      { error: '서버에 Gemini API 키가 설정되어 있지 않습니다. KV(dashboard-users)에 "__gemini_api_key__" 키를 추가해주세요.' },
      500
    );
  }
}

function aiJson(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// [2026-07-29 추가] 구글시트 CSV를 대신 가져와서 그대로 돌려줌(같은 출처 응답이 되므로
// 브라우저 쪽 CORS 문제가 원천적으로 발생하지 않음). 시트 자체 접근 실패(비공개로
// 바뀌었거나 삭제된 경우 등)는 502로, 그 외 예외는 500으로 구분해서 알려줌.
async function handlePromoScheduleRequest() {
  try {
    const res = await fetch(PROMO_SHEET_CSV_URL);
    if (!res.ok) {
      return jsonError(
        '구글시트에서 데이터를 가져오지 못했습니다(공유 권한이 "링크가 있는 모든 사용자"로 되어있는지 확인해주세요). HTTP ' + res.status,
        502
      );
    }
    const csv = await res.text();
    return new Response(csv, {
      status: 200,
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  } catch (e) {
    return jsonError('프로모션 일정을 불러오는 중 오류가 발생했습니다: ' + e.message, 500);
  }
}

async function handlePromoDetailRequest() {
  try {
    const res = await fetch(PROMO_DETAIL_CSV_URL);
    if (!res.ok) {
      return jsonError(
        '구글시트(프로모션상세)에서 데이터를 가져오지 못했습니다. HTTP ' + res.status,
        502
      );
    }
    const csv = await res.text();
    return new Response(csv, {
      status: 200,
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  } catch (e) {
    return jsonError('프로모션 상세품목을 불러오는 중 오류가 발생했습니다: ' + e.message, 500);
  }
}

// [2026-07-30 추가, 같은 날 카톡 "나에게 쓰기" 방식으로 구조 변경] 프로모션 일정 화면의 공유
// 메모. 로그인한 모든 사람이 같은 목록을 봄. KV(dashboard-users)에 JSON 문자열 하나로 저장:
// { entries: [{text, author, ts}, ...] } - 옛날 버전(문자열 하나짜리 {text,updatedBy,updatedAt})
// 값이 남아있어도 entries가 없으므로 안전하게 빈 목록으로 취급함(에러 안 남).
async function readPromoMemoEntries(env) {
  const raw = await env.USERS.get(PROMO_MEMO_KV_KEY);
  if (!raw) return [];
  try {
    const data = JSON.parse(raw);
    return Array.isArray(data.entries) ? data.entries : [];
  } catch (e) {
    return [];
  }
}

async function handlePromoMemoGet(env) {
  try {
    const entries = await readPromoMemoEntries(env);
    return aiJson({ ok: true, entries });
  } catch (e) {
    return jsonError('메모를 불러오는 중 오류가 발생했습니다: ' + e.message, 500);
  }
}

async function handlePromoMemoPost(request, env, session) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonError('요청 형식이 올바르지 않습니다.', 400);
  }

  const text = String(body.text || '').trim();
  if (!text) {
    return jsonError('메모 내용을 입력하세요.', 400);
  }
  if (text.length > PROMO_MEMO_MAX_LEN) {
    return jsonError('메모 한 건은 ' + PROMO_MEMO_MAX_LEN + '자를 넘을 수 없습니다.', 400);
  }

  try {
    let entries = await readPromoMemoEntries(env);
    entries.push({ text, author: session.u, ts: Date.now() });
    // 오래된 항목부터 자동으로 잘라내서 무한정 쌓이지 않게 함(완전 보관은 "메모장으로 내보내기"로).
    if (entries.length > PROMO_MEMO_MAX_ENTRIES) {
      entries = entries.slice(entries.length - PROMO_MEMO_MAX_ENTRIES);
    }
    await env.USERS.put(PROMO_MEMO_KV_KEY, JSON.stringify({ entries }));
    return aiJson({ ok: true, entries });
  } catch (e) {
    return jsonError('메모 저장 중 오류가 발생했습니다: ' + e.message, 500);
  }
}
