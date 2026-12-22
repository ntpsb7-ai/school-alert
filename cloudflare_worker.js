/**
 * 학교앞공사알리미 - 전국 학교 검색(학교알리미) 및 실시간 건축HUB 조회 Cloudflare Worker
 *
 * [Cloudflare Workers 환경변수(Secrets) 설정 안내]
 * 1. API_KEY (필수): 공공데이터포털 국토교통부 건축HUB(ArchPmsHubService) 인증키
 * 2. VWORLD_API_KEY (필수): 브이월드 Open API 인증키
 * 3. SCHOOLINFO_API_KEY (필수): 학교알리미(schoolinfo.go.kr) Open API 인증키
 * 4. VWORLD_DOMAIN (선택): 미설정 시 요청 Origin 또는 "https://ntpsb7-ai.github.io" 자동 사용
 *
 * ※ 카카오 API, 네이버 API, 외부 알림(이메일/카톡/텔레그램), 외부 DB 미사용
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json; charset=utf-8",
};

// 전국 17개 시·도 및 시·군·구 5자리 법정동/행정코드 테이블 (학교알리미 sggCode 필수 대응 + 브이월드 520 폴백용)
const SIDO_SGG_LIST = [
  { sido: "11", sidoNm: "서울특별시", sggs: [
    ["11110","종로구"],["11140","중구"],["11170","용산구"],["11200","성동구"],["11215","광진구"],
    ["11230","동대문구"],["11260","중랑구"],["11290","성북구"],["11305","강북구"],["11320","도봉구"],
    ["11350","노원구"],["11380","은평구"],["11410","서대문구"],["11440","마포구"],["11470","양천구"],
    ["11500","강서구"],["11530","구로구"],["11545","금천구"],["11560","영등포구"],["11590","동작구"],
    ["11620","관악구"],["11650","서초구"],["11680","강남구"],["11710","송파구"],["11740","강동구"]
  ]},
  { sido: "26", sidoNm: "부산광역시", sggs: [
    ["26110","중구"],["26140","서구"],["26170","동구"],["26200","영도구"],["26230","부산진구"],
    ["26260","동래구"],["26290","남구"],["26320","북구"],["26350","해운대구"],["26380","사하구"],
    ["26410","금정구"],["26440","강서구"],["26470","연제구"],["26500","수영구"],["26530","사상구"],["26710","기장군"]
  ]},
  { sido: "27", sidoNm: "대구광역시", sggs: [
    ["27110","중구"],["27140","동구"],["27170","서구"],["27200","남구"],["27230","북구"],
    ["27260","수성구"],["27290","달서구"],["27710","달성군"],["27720","군위군"]
  ]},
  { sido: "28", sidoNm: "인천광역시", sggs: [
    ["28110","중구"],["28125","제물포구"],["28140","동구"],["28155","영종구"],["28177","미추홀구"],["28185","연수구"],
    ["28200","남동구"],["28237","부평구"],["28245","계양구"],["28260","서구"],["28275","서해구"],["28290","검단구"],
    ["28710","강화군"],["28720","옹진군"]
  ]},
  { sido: "29", sidoNm: "광주광역시", sggs: [
    ["29110","동구"],["29140","서구"],["29155","남구"],["29170","북구"],["29200","광산구"]
  ]},
  { sido: "30", sidoNm: "대전광역시", sggs: [
    ["30110","동구"],["30140","중구"],["30170","서구"],["30200","유성구"],["30230","대덕구"]
  ]},
  { sido: "31", sidoNm: "울산광역시", sggs: [
    ["31110","중구"],["31140","남구"],["31170","동구"],["31200","북구"],["31710","울주군"]
  ]},
  { sido: "36", sidoNm: "세종특별자치시", sggs: [["36110","세종특별자치시"]] },
  { sido: "41", sidoNm: "경기도", sggs: [
    ["41111","수원시 장안구"],["41113","수원시 권선구"],["41115","수원시 팔달구"],["41117","수원시 영통구"],
    ["41131","성남시 수정구"],["41133","성남시 중원구"],["41135","성남시 분당구"],["41150","의정부시"],
    ["41171","안양시 만안구"],["41173","안양시 동안구"],["41190","부천시"],["41192","부천시 원미구"],["41194","부천시 소사구"],["41196","부천시 오정구"],["41210","광명시"],["41220","평택시"],
    ["41250","동두천시"],["41271","안산시 상록구"],["41273","안산시 단원구"],
    ["41281","고양시 덕양구"],["41285","고양시 일산동구"],["41287","고양시 일산서구"],
    ["41290","과천시"],["41310","구리시"],["41360","남양주시"],["41370","오산시"],["41390","시흥시"],
    ["41410","군포시"],["41430","의왕시"],["41450","하남시"],
    ["41461","용인시 처인구"],["41463","용인시 기흥구"],["41465","용인시 수지구"],
    ["41480","파주시"],["41500","이천시"],["41550","안성시"],["41570","김포시"],["41590","화성시"],["41591","화성시 만세구"],["41593","화성시 효행구"],["41595","화성시 병점구"],["41597","화성시 동탄구"],
    ["41610","광주시"],["41630","양주시"],["41650","포천시"],["41670","여주시"],
    ["41800","연천군"],["41820","가평군"],["41830","양평군"]
  ]},
  { sido: "51", sidoNm: "강원특별자치도", sggs: [
    ["51110","춘천시"],["51130","원주시"],["51150","강릉시"],["51170","동해시"],["51190","태백시"],
    ["51210","속초시"],["51230","삼척시"],["51720","홍천군"],["51730","횡성군"],["51750","영월군"],
    ["51760","평창군"],["51770","정선군"],["51780","철원군"],["51790","화천군"],["51800","양구군"],
    ["51810","인제군"],["51820","고성군"],["51830","양양군"]
  ]},
  { sido: "43", sidoNm: "충청북도", sggs: [
    ["43111","청주시 상당구"],["43112","청주시 서원구"],["43113","청주시 흥덕구"],["43114","청주시 청원구"],
    ["43130","충주시"],["43150","제천시"],["43720","보은군"],["43730","옥천군"],["43740","영동군"],
    ["43745","증평군"],["43750","진천군"],["43760","괴산군"],["43770","음성군"],["43800","단양군"]
  ]},
  { sido: "44", sidoNm: "충청남도", sggs: [
    ["44131","천안시 동남구"],["44133","천안시 서북구"],["44150","공주시"],["44180","보령시"],["44200","아산시"],
    ["44210","서산시"],["44230","논산시"],["44250","계룡시"],["44270","당진시"],["44710","금산군"],
    ["44760","부여군"],["44770","서천군"],["44790","청양군"],["44800","홍성군"],["44810","예산군"],["44825","태안군"]
  ]},
  { sido: "52", sidoNm: "전북특별자치도", sggs: [
    ["52111","전주시 완산구"],["52113","전주시 덕진구"],["52130","군산시"],["52140","익산시"],["52180","정읍시"],
    ["52190","남원시"],["52210","김제시"],["52710","완주군"],["52720","진안군"],["52730","무주군"],
    ["52740","장수군"],["52750","임실군"],["52770","순창군"],["52790","고창군"],["52800","부안군"]
  ]},
  { sido: "46", sidoNm: "전라남도", sggs: [
    ["46110","목포시"],["46130","여수시"],["46150","순천시"],["46170","나주시"],["46230","광양시"],
    ["46710","담양군"],["46720","곡성군"],["46730","구례군"],["46770","고흥군"],["46780","보성군"],
    ["46790","화순군"],["46800","장흥군"],["46810","강진군"],["46820","해남군"],["46830","영암군"],
    ["46840","무안군"],["46860","함평군"],["46870","영광군"],["46880","장성군"],["46890","완도군"],
    ["46900","진도군"],["46910","신안군"]
  ]},
  { sido: "47", sidoNm: "경상북도", sggs: [
    ["47111","포항시 남구"],["47113","포항시 북구"],["47130","경주시"],["47150","김천시"],["47170","안동시"],
    ["47190","구미시"],["47210","영주시"],["47230","영천시"],["47250","상주시"],["47280","문경시"],
    ["47290","경산시"],["47730","의성군"],["47750","청송군"],["47760","영양군"],["47770","영덕군"],
    ["47820","청도군"],["47830","고령군"],["47840","성주군"],["47850","칠곡군"],["47900","예천군"],
    ["47920","봉화군"],["47930","울진군"],["47940","울릉군"]
  ]},
  { sido: "48", sidoNm: "경상남도", sggs: [
    ["48121","창원시 의창구"],["48123","창원시 성산구"],["48125","창원시 마산합포구"],["48127","창원시 마산회원구"],["48129","창원시 진해구"],
    ["48170","진주시"],["48220","통영시"],["48240","사천시"],["48250","김해시"],["48270","밀양시"],
    ["48310","거제시"],["48330","양산시"],["48720","의령군"],["48730","함안군"],["48740","창녕군"],
    ["48820","고성군"],["48840","남해군"],["48850","하동군"],["48860","산청군"],["48870","함양군"],
    ["48880","거창군"],["48890","합천군"]
  ]},
  { sido: "50", sidoNm: "제주특별자치도", sggs: [["50110","제주시"],["50130","서귀포시"]] }
];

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
  return { isTarget: false, reason: "50m 초과 200m 이내 주변 공사 참고용 알림" };
}

/**
 * 주소 문자열에서 시·도 및 시·군·구 5자리 코드(sigunguCd)를 매칭합니다.
 */
