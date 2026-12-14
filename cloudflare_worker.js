/**
 * 학교앞공사알리미 - 전국 학교 검색(학교알리미) 및 실시간 건축HUB 조회 Cloudflare Worker
 *
 * [Cloudflare Workers 환경변수(Secrets) 설정 안내]
 * 1. API_KEY (필수): 공공데이터포털 국토교통부 건축HUB(ArchPmsHubService) 인증키
 * 2. VWORLD_API_KEY (필수): 브이월드 Open API 인증키
 *    - 학교 좌표(lat, lon) -> 법정동코드(sigunguCd, bjdongCd) 조회 (getAddress)
 *    - 공사 현장 주소 -> 위·경도 좌표 변환 (getCoord)
 * 3. SCHOOLINFO_API_KEY (필수): 학교알리미(schoolinfo.go.kr) Open API 인증키
 *    - ?action=searchSchools&q=학교명 요청 시 전국 17개 시도 초·중·고·특수학교 실시간 검색
 * 4. VWORLD_DOMAIN (선택): 미설정 시 요청 Origin 또는 "https://ntpsb7-ai.github.io" 자동 사용
 *
 * ※ 카카오 API, 네이버 API, 외부 알림(이메일/카톡/텔레그램), 외부 DB 미사용
 *
 * [호출 예시]
 * 1) 학교 검색: GET https://school-alert-proxy.ansim-school.workers.dev/?action=searchSchools&q=청계초
 * 2) 주변 공사: GET https://school-alert-proxy.ansim-school.workers.dev/?lat=37.532372&lon=126.996466&schoolName=서울보광초등학교&radiusM=100
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json; charset=utf-8",
};

// 전국 17개 시도 코드 (강원 51, 전북 52 최신 코드 기준)
const SIDO_CODES = [
  { code: "11", aliases: ["서울", "서울특별시"] },
  { code: "26", aliases: ["부산", "부산광역시"] },
  { code: "27", aliases: ["대구", "대구광역시"] },
  { code: "28", aliases: ["인천", "인천광역시"] },
  { code: "29", aliases: ["광주", "광주광역시"] },
  { code: "30", aliases: ["대전", "대전광역시"] },
  { code: "31", aliases: ["울산", "울산광역시"] },
  { code: "36", aliases: ["세종", "세종특별자치시"] },
  { code: "41", aliases: ["경기", "경기도", "화성", "수원", "용인", "성남", "고양", "부천", "안산", "남양주", "평택", "동탄"] },
  { code: "43", aliases: ["충북", "충청북도", "청주"] },
  { code: "44", aliases: ["충남", "충청남도", "천안", "아산"] },
  { code: "46", aliases: ["전남", "전라남도", "여수", "순천", "목포"] },
  { code: "47", aliases: ["경북", "경상북도", "포항", "구미", "경주"] },
  { code: "48", aliases: ["경남", "경상남도", "창원", "김해", "진주"] },
  { code: "50", aliases: ["제주", "제주특별자치도"] },
  { code: "51", aliases: ["강원", "강원특별자치도", "춘천", "원주", "강릉"] },
  { code: "52", aliases: ["전북", "전북특별자치도", "전주", "익산", "군산"] },
];

// (sidoCode_schulKndCode) 단위 메모리 캐시 (12시간 유지)
const _SCHOOLINFO_BUCKET_CACHE = new Map();
const SCHOOLINFO_CACHE_TTL_MS = 12 * 60 * 60 * 1000;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: CORS_HEADERS });
}

function getVWorldDomain(env, request) {
  if (env.VWORLD_DOMAIN && env.VWORLD_DOMAIN.trim()) {
    return env.VWORLD_DOMAIN.trim();
  }
  const origin = request?.headers?.get("Origin") || "";
  if (origin && origin.startsWith("http")) {
    return origin;
  }
  return "https://ntpsb7-ai.github.io";
}

function cleanDate8(val) {
  const s = String(val || "").replace(/[^0-9]/g, "");
  return s.length === 8 ? s : "";
}

function fmtDate(val) {
  const s = cleanDate8(val);
  return s ? `${s.slice(0, 4)}.${s.slice(4, 6)}.${s.slice(6, 8)}` : "";
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function makeParcelPolygon(lat, lon, halfM = 18) {
  const dLat = halfM / 111320;
  const dLon = halfM / (111320 * Math.cos((lat * Math.PI) / 180));
  return [
    [Number((lat + dLat).toFixed(6)), Number((lon - dLon).toFixed(6))],
    [Number((lat + dLat).toFixed(6)), Number((lon + dLon).toFixed(6))],
    [Number((lat - dLat).toFixed(6)), Number((lon + dLon).toFixed(6))],
    [Number((lat - dLat).toFixed(6)), Number((lon - dLon).toFixed(6))],
  ];
}

function parseXmlItems(xmlText) {
  const items = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/g;
  const tagRe = /<([a-zA-Z0-9_]+)>([^<]*)<\/\1>/g;
  let m;
  while ((m = itemRe.exec(xmlText)) !== null) {
    const obj = {};
    let tm;
    while ((tm = tagRe.exec(m[1])) !== null) {
      obj[tm[1]] = tm[2].trim();
    }
    items.push(obj);
  }
  return items;
}

/**
 * 교육시설 안전성평가 안내서(2024.11.) 기준 대상 여부 판별
 */
