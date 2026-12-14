/**
 * 학교앞공사알리미 - 전국 학교 검색(학교알리미) 및 실시간 건축HUB 조회 Cloudflare Worker
 *
 * [Cloudflare Workers 환경변수(Secrets) 설정 안내]
 * 1. API_KEY (필수): 공공데이터포털 국토교통부 건축HUB(ArchPmsHubService) 인증키
 * 2. VWORLD_API_KEY (필수): 브이월드 Open API 인증키
 *    - 학교 좌표(lat, lon) -> 법정동코드(sigunguCd, bjdongCd) 조회 (getAddress)
 *    - 공사 현장 주소 -> 위·경도 좌표 변환 (getCoord)
 * 3. SCHOOLINFO_API_KEY (필수): 학교알리미(schoolinfo.go.kr) Open API 인증키
 *    - ?action=searchSchools&q=학교명 요청 시 전국 초·중·고·특수학교(신설학교 포함) 실시간 검색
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

// Worker 인스턴스 내 학교알리미 목록 메모리 캐시 (12시간 유지)
let _SCHOOLINFO_CACHE = { loadedAt: 0, rows: [] };
const SCHOOLINFO_CACHE_TTL_MS = 12 * 60 * 60 * 1000;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: CORS_HEADERS });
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
 * - 4m 이내: 의무 평가 대상(필수)
 * - 4m 초과 ~ 50m 이하: 터널/발파/해체 허가 또는 최고높이·굴착영향거리(1.5×깊이+4m) 해당 시 평가 대상
 * - 50m 초과 ~ 100m 이내: 주변 공사 참고용 알림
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
 */
async function resolveRegionCodesWithVWorld(lat, lon, env) {
  const key = (env.VWORLD_API_KEY || "").trim();
  if (!key) return null;

  for (const addrType of ["parcel", "both"]) {
    try {
      const url =
        `https://api.vworld.kr/req/address?service=address&request=getAddress&version=2.0` +
        `&crs=epsg:4326&point=${encodeURIComponent(`${lon},${lat}`)}&format=json&type=${addrType}` +
        `&zipcode=true&simple=false&key=${encodeURIComponent(key)}`;
      const resp = await fetch(url);
      if (!resp.ok) continue;
      const data = await resp.json();
      const results = data?.response?.result || [];
      for (const r of results) {
        const st = r?.structure || {};
        const code10 = String(st.level4LC || "").replace(/[^0-9]/g, "");
        if (code10.length >= 10) {
          return {
            sigunguCd: code10.slice(0, 5),
            bjdongCd: code10.slice(5, 10),
            regionName: r.text || `${st.level1 || ""} ${st.level2 || ""} ${st.level4L || ""}`.trim(),
          };
        }
      }
    } catch (e) {}
  }
  return null;
}

/**
 * 브이월드(V-World) Geocoder 2.0(getCoord)로 주소 -> (lat, lon) 좌표 변환
 */