function inferSggFromText(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const compact = raw.replace(/\s+/g, "");

  // 1) 시도명 우선 좁히기
  let candidates = SIDO_SGG_LIST;
  const sidoHint = SIDO_SGG_LIST.filter((s) => {
    const shortNm = s.sidoNm.replace(/(특별시|광역시|특별자치시|특별자치도|도)$/, "");
    return compact.includes(s.sidoNm) || compact.includes(shortNm);
  });
  if (sidoHint.length > 0) candidates = sidoHint;

  // 2) 시군구명 긴 것부터 매칭 (예: "수원시 영통구" > "수원시")
  const flat = [];
  for (const s of candidates) {
    for (const [code, nm] of s.sggs) {
      flat.push({ sido: s.sido, sidoNm: s.sidoNm, sggCode: code, sggNm: nm });
    }
  }
  flat.sort((a, b) => b.sggNm.length - a.sggNm.length);

  for (const item of flat) {
    const nmCompact = item.sggNm.replace(/\s+/g, "");
    const nmShort = nmCompact.replace(/(시|군|구)$/, "");
    if (compact.includes(nmCompact) || (nmShort.length >= 2 && compact.includes(nmShort))) {
      return item;
    }
  }
  return null;
}

/**
 * 브이월드(V-World) Reverse Geocoder(getAddress) — Referer/User-Agent/domain 포함
 */
async function resolveRegionCodesWithVWorld(lat, lon, env, domain) {
  const key = (env.VWORLD_API_KEY || "").trim();
  if (!key) return { ok: false, error: "VWORLD_API_KEY가 설정되지 않았습니다." };

  const headers = {
    Referer: `${domain.replace(/\/+$/, "")}/`,
    Origin: domain.replace(/\/+$/, ""),
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
  };

  let lastError = "";
  for (const addrType of ["parcel", "both"]) {
    try {
      const url =
        `https://api.vworld.kr/req/address?service=address&request=getAddress&version=2.0` +
        `&crs=epsg:4326&point=${encodeURIComponent(`${lon},${lat}`)}&format=json&type=${addrType}` +
        `&zipcode=true&simple=false&key=${encodeURIComponent(key)}&domain=${encodeURIComponent(domain)}`;
      const resp = await fetch(url, { headers });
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
            source: "vworld",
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
 * 브이월드 HTTP 520 등 장애 시 대체 경로:
 * 1) 학교 주소(address) 또는 시군구 코드(sggCode)에서 sigunguCd 추출
 * 2) address가 비어 있거나 시·군·구가 없으면 (lat, lon)을 역지오코딩해 한글 주소(시·도/시·군·구/읍·면·동) 획득
 * 3) 행안부 법정동코드 API(StanReginCd, 기존 API_KEY 재사용)로 10자리 법정동코드(sigunguCd+bjdongCd) 조회
 */