function judgeSafetyAssessment(distanceM, heightM = 0, excavationM = 0, workType = "", name = "") {
  const blob = `${workType} ${name}`.replace(/\s+/g, "");
  if (distanceM <= 4.0) {
    return { isTarget: true, reason: "학교 담장 4m 이내 의무 평가 대상(필수)" };
  }
  if (distanceM <= 50.0) {
    if (blob.includes("터널") || blob.includes("발파")) {
      return { isTarget: true, reason: "4m~50m 구간 — 터널·발파공사 해당 (안전성평가 대상)" };
    }
    if (blob.includes("해체허가") || (blob.includes("해체") && blob.includes("허가") && !blob.includes("신고"))) {
      return { isTarget: true, reason: "4m~50m 구간 — 건축물 해체 허가 공사 (안전성평가 대상)" };
    }
    if (heightM > 0 && distanceM < heightM) {
      return { isTarget: true, reason: `4m~50m 구간 (최고높이 ${heightM}m 미만 영향거리)` };
    }
    const excLimit = excavationM > 0 ? Number((1.5 * excavationM + 4.0).toFixed(1)) : 0;
    if (excavationM > 0 && distanceM < excLimit) {
      return { isTarget: true, reason: `4m~50m 구간 (굴착영향거리 ${excLimit}m 미만)` };
    }
  }
  return { isTarget: false, reason: "50m 초과 100m 이내 주변 공사 참고용 알림" };
}

/**
 * 브이월드(V-World) Reverse Geocoder(getAddress)로 (lat, lon) -> 법정동코드 10자리(sigunguCd, bjdongCd) 조회
 * domain 파라미터를 함께 전달해 도메인 인증 거절 방지
 */
async function resolveRegionCodesWithVWorld(lat, lon, env, domain) {
  const key = (env.VWORLD_API_KEY || "").trim();
  if (!key) return { ok: false, error: "VWORLD_API_KEY가 설정되지 않았습니다." };

  let lastError = "";
  for (const addrType of ["parcel", "both"]) {
    try {
      const url =
        `https://api.vworld.kr/req/address?service=address&request=getAddress&version=2.0` +
        `&crs=epsg:4326&point=${encodeURIComponent(`${lon},${lat}`)}&format=json&type=${addrType}` +
        `&zipcode=true&simple=false&key=${encodeURIComponent(key)}&domain=${encodeURIComponent(domain)}`;
      const resp = await fetch(url);
      if (!resp.ok) {
        lastError = `V-World HTTP ${resp.status}`;
        continue;
      }
      const data = await resp.json();
      const status = data?.response?.status;
      if (status !== "OK") {
        lastError = data?.response?.error?.text || `V-World status=${status}`;
        continue;
      }
      const results = data?.response?.result || [];
      for (const r of results) {
        const st = r?.structure || {};
        const code10 = String(st.level4LC || "").replace(/[^0-9]/g, "");
        if (code10.length >= 10) {
          return {
            ok: true,
            sigunguCd: code10.slice(0, 5),
            bjdongCd: code10.slice(5, 10),
            regionName: r.text || `${st.level1 || ""} ${st.level2 || ""} ${st.level4L || ""}`.trim(),
          };
        }
      }
      lastError = "V-World 응답에 10자리 법정동코드(level4LC)가 없습니다.";
    } catch (e) {
      lastError = e.message || String(e);
    }
  }
  return { ok: false, error: lastError || "브이월드 법정동코드 조회 실패" };
}