async function geocodeAddressWithVWorld(address, env) {
  const key = (env.VWORLD_API_KEY || "").trim();
  const cleanAddr = String(address || "").trim();
  if (!key || !cleanAddr) return null;

  for (const addrType of ["PARCEL", "ROAD"]) {
    try {
      const url =
        `https://api.vworld.kr/req/address?service=address&request=getCoord&version=2.0` +
        `&crs=epsg:4326&address=${encodeURIComponent(cleanAddr)}&refine=true&simple=false` +
        `&format=json&type=${addrType}&key=${encodeURIComponent(key)}`;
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
 * 학교알리미(schoolinfo.go.kr) Open API 전국 학교 목록 조회 및 검색
 */
async function loadSchoolInfoAll(env) {
  const now = Date.now();
  if (_SCHOOLINFO_CACHE.rows.length > 0 && now - _SCHOOLINFO_CACHE.loadedAt < SCHOOLINFO_CACHE_TTL_MS) {
    return _SCHOOLINFO_CACHE.rows;
  }

  const key = (env.SCHOOLINFO_API_KEY || "").trim();
  if (!key) return [];

  // 초(02), 중(03), 고(04), 특수(05), 각종(06) 병렬 조회
  const kindCodes = ["02", "03", "04", "05"];
  const requests = kindCodes.map(async (knd) => {
    try {
      const url = `https://www.schoolinfo.go.kr/openApi.do?apiKey=${encodeURIComponent(key)}&apiType=0&schulKndCode=${knd}`;
      const resp = await fetch(url);
      if (!resp.ok) return [];
      const data = await resp.json();
      const list = data?.list || data?.data || [];
      return Array.isArray(list) ? list : [];
    } catch (e) {
      return [];
    }
  });

  const chunks = await Promise.all(requests);
  const merged = [];
  const seen = new Set();
  for (const arr of chunks) {
    for (const row of arr) {
      const code = String(row.SCHUL_CODE || "");
      const name = String(row.SCHUL_NM || "").trim();
      if (!name) continue;
      const keyId = code || `${name}|${row.SCHUL_RDNMA || row.ADRES || ""}`;
      if (seen.has(keyId)) continue;
      seen.add(keyId);
      merged.push({
        schoolCode: code,
        name,
        address: String(row.SCHUL_RDNMA || row.ADRES || "").trim(),
        lat: parseFloat(row.LTTUD || row.Y_CRD || "0") || 0,
        lon: parseFloat(row.LGTUD || row.X_CRD || "0") || 0,
        schulKndCode: String(row.SCHUL_KND_SC_CODE || ""),
        sidoCode: String(row.ATPT_OFCDC_SC_CODE || ""),
        sggCode: String(row.ADRCD_CD || ""),
      });
    }
  }

  if (merged.length > 0) {
    _SCHOOLINFO_CACHE = { loadedAt: now, rows: merged };
  }
  return merged;
}

async function handleSearchSchools(searchParams, env) {
  const q = (searchParams.get("q") || "").trim();
  if (!q) {
    return jsonResponse({ ok: false, error: "검색할 학교명(q)을 입력해 주세요." }, 400);
  }
  if (!env.SCHOOLINFO_API_KEY) {
    return jsonResponse({
      ok: false,
      error: "Cloudflare Worker 환경변수 SCHOOLINFO_API_KEY가 설정되지 않았습니다.",
    }, 500);
  }

  const allSchools = await loadSchoolInfoAll(env);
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
      const geo = await geocodeAddressWithVWorld(s.address, env);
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
    count: matched.length,
    schools: matched,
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
    const action = (searchParams.get("action") || "").trim();

    if (action === "searchSchools") {
      try {
        return await handleSearchSchools(searchParams, env);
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
        const region = await resolveRegionCodesWithVWorld(lat, lon, env);
        if (!region) {
          return jsonResponse({
            ok: false,
            error: "브이월드(VWORLD_API_KEY)로 학교 좌표의 법정동 코드를 조회하지 못했습니다. VWORLD_API_KEY 설정을 확인해 주세요.",
          }, 422);
        }
        sigunguCd = region.sigunguCd;
        bjdongCd = region.bjdongCd;
        regionName = region.regionName;
      }

      const permits = await fetchArchHubPermits(sigunguCd, bjdongCd, env.API_KEY);
      const nowLabel = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";
      const sites = [];

      const limitedPermits = permits.slice(0, 40);
      for (let i = 0; i < limitedPermits.length; i++) {
        const item = limitedPermits[i];
        const platPlc = (item.platPlc || "").trim();
        if (!platPlc) continue;

        const geo = await geocodeAddressWithVWorld(platPlc, env);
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
        totalPermitsChecked: limitedPermits.length,
        count: sites.length,
        sites,
      });
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message || "중계 서버 조회 오류" }, 500);
    }
  },
};