async function reverseGeocodeInWorker(lat, lon) {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&zoom=18&addressdetails=1&accept-language=ko`;
    const resp = await fetch(url, { headers: { "User-Agent": "SchoolAlertProxy/1.0" } });
    if (!resp.ok) return "";
    const data = await resp.json();
    const a = data.address || {};
    const parts = [
      a.province || a.state || a.city,
      a.city && (a.province || a.state) ? a.city : "",
      a.county || a.borough || a.district,
      a.town || a.suburb || a.quarter || a.village || a.neighbourhood,
    ].filter(Boolean);
    return parts.join(" ") || data.display_name || "";
  } catch (e) {
    return "";
  }
}

/**
 * 5자리 시군구 코드로 SIDO_SGG_LIST에서 { sido, sidoNm, sggCode, sggNm } 조회
 */
function findSggByCode(sggCode) {
  const code = String(sggCode || "").replace(/[^0-9]/g, "").slice(0, 5);
  if (code.length !== 5) return null;
  for (const s of SIDO_SGG_LIST) {
    for (const [c, nm] of s.sggs) {
      if (c === code) {
        return { sido: s.sido, sidoNm: s.sidoNm, sggCode: c, sggNm: nm };
      }
    }
  }
  return null;
}

/**
 * 행안부 법정동코드 API(StanReginCd) 조회 헬퍼 (공공데이터포털 API_KEY 재사용)
 */
async function fetchStanReginCdRows(queryName, apiKey, numOfRows = 30) {
  if (!apiKey || !queryName) return [];
  try {
    const encodedKey = apiKey.includes("%") ? apiKey : encodeURIComponent(apiKey);
    const url =
      `https://apis.data.go.kr/1741000/StanReginCd/getStanReginCdList` +
      `?serviceKey=${encodedKey}&pageNo=1&numOfRows=${numOfRows}&type=json&locatadd_nm=${encodeURIComponent(queryName)}`;
    const resp = await fetch(url);
    if (!resp.ok) return [];
    const text = await resp.text();
    if (!text.trim()) return [];
    if (text.trim().startsWith("{")) {
      const data = JSON.parse(text);
      const rows = data?.StanReginCd?.[1]?.row;
      if (Array.isArray(rows)) return rows;
      if (rows) return [rows];
      return [];
    }
    // XML 폴백 파싱
    const items = [];
    const rowRe = /<row>([\s\S]*?)<\/row>/g;
    const tagRe = /<([a-zA-Z0-9_]+)>([^<]*)<\/\1>/g;
    let m;
    while ((m = rowRe.exec(text)) !== null) {
      const obj = {};
      let tm;
      while ((tm = tagRe.exec(m[1])) !== null) {
        obj[tm[1]] = tm[2].trim();
      }
      items.push(obj);
    }
    return items;
  } catch (e) {
    return [];
  }
}

async function resolveRegionCodesFallback(lat, lon, address, sggCodeParam, env) {
  let effectiveAddress = String(address || "").trim();
  let inferred = inferSggFromText(effectiveAddress);
  let sigunguCd = String(sggCodeParam || "").replace(/[^0-9]/g, "").slice(0, 5);
  if (sigunguCd.length !== 5 && inferred) {
    sigunguCd = inferred.sggCode;
  }
  if (!inferred && sigunguCd.length === 5) {
    inferred = findSggByCode(sigunguCd);
  }

  // 주소가 없거나 시군구 또는 읍·면·동 정보가 없으면 좌표 역지오코딩으로 한글 행정구역명 획득
  if (sigunguCd.length !== 5 || !/([가-힣0-9]{1,8}(?:동|읍|면|가|리))/.test(effectiveAddress)) {
    const revAddr = await reverseGeocodeInWorker(lat, lon);
    if (revAddr) {
      effectiveAddress = effectiveAddress ? `${effectiveAddress} ${revAddr}` : revAddr;
      if (!inferred) inferred = inferSggFromText(revAddr);
      if (sigunguCd.length !== 5 && inferred) sigunguCd = inferred.sggCode;
      if (!inferred && sigunguCd.length === 5) inferred = findSggByCode(sigunguCd);
    }
  }

  if (sigunguCd.length !== 5) {
    return { ok: false, error: `좌표(${lat},${lon}) 및 주소에서 5자리 시군구 코드를 판별하지 못했습니다.` };
  }

  // 주소/역지오코딩 결과에서 모든 동·읍·면·가·리 토큰 추출 (행정동 숫자 제거 변형 포함: 예 "이태원1동" -> "이태원동")
  const dongMatches = Array.from(effectiveAddress.matchAll(/([가-힣0-9]{1,8}(?:동|읍|면|가|리))/g)).map((m) => m[1]);
  const dongCandidates = [];
  for (const dm of dongMatches) {
    if (!dongCandidates.includes(dm)) dongCandidates.push(dm);
    const normalized = dm.replace(/[0-9]+(?=동$)/, "").replace(/본(?=동$)/, "");
    if (normalized && normalized !== dm && !dongCandidates.includes(normalized)) {
      dongCandidates.push(normalized);
    }
  }

  const sggPrefix = inferred ? `${inferred.sidoNm} ${inferred.sggNm}` : "";

  // 1단계: 행안부 StanReginCd API로 시군구 + 동/읍/면 정확 매칭 시도
  if (env.API_KEY && dongCandidates.length > 0) {
    for (const dongToken of dongCandidates.slice(0, 3)) {
      const qName = sggPrefix ? `${sggPrefix} ${dongToken}` : dongToken;
      const rows = await fetchStanReginCdRows(qName, env.API_KEY, 15);
      for (const row of rows) {
        const code10 = String(row.region_cd || "").replace(/[^0-9]/g, "");
        if (code10.length >= 10 && code10.startsWith(sigunguCd) && code10.slice(5, 10) !== "00000") {
          return {
            ok: true,
            source: "stanregincd_fallback",
            sigunguCd: code10.slice(0, 5),
            bjdongCd: code10.slice(5, 10),
            candidateBjdongCds: [code10.slice(5, 10)],
            regionName: row.locatadd_nm || qName,
          };
        }
      }
    }
  }

  // 2단계: 동 명칭 매칭 실패 시 시군구 전체 법정동 목록을 행안부 StanReginCd API로 조회해 매칭/대체 목록 확보
  const candidateBjdongCds = [];
  if (env.API_KEY && sggPrefix) {
    const sggRows = await fetchStanReginCdRows(sggPrefix, env.API_KEY, 100);
    const addrCompact = effectiveAddress.replace(/\s+/g, "");
    for (const row of sggRows) {
      const code10 = String(row.region_cd || "").replace(/[^0-9]/g, "");
      if (code10.length < 10 || !code10.startsWith(sigunguCd)) continue;
      const bj = code10.slice(5, 10);
      if (bj === "00000") continue;

      const locNm = String(row.locatadd_nm || "").trim();
      const lastToken = locNm.split(/\s+/).pop() || "";
      if (lastToken && lastToken.length >= 2 && addrCompact.includes(lastToken)) {
        return {
          ok: true,
          source: "stanregincd_sgg_match",
          sigunguCd: code10.slice(0, 5),
          bjdongCd: bj,
          candidateBjdongCds: [bj],
          regionName: locNm || sggPrefix,
        };
      }
      if (!candidateBjdongCds.includes(bj)) {
        candidateBjdongCds.push(bj);
      }
    }
  }

  // 행안부 API 미매칭 시에도 sigunguCd + 시군구 내 법정동 후보 목록을 함께 반환해 누락 방지
  return {
    ok: true,
    source: candidateBjdongCds.length > 0 ? "stanregincd_sgg_list_fallback" : "address_sgg_fallback",
    sigunguCd,
    bjdongCd: "",
    candidateBjdongCds,
    regionName: sggPrefix || effectiveAddress,
  };
}