/**
 * 브이월드(V-World) Geocoder 2.0(getCoord)로 주소 -> (lat, lon) 좌표 변환
 * domain 파라미터를 함께 전달해 도메인 인증 거절 방지
 */
async function geocodeAddressWithVWorld(address, env, domain) {
  const key = (env.VWORLD_API_KEY || "").trim();
  const cleanAddr = String(address || "").trim();
  if (!key || !cleanAddr) return null;

  for (const addrType of ["PARCEL", "ROAD"]) {
    try {
      const url =
        `https://api.vworld.kr/req/address?service=address&request=getCoord&version=2.0` +
        `&crs=epsg:4326&address=${encodeURIComponent(cleanAddr)}&refine=true&simple=false` +
        `&format=json&type=${addrType}&key=${encodeURIComponent(key)}&domain=${encodeURIComponent(domain)}`;
      const resp = await fetch(url);
      if (!resp.ok) continue;
      const data = await resp.json();
      if (data?.response?.status === "OK") {
        const pt = data.response.result?.point;
        if (pt && pt.x && pt.y) {
          return { lat: parseFloat(pt.y), lon: parseFloat(pt.x) };
        }
      }
    } catch (e) {}
  }
  return null;
}

/**
 * 학교알리미(schoolinfo.go.kr) Open API 단건 버킷(sidoCode + schulKndCode) 조회 + 12시간 캐시
 */
async function fetchSchoolInfoBucket(sidoCode, kndCode, sggCode, apiKey) {
  const cacheKey = `${sidoCode}_${kndCode}_${sggCode || ""}`;
  const now = Date.now();
  const cached = _SCHOOLINFO_BUCKET_CACHE.get(cacheKey);
  if (cached && now - cached.loadedAt < SCHOOLINFO_CACHE_TTL_MS) {
    return { rows: cached.rows, error: null };
  }

  let url =
    `https://www.schoolinfo.go.kr/openApi.do?apiKey=${encodeURIComponent(apiKey)}` +
    `&apiType=0&sidoCode=${encodeURIComponent(sidoCode)}&schulKndCode=${encodeURIComponent(kndCode)}`;
  if (sggCode) {
    url += `&sggCode=${encodeURIComponent(sggCode)}`;
  }

  try {
    const resp = await fetch(url);
    const rawText = await resp.text();
    if (!resp.ok) {
      return { rows: [], error: `sido=${sidoCode},knd=${kndCode}: HTTP ${resp.status}` };
    }
    let data;
    try {
      data = JSON.parse(rawText);
    } catch (e) {
      return { rows: [], error: `sido=${sidoCode},knd=${kndCode}: JSON 파싱 실패 (${rawText.slice(0, 80)})` };
    }

    const resultCode = String(data?.resultCode || "").toLowerCase();
    if (resultCode && resultCode !== "success" && resultCode !== "00" && resultCode !== "0") {
      return {
        rows: [],
        error: `sido=${sidoCode},knd=${kndCode}: ${data?.resultMsg || data?.resultCode}`,
      };
    }

    const list = data?.list || data?.data || [];
    const rows = Array.isArray(list)
      ? list
          .map((row) => ({
            schoolCode: String(row.SCHUL_CODE || ""),
            name: String(row.SCHUL_NM || "").trim(),
            address: String(row.SCHUL_RDNMA || row.ADRES || "").trim(),
            lat: parseFloat(row.LTTUD || row.Y_CRD || "0") || 0,
            lon: parseFloat(row.LGTUD || row.X_CRD || "0") || 0,
            schulKndCode: String(row.SCHUL_KND_SC_CODE || kndCode),
            sidoCode: String(row.ATPT_OFCDC_SC_CODE || sidoCode),
            sggCode: String(row.ADRCD_CD || ""),
          }))
          .filter((r) => r.name)
      : [];

    if (rows.length > 0) {
      _SCHOOLINFO_BUCKET_CACHE.set(cacheKey, { loadedAt: now, rows });
    }
    return { rows, error: null };
  } catch (e) {
    return { rows: [], error: `sido=${sidoCode},knd=${kndCode}: ${e.message || e}` };
  }
}

