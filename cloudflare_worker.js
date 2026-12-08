/**
 * 학교앞공사알리미 - 전국 학교 실시간 건축HUB 조회 Cloudflare Worker 중계 서버
 *
 * [Cloudflare Workers 환경변수(Secrets) 설정 안내]
 * 1. API_KEY (필수): 공공데이터포털 국토교통부 건축HUB(ArchPmsHubService) 인증키
 * 2. KAKAO_REST_API_KEY (권장): 카카오 REST API 키
 *    - 설정 시 학교 좌표(lat, lon) -> 법정동코드(sigunguCd, bjdongCd) 변환 및
 *      공사 현장 주소 지오코딩이 전국 어디서나 초고속으로 정확하게 동작합니다.
 *
 * [호출 예시]
 * GET https://school-alert-proxy.ansim-school.workers.dev/?lat=37.532372&lon=126.996466&schoolName=서울보광초등학교
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json; charset=utf-8",
};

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

async function resolveRegionCodes(lat, lon, env) {
  if (!env.KAKAO_REST_API_KEY) return null;
  const url = `https://dapi.kakao.com/v2/local/geo/coord2regioncode.json?x=${lon}&y=${lat}`;
  const resp = await fetch(url, {
    headers: { Authorization: `KakaoAK ${env.KAKAO_REST_API_KEY}` },
  });
  if (!resp.ok) return null;
  const data = await resp.json();
  const docs = data.documents || [];
  // region_type === "B" (법정동) 우선
  const bDoc = docs.find((d) => d.region_type === "B") || docs[0];
  if (!bDoc || !bDoc.code || bDoc.code.length < 10) return null;
  return {
    sigunguCd: bDoc.code.slice(0, 5),
    bjdongCd: bDoc.code.slice(5, 10),
    regionName: bDoc.address_name || "",
  };
}

async function geocodeAddress(address, env) {
  if (!address) return null;
  if (env.KAKAO_REST_API_KEY) {
    try {
      const url = `https://dapi.kakao.com/v2/local/search/address.json?query=${encodeURIComponent(address)}&size=1`;
      const resp = await fetch(url, {
        headers: { Authorization: `KakaoAK ${env.KAKAO_REST_API_KEY}` },
      });
      if (resp.ok) {
        const data = await resp.json();
        const doc = (data.documents || [])[0];
        if (doc && doc.x && doc.y) {
          return { lat: parseFloat(doc.y), lon: parseFloat(doc.x) };
        }
      }
    } catch (e) {}
  }
  // Nominatim 폴백
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=kr&q=${encodeURIComponent(address)}`;
    const resp = await fetch(url, {
      headers: { "User-Agent": "SchoolAlertProxy/1.0" },
    });
    if (resp.ok) {
      const arr = await resp.json();
      if (arr && arr[0]) {
        return { lat: parseFloat(arr[0].lat), lon: parseFloat(arr[0].lon) };
      }
    }
  } catch (e) {}
  return null;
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

  // 최근 3년 이내 허가·착공 건 중 사용승인일(useAprDay)이 없는 진행 중 공사만 필터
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
    const lat = parseFloat(searchParams.get("lat"));
    const lon = parseFloat(searchParams.get("lon"));
    const schoolName = (searchParams.get("schoolName") || "선택 학교").trim();
    const radiusM = Math.min(300, Math.max(50, parseFloat(searchParams.get("radiusM") || "150")));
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
        const region = await resolveRegionCodes(lat, lon, env);
        if (!region) {
          return jsonResponse({
            ok: false,
            error: "학교 좌표의 법정동 코드를 조회하지 못했습니다. KAKAO_REST_API_KEY 설정 또는 sigunguCd/bjdongCd 전달이 필요합니다.",
          }, 422);
        }
        sigunguCd = region.sigunguCd;
        bjdongCd = region.bjdongCd;
        regionName = region.regionName;
      }

      const permits = await fetchArchHubPermits(sigunguCd, bjdongCd, env.API_KEY);
      const nowLabel = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";
      const sites = [];

      // 최대 40건 지오코딩 (Worker CPU·서브리퀘스트 한도 보호)
      const limitedPermits = permits.slice(0, 40);
      for (let i = 0; i < limitedPermits.length; i++) {
        const item = limitedPermits[i];
        const platPlc = (item.platPlc || "").trim();
        if (!platPlc) continue;

        const geo = await geocodeAddress(platPlc, env);
        if (!geo) continue;

        // 중심 거리에서 학교 부지(약 45m) + 현장 부지(약 15m) 보정 추정치 적용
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
          channel: "실시간 건축HUB 중계 조회",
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
        totalPermitsChecked: limitedPermits.length,
        count: sites.length,
        sites,
      });
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message || "중계 서버 조회 오류" }, 500);
    }
  },
};