/**
 * 브이월드 Geocoder 2.0(getCoord) -> 실패(520 등) 시 Nominatim 폴백 (공사 현장 주소 좌표 변환용)
 * ctx.vworldBlocked 플래그로 동일 요청 내 반복 520 호출 방지, ctx.nominatimBudget으로 서브요청 한도 보호
 */
async function geocodeAddressSafe(address, env, domain, ctx = {}) {
  const key = (env.VWORLD_API_KEY || "").trim();
  const cleanAddr = String(address || "").trim();
  if (!cleanAddr) return null;

  if (key && !ctx.vworldBlocked) {
    const headers = {
      Referer: `${domain.replace(/\/+$/, "")}/`,
      Origin: domain.replace(/\/+$/, ""),
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
    };
    for (const addrType of ["PARCEL", "ROAD"]) {
      try {
        const url =
          `https://api.vworld.kr/req/address?service=address&request=getCoord&version=2.0` +
          `&crs=epsg:4326&address=${encodeURIComponent(cleanAddr)}&refine=true&simple=false` +
          `&format=json&type=${addrType}&key=${encodeURIComponent(key)}&domain=${encodeURIComponent(domain)}`;
        const resp = await fetch(url, { headers });
        if (!resp.ok) {
          if (resp.status === 520 || resp.status === 403 || resp.status >= 500) {
            ctx.vworldBlocked = true;
            break;
          }
          continue;
        }
        const data = await resp.json();
        if (data?.response?.status === "OK") {
          const pt = data.response.result?.point;
          if (pt && pt.x && pt.y) {
            return { lat: parseFloat(pt.y), lon: parseFloat(pt.x) };
          }
        }
      } catch (e) {}
    }
  }

  // 브라우저에서 브이월드 JSONP 지오코딩이 가능한 경우(clientVWorld=1), Worker의 VWorld가 차단되면
  // 부정확한 Nominatim 대신 unresolvedPermits로 내려 브라우저 브이월드 getCoord JSONP로 정확 좌표 보강
  if (ctx.clientVWorld && ctx.vworldBlocked) {
    return null;
  }

  // 브이월드 520/오류 시 공사 현장 주소 좌표 Nominatim 폴백 (서브요청 한도 내)
  if (typeof ctx.nominatimBudget === "number") {
    if (ctx.nominatimBudget <= 0) return null;
    ctx.nominatimBudget--;
  }
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=kr&q=${encodeURIComponent(cleanAddr)}`;
    const resp = await fetch(url, { headers: { "User-Agent": "SchoolAlertProxy/1.0" } });
    if (resp.ok) {
      const arr = await resp.json();
      if (arr && arr[0]) {
        return { lat: parseFloat(arr[0].lat), lon: parseFloat(arr[0].lon) };
      }
    }
  } catch (e) {}
  return null;
}

/**
 * 학교알리미(schoolinfo.go.kr) Open API 조회 (sidoCode + sggCode + schulKndCode 필수 전달)
 */
async function fetchSchoolInfoBucket(sidoCode, sggCode, kndCode, apiKey) {
  const cacheKey = `${sidoCode}_${sggCode}_${kndCode}`;
  const now = Date.now();
  const cached = _SCHOOLINFO_BUCKET_CACHE.get(cacheKey);
  if (cached && now - cached.loadedAt < SCHOOLINFO_CACHE_TTL_MS) {
    return { rows: cached.rows, error: null };
  }

  const url =
    `https://www.schoolinfo.go.kr/openApi.do?apiKey=${encodeURIComponent(apiKey)}` +
    `&apiType=0&sidoCode=${encodeURIComponent(sidoCode)}&sggCode=${encodeURIComponent(sggCode)}&schulKndCode=${encodeURIComponent(kndCode)}`;

  try {
    const resp = await fetch(url);
    const rawText = await resp.text();
    if (!resp.ok) {
      return { rows: [], error: `sido=${sidoCode},sgg=${sggCode},knd=${kndCode}: HTTP ${resp.status}` };
    }
    let data;
    try {
      data = JSON.parse(rawText);
    } catch (e) {
      return { rows: [], error: `sido=${sidoCode},sgg=${sggCode},knd=${kndCode}: JSON 파싱 실패` };
    }

    const resultCode = String(data?.resultCode || "").toLowerCase();
    if (resultCode && resultCode !== "success" && resultCode !== "00" && resultCode !== "0") {
      return {
        rows: [],
        error: `sido=${sidoCode},sgg=${sggCode},knd=${kndCode}: ${data?.resultMsg || data?.resultCode}`,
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
            sggCode: String(row.ADRCD_CD || sggCode).slice(0, 5),
          }))
          .filter((r) => r.name)
      : [];

    if (rows.length > 0) {
      _SCHOOLINFO_BUCKET_CACHE.set(cacheKey, { loadedAt: now, rows });
    }
    return { rows, error: null };
  } catch (e) {
    return { rows: [], error: `sido=${sidoCode},sgg=${sggCode},knd=${kndCode}: ${e.message || e}` };
  }
}