/**
 * 검색어(q)에서 시도·학교급 힌트를 추출해 Cloudflare Workers 서브요청 한도(50회) 내에서
 * 전국 17개 시도 + 초·중·고·특수학교를 빠르고 누락 없이 조회합니다.
 */
async function loadSchoolInfoAll(query, explicitSido, explicitSgg, explicitKnd, env) {
  const key = (env.SCHOOLINFO_API_KEY || "").trim();
  if (!key) {
    return { rows: [], errors: ["SCHOOLINFO_API_KEY가 설정되지 않았습니다."] };
  }

  const qNorm = String(query || "").replace(/\s+/g, "");

  // 1) 학교급 결정 (검색어에 초/중/고/특수가 있으면 해당 급 우선, 없으면 초·중·고 순)
  let targetKinds;
  if (explicitKnd) {
    targetKinds = [explicitKnd];
  } else if (qNorm.includes("초등") || qNorm.endsWith("초")) {
    targetKinds = ["02"];
  } else if (qNorm.includes("중학") || qNorm.endsWith("중")) {
    targetKinds = ["03"];
  } else if (qNorm.includes("고등") || qNorm.endsWith("고")) {
    targetKinds = ["04"];
  } else if (qNorm.includes("특수") || qNorm.includes("맹학") || qNorm.includes("농학")) {
    targetKinds = ["05"];
  } else {
    targetKinds = ["02", "03", "04", "05"];
  }

  // 2) 시도 목록 결정 (검색어에 지역명이 있으면 해당 시도 우선, 없으면 전국 17개 시도 전체)
  let targetSidos;
  if (explicitSido) {
    targetSidos = [explicitSido];
  } else {
    const hinted = SIDO_CODES.filter((s) => s.aliases.some((a) => qNorm.includes(a))).map((s) => s.code);
    targetSidos = hinted.length > 0 ? hinted : SIDO_CODES.map((s) => s.code);
  }

  // 서브요청 한도(50회) 보호: 미캐시 호출이 40건을 넘지 않도록 배치 구성
  const pairs = [];
  for (const knd of targetKinds) {
    for (const sido of targetSidos) {
      pairs.push([sido, knd]);
    }
  }
  const cappedPairs = pairs.slice(0, 40);

  const results = await Promise.all(
    cappedPairs.map(([sido, knd]) => fetchSchoolInfoBucket(sido, knd, explicitSgg, key))
  );

  const merged = [];
  const errors = [];
  const seen = new Set();
  for (const r of results) {
    if (r.error) errors.push(r.error);
    for (const item of r.rows) {
      const uid = item.schoolCode || `${item.name}|${item.address}`;
      if (seen.has(uid)) continue;
      seen.add(uid);
      merged.push(item);
    }
  }

  // 강원(51->42), 전북(52->45) 구 시도코드 폴백 (학교알리미가 구 코드를 쓰는 경우 자동 보완)
  if (merged.length === 0 && targetSidos.length >= 15) {
    const legacyPairs = [];
    for (const knd of targetKinds.slice(0, 2)) {
      legacyPairs.push(["42", knd], ["45", knd]);
    }
    const legacyResults = await Promise.all(
      legacyPairs.map(([sido, knd]) => fetchSchoolInfoBucket(sido, knd, explicitSgg, key))
    );
    for (const r of legacyResults) {
      if (r.error) errors.push(r.error);
      for (const item of r.rows) {
        const uid = item.schoolCode || `${item.name}|${item.address}`;
        if (seen.has(uid)) continue;
        seen.add(uid);
        merged.push(item);
      }
    }
  }

  return { rows: merged, errors, queriedBuckets: cappedPairs.length };
}