async function handleSearchSchools(searchParams, env, domain) {
  const q = (searchParams.get("q") || "").trim();
  let sidoCode = (searchParams.get("sidoCode") || "").trim();
  let sggCode = (searchParams.get("sggCode") || "").trim();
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

  // sggCode가 비어 있으면 검색어(예: "화성 청계초", "서울보광초등학교")에서 시·군·구 또는 시·도 자동 추론
  let targetSggCodes = [];
  if (sggCode) {
    targetSggCodes = [sggCode];
    if (!sidoCode) sidoCode = sggCode.slice(0, 2);
  } else {
    const inferred = inferSggFromText(q);
    if (inferred) {
      sidoCode = inferred.sido;
      targetSggCodes = [inferred.sggCode];
    } else {
      // 시·도명만 포함된 경우(예: "서울보광초등학교") 해당 시·도의 전체 시·군·구 일괄 검색
      const qComp = q.replace(/\s+/g, "");
      const matchedSido = sidoCode
        ? SIDO_SGG_LIST.find((s) => s.sido === sidoCode)
        : SIDO_SGG_LIST.find((s) => {
            const shortNm = s.sidoNm.replace(/(특별시|광역시|특별자치시|특별자치도|도)$/, "");
            return qComp.includes(s.sidoNm) || qComp.includes(shortNm);
          });
      if (matchedSido) {
        sidoCode = matchedSido.sido;
        targetSggCodes = matchedSido.sggs.map(([code]) => code);
      }
    }
  }

  if (!sidoCode || targetSggCodes.length === 0) {
    return jsonResponse({
      ok: false,
      error: "학교알리미 조회를 위해 시·도와 시·군·구를 선택하거나, 검색어에 지역명을 포함해 주세요(예: 서울보광초, 화성 청계초).",
    }, 400);
  }

  const qNorm = q.replace(/\s+/g, "");
  let targetKinds;
  if (explicitKnd) {
    targetKinds = [explicitKnd];
  } else if (qNorm.includes("초등") || qNorm.endsWith("초")) {
    targetKinds = ["02"];
  } else if (qNorm.includes("중학") || qNorm.endsWith("중")) {
    targetKinds = ["03"];
  } else if (qNorm.includes("고등") || qNorm.endsWith("고")) {
    targetKinds = ["04"];
  } else if (qNorm.includes("특수")) {
    targetKinds = ["05"];
  } else {
    targetKinds = targetSggCodes.length > 10 ? ["02"] : ["02", "03", "04", "05"];
  }

  // Cloudflare Workers 서브요청 한도(50회) 내에서 (sggCode x schulKndCode) 병렬 조회
  const pairs = [];
  for (const knd of targetKinds) {
    for (const sc of targetSggCodes) {
      pairs.push([sc, knd]);
    }
  }
  const cappedPairs = pairs.slice(0, 42);

  const results = await Promise.all(
    cappedPairs.map(([sc, knd]) => fetchSchoolInfoBucket(sidoCode, sc, knd, env.SCHOOLINFO_API_KEY))
  );

  // 강원(51->42), 전북(52->45) 구 코드 자동 폴백
  let allSchools = [];
  const errors = [];
  const seen = new Set();
  for (const r of results) {
    if (r.error) errors.push(r.error);
    for (const item of r.rows) {
      const uid = item.schoolCode || `${item.name}|${item.address}`;
      if (seen.has(uid)) continue;
      seen.add(uid);
      allSchools.push(item);
    }
  }
  if (allSchools.length === 0 && (sidoCode === "51" || sidoCode === "52") && targetSggCodes.length <= 5) {
    const legacySido = sidoCode === "51" ? "42" : "45";
    const legacyRes = await Promise.all(
      targetKinds.map((knd) => fetchSchoolInfoBucket(legacySido, legacySido + targetSggCodes[0].slice(2), knd, env.SCHOOLINFO_API_KEY))
    );
    for (const r of legacyRes) {
      for (const item of r.rows) {
        const uid = item.schoolCode || `${item.name}|${item.address}`;
        if (seen.has(uid)) continue;
        seen.add(uid);
        allSchools.push(item);
      }
    }
  }

  if (allSchools.length === 0 && errors.length > 0) {
    return jsonResponse({
      ok: false,
      source: "schoolinfo.go.kr",
      query: q,
      sidoCode,
      sggCodes: targetSggCodes,
      error: `학교알리미 API 조회 실패 (${errors.slice(0, 2).join(" / ")})`,
    }, 502);
  }

  // 검색어에서 지역명 토큰을 제거한 순수 학교명 키워드로 매칭
  const tokens = q.split(/\s+/).filter(Boolean);
  const schoolKeywords = tokens.length > 1 ? tokens.slice(1) : tokens;
  const matched = allSchools
    .filter((s) => {
      const n = s.name.replace(/\s+/g, "").toLowerCase();
      const a = s.address.replace(/\s+/g, "").toLowerCase();
      return schoolKeywords.every((tk) => {
        const t = tk.replace(/\s+/g, "").toLowerCase();
        return n.includes(t) || a.includes(t);
      });
    })
    .slice(0, 25);

  // 좌표 누락 신설학교는 안전 지오코딩으로 좌표 보강 (최대 5건)
  let geoBudget = 5;
  for (const s of matched) {
    if ((!s.lat || !s.lon) && s.address && geoBudget > 0) {
      geoBudget--;
      const geo = await geocodeAddressSafe(s.address, env, domain);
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
    sidoCode,
    sggCode,
    totalInDistrict: allSchools.length,
    count: matched.length,
    schools: matched,
  });
}

async function fetchArchHubPage(sigunguCd, bjdongCd, apiKey, pageNo = 1, numOfRows = 300) {
  const encodedKey = apiKey.includes("%") ? apiKey : encodeURIComponent(apiKey);
  let url =
    `https://apis.data.go.kr/1613000/ArchPmsHubService/getApBasisOulnInfo` +
    `?serviceKey=${encodedKey}&sigunguCd=${sigunguCd}&numOfRows=${numOfRows}&pageNo=${pageNo}&_type=json`;
  if (bjdongCd) {
    url += `&bjdongCd=${bjdongCd}`;
  }

  try {
    const resp = await fetch(url);
    const text = await resp.text();
    if (!resp.ok) {
      return { ok: false, totalCount: 0, items: [], error: `건축HUB HTTP ${resp.status}` };
    }
    if (!text.trim()) {
      return { ok: false, totalCount: 0, items: [], error: "건축HUB 빈 응답" };
    }

    let totalCount = 0;
    let items = [];
    if (text.trim().startsWith("{")) {
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (e) {
        return { ok: false, totalCount: 0, items: [], error: "건축HUB JSON 파싱 실패" };
      }
      const header = parsed?.response?.header || {};
      const resultCode = String(header.resultCode || "").trim();
      if (resultCode && resultCode !== "00" && resultCode !== "0") {
        return {
          ok: false,
          totalCount: 0,
          items: [],
          error: `건축HUB API 오류(${resultCode}): ${header.resultMsg || "조회 실패"}`,
        };
      }
      const body = parsed?.response?.body || {};
      totalCount = parseInt(body.totalCount || "0", 10) || 0;
      const raw = body?.items?.item;
      if (Array.isArray(raw)) items = raw;
      else if (raw) items = [raw];
    } else {
      const errMsgMatch = text.match(/<returnAuthMsg>([^<]+)<\/returnAuthMsg>/);
      if (errMsgMatch) {
        return { ok: false, totalCount: 0, items: [], error: `건축HUB 인증 오류: ${errMsgMatch[1].trim()}` };
      }
      const rcMatch = text.match(/<resultCode>([^<]+)<\/resultCode>/);
      const rmMatch = text.match(/<resultMsg>([^<]+)<\/resultMsg>/);
      if (rcMatch && rcMatch[1].trim() !== "00" && rcMatch[1].trim() !== "0") {
        return {
          ok: false,
          totalCount: 0,
          items: [],
          error: `건축HUB API 오류(${rcMatch[1].trim()}): ${(rmMatch && rmMatch[1].trim()) || "조회 실패"}`,
        };
      }
      const tcMatch = text.match(/<totalCount>(\d+)<\/totalCount>/);
      totalCount = tcMatch ? parseInt(tcMatch[1], 10) : 0;
      items = parseXmlItems(text);
    }
    return { ok: true, totalCount, items, error: null };
  } catch (e) {
    return { ok: false, totalCount: 0, items: [], error: e.message || "건축HUB 통신 오류" };
  }
}

// 2024~2026년 행정구역 개편(신설 일반구·분구) 신·구 시군구코드 매핑 (항상 최대 2개 코드만 병렬 조회)
const MERGED_SIGUNGU_MAP = {
  // 경기도 화성시 (신설 일반구 → 구 통합코드 41590 1:1 매핑)
  "41591": "41590", // 화성시 만세구 → 구 화성시
  "41593": "41590", // 화성시 효행구 → 구 화성시
  "41595": "41590", // 화성시 병점구 → 구 화성시
  "41597": "41590", // 화성시 동탄구 → 구 화성시
  // 경기도 부천시 (신설 일반구 → 구 통합코드 41190 1:1 매핑)
  "41192": "41190", // 부천시 원미구 → 구 부천시
  "41194": "41190", // 부천시 소사구 → 구 부천시
  "41196": "41190", // 부천시 오정구 → 구 부천시
  // 인천광역시 (신설구 ↔ 구 중구·동구·서구 1:1 매핑)
  "28155": "28110", // 영종구 → 구 중구
  "28140": "28125", // 구 동구 → 제물포구
  "28275": "28260", // 서해구 → 구 서구
  "28290": "28260", // 검단구 → 구 서구
};

// 구 통합코드(또는 다대일 분구 코드) 요청 시 주소/지역명의 구명으로 1개 대응 코드만 특정
const DISTRICT_HINT_RULES = {
  "41590": [
    { kw: ["만세구"], code: "41591" },
    { kw: ["효행구"], code: "41593" },
    { kw: ["병점구"], code: "41595" },
    { kw: ["동탄구", "동탄"], code: "41597" },
  ],
  "41190": [
    { kw: ["원미구"], code: "41192" },
    { kw: ["소사구"], code: "41194" },
    { kw: ["오정구"], code: "41196" },
  ],
  "28125": [
    { kw: ["동구"], code: "28140" },
    { kw: ["중구"], code: "28110" },
  ],
  "28110": [
    { kw: ["영종구", "영종"], code: "28155" },
    { kw: ["제물포구", "제물포"], code: "28125" },
  ],
  "28260": [
    { kw: ["검단구", "검단"], code: "28290" },
    { kw: ["서해구", "서해"], code: "28275" },
  ],
};

function getExpandedSigunguCodes(sigunguCd, hintText = "") {
  const code = String(sigunguCd || "").replace(/[^0-9]/g, "").slice(0, 5);
  if (code.length !== 5) return [];

  // 1) 1:1 신·구 매핑이 있는 경우: [해당 코드, 대응 코드] 정확히 2개 반환
  if (MERGED_SIGUNGU_MAP[code]) {
    return [code, MERGED_SIGUNGU_MAP[code]];
  }

  // 2) 구 통합코드(41590, 41190, 28110, 28260) 또는 제물포구(28125)인 경우 주소/지역명의 구명으로 1개만 특정
  const rules = DISTRICT_HINT_RULES[code];
  if (rules) {
    const compactHint = String(hintText || "").replace(/\s+/g, "");
    for (const rule of rules) {
      if (rule.kw.some((k) => compactHint.includes(k))) {
        return [code, rule.code];
      }
    }
    // 제물포구(28125)는 구명 힌트가 없어도 기본 대응 1개(구 중구 28110)와 함께 최대 2개 조회
    if (code === "28125") {
      return ["28125", "28110"];
    }
    // 그 외 구 통합코드(41590 등)는 구명을 알 수 없으면 타임아웃 방지를 위해 단독 조회로 폴백
    return [code];
  }

  return [code];
}

function extractDongNameFromText(text) {
  const raw = String(text || "").trim();
  if (!raw) return "";
  // 괄호 안 법정동 우선 (예: "(남양읍, ...)", "(동탄동)")
  const parenMatch = raw.match(/\(([가-힣0-9]{1,8}(?:읍|면|동|가))(?:\s|,|\))/);
  if (parenMatch) return parenMatch[1];
  // 공백 구분 토큰에서 읍·면·동 추출 (학교명·도로명 제외)
  const tokens = raw.replace(/[(),]/g, " ").split(/\s+/);
  for (const tok of tokens) {
    if (/(?:초등학교|중학교|고등학교|학교|유치원|로|길|번길)$/.test(tok)) continue;
    if (/^[가-힣0-9]{1,8}(?:읍|면|동)$/.test(tok) && !/(?:시|군|구)$/.test(tok)) {
      return tok;
    }
  }
  return "";
}

function getPermitRefDate(item) {
  return (
    cleanDate8(item.realStcnsDay) ||
    cleanDate8(item.stcnsDay) ||
    cleanDate8(item.archPmsDay) ||
    cleanDate8(item.pmsDay) ||
    cleanDate8(item.stcnsSchedDay) ||
    ""
  );
}

function filterActivePermits(items) {
  const cutoffYear = new Date().getFullYear() - 3;
  const seenPk = new Set();
  const seenContent = new Set();
  const active = [];
  for (const item of items) {
    if (cleanDate8(item.useAprDay)) continue;
    const refDate = getPermitRefDate(item);
    if (!refDate) continue;
    if (parseInt(refDate.slice(0, 4), 10) < cutoffYear) continue;

    const pk = String(item.mgmPmsrgstPk || "").trim();
    const normAddr = String(item.platPlc || "").replace(/\s+/g, " ").trim();
    const normName = String(item.bldNm || "").replace(/\s+/g, " ").trim();
    const contentKey = `${normAddr}|${normName}`;

    if (pk && seenPk.has(pk)) continue;
    if (normAddr && seenContent.has(contentKey)) continue;
    if (pk) seenPk.add(pk);
    if (normAddr) seenContent.add(contentKey);
    active.push(item);
  }
  // 최신 인허가/착공 순 정렬
  active.sort((a, b) => getPermitRefDate(b).localeCompare(getPermitRefDate(a)));
  return active;
}