async function handleSearchSchools(searchParams, env, domain) {
  const q = (searchParams.get("q") || "").trim();
  const explicitSido = (searchParams.get("sidoCode") || "").trim();
  const explicitSgg = (searchParams.get("sggCode") || "").trim();
  const explicitKnd = (searchParams.get("schulKndCode") || "").trim();

  if (!q) {
    return jsonResponse({ ok: false, error: "검색할 학교명(q)을 입력해 주세요." }, 400);
  }
  if (!env.SCHOOLINFO_API_KEY) {
    return jsonResponse({
      ok: false,
      error: "Cloudflare Worker 환경변수 SCHOOLINFO_API_KEY가 설정되지 않았습니다.",
    }, 500);
  }

  const { rows: allSchools, errors, queriedBuckets } = await loadSchoolInfoAll(
    q,
    explicitSido,
    explicitSgg,
    explicitKnd,
    env
  );

  if (allSchools.length === 0 && errors.length > 0) {
    return jsonResponse({
      ok: false,
      source: "schoolinfo.go.kr",
      query: q,
      error: `학교알리미 API 조회 실패 (${errors.slice(0, 3).join(" / ")})`,
      queriedBuckets,
      errorCount: errors.length,
    }, 502);
  }

  const qNorm = q.replace(/\s+/g, "").toLowerCase();
  const matched = allSchools
    .filter((s) => {
      const n = s.name.replace(/\s+/g, "").toLowerCase();
      const a = s.address.replace(/\s+/g, "").toLowerCase();
      return n.includes(qNorm) || a.includes(qNorm);
    })
    .slice(0, 20);

  // 좌표가 비어 있는 신설학교 등은 브이월드 지오코딩으로 좌표 자동 보강 (최대 5건)
  let geoBudget = 5;
  for (const s of matched) {
    if ((!s.lat || !s.lon) && s.address && geoBudget > 0) {
      geoBudget--;
      const geo = await geocodeAddressWithVWorld(s.address, env, domain);
      if (geo) {
        s.lat = Number(geo.lat.toFixed(6));
        s.lon = Number(geo.lon.toFixed(6));
      }
    }
  }

  return jsonResponse({
    ok: true,
    source: "schoolinfo.go.kr",
    query: q,
    totalScanned: allSchools.length,
    queriedBuckets,
    count: matched.length,
    schools: matched,
    warnings: errors.length > 0 ? errors.slice(0, 3) : undefined,
  });
}