async function fetchArchHubPermitsForRegion(sigunguCd, bjdongCd, apiKey, maxPages = 6) {
  const numOfRows = 300;
  const first = await fetchArchHubPage(sigunguCd, bjdongCd, apiKey, 1, numOfRows);
  if (!first.ok) {
    return { ok: false, permits: [], error: first.error };
  }
  const allItems = [...first.items];
  const totalPages = Math.max(1, Math.ceil(first.totalCount / numOfRows));

  if (totalPages > 1) {
    // 최근 인허가/착공 건은 뒤쪽 페이지에 분포하는 경우가 많으므로, 페이지가 많을 때는 마지막 페이지들 우선 조회
    const extraPages = [];
    if (totalPages <= maxPages) {
      for (let p = 2; p <= totalPages; p++) extraPages.push(p);
    } else {
      const tailCount = Math.max(1, maxPages - 1);
      const startTail = Math.max(2, totalPages - tailCount + 1);
      for (let p = startTail; p <= totalPages; p++) extraPages.push(p);
    }
    const extraResults = await Promise.all(
      extraPages.map((p) => fetchArchHubPage(sigunguCd, bjdongCd, apiKey, p, numOfRows))
    );
    for (const r of extraResults) {
      if (r.ok) allItems.push(...r.items);
    }
  }
  return { ok: true, permits: filterActivePermits(allItems), error: null };
}

async function fetchArchHubPermits(sigunguCd, bjdongCd, apiKey, candidateBjdongCds = []) {
  // 1) bjdongCd가 있는 정상 경로: 페이지네이션 포함해 최신 미준공 공사 전체 확보
  if (bjdongCd) {
    return await fetchArchHubPermitsForRegion(sigunguCd, bjdongCd, apiKey, 6);
  }

  // 2) bjdongCd 누락 시 대체 경로:
  //    (a) sigunguCd 단독 조회(첫 페이지 + 최신 끝 페이지들)로 누락 방지
  const combined = [];
  let hadSuccess = false;
  let lastError = "";

  const sggOnly = await fetchArchHubPermitsForRegion(sigunguCd, "", apiKey, 5);
  if (sggOnly.ok) {
    hadSuccess = true;
    combined.push(...sggOnly.permits);
  } else if (sggOnly.error) {
    lastError = sggOnly.error;
  }

  //    (b) 결과가 부족하고 행안부 StanReginCd에서 확보한 시군구 내 법정동 목록이 있으면 병렬 보강 조회
  if (combined.length < 10 && Array.isArray(candidateBjdongCds) && candidateBjdongCds.length > 0) {
    const sampleDongs = candidateBjdongCds.slice(0, 8);
    const dongResults = await Promise.all(
      sampleDongs.map((bj) => fetchArchHubPermitsForRegion(sigunguCd, bj, apiKey, 2))
    );
    for (const r of dongResults) {
      if (r.ok) {
        hadSuccess = true;
        combined.push(...r.permits);
      } else if (r.error) {
        lastError = r.error;
      }
    }
  }

  if (!hadSuccess) {
    return { ok: false, permits: [], error: lastError || "건축HUB API 조회에 실패했습니다." };
  }
  return { ok: true, permits: filterActivePermits(combined), error: null };
}

/**
 * 신설 행정구(화성·부천·인천) 신·구 시군구코드를 최대 2개만 병렬 조회·병합하고
 * 요청 주소의 읍·면·동명과 일치하는 인허가를 우선 정렬·필터링합니다.
 */