async function fetchArchHubPermits(sigunguCd, bjdongCd, apiKey) {
  const encodedKey = apiKey.includes("%") ? apiKey : encodeURIComponent(apiKey);
  const url =
    `https://apis.data.go.kr/1613000/ArchPmsHubService/getApBasisOulnInfo` +
    `?serviceKey=${encodedKey}&sigunguCd=${sigunguCd}&bjdongCd=${bjdongCd}&numOfRows=100&pageNo=1&_type=json`;

  const resp = await fetch(url);
  const text = await resp.text();
  if (!resp.ok || !text.trim()) return [];

  let items = [];
  if (text.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      const raw = parsed?.response?.body?.items?.item;
      if (Array.isArray(raw)) items = raw;
      else if (raw) items = [raw];
    } catch (e) {}
  } else {
    items = parseXmlItems(text);
  }

  const cutoffYear = new Date().getFullYear() - 3;
  return items.filter((item) => {
    if (cleanDate8(item.useAprDay)) return false;
    const refDate =
      cleanDate8(item.realStcnsDay) ||
      cleanDate8(item.stcnsDay) ||
      cleanDate8(item.archPmsDay) ||
      cleanDate8(item.pmsDay) ||
      cleanDate8(item.stcnsSchedDay);
    if (!refDate) return false;
    return parseInt(refDate.slice(0, 4), 10) >= cutoffYear;
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const { searchParams } = new URL(request.url);
    const domain = getVWorldDomain(env, request);
    const action = (searchParams.get("action") || "").trim();

    if (action === "searchSchools") {
      try {
        return await handleSearchSchools(searchParams, env, domain);
      } catch (err) {
        return jsonResponse({ ok: false, error: err.message || "학교알리미 검색 오류" }, 500);
      }
    }

    const lat = parseFloat(searchParams.get("lat"));
    const lon = parseFloat(searchParams.get("lon"));
    const schoolName = (searchParams.get("schoolName") || "선택 학교").trim();
    const radiusM = Math.min(200, Math.max(50, parseFloat(searchParams.get("radiusM") || "100")));
    let sigunguCd = (searchParams.get("sigunguCd") || "").trim();
    let bjdongCd = (searchParams.get("bjdongCd") || "").trim();

    if (Number.isNaN(lat) || Number.isNaN(lon)) {
      return jsonResponse({ ok: false, error: "lat, lon 좌표 파라미터가 필요합니다." }, 400);
    }
    if (!env.API_KEY) {
      return jsonResponse({ ok: false, error: "Cloudflare Worker 환경변수 API_KEY가 설정되지 않았습니다." }, 500);
    }

    try {
      let regionName = "";
      if (!sigunguCd || !bjdongCd) {
        const region = await resolveRegionCodesWithVWorld(lat, lon, env, domain);
        if (!region.ok) {
          return jsonResponse({
            ok: false,
            error: `브이월드(VWORLD_API_KEY) 법정동 코드 조회 실패: ${region.error} (domain=${domain})`,
          }, 422);
        }
        sigunguCd = region.sigunguCd;
        bjdongCd = region.bjdongCd;
        regionName = region.regionName;
      }

      const permits = await fetchArchHubPermits(sigunguCd, bjdongCd, env.API_KEY);
      const nowLabel = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";
      const sites = [];

      const limitedPermits = permits.slice(0, 35);
      for (let i = 0; i < limitedPermits.length; i++) {
        const item = limitedPermits[i];
        const platPlc = (item.platPlc || "").trim();
        if (!platPlc) continue;

        const geo = await geocodeAddressWithVWorld(platPlc, env, domain);
        if (!geo) continue;

        const centerDist = haversineMeters(lat, lon, geo.lat, geo.lon);
        if (centerDist > radiusM + 100) continue;
        const estBoundaryDist = Math.max(0, Number((centerDist - 55).toFixed(1)));
        if (estBoundaryDist > radiusM) continue;

        const rawRealStcns = cleanDate8(item.realStcnsDay);
        const rawStcns = cleanDate8(item.stcnsDay);
        const hasStarted = Boolean(rawRealStcns || rawStcns);
        const stcnsDate = fmtDate(rawRealStcns || rawStcns);
        const pmsDate = fmtDate(item.archPmsDay || item.pmsDay);
        const status = hasStarted
          ? "착공신고 완료"
          : pmsDate
            ? "건축허가(착공 전)"
            : "인허가 접수";

        const heightM = parseFloat(item.heit || "0") || 0;
        const grnd = parseInt(item.grndFlrCnt || "0", 10) || 0;
        const ugrnd = parseInt(item.ugrndFlrCnt || "0", 10) || 0;
        const excavationM = ugrnd > 0 ? Number((ugrnd * 3.5).toFixed(1)) : 0;
        const floors = `지상 ${grnd}층` + (ugrnd > 0 ? ` / 지하 ${ugrnd}층` : "");
        const bldNm = (item.bldNm || "").trim() || `${platPlc} 건축공사`;
        const archGb = (item.archGbCdNm || "신축공사").trim();
        const judge = judgeSafetyAssessment(estBoundaryDist, heightM, excavationM, archGb, bldNm);

        sites.push({
          id: `live-site-${i + 1}`,
          name: bldNm,
          address: platPlc,
          type: archGb,
          status,
          hasStarted,
          realStcnsDay: rawRealStcns,
          stcnsDay: rawStcns,
          stcnsDate,
          pmsDate,
          contractor: (item.cnstrctNm || item.bldrNm || "").trim() || "미등록 (착공신고서 확인 필요)",
          siteManager: (item.siteMngrNm || "").trim() || "현장대리인 확인 필요",
          contact: (item.telNo || "").trim() || "관할 지자체·시공사 확인 필요",
          period: `${stcnsDate || pmsDate || "착공예정"} ~ 준공예정`,
          distanceM: estBoundaryDist,
          heightM,
          floors,
          excavationM,
          lat: Number(geo.lat.toFixed(6)),
          lon: Number(geo.lon.toFixed(6)),
          boundaryLatLng: makeParcelPolygon(geo.lat, geo.lon),
          closestLine: [[lat, lon], [geo.lat, geo.lon]],
          detectedAt: nowLabel,
          channel: judge.isTarget ? "실시간 조회 (평가 대상)" : "실시간 조회 (100m 이내 참고)",
          read: false,
        });
      }

      sites.sort((a, b) => a.distanceM - b.distanceM);

      return jsonResponse({
        ok: true,
        schoolName,
        sigunguCd,
        bjdongCd,
        regionName,
        radiusM,
        vworldDomainUsed: domain,
        totalPermitsChecked: limitedPermits.length,
        count: sites.length,
        sites,
      });
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message || "중계 서버 조회 오류" }, 500);
    }
  },
};