async function fetchArchHubPermitsWithMerging(
  sigunguCd,
  bjdongCd,
  apiKey,
  candidateBjdongCds = [],
  targetDongName = "",
  deadlineMs = 0,
  hintText = ""
) {
  const expandedCodes = getExpandedSigunguCodes(sigunguCd, hintText).slice(0, 2);
  if (expandedCodes.length <= 1) {
    const single = await fetchArchHubPermits(sigunguCd, bjdongCd, apiKey, candidateBjdongCds);
    return {
      ...single,
      queriedSigunguCds: expandedCodes,
      targetDongName,
    };
  }

  const [primaryCd, companionCd] = expandedCodes;
  const fetchCompanion = async () => {
    if (bjdongCd) {
      const byDong = await fetchArchHubPermitsForRegion(companionCd, bjdongCd, apiKey, 3);
      if (byDong.ok && byDong.permits.length > 0) return byDong;
      if (!deadlineMs || Date.now() < deadlineMs - 1500) {
        const bySgg = await fetchArchHubPermitsForRegion(companionCd, "", apiKey, 2);
        if (bySgg.ok) return bySgg;
      }
      return byDong;
    }
    return await fetchArchHubPermitsForRegion(companionCd, "", apiKey, 2);
  };

  // 최대 2개 코드를 동시에 병렬 조회해 응답 시간 단축 (타임아웃 방지)
  const [primaryRes, compRes] = await Promise.all([
    fetchArchHubPermits(primaryCd, bjdongCd, apiKey, candidateBjdongCds),
    fetchCompanion(),
  ]);

  const combined = [];
  let hadSuccess = false;
  let lastError = "";
  for (const r of [primaryRes, compRes]) {
    if (r && r.ok) {
      hadSuccess = true;
      combined.push(...r.permits);
    } else if (r && r.error) {
      lastError = r.error;
    }
  }

  if (!hadSuccess) {
    return {
      ok: false,
      permits: [],
      error: lastError || "건축HUB API 조회에 실패했습니다.",
      queriedSigunguCds: expandedCodes,
      targetDongName,
    };
  }

  let merged = filterActivePermits(combined);

  // 3) 요청 주소의 읍·면·동명(예: 남양읍)과 일치하는 항목 우선 정렬·필터링
  if (targetDongName) {
    const matched = [];
    const others = [];
    for (const item of merged) {
      const plc = String(item.platPlc || "");
      if (plc.includes(targetDongName)) {
        matched.push(item);
      } else {
        others.push(item);
      }
    }
    // 같은 읍·면·동 인허가를 최우선으로 배치 (타 읍·면·동 혼입 방지)
    merged = matched.length > 0 ? [...matched, ...others] : merged;
  }

  return {
    ok: true,
    permits: merged,
    error: null,
    queriedSigunguCds: expandedCodes,
    targetDongName,
  };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const { searchParams } = new URL(request.url);
    const domain = getVWorldDomain(env, request);
    const action = (searchParams.get("action") || "").trim();

    // 브라우저에서 브이월드 JSONP(getAddress/getCoord) 및 연속지적도 WMS 직접 호출 시 사용할 공개 도메인 키 제공
    if (action === "vworldConfig") {
      return jsonResponse({
        ok: true,
        vworldKey: (env.VWORLD_API_KEY || "").trim(),
        vworldDomain: domain,
      });
    }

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
    const address = (searchParams.get("address") || "").trim();
    const sggCodeParam = (searchParams.get("sggCode") || "").trim();
    const clientVWorld = searchParams.get("clientVWorld") === "1";
    const radiusM = Math.min(300, Math.max(50, parseFloat(searchParams.get("radiusM") || "200")));
    let sigunguCd = (searchParams.get("sigunguCd") || "").replace(/[^0-9]/g, "").slice(0, 5);
    let bjdongCd = (searchParams.get("bjdongCd") || "").replace(/[^0-9]/g, "").slice(0, 5);

    if (Number.isNaN(lat) || Number.isNaN(lon)) {
      return jsonResponse({ ok: false, error: "lat, lon 좌표 파라미터가 필요합니다." }, 400);
    }
    if (!env.API_KEY) {
      return jsonResponse({ ok: false, error: "Cloudflare Worker 환경변수 API_KEY가 설정되지 않았습니다." }, 500);
    }

    try {
      const reqStartMs = Date.now();
      let regionName = "";
      let regionSource = "param";
      let candidateBjdongCds = [];
      const geoCtx = { vworldBlocked: false, clientVWorld, nominatimBudget: 12 };

      if (sigunguCd.length !== 5 || bjdongCd.length !== 5) {
        const vw = await resolveRegionCodesWithVWorld(lat, lon, env, domain);
        if (vw.ok) {
          sigunguCd = vw.sigunguCd;
          bjdongCd = vw.bjdongCd;
          regionName = vw.regionName;
          regionSource = vw.source;
        } else {
          if (String(vw.error || "").includes("520") || String(vw.error || "").includes("403")) {
            geoCtx.vworldBlocked = true;
          }
          // 브이월드 HTTP 520 등 장애 시 좌표 역지오코딩 + 학교 주소·시군구 코드 + 행안부 StanReginCd API 대체 경로로 전환
          const fb = await resolveRegionCodesFallback(lat, lon, address || schoolName, sigunguCd || sggCodeParam, env);
          if (!fb.ok) {
            return jsonResponse({
              ok: false,
              error: `법정동 코드 조회 실패 — 브이월드(${vw.error}), 주소 폴백(${fb.error})`,
            }, 422);
          }
          sigunguCd = fb.sigunguCd;
          bjdongCd = fb.bjdongCd;
          candidateBjdongCds = fb.candidateBjdongCds || [];
          regionName = fb.regionName;
          regionSource = `${fb.source} (vworld_err: ${vw.error})`;
        }
      }

      const targetDongName = extractDongNameFromText(address) || extractDongNameFromText(regionName);
      const districtHintText = `${address} ${regionName} ${schoolName}`;
      const archRes = await fetchArchHubPermitsWithMerging(
        sigunguCd,
        bjdongCd,
        env.API_KEY,
        candidateBjdongCds,
        targetDongName,
        reqStartMs + 11000,
        districtHintText
      );
      if (!archRes.ok) {
        return jsonResponse({
          ok: false,
          error: archRes.error || "건축HUB API 조회 중 오류가 발생했습니다.",
          sigunguCd,
          bjdongCd,
          queriedSigunguCds: archRes.queriedSigunguCds || [sigunguCd],
          regionName,
          regionSource,
        }, 502);
      }

      const permits = archRes.permits;
      // 법정동코드(bjdongCd)와 대체 법정동 목록 모두 확보하지 못한 상태에서 0건이면 정상 0건이 아닌 조회 실패로 처리
      if (!bjdongCd && candidateBjdongCds.length === 0 && permits.length === 0) {
        return jsonResponse({
          ok: false,
          error: "법정동코드(bjdongCd)를 확인하지 못해 건축HUB 조회를 완료할 수 없습니다.",
          sigunguCd,
          bjdongCd,
          regionName,
          regionSource,
        }, 502);
      }

      const nowLabel = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";
      const sites = [];
      const unresolvedPermits = [];

      const limitedPermits = permits.slice(0, 40);
      for (let i = 0; i < limitedPermits.length; i++) {
        const item = limitedPermits[i];
        const platPlc = (item.platPlc || "").trim();
        if (!platPlc) continue;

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

        const baseSite = {
          id: `live-site-${i + 1}`,
          pmsNo: String(item.mgmPmsrgstPk || "").trim(),
          name: bldNm,
          address: platPlc,
          sigunguCd: String(item.sigunguCd || "").trim(),
          bjdongCd: String(item.bjdongCd || "").trim(),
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
          heightM,
          floors,
          excavationM,
          detectedAt: nowLabel,
        };

        const geo = await geocodeAddressSafe(platPlc, env, domain, geoCtx);
        if (!geo) {
          // Worker 지오코딩 실패 시 브라우저 브이월드 getCoord JSONP로 좌표를 보강할 수 있도록 원본 메타데이터 전달
          unresolvedPermits.push(baseSite);
          continue;
        }

        const centerDist = haversineMeters(lat, lon, geo.lat, geo.lon);
        if (centerDist > radiusM + 100) continue;
        const estBoundaryDist = Math.max(0, Number((centerDist - 55).toFixed(1)));
        if (estBoundaryDist > radiusM) continue;

        const judge = judgeSafetyAssessment(estBoundaryDist, heightM, excavationM, archGb, bldNm);

        sites.push({
          ...baseSite,
          distanceM: estBoundaryDist,
          lat: Number(geo.lat.toFixed(6)),
          lon: Number(geo.lon.toFixed(6)),
          boundaryLatLng: makeParcelPolygon(geo.lat, geo.lon),
          closestLine: [[lat, lon], [geo.lat, geo.lon]],
          channel: judge.isTarget ? "실시간 조회 (평가 대상)" : "실시간 조회 (200m 이내 참고)",
          read: false,
        });
      }

      sites.sort((a, b) => a.distanceM - b.distanceM);

      return jsonResponse({
        ok: true,
        schoolName,
        sigunguCd,
        bjdongCd,
        queriedSigunguCds: archRes.queriedSigunguCds || [sigunguCd],
        targetDongName: archRes.targetDongName || "",
        regionName,
        regionSource,
        radiusM,
        totalPermitsChecked: limitedPermits.length,
        count: sites.length,
        sites,
        unresolvedPermits,
      });
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message || "중계 서버 조회 오류" }, 500);
    }
  },
};
