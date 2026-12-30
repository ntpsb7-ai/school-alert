"""
학교앞공사알리미 매일 새벽 자동 확인 · 경계 거리 계산 · 알림 · PDF 생성/업로드 스크립트
- GitHub Actions에서 매일 새벽 실행되며, 로컬에서는 --sample / --dry-run / --mock 옵션으로
  테스트를 수행할 수 있습니다.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import time
import urllib.parse
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pyproj
import requests
import shapely
from bs4 import BeautifulSoup
from reportlab.lib.pagesizes import A4
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas
from shapely.geometry import Point, box, mapping, shape
from shapely.ops import nearest_points, unary_union

KST = timezone(timedelta(hours=9))
BASE_DIR = Path(__file__).resolve().parent.parent
DATA_PATH = BASE_DIR / "data.json"
SCHOOLS_CONFIG_PATH = BASE_DIR / "schools_config.json"
OUTPUT_PDF_DIR = BASE_DIR / "output_pdfs"
ENV_PATH = BASE_DIR / ".env"

_TO_5179 = pyproj.Transformer.from_crs("EPSG:4326", "EPSG:5179", always_xy=True).transform
_TO_4326 = pyproj.Transformer.from_crs("EPSG:5179", "EPSG:4326", always_xy=True).transform


def _reproject(geom, transformer):
    """Shapely 2.x 호환 좌표 변환 헬퍼."""
    return shapely.transform(geom, lambda coords: np.column_stack(transformer(coords[:, 0], coords[:, 1])))


def load_dotenv_file(env_path: Path = ENV_PATH) -> None:
    """로컬 테스트용 .env 파일이 존재하면 환경변수로 로드합니다 (기존 환경변수 우선)."""
    if not env_path.exists():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = val


def _decode_service_key(raw_key: str) -> str:
    """공공데이터포털 인증키가 URL 인코딩되어 있어도 이중 인코딩되지 않도록 디코딩합니다."""
    return urllib.parse.unquote(raw_key.strip())


def measure_boundary_distance_m(geojson_geom_a: dict, geojson_geom_b: dict) -> float:
    """두 부지 경계(WGS84)를 미터 좌표계로 변환해 최단 직선거리(m)를 계산합니다."""
    geom_a_m = _reproject(shape(geojson_geom_a), _TO_5179)
    geom_b_m = _reproject(shape(geojson_geom_b), _TO_5179)
    return round(geom_a_m.distance(geom_b_m), 1)


def compute_closest_line_latlng(geojson_geom_a: dict, geojson_geom_b: dict) -> list[list[float]]:
    """두 부지 경계 간 최단 직선 구간의 시작·끝 위경도([[lat1, lon1], [lat2, lon2]])를 반환합니다."""
    geom_a_m = _reproject(shape(geojson_geom_a), _TO_5179)
    geom_b_m = _reproject(shape(geojson_geom_b), _TO_5179)
    pt_a, pt_b = nearest_points(geom_a_m, geom_b_m)
    lon1, lat1 = _TO_4326(pt_a.x, pt_a.y)
    lon2, lat2 = _TO_4326(pt_b.x, pt_b.y)
    return [[round(lat1, 6), round(lon1, 6)], [round(lat2, 6), round(lon2, 6)]]


def to_wgs84_latlng_polygon(geojson_geom: dict) -> list[list[float]]:
    """GeoJSON 폴리곤을 Leaflet용 [[lat, lon], ...] 배열로 변환합니다."""
    geom = shape(geojson_geom)
    if geom.geom_type == "MultiPolygon":
        geom = max(geom.geoms, key=lambda g: g.area)
    if geom.geom_type != "Polygon":
        return []
    coords = list(geom.exterior.coords)[:-1]
    return [[round(lat, 6), round(lon, 6)] for lon, lat in coords]


def make_fallback_parcel_geojson(lon: float, lat: float, half_size_m: float = 20.0) -> dict:
    """지적도 경계 조회 실패 시 중심 좌표 기준 사각형 부지 경계(GeoJSON)를 생성합니다."""
    cx, cy = _TO_5179(lon, lat)
    rect_m = box(cx - half_size_m, cy - half_size_m, cx + half_size_m, cy + half_size_m)
    return mapping(_reproject(rect_m, _TO_4326))


def judge_safety_assessment(
    distance_m: float,
    height_m: float = 0.0,
    excavation_m: float = 0.0,
    work_type: str = "",
    name: str = "",
) -> dict:
    """교육시설 안전성평가 안내서(2024.11.) 및 운영 기준 제4조에 따라 대상 여부를 판별합니다.
    - 4m 이내: 규모·공종 무관 의무 평가 대상(필수)
    - 4m 초과 ~ 50m 이하:
      * 터널 공사 / 발파공사: 평가 대상
      * 건축물 해체공사(해체 허가): 평가 대상 / (해체 신고): 영향거리 산정
      * 이격거리 < 최고높이 또는 이격거리 < (1.5 × 굴착깊이 + 4.0m): 평가 대상
    - 50m 초과 ~ 200m 이내: 주변 공사 참고용 알림
    """
    blob = f"{work_type} {name}".replace(" ", "")
    if distance_m <= 4.0:
        return {"is_target": True, "level": "target", "reason": "학교 담장(부지 경계) 4m 이내 모든 건설공사 (의무 대상)"}
    if distance_m <= 50.0:
        if "터널" in blob or "발파" in blob:
            return {
                "is_target": True,
                "level": "target",
                "reason": "4m 초과 50m 이하 구간 — 터널·발파공사 해당 (안전성평가 대상)",
            }
        if ("해체허가" in blob) or ("해체" in blob and "허가" in blob and "신고" not in blob):
            return {
                "is_target": True,
                "level": "target",
                "reason": "4m 초과 50m 이하 구간 — 건축물 해체 허가 대상 공사 (안전성평가 대상)",
            }
        if height_m > 0 and distance_m < height_m:
            return {"is_target": True, "level": "target", "reason": f"4m 초과 50m 이하 구간 (최고높이 {height_m}m 미만 영향거리)"}
        exc_limit = round(1.5 * excavation_m + 4.0, 1) if excavation_m > 0 else 0.0
        if excavation_m > 0 and distance_m < exc_limit:
            return {
                "is_target": True,
                "level": "target",
                "reason": f"4m 초과 50m 이하 구간 (굴착영향거리 1.5×{excavation_m}+4.0={exc_limit}m 미만)",
            }
        if "해체신고" in blob or "해체" in blob or "철거" in blob:
            return {
                "is_target": False,
                "level": "advisory",
                "reason": "해체 신고 공사 — 영향거리(최고높이·굴착) 미해당 (참고용 알림)",
            }
    return {"is_target": False, "level": "advisory", "reason": "법적 비대상 (200m 이내 주변 공사 참고용 알림)"}


def check_koies_updates() -> dict:
    """한국교육시설안전원 자료실 최신 게시물 확인"""
    url = "https://www.koies.or.kr/00086"
    try:
        r = requests.get(url, timeout=15, headers={"User-Agent": "Mozilla/5.0"})
        if r.status_code == 200:
            soup = BeautifulSoup(r.text, "html.parser")
            first_link = soup.select_one("table tbody tr td a")
            title = first_link.get_text(strip=True) if first_link else "교육시설 안전성평가 안내 자료"
            return {"status": "최신 일치", "summary": f"안전원 자료실 확인 완료 ({title[:40]})"}
    except Exception as exc:
        return {"status": "확인 지연", "summary": f"접속 오류로 기존 기준 유지 ({exc})"}
    return {"status": "최신 일치", "summary": "기존 기준 유지"}


# ---------------------------------------------------------------------------
# 1. 학교알리미 Open API
# ---------------------------------------------------------------------------
def fetch_schoolinfo_metadata(school_cfg: dict[str, Any], api_key: str) -> dict[str, Any]:
    """학교알리미 학교기본정보(apiType=0)를 조회해 학교 주소·좌표 등을 보강합니다."""
    if not api_key:
        return {}
    url = "https://www.schoolinfo.go.kr/openApi.do"
    params = {
        "apiKey": api_key,
        "apiType": "0",
        "schulKndCode": school_cfg.get("schulKndCode", "02"),
    }
    if school_cfg.get("sidoCode"):
        params["sidoCode"] = school_cfg["sidoCode"]
    if school_cfg.get("sggCode"):
        params["sggCode"] = school_cfg["sggCode"]

    try:
        resp = requests.get(url, params=params, timeout=15)
        resp.raise_for_status()
        payload = resp.json()
        rows = payload.get("list") or payload.get("data") or []
        target_name = school_cfg.get("name", "").replace(" ", "")
        for row in rows:
            row_name = str(row.get("SCHUL_NM", "")).replace(" ", "")
            if target_name and (target_name in row_name or row_name in target_name):
                lat = _to_float(row.get("LTTUD") or row.get("Y_CRD"))
                lon = _to_float(row.get("LGTUD") or row.get("X_CRD"))
                return {
                    "name": row.get("SCHUL_NM", school_cfg.get("name")),
                    "address": row.get("SCHUL_RDNMA") or row.get("ADRES") or school_cfg.get("address"),
                    "lat": lat if lat else school_cfg.get("lat"),
                    "lon": lon if lon else school_cfg.get("lon"),
                    "schoolCode": row.get("SCHUL_CODE"),
                }
    except Exception as exc:
        print(f"[WARN] 학교알리미 API 조회 실패 ({school_cfg.get('name')}): {exc}")
    return {}


# ---------------------------------------------------------------------------
# 2. 브이월드(V-World) Geocoder & WFS 연속지적도 (Circuit Breaker + 5초 타임아웃)
# ---------------------------------------------------------------------------
_VWORLD_WFS_FAIL_COUNT = 0
_VWORLD_WFS_DISABLED = False
_VWORLD_GEO_FAIL_COUNT = 0
_VWORLD_GEO_DISABLED = False


def haversine_distance_m(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    """두 위·경도(WGS84) 좌표 간 직선거리(m)를 빠르게 계산합니다 (사전 필터링용)."""
    r = 6371000.0
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlambda = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2.0) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2.0) ** 2
    return 2.0 * r * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))


def vworld_geocode(address: str, api_key: str, addr_type: str = "PARCEL") -> tuple[float, float] | None:
    """브이월드 Geocoder 2.0으로 주소를 (lon, lat) 위경도 좌표로 변환합니다 (5초 타임아웃 · 2회 실패 시 자동 차단)."""
    global _VWORLD_GEO_FAIL_COUNT, _VWORLD_GEO_DISABLED
    if not (api_key and address) or _VWORLD_GEO_DISABLED:
        return None
    url = "https://api.vworld.kr/req/address"
    for try_type in ([addr_type] + (["ROAD"] if addr_type != "ROAD" else ["PARCEL"])):
        if _VWORLD_GEO_DISABLED:
            return None
        params = {
            "service": "address",
            "request": "getCoord",
            "crs": "epsg:4326",
            "address": address,
            "format": "json",
            "type": try_type,
            "key": api_key,
        }
        try:
            resp = requests.get(url, params=params, timeout=5)
            resp.raise_for_status()
            _VWORLD_GEO_FAIL_COUNT = 0
            data = resp.json().get("response", {})
            if data.get("status") == "OK":
                pt = data["result"]["point"]
                return float(pt["x"]), float(pt["y"])
        except Exception as exc:
            _VWORLD_GEO_FAIL_COUNT += 1
            print(f"[WARN] 브이월드 지오코딩 실패 ({address}, {try_type}): {exc}")
            if _VWORLD_GEO_FAIL_COUNT >= 2:
                _VWORLD_GEO_DISABLED = True
                print("[INFO] 브이월드 지오코딩 연속 2회 실패 — 남은 실행 동안 브이월드 지오코딩을 생략합니다.")
                return None
    return None


def vworld_wfs_cadastral_polygon(
    lon: float,
    lat: float,
    api_key: str,
    pnu: str | None = None,
    domain: str = "http://localhost",
) -> dict | None:
    """브이월드 WFS 연속지적도(부번/본번)에서 필지 경계(GeoJSON)를 조회합니다 (5초 타임아웃 · 2회 실패 시 자동 차단)."""
    global _VWORLD_WFS_FAIL_COUNT, _VWORLD_WFS_DISABLED
    if not api_key or _VWORLD_WFS_DISABLED:
        return None

    delta = 0.0012
    bbox = f"{lon - delta},{lat - delta},{lon + delta},{lat + delta}"
    url = "https://api.vworld.kr/req/wfs"
    pt = Point(lon, lat)

    matched_geoms = []
    for typename in ("lp_pa_cbnd_bubun", "lp_pa_cbnd_bonbun"):
        if _VWORLD_WFS_DISABLED:
            return None
        params = {
            "SERVICE": "WFS",
            "VERSION": "1.1.0",
            "REQUEST": "GetFeature",
            "TYPENAME": typename,
            "OUTPUT": "json",
            "SRSNAME": "EPSG:4326",
            "BBOX": bbox,
            "MAXFEATURES": "50",
            "KEY": api_key,
            "DOMAIN": domain,
        }
        try:
            resp = requests.get(url, params=params, timeout=5)
            resp.raise_for_status()
            _VWORLD_WFS_FAIL_COUNT = 0
            fc = resp.json()
            features = fc.get("features", [])
            for feat in features:
                props = feat.get("properties") or {}
                geom_dict = feat.get("geometry")
                if not geom_dict:
                    continue
                if pnu and str(props.get("pnu", "")) == str(pnu):
                    matched_geoms.append(shape(geom_dict))
                elif not pnu:
                    g = shape(geom_dict)
                    if g.contains(pt) or g.touches(pt):
                        matched_geoms.append(g)
            if matched_geoms:
                break
        except Exception as exc:
            _VWORLD_WFS_FAIL_COUNT += 1
            print(f"[WARN] 브이월드 WFS 조회 실패 ({typename}): {exc}")
            if _VWORLD_WFS_FAIL_COUNT >= 2:
                _VWORLD_WFS_DISABLED = True
                print("[INFO] 브이월드 WFS 연속 2회 실패 — 남은 실행 동안 WFS 조회를 생략하고 기본 필지 경계를 사용합니다.")
                return None

    if matched_geoms:
        return mapping(unary_union(matched_geoms))
    return None


_GEOCODE_CACHE: dict[str, tuple[float, float] | None] = {}


def nominatim_geocode(address: str) -> tuple[float, float] | None:
    """브이월드 키가 없을 때 OpenStreetMap Nominatim으로 주소를 (lon, lat) 좌표로 변환합니다."""
    addr = (address or "").strip()
    if not addr:
        return None
    if addr in _GEOCODE_CACHE:
        return _GEOCODE_CACHE[addr]
    url = "https://nominatim.openstreetmap.org/search"
    params = {
        "format": "json",
        "countrycodes": "kr",
        "q": addr,
        "limit": "1",
        "accept-language": "ko",
    }
    try:
        time.sleep(0.35)
        resp = requests.get(url, params=params, headers={"User-Agent": "school-alert-sync/1.0"}, timeout=15)
        resp.raise_for_status()
        rows = resp.json()
        if isinstance(rows, list) and rows:
            res = (float(rows[0]["lon"]), float(rows[0]["lat"]))
            _GEOCODE_CACHE[addr] = res
            return res
    except Exception as exc:
        print(f"[WARN] Nominatim 지오코딩 실패 ({addr}): {exc}")
    _GEOCODE_CACHE[addr] = None
    return None


def geocode_address(
    address: str,
    vworld_key: str,
    addr_type: str = "PARCEL",
) -> tuple[float, float] | None:
    """브이월드(VWORLD_API_KEY 최우선) → Nominatim 폴백 순으로 주소를 (lon, lat) 변환합니다."""
    addr = (address or "").strip()
    if not addr:
        return None
    if addr in _GEOCODE_CACHE:
        return _GEOCODE_CACHE[addr]
    if vworld_key and not _VWORLD_GEO_DISABLED:
        res = vworld_geocode(addr, vworld_key, addr_type=addr_type)
        if res:
            _GEOCODE_CACHE[addr] = res
            return res
    return nominatim_geocode(addr)


# ---------------------------------------------------------------------------
# 3. 국토교통부 건축HUB 인허가/착공 API
# ---------------------------------------------------------------------------
def _is_api_success(result_code: str, result_msg: str) -> bool:
    """공공데이터포털·건설CALS 공통 정상 응답 여부를 판별합니다."""
    code = (result_code or "").strip().upper()
    msg = (result_msg or "").strip().upper()
    if not code:
        return True
    if code in ("0", "00", "200", "OK", "SUCCESS"):
        return True
    if "NORMAL" in msg:
        return True
    return False


def _parse_archhub_response(resp: requests.Response) -> tuple[int, list[dict[str, Any]], str]:
    """건축HUB·공공API 응답(JSON 또는 XML)을 파싱해 (totalCount, items, error_msg)를 반환합니다."""
    text = resp.text.strip()
    if not text:
        return 0, [], "빈 응답 (no element found)"
    if text.startswith("{"):
        payload = resp.json()
        response_obj = payload.get("response", {})
        header = response_obj.get("header", {})
        result_code = str(header.get("resultCode", ""))
        result_msg = str(header.get("resultMsg", ""))
        if not _is_api_success(result_code, result_msg):
            return 0, [], f"resultCode={result_code}, resultMsg={result_msg}"
        body = response_obj.get("body", {})
        total_count = _to_int(body.get("totalCount"), 0)
        items = body.get("items", {})
        if isinstance(items, dict):
            item_list = items.get("item", [])
            if isinstance(item_list, dict):
                return total_count, [item_list], ""
            if isinstance(item_list, list):
                return total_count, item_list, ""
        return total_count, [], ""

    # XML 응답(또는 인증키 오류 XML) 처리
    try:
        root = ET.fromstring(text)
        err_msg = root.findtext(".//returnAuthMsg") or root.findtext(".//errMsg") or ""
        result_code = root.findtext(".//resultCode") or ""
        result_msg = root.findtext(".//resultMsg") or ""
        if err_msg:
            return 0, [], f"XML 오류: {err_msg} ({root.findtext('.//returnReasonCode') or ''})"
        if not _is_api_success(result_code, result_msg):
            return 0, [], f"resultCode={result_code}, resultMsg={result_msg}"
        total_count = _to_int(root.findtext(".//totalCount"), 0)
        item_list = []
        for item_el in root.findall(".//item"):
            item_list.append({child.tag: (child.text or "").strip() for child in item_el})
        return total_count, item_list, ""
    except Exception as exc:
        return 0, [], f"응답 파싱 실패: {exc}"


_ARCHHUB_CACHE: dict[tuple[str, str], list[dict[str, Any]]] = {}


def _clean_date8(val: Any) -> str:
    """날짜 문자열에서 숫자 8자리(YYYYMMDD)만 추출합니다."""
    s = "".join(ch for ch in str(val or "").strip() if ch.isdigit())
    return s[:8] if len(s) >= 8 else ""


def _is_active_construction(item: dict[str, Any], cutoff_yyyymmdd: str) -> bool:
    """최근 3년 이내 허가(archPmsDay)·착공(realStcnsDay/stcnsSchedDay)된 건 중 사용승인일(useAprDay)이 비어 있는 진행 중 공사인지 판별합니다."""
    use_apr_day = _clean_date8(item.get("useAprDay"))
    if use_apr_day:
        return False
    dates = []
    for field in ("realStcnsDay", "archPmsDay", "stcnsSchedDay", "stcnsDay", "pmsDay"):
        val = _clean_date8(item.get(field))
        if val:
            dates.append(val)
    if not dates:
        return False
    return max(dates) >= cutoff_yyyymmdd


def fetch_archhub_permits(
    sigungu_cd: str,
    bjdong_cd: str,
    service_key: str,
    num_rows: int = 300,
    max_pages: int = 100,
    recent_days: int = 365 * 3,
) -> list[dict[str, Any]]:
    """국토교통부 건축HUB(getApBasisOulnInfo)의 전체 페이지를 순회해 최근 3년 내 미준공(useAprDay 미입력) 진행 중 공사를 조회합니다."""
    if not (service_key and sigungu_cd and bjdong_cd):
        return []
    cache_key = (sigungu_cd, bjdong_cd)
    if cache_key in _ARCHHUB_CACHE:
        return _ARCHHUB_CACHE[cache_key]

    url = "https://apis.data.go.kr/1613000/ArchPmsHubService/getApBasisOulnInfo"
    cutoff = (datetime.now(KST) - timedelta(days=recent_days)).strftime("%Y%m%d")

    all_items: list[dict[str, Any]] = []
    total_count = 0
    pages_fetched = 0
    for page in range(1, max_pages + 1):
        params = {
            "serviceKey": _decode_service_key(service_key),
            "sigunguCd": sigungu_cd,
            "bjdongCd": bjdong_cd,
            "numOfRows": str(num_rows),
            "pageNo": str(page),
            "_type": "json",
        }
        page_ok = False
        last_err = ""
        for attempt in range(1, 4):
            try:
                resp = requests.get(url, params=params, timeout=25)
                if resp.status_code >= 500:
                    raise requests.HTTPError(f"{resp.status_code} Server Error", response=resp)
                resp.raise_for_status()
                total_count, page_items, err = _parse_archhub_response(resp)
                if err:
                    is_transient = (
                        "빈 응답" in err
                        or "no element found" in err.lower()
                        or "응답 파싱 실패" in err
                    )
                    if is_transient and attempt < 3:
                        print(f"[RETRY] 건축HUB ({sigungu_cd}-{bjdong_cd}, page={page}) {attempt}/3 재시도 (사유: {err})")
                        time.sleep(2)
                        continue
                    last_err = err
                    break
                page_ok = True
                break
            except Exception as exc:
                last_err = str(exc)
                if attempt < 3:
                    print(f"[RETRY] 건축HUB ({sigungu_cd}-{bjdong_cd}, page={page}) {attempt}/3 재시도 (사유: {exc})")
                    time.sleep(2)
                else:
                    break

        if not page_ok:
            print(f"[WARN] 건축HUB API 조회 실패 ({sigungu_cd}-{bjdong_cd}, page={page}): {last_err}")
            break
        pages_fetched = page
        if not page_items:
            break
        all_items.extend(page_items)
        if len(all_items) >= total_count:
            break

    active_items = [it for it in all_items if _is_active_construction(it, cutoff)]
    print(
        f"[API] 건축HUB ({sigungu_cd}-{bjdong_cd}) 응답: "
        f"totalCount={total_count}건, 전체 수신={len(all_items)}건 ({pages_fetched}페이지), "
        f"최근 3년({cutoff} 이후) 미준공 진행중={len(active_items)}건"
    )
    if all_items:
        for s_idx, sample in enumerate(all_items[:3], start=1):
            print(
                f"  [SAMPLE {s_idx}] bldNm={sample.get('bldNm')!r} | platPlc={sample.get('platPlc')!r} | "
                f"archPmsDay={sample.get('archPmsDay')!r} | realStcnsDay={sample.get('realStcnsDay')!r} | "
                f"stcnsSchedDay={sample.get('stcnsSchedDay')!r} | useAprDay={sample.get('useAprDay')!r}"
            )
    _ARCHHUB_CACHE[cache_key] = active_items
    return active_items


def _to_float(val: Any, default: float = 0.0) -> float:
    try:
        if val is None or val == "":
            return default
        return float(val)
    except (TypeError, ValueError):
        return default


def _to_int(val: Any, default: int = 0) -> int:
    try:
        if val is None or val == "":
            return default
        return int(float(val))
    except (TypeError, ValueError):
        return default


def _fmt_yyyymmdd(val: Any) -> str:
    s = str(val or "").strip()
    if len(s) == 8 and s.isdigit():
        return f"{s[:4]}.{s[4:6]}.{s[6:8]}"
    return ""


def build_sites_from_archhub(
    permits: list[dict[str, Any]],
    school_geojson: dict,
    vworld_key: str,
    vworld_domain: str,
    max_distance_m: float,
    now_short: str,
) -> list[dict[str, Any]]:
    """건축HUB 인허가 목록을 브이월드 지오코딩·사전필터·지적도 매칭·거리 계산 후 실제 지도(Leaflet) 포맷으로 변환합니다."""
    school_center = shape(school_geojson).centroid
    school_lon, school_lat = school_center.x, school_center.y
    prefilter_m = max(350.0, max_distance_m + 150.0)

    sites: list[dict[str, Any]] = []
    for idx, item in enumerate(permits, start=1):
        plat_plc = (item.get("platPlc") or "").strip()
        bld_nm = (item.get("bldNm") or "").strip() or f"{plat_plc} 건축공사"
        if not plat_plc:
            continue

        coords = geocode_address(plat_plc, vworld_key, addr_type="PARCEL")
        if not coords:
            continue
        site_lon, site_lat = coords

        # 1차 직선거리(하버사인) 사전 필터링: 300m 초과는 WFS·정밀 경계 계산 없이 즉시 스킵
        if haversine_distance_m(school_lon, school_lat, site_lon, site_lat) > prefilter_m:
            continue

        site_geojson = vworld_wfs_cadastral_polygon(site_lon, site_lat, vworld_key, domain=vworld_domain) if vworld_key else None
        if not site_geojson:
            site_geojson = make_fallback_parcel_geojson(site_lon, site_lat, half_size_m=18.0)

        dist_m = measure_boundary_distance_m(school_geojson, site_geojson)
        if dist_m > max_distance_m:
            continue

        height_m = _to_float(item.get("heit"))
        grnd = _to_int(item.get("grndFlrCnt"))
        ugrnd = _to_int(item.get("ugrndFlrCnt"))
        excavation_m = round(ugrnd * 3.5, 1) if ugrnd > 0 else 0.0
        floors = f"지상 {grnd}층" + (f" / 지하 {ugrnd}층" if ugrnd > 0 else "")

        arch_gb = (item.get("archGbCdNm") or "신축공사").strip()
        raw_real_stcns = _clean_date8(item.get("realStcnsDay"))
        raw_stcns = _clean_date8(item.get("stcnsDay"))
        has_started = bool(raw_real_stcns or raw_stcns)
        stcns_day = _fmt_yyyymmdd(raw_real_stcns or raw_stcns or item.get("stcnsSchedDay"))
        pms_day = _fmt_yyyymmdd(item.get("archPmsDay") or item.get("pmsDay"))
        use_apr_day = _fmt_yyyymmdd(item.get("useAprDay"))
        status = "착공신고 완료" if has_started else ("건축허가(착공 전)" if pms_day else "인허가 접수")
        period = f"{stcns_day or pms_day or '착공예정'} ~ {use_apr_day or '준공예정'}"

        contractor = (item.get("cnstrctNm") or item.get("bldrNm") or "").strip() or "미등록 (착공신고서 확인 필요)"
        site_manager = (item.get("siteMngrNm") or "").strip() or "현장대리인 확인 필요"
        contact = (item.get("telNo") or "").strip() or "관할 지자체·시공사 확인 필요"

        judgment = judge_safety_assessment(dist_m, height_m, excavation_m, work_type=arch_gb, name=bld_nm)
        sites.append(
            {
                "id": f"site-{idx}",
                "name": bld_nm,
                "address": plat_plc,
                "type": arch_gb,
                "status": status,
                "hasStarted": has_started,
                "realStcnsDay": raw_real_stcns,
                "stcnsDay": raw_stcns,
                "stcnsDate": _fmt_yyyymmdd(raw_real_stcns or raw_stcns),
                "pmsDate": pms_day,
                "contractor": contractor,
                "siteManager": site_manager,
                "contact": contact,
                "period": period,
                "distanceM": dist_m,
                "heightM": height_m,
                "floors": floors,
                "excavationM": excavation_m,
                "lat": round(site_lat, 6),
                "lon": round(site_lon, 6),
                "boundaryLatLng": to_wgs84_latlng_polygon(site_geojson),
                "closestLine": compute_closest_line_latlng(school_geojson, site_geojson),
                "detectedAt": now_short,
                "channel": "사이트 자동 알림함 (평가 대상)" if judgment["is_target"] else "사이트 자동 알림함 (200m 이내 참고)",
                "read": False,
                "_judgment": judgment,
            }
        )

    sites.sort(key=lambda s: s["distanceM"])
    return sites


# ---------------------------------------------------------------------------
# 3-B. 국토교통부 도로점용허가내용 목록 Open API (DATA_GO_KR_KEY 재사용)
# ---------------------------------------------------------------------------
_ROAD_OCCUPANCY_CACHE: dict[str, list[dict[str, Any]]] = {}


def judge_road_excavation(distance_m: float, excavation_m: float = 0.0) -> dict:
    """도로굴착 공사의 안전성평가 대상 여부를 판별합니다.
    - 굴착 깊이가 확인된 경우: 4m 이내 또는 (4m 초과~50m 이하 & 1.5*깊이 + 4.0m 미만) -> 평가 대상
    - 굴착 깊이가 비어 있는 경우: 4m 이내만 평가 대상, 4m 초과는 '참고(굴착 깊이 확인 필요)'
    """
    if excavation_m > 0:
        return judge_safety_assessment(distance_m, height_m=0.0, excavation_m=excavation_m)
    if distance_m <= 4.0:
        return {"is_target": True, "level": "target", "reason": "학교 담장(부지 경계) 4m 이내 도로굴착 공사"}
    return {
        "is_target": False,
        "level": "advisory",
        "reason": "참고(굴착 깊이 확인 필요) — 4m 초과 도로굴착 공사로 현장 굴착 깊이 확인 필요",
    }


def _extract_excavation_depth_m(item: dict[str, Any], text_blob: str) -> float:
    for key in ("excavDpth", "digDpth", "dpth", "excavationM", "grndDpth"):
        val = _to_float(item.get(key), 0.0)
        if val > 0:
            return round(val, 1)
    m = re.search(r"굴착\s*(?:깊이|심도)?\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(?:m|미터)", text_blob, re.IGNORECASE)
    if m:
        return round(float(m.group(1)), 1)
    return 0.0


def _parse_cals_response(resp: requests.Response) -> tuple[int, list[dict[str, Any]], str]:
    """건설CALS(calspia.go.kr) 응답(JSON 또는 XML)을 유연하게 파싱해 (totalCount, items, error_msg)를 반환합니다."""
    text = resp.text.strip()
    if not text:
        return 0, [], "빈 응답"
    if text.startswith("{") or text.startswith("["):
        payload = resp.json()
        if isinstance(payload, list):
            return len(payload), payload, ""
        if "response" in payload:
            return _parse_archhub_response(resp)
        # calspia.go.kr 직접 반환 구조 (items / list / data / resultList)
        err_msg = str(payload.get("errMsg") or payload.get("errorMsg") or payload.get("resultMsg") or payload.get("message") or "").strip()
        result_code = str(payload.get("resultCode") or payload.get("code") or "").strip()
        if not _is_api_success(result_code, err_msg):
            return 0, [], f"resultCode={result_code}, msg={err_msg}"
        items_raw = (
            payload.get("items")
            or payload.get("list")
            or payload.get("resultList")
            or payload.get("data")
            or []
        )
        if isinstance(items_raw, dict):
            items_raw = items_raw.get("item") or items_raw.get("list") or []
        if isinstance(items_raw, dict):
            items_raw = [items_raw]
        total_count = _to_int(
            payload.get("totalCount") or payload.get("totCnt") or payload.get("totalCnt"),
            len(items_raw) if isinstance(items_raw, list) else 0,
        )
        return total_count, (items_raw if isinstance(items_raw, list) else []), ""
    return _parse_archhub_response(resp)


def fetch_road_occupancy_permits(
    cals_api_key: str,
    region_keywords: list[str] | None = None,
    num_rows: int = 100,
    max_pages: int = 10,
) -> list[dict[str, Any]]:
    """건설CALS 도로점용허가내용 목록 API(selectIoPmPermitList.do)에서 지역 일치·유효 허가 건을 조회합니다."""
    if not cals_api_key:
        return []
    cache_key = ",".join(sorted(region_keywords or []))
    if cache_key in _ROAD_OCCUPANCY_CACHE:
        return _ROAD_OCCUPANCY_CACHE[cache_key]

    url = "https://www.calspia.go.kr/io/openapi/pm/selectIoPmPermitList.do"
    now_dt = datetime.now(KST)
    search_bg_dt = (now_dt - timedelta(days=30)).strftime("%Y%m%d")
    search_ed_dt = (now_dt + timedelta(days=365)).strftime("%Y%m%d")
    today_yyyymmdd = now_dt.strftime("%Y%m%d")

    all_items: list[dict[str, Any]] = []
    total_count = 0
    pages_fetched = 0
    for page in range(1, max_pages + 1):
        params = {
            "serviceKey": _decode_service_key(cals_api_key),
            "searchEdBgDt": search_bg_dt,
            "searchEdEdDt": search_ed_dt,
            "type": "json",
            "pageNo": str(page),
            "numOfRows": str(num_rows),
        }
        try:
            resp = requests.get(url, params=params, timeout=25)
            resp.raise_for_status()
            total_count, page_items, err = _parse_cals_response(resp)
            if err:
                print(f"[WARN] 건설CALS 도로점용허가 API 오류 (page={page}): {err}")
                break
            pages_fetched = page
            if not page_items:
                break
            all_items.extend(page_items)
            if len(all_items) >= total_count or len(page_items) < num_rows:
                break
        except Exception as exc:
            print(f"[WARN] 건설CALS 도로점용허가 API 조회 실패 (page={page}): {exc}")
            break

    matched: list[dict[str, Any]] = []
    for it in all_items:
        end_day = _clean_date8(it.get("endDe") or it.get("endDay") or it.get("endYmd") or it.get("edDt") or it.get("ocpyEndDe"))
        if end_day and end_day < today_yyyymmdd:
            continue
        blob = " ".join(str(v) for v in it.values() if v)
        if region_keywords and not any(kw in blob for kw in region_keywords):
            continue
        matched.append(it)

    print(
        f"[API] 건설CALS 도로점용허가({search_bg_dt}~{search_ed_dt}) 응답: "
        f"totalCount={total_count}건, 수신={len(all_items)}건 ({pages_fetched}페이지), "
        f"지역({','.join(region_keywords or ['전체'])}) 유효 건수={len(matched)}건"
    )
    if all_items:
        for s_idx, sample in enumerate(all_items[:2], start=1):
            sample_preview = {k: sample.get(k) for k in list(sample.keys())[:8]}
            print(f"  [CALS SAMPLE {s_idx}] {sample_preview}")

    _ROAD_OCCUPANCY_CACHE[cache_key] = matched
    return matched


def build_sites_from_road_occupancy(
    permits: list[dict[str, Any]],
    school_geojson: dict,
    vworld_key: str,
    vworld_domain: str,
    max_distance_m: float,
    now_short: str,
) -> list[dict[str, Any]]:
    """도로점용·굴착 허가 건의 좌표를 브이월드로 조회해 학교 경계 200m 이내 건을 '도로굴착' 포맷으로 변환합니다."""
    school_center = shape(school_geojson).centroid
    school_lon, school_lat = school_center.x, school_center.y
    prefilter_m = max(350.0, max_distance_m + 150.0)

    sites: list[dict[str, Any]] = []
    for idx, item in enumerate(permits, start=1):
        addr = ""
        for field in ("locplc", "roadNm", "ocpyLoc", "adres", "platPlc", "lnmAdres", "rdnmadr", "pmsLoc"):
            val = str(item.get(field) or "").strip()
            if val:
                addr = val
                break

        site_lat = _to_float(item.get("lat") or item.get("y") or item.get("lttud"))
        site_lon = _to_float(item.get("lng") or item.get("lon") or item.get("x") or item.get("lgtud"))
        if not (site_lat and site_lon):
            if not addr:
                continue
            coords = geocode_address(addr, vworld_key, addr_type="ROAD")
            if not coords:
                continue
            site_lon, site_lat = coords

        # 1차 직선거리(하버사인) 사전 필터링: 300m 초과는 WFS·정밀 경계 계산 없이 즉시 스킵
        if haversine_distance_m(school_lon, school_lat, site_lon, site_lat) > prefilter_m:
            continue

        site_geojson = vworld_wfs_cadastral_polygon(site_lon, site_lat, vworld_key, domain=vworld_domain) if vworld_key else None
        if not site_geojson:
            site_geojson = make_fallback_parcel_geojson(site_lon, site_lat, half_size_m=12.0)

        dist_m = measure_boundary_distance_m(school_geojson, site_geojson)
        if dist_m > max_distance_m:
            continue

        title = (
            str(item.get("prmisnNm") or item.get("ocpyPrps") or item.get("cnsNm") or "").strip()
            or f"{addr or '인근 도로'} 도로점용·굴착공사"
        )
        blob = " ".join(str(v) for v in item.values() if v)
        excavation_m = _extract_excavation_depth_m(item, blob)
        judgment = judge_road_excavation(dist_m, excavation_m)

        start_day = _fmt_yyyymmdd(item.get("bgnde") or item.get("ocpyBgnde") or item.get("prmisnDe"))
        end_day = _fmt_yyyymmdd(item.get("endDe") or item.get("endDay") or item.get("ocpyEndDe"))
        period = f"{start_day or '허가일'} ~ {end_day or '종료일 미등록'}"

        applicant = str(item.get("realApplcntNm") or item.get("applcntNm") or "").strip() or "도로점용 허가자 확인 필요"
        channel_text = (
            "이메일 자동 알림 대기"
            if judgment["is_target"]
            else ("참고(굴착 깊이 확인 필요)" if excavation_m <= 0 else "주변 참고 알림 대상")
        )

        sites.append(
            {
                "id": f"road-{idx}",
                "name": title,
                "address": addr or f"위도 {round(site_lat, 5)}, 경도 {round(site_lon, 5)}",
                "type": "도로굴착",
                "status": "도로점용 허가",
                "contractor": applicant,
                "siteManager": "현장 담당자 확인 필요",
                "contact": str(item.get("telNo") or "").strip() or "관할 지자체 도로과 확인 필요",
                "period": period,
                "distanceM": dist_m,
                "heightM": 0.0,
                "floors": f"지하 굴착 {excavation_m}m" if excavation_m > 0 else "지하 굴착 (깊이 확인 필요)",
                "excavationM": excavation_m,
                "lat": round(site_lat, 6),
                "lon": round(site_lon, 6),
                "boundaryLatLng": to_wgs84_latlng_polygon(site_geojson),
                "closestLine": compute_closest_line_latlng(school_geojson, site_geojson),
                "detectedAt": now_short,
                "channel": channel_text,
                "read": False,
                "_judgment": judgment,
            }
        )

    sites.sort(key=lambda s: s["distanceM"])
    return sites


# ---------------------------------------------------------------------------
# 4. 기상청 특보 조회 API (WthrWrnInfoService) — 시·군·구 정밀 매칭
# ---------------------------------------------------------------------------
_MARINE_ISLAND_KEYWORDS = (
    "먼바다", "앞바다", "전해상", "해상", "연안", "풍랑",
    "울릉도", "독도", "흑산도", "홍도", "서해5도", "추자도", "거문도", "초도",
)
_MARINE_SEA_RE = re.compile(r"(?:서해|남해|동해)(?!시)")

_SIDO_SHORT_MAP = {
    "서울특별시": "서울", "서울시": "서울", "서울": "서울",
    "부산광역시": "부산", "부산시": "부산", "부산": "부산",
    "대구광역시": "대구", "대구시": "대구", "대구": "대구",
    "인천광역시": "인천", "인천시": "인천", "인천": "인천",
    "광주광역시": "광주", "광주시": "광주", "광주": "광주",
    "대전광역시": "대전", "대전시": "대전", "대전": "대전",
    "울산광역시": "울산", "울산시": "울산", "울산": "울산",
    "세종특별자치시": "세종", "세종시": "세종", "세종": "세종",
    "경기도": "경기", "경기": "경기",
    "강원특별자치도": "강원", "강원도": "강원", "강원": "강원",
    "충청북도": "충북", "충북": "충북",
    "충청남도": "충남", "충남": "충남",
    "전북특별자치도": "전북", "전라북도": "전북", "전북": "전북",
    "전라남도": "전남", "전남": "전남",
    "경상북도": "경북", "경북": "경북",
    "경상남도": "경남", "경남": "경남",
    "제주특별자치도": "제주", "제주도": "제주", "제주": "제주",
}

_METRO_SIDOS = {"서울", "부산", "대구", "인천", "광주", "대전", "울산", "세종"}

_WEATHER_GUIDANCE = [
    ("태풍", "외부 비계·크레인·가설울타리 결속 및 야외 작업 중지 확인"),
    ("강풍", "외부 비계·타워크레인·가설울타리 결속 및 작업 중지 확인"),
    ("호우", "굴착 사면 붕괴·침수 및 가배수로·집수정 점검"),
    ("대설", "적설 하중·낙하물 및 통학로 결빙 주의"),
    ("폭설", "적설 하중·낙하물 및 통학로 결빙 주의"),
    ("한파", "야외 작업 보온 및 결빙·동파 주의"),
    ("폭염", "옥외 근로자 온열질환 예방 및 휴식 확인"),
]


def _is_marine_or_island_region(text: str) -> bool:
    t = str(text or "").strip()
    if not t:
        return True
    if any(k in t for k in _MARINE_ISLAND_KEYWORDS):
        return True
    if _MARINE_SEA_RE.search(t):
        return True
    return False


def _split_top_level_commas(text: str) -> list[str]:
    parts: list[str] = []
    buf: list[str] = []
    depth = 0
    for ch in text:
        if ch == "(":
            depth += 1
            buf.append(ch)
        elif ch == ")":
            depth = max(0, depth - 1)
            buf.append(ch)
        elif ch == "," and depth == 0:
            part = "".join(buf).strip()
            if part:
                parts.append(part)
            buf = []
        else:
            buf.append(ch)
    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)
    return parts


def extract_school_region_info(address: str, weather_region: str = "") -> dict[str, str]:
    """학교 주소에서 시·도 약칭, 시·군·구 표시명 및 매칭 키를 추출합니다."""
    addr = str(address or "").strip()
    tokens = addr.split()
    sido_short = ""
    if tokens and tokens[0] in _SIDO_SHORT_MAP:
        sido_short = _SIDO_SHORT_MAP[tokens[0]]
    elif weather_region:
        sido_short = _SIDO_SHORT_MAP.get(weather_region.strip(), weather_region.strip()[:2])

    sigungu_display = ""
    sigungu_key = ""
    # 특별·광역시(서울/부산/대구/인천/광주/대전/울산/세종)는 광역시명(예: 서울) + 구명(예: 용산구)
    if sido_short in _METRO_SIDOS:
        gu = tokens[1] if len(tokens) > 1 and tokens[1].endswith(("구", "군")) else ""
        sigungu_display = f"{sido_short} {gu}".strip() if gu else sido_short
        sigungu_key = sido_short
        return {
            "sido": sido_short,
            "display": sigungu_display,
            "sigunguKey": sigungu_key,
            "subGu": gu.rstrip("구군") if gu else "",
        }

    # 도(경기도 등)는 시·군명(예: 화성시 -> 화성, 연천군 -> 연천, 용인시 -> 용인)
    for tok in tokens[1:3]:
        if tok.endswith(("시", "군")) and len(tok) >= 2:
            sigungu_display = tok
            sigungu_key = tok[:-1]
            break

    if not sigungu_key:
        sigungu_display = sigungu_display or sido_short or "해당 지역"
        sigungu_key = sido_short

    return {
        "sido": sido_short,
        "display": sigungu_display,
        "sigunguKey": sigungu_key,
        "subGu": "",
    }


def parse_kma_warning_entries(raw_text: str) -> list[dict[str, Any]]:
    """기상청 특보 원문을 'o ' 구분자로 분리하고 해상·도서 특보를 제외한 육상 시·군·구 목록을 추출합니다."""
    text = str(raw_text or "").replace("\r\n", "\n").strip()
    if not text:
        return []

    # 'o ' / '○ ' / '● ' 기준으로 항목 분리
    chunks = re.split(r"(?:^|\n)\s*[oO○●]\s+|\s+o\s+", text)
    entries: list[dict[str, Any]] = []

    for chunk in chunks:
        line = re.sub(r"\s+", " ", chunk).strip()
        if not line or ":" not in line:
            continue
        warning_type, body = line.split(":", 1)
        warning_type = warning_type.strip()
        body = body.strip()
        if not warning_type or not body:
            continue

        # 해상 특보(풍랑·해일 등) 제외
        if any(skip in warning_type for skip in ("풍랑", "해일", "건조")):
            continue
        # 학교 공사 안전 관련 육상 기상특보만 대상으로 한정
        if not any(h in warning_type for h in ("강풍", "호우", "대설", "폭설", "태풍", "한파", "폭염")):
            continue

        clauses = _split_top_level_commas(body)
        for clause in clauses:
            if _is_marine_or_island_region(clause):
                continue
            m = re.match(r"^([가-힣A-Za-z0-9·\.\s]+?)\s*\(([^)]+)\)\s*$", clause)
            if m:
                parent_raw = m.group(1).strip()
                parent_sido = _SIDO_SHORT_MAP.get(parent_raw, parent_raw)
                sub_raws = [s.strip() for s in re.split(r"[,·/]", m.group(2)) if s.strip()]
                sub_areas = [s for s in sub_raws if not _is_marine_or_island_region(s)]
                if not sub_areas:
                    continue
                entries.append({
                    "warningType": warning_type,
                    "sido": parent_sido,
                    "areas": sub_areas,
                    "isWholeSido": False,
                })
            else:
                # 괄호 없는 단일 지역 (예: 서울, 세종, 경기도 전역 등)
                sub_tokens = [s.strip() for s in re.split(r"[·/]", clause) if s.strip()]
                for tok in sub_tokens:
                    if _is_marine_or_island_region(tok):
                        continue
                    norm_sido = _SIDO_SHORT_MAP.get(tok, "")
                    if norm_sido:
                        entries.append({
                            "warningType": warning_type,
                            "sido": norm_sido,
                            "areas": [norm_sido],
                            "isWholeSido": True,
                        })
                    else:
                        entries.append({
                            "warningType": warning_type,
                            "sido": "",
                            "areas": [tok],
                            "isWholeSido": False,
                        })
    return entries


def _area_matches_school(area: str, sigungu_key: str, sub_gu: str = "") -> bool:
    """기상청 세부 구역명(예: 용인남부, 파주동북부, 연천)이 학교 시·군·구와 실제로 일치하는지 판정합니다."""
    a = str(area or "").replace(" ", "").strip()
    key = str(sigungu_key or "").replace(" ", "").strip()
    if not a or not key:
        return False
    # 정확 일치 또는 접두 일치 (예: '용인' -> '용인남부', '용인서북부', '파주' -> '파주동북부')
    if a == key or a.startswith(key):
        return True
    if sub_gu and (a == sub_gu or a.startswith(sub_gu)):
        return True
    return False


def match_weather_warnings_for_school(
    entries: list[dict[str, Any]],
    address: str,
    weather_region: str = "",
    checked_at: str = "",
) -> dict[str, Any]:
    """파싱된 기상특보 목록 중 특정 학교의 시·군·구에 실제로 해당하는 특보만 추출해 깔끔한 1줄 문구를 생성합니다."""
    info = extract_school_region_info(address, weather_region)
    sido = info["sido"]
    display = info["display"]
    sigungu_key = info["sigunguKey"]
    sub_gu = info["subGu"]

    matched_types: list[str] = []
    for entry in entries:
        e_sido = entry.get("sido", "")
        areas = entry.get("areas", [])
        is_whole = bool(entry.get("isWholeSido"))

        # 시·도가 명시되어 있고 학교 시·도와 다르면 제외
        if e_sido and sido and e_sido != sido:
            continue

        matched = False
        if is_whole:
            if e_sido and sido and e_sido == sido:
                matched = True
        else:
            # 괄호 안 세부 시·군·구 목록이 있는 경우 반드시 학교 시·군·구가 포함될 때만 매칭
            for area in areas:
                if sido in _METRO_SIDOS and e_sido == sido:
                    # 예: 서울(동북권) 등 광역시 권역 또는 구명 매칭
                    if _area_matches_school(area, sigungu_key, sub_gu) or "권" in area:
                        matched = True
                        break
                elif _area_matches_school(area, sigungu_key, sub_gu):
                    matched = True
                    break

        if matched:
            wtype = str(entry.get("warningType") or "").strip()
            if wtype and wtype not in matched_types:
                matched_types.append(wtype)

    if matched_types:
        types_label = "·".join(matched_types)
        guidance = "평가 대상 공사 현장의 안전 조치 및 작업 중지 여부를 확인해 주세요"
        for kw, msg in _WEATHER_GUIDANCE:
            if any(kw in wt for wt in matched_types):
                guidance = msg
                break
        title = f"{display} {types_label} 발효 중"
        description = f"{display} {types_label} 발효 중 — {guidance}"
        return {
            "active": True,
            "region": display,
            "warnings": matched_types,
            "title": title,
            "description": description,
            "checkedAt": checked_at,
        }

    return {
        "active": False,
        "region": display,
        "warnings": [],
        "title": "기상 특보 없음 (정상)",
        "description": "현재 발효 중인 기상특보가 없습니다.",
        "checkedAt": checked_at,
    }


def fetch_kma_weather_warnings(
    service_key: str,
    stn_id: str = "108",
    region_keyword: str = "경기",
    school_configs: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """기상청 특보현황조회(getPwnStatus) API를 시·군·구 단위로 정밀 파싱해 학교별 발효 여부를 반환합니다."""
    checked_at = datetime.now(KST).strftime("%Y-%m-%d %H:%M KST")
    if not service_key:
        return {
            "active": False,
            "region": "",
            "warnings": [],
            "title": "기상특보 미연동 (API 키 미설정)",
            "description": "DATA_GO_KR_KEY 설정 시 기상청 특보 현황을 자동 반영합니다.",
            "checkedAt": checked_at,
            "bySchool": {},
            "activeRegions": [],
        }

    url = "https://apis.data.go.kr/1360000/WthrWrnInfoService/getPwnStatus"
    params = {
        "serviceKey": _decode_service_key(service_key),
        "numOfRows": "20",
        "pageNo": "1",
        "dataType": "JSON",
        "stnId": stn_id,
    }
    try:
        resp = requests.get(url, params=params, timeout=15)
        resp.raise_for_status()
        body = resp.json().get("response", {}).get("body", {})
        items = body.get("items", {})
        item_list = items.get("item", []) if isinstance(items, dict) else []
        if isinstance(item_list, dict):
            item_list = [item_list]

        all_entries: list[dict[str, Any]] = []
        for item in item_list:
            # t6(특보 발효현황 내용) 우선 파싱
            raw_t6 = str(item.get("t6") or "").strip()
            if raw_t6:
                all_entries.extend(parse_kma_warning_entries(raw_t6))

        by_school: dict[str, Any] = {}
        configs = school_configs or []
        for cfg in configs:
            sid = str(cfg.get("id") or "")
            if not sid:
                continue
            by_school[sid] = match_weather_warnings_for_school(
                all_entries,
                address=str(cfg.get("address") or ""),
                weather_region=str(cfg.get("weatherRegion") or region_keyword),
                checked_at=checked_at,
            )

        if configs:
            primary_res = by_school.get(str(configs[0].get("id") or "")) or match_weather_warnings_for_school(
                all_entries,
                address=str(configs[0].get("address") or ""),
                weather_region=str(configs[0].get("weatherRegion") or region_keyword),
                checked_at=checked_at,
            )
        else:
            primary_res = match_weather_warnings_for_school(
                all_entries,
                address="",
                weather_region=region_keyword,
                checked_at=checked_at,
            )

        return {
            **primary_res,
            "bySchool": by_school,
            "activeRegions": all_entries,
        }
    except Exception as exc:
        print(f"[WARN] 기상청 특보 API 조회 실패: {exc}")
        return {
            "active": False,
            "region": "",
            "warnings": [],
            "title": "기상청 특보 확인 지연",
            "description": f"기상청 API 조회 오류: {exc}",
            "checkedAt": checked_at,
            "bySchool": {},
            "activeRegions": [],
        }


# ---------------------------------------------------------------------------
# 5. PDF 보고서 생성 (ReportLab) & Google Drive 업로드
# ---------------------------------------------------------------------------
def _register_korean_font() -> str:
    """OS에 설치된 한글 TTF 폰트를 찾아 ReportLab에 등록합니다."""
    candidates = [
        ("MalgunGothic", Path("C:/Windows/Fonts/malgun.ttf")),
        ("NanumGothic", Path("/usr/share/fonts/truetype/nanum/NanumGothic.ttf")),
        ("NotoSansKR", Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc")),
    ]
    for font_name, font_path in candidates:
        if font_path.exists():
            try:
                pdfmetrics.registerFont(TTFont(font_name, str(font_path)))
                return font_name
            except Exception:
                continue
    return "Helvetica"


def generate_site_pdf(
    school_name: str,
    site: dict[str, Any],
    weather_alert: dict[str, Any],
    output_dir: Path = OUTPUT_PDF_DIR,
) -> Path:
    """평가 대상 공사 현장에 대한 안전성평가 요약 보고서 PDF를 생성합니다."""
    output_dir.mkdir(parents=True, exist_ok=True)
    font_name = _register_korean_font()
    judgment = site.get("_judgment") or judge_safety_assessment(
        site.get("distanceM", 0.0),
        site.get("heightM", 0.0),
        site.get("excavationM", 0.0),
    )

    safe_school = "".join(c for c in school_name if c.isalnum() or c in ("_", "-"))
    safe_site = "".join(c for c in site["id"] if c.isalnum() or c in ("_", "-"))
    date_tag = datetime.now(KST).strftime("%Y%m%d")
    pdf_path = output_dir / f"safety_report_{safe_school}_{safe_site}_{date_tag}.pdf"

    c = canvas.Canvas(str(pdf_path), pagesize=A4)
    _, height = A4
    y = height - 25 * mm

    def draw_line(text: str, size: int = 11, gap: float = 7 * mm) -> None:
        nonlocal y
        c.setFont(font_name, size)
        if font_name == "Helvetica":
            text = text.encode("ascii", "replace").decode("ascii")
        c.drawString(20 * mm, y, text)
        y -= gap

    draw_line("학교앞공사알리미 교육시설 안전성평가 자동 점검 보고서", size=15, gap=10 * mm)
    draw_line(f"생성 일시: {datetime.now(KST).strftime('%Y-%m-%d %H:%M KST')}", size=10, gap=8 * mm)
    draw_line("-" * 70, size=10, gap=7 * mm)
    draw_line(f"1. 대상 학교: {school_name}", size=12)
    draw_line(f"2. 공사 현장명: {site.get('name', '-')}")
    draw_line(f"3. 현장 주소: {site.get('address', '-')}")
    draw_line(f"4. 공사 구분 / 인허가 상태: {site.get('type', '-')} / {site.get('status', '-')}")
    draw_line(f"5. 시공사 / 현장대리인: {site.get('contractor', '-')} / {site.get('siteManager', '-')} ({site.get('contact', '-')})")
    draw_line(f"6. 공사 기간: {site.get('period', '-')}")
    draw_line(f"7. 학교 담장(부지 경계) 기준 이격거리: {site.get('distanceM', '-')} m")
    draw_line(f"8. 건축 규모: {site.get('floors', '-')} (최고높이 {site.get('heightM', 0)} m, 굴착 {site.get('excavationM', 0)} m)")
    draw_line(f"9. 법적 판정 결과: {'안전성평가 대상' if judgment['is_target'] else '비대상 (참고)'} - {judgment['reason']}")
    draw_line(f"10. 기상 특보 상태: {weather_alert.get('title', '정상')}", gap=10 * mm)

    draw_line("[교육시설 안전성평가 운영 기준 제6조 - 6대 안전대책 체크리스트]", size=11)
    checklist = [
        "[ ] 1. 교육시설 사전조사 결과 및 점검 계획",
        "[ ] 2. 인접대지 지반 안전 계획",
        "[ ] 3. 공사장 주변 안전시설 설치 계획",
        "[ ] 4. 공사장 화재 안전관리 계획",
        "[ ] 5. 악천후로 인한 작업 중지 등 작업 제한 계획",
        "[ ] 6. 통학로 안전 확보 계획",
    ]
    for item in checklist:
        draw_line(item, size=10, gap=6 * mm)

    c.showPage()
    c.save()
    return pdf_path


def upload_pdf_to_gdrive(pdf_path: Path, folder_id: str, service_account_json: str) -> str | None:
    """Google Drive 지정 폴더에 PDF 보고서를 업로드하고 파일 ID를 반환합니다."""
    if not (folder_id and service_account_json and pdf_path.exists()):
        return None
    try:
        from google.oauth2 import service_account
        from googleapiclient.discovery import build
        from googleapiclient.http import MediaFileUpload

        sa_info = json.loads(service_account_json)
        creds = service_account.Credentials.from_service_account_info(
            sa_info,
            scopes=["https://www.googleapis.com/auth/drive.file"],
        )
        service = build("drive", "v3", credentials=creds, cache_discovery=False)
        media = MediaFileUpload(str(pdf_path), mimetype="application/pdf", resumable=True)
        metadata = {"name": pdf_path.name, "parents": [folder_id]}
        uploaded = service.files().create(body=metadata, media_body=media, fields="id, webViewLink").execute()
        print(f"[OK] Google Drive 업로드 완료: {pdf_path.name} (id={uploaded.get('id')})")
        return uploaded.get("id")
    except Exception as exc:
        print(f"[WARN] Google Drive 업로드 실패 ({pdf_path.name}): {exc}")
        return None


# ---------------------------------------------------------------------------
# 오프라인 샘플 검증용 Mock 데이터 생성기 (--mock)
# ---------------------------------------------------------------------------
def run_mock_sample_pipeline(school_cfg: dict[str, Any], now_short: str, max_distance_m: float) -> dict[str, Any]:
    """API 키 없이도 경계 거리 계산·굴착영향거리(1.5*깊이+4.0m) 판정·PDF 생성을 로컬에서 검증합니다."""
    lon = float(school_cfg.get("lon", 127.0714))
    lat = float(school_cfg.get("lat", 37.2007))
    school_geojson = make_fallback_parcel_geojson(lon, lat, half_size_m=45.0)

    cx, cy = _TO_5179(lon, lat)
    sample_permits = [
        {
            "name": "인근 주상복합 신축공사 (모의검증)",
            "address": f"{school_cfg.get('address', '')} 인근 필지",
            "type": "신축공사",
            "status": "착공신고 완료",
            "contractor": "(주)동탄종합건설",
            "siteManager": "김철수 현장소장",
            "contact": "031-8015-2401",
            "period": "2026.11.01 ~ 2028.05.31",
            "heightM": 38.5,
            "floors": "지상 12층 / 지하 3층",
            "excavationM": 11.0,
            "geom_m": box(cx + 48.2, cy - 25.0, cx + 90.0, cy + 25.0),
        },
        {
            "name": "근린생활시설 해체공사 (모의검증)",
            "address": f"{school_cfg.get('address', '')} 남측 필지",
            "type": "해체공사",
            "status": "해체허가 승인",
            "contractor": "한빛해체산업(주)",
            "siteManager": "이영호 대리인",
            "contact": "031-8015-3190",
            "period": "2026.11.15 ~ 2027.01.30",
            "heightM": 31.0,
            "floors": "지상 5층",
            "excavationM": 0.0,
            "geom_m": box(cx - 110.0, cy - 85.0, cx - 65.0, cy - 55.0),
        },
    ]

    sites = []
    for idx, item in enumerate(sample_permits, start=1):
        site_geojson = mapping(_reproject(item["geom_m"], _TO_4326))
        dist_m = measure_boundary_distance_m(school_geojson, site_geojson)
        if dist_m > max_distance_m:
            continue
        centroid = shape(site_geojson).centroid
        judgment = judge_safety_assessment(dist_m, item["heightM"], item["excavationM"])
        sites.append(
            {
                "id": f"mock-site-{idx}",
                "name": item["name"],
                "address": item["address"],
                "type": item["type"],
                "status": item["status"],
                "contractor": item["contractor"],
                "siteManager": item["siteManager"],
                "contact": item["contact"],
                "period": item["period"],
                "distanceM": dist_m,
                "heightM": item["heightM"],
                "floors": item["floors"],
                "excavationM": item["excavationM"],
                "lat": round(centroid.y, 6),
                "lon": round(centroid.x, 6),
                "boundaryLatLng": to_wgs84_latlng_polygon(site_geojson),
                "closestLine": compute_closest_line_latlng(school_geojson, site_geojson),
                "detectedAt": now_short,
                "channel": "로컬 모의 검증 완료",
                "read": False,
                "_judgment": judgment,
            }
        )

    return {
        "id": school_cfg["id"],
        "name": school_cfg["name"],
        "address": school_cfg["address"],
        "lat": round(lat, 6),
        "lon": round(lon, 6),
        "boundaryLatLng": to_wgs84_latlng_polygon(school_geojson),
        "sites": sites,
    }


def load_schools_config(sample_only: bool) -> list[dict[str, Any]]:
    if SCHOOLS_CONFIG_PATH.exists():
        cfg = json.loads(SCHOOLS_CONFIG_PATH.read_text(encoding="utf-8"))
        schools = cfg.get("schools", [])
        return schools[:1] if sample_only else schools
    return []


def main() -> None:
    parser = argparse.ArgumentParser(description="학교앞공사알리미 데이터 수집 및 안전성평가 자동화")
    parser.add_argument("--sample", action="store_true", help="schools_config.json의 첫 번째 샘플 학교 1곳만 실행")
    parser.add_argument("--dry-run", action="store_true", help="data.json 덮어쓰기 없이 콘솔 출력만 수행")
    parser.add_argument("--mock", action="store_true", help="API 키 없이 오프라인 모의 데이터로 거리계산·PDF 생성 테스트")
    parser.add_argument("--max-distance", type=float, default=200.0, help="감지 반경 최대 거리(m), 기본 200m")
    args = parser.parse_args()

    load_dotenv_file()

    now_dt = datetime.now(KST)
    now_str = now_dt.strftime("%Y-%m-%d %H:%M KST")
    now_short = now_dt.strftime("%Y-%m-%d %H:%M")

    data = json.loads(DATA_PATH.read_text(encoding="utf-8")) if DATA_PATH.exists() else {"schools": [], "updateSources": []}
    # 직전 data.json의 학교별 현장 스냅샷을 저장해 중복 알림 방지(id + 상태/거리 변경 시에만 신규 알림)
    prev_sites_index: dict[tuple[str, str], dict[str, Any]] = {}
    for prev_school in data.get("schools", []):
        sid = str(prev_school.get("id", ""))
        for prev_site in prev_school.get("sites", []):
            key = f"{(prev_site.get('address') or '').strip()}|{(prev_site.get('name') or '').strip()}"
            if key != "|":
                prev_sites_index[(sid, key)] = prev_site

    data["lastSync"] = now_str

    # 1. 한국교육시설안전원 최신 자료 점검
    koies_info = check_koies_updates()
    for src in data.get("updateSources", []):
        src["lastChecked"] = now_str
        if src.get("id") == "src-2":
            src["status"] = koies_info["status"]
            src["summary"] = koies_info["summary"]

    data_go_kr_key = os.getenv("DATA_GO_KR_KEY", "")
    cals_api_key = os.getenv("CALS_API_KEY", "")
    vworld_key = os.getenv("VWORLD_API_KEY", "")
    vworld_domain = os.getenv("VWORLD_DOMAIN", "http://localhost")
    schoolinfo_key = os.getenv("SCHOOLINFO_API_KEY", "")
    gdrive_folder_id = os.getenv("GDRIVE_FOLDER_ID", "")
    gdrive_sa_json = os.getenv("GDRIVE_SERVICE_ACCOUNT_JSON", "")

    school_configs = load_schools_config(sample_only=args.sample)

    # 2. 기상청 특보 API 조회
    if args.mock:
        weather_alert = {
            "active": True,
            "title": "기상청 강풍·호우 주의보 발령 중 (모의 테스트)",
            "description": "평가 대상 공사 현장의 외부 비계·크레인·굴착 작업 중지를 확인해 주세요.",
            "checkedAt": now_str,
        }
    else:
        first_cfg = school_configs[0] if school_configs else {}
        weather_alert = fetch_kma_weather_warnings(
            service_key=data_go_kr_key,
            stn_id="108",
            region_keyword=str(first_cfg.get("weatherRegion", "경기")),
            school_configs=school_configs,
        )
    data["weatherAlert"] = weather_alert

    # 3. 학교별 수집 (학교알리미 -> 브이월드 WFS -> 건축HUB -> 거리계산 -> PDF/알림)
    updated_schools: list[dict[str, Any]] = []
    target_alerts: list[str] = []

    if args.mock and school_configs:
        for cfg in school_configs:
            school_entry = run_mock_sample_pipeline(cfg, now_short, args.max_distance)
            for site in school_entry["sites"]:
                if site["_judgment"]["is_target"]:
                    pdf_path = generate_site_pdf(school_entry["name"], site, weather_alert)
                    print(f"[MOCK PDF] 생성 완료: {pdf_path}")
                    target_alerts.append(f"- [{school_entry['name']}] {site['name']} ({site['distanceM']}m)")
                site.pop("_judgment", None)
            updated_schools.append(school_entry)
    elif (data_go_kr_key or cals_api_key) and school_configs:
        print(
            f"[INFO] 실데이터 조회 모드 (DATA_GO_KR_KEY={'ON' if data_go_kr_key else 'OFF'}, "
            f"CALS_API_KEY={'ON' if cals_api_key else 'OFF'}, "
            f"VWORLD_API_KEY={'ON' if vworld_key else 'OFF'}, 대상 학교 {len(school_configs)}곳, 반경 {args.max_distance}m)"
        )
        if not cals_api_key:
            print("[INFO] CALS_API_KEY 미설정 — 건설CALS 도로점용허가 조회 건너뜀")
        if not vworld_key:
            print("[INFO] VWORLD_API_KEY 미설정 — 주소 지오코딩은 Nominatim 폴백으로 진행합니다.")
        for cfg in school_configs:
            meta = fetch_schoolinfo_metadata(cfg, schoolinfo_key)
            school_name = meta.get("name") or cfg["name"]
            school_addr = meta.get("address") or cfg["address"]
            lon = float(meta.get("lon") or cfg.get("lon") or 0.0)
            lat = float(meta.get("lat") or cfg.get("lat") or 0.0)

            if not (lon and lat):
                geocoded = geocode_address(cfg.get("parcelAddress") or school_addr, vworld_key)
                if geocoded:
                    lon, lat = geocoded

            school_geojson = (
                vworld_wfs_cadastral_polygon(lon, lat, vworld_key, pnu=cfg.get("pnu"), domain=vworld_domain)
                if vworld_key
                else None
            )
            if not school_geojson:
                school_geojson = make_fallback_parcel_geojson(lon, lat, half_size_m=45.0)

            sigungu_list = cfg.get("sigunguCds") or ([cfg["sigunguCd"]] if cfg.get("sigunguCd") else [])
            bjdong_list = cfg.get("bjdongCds") or ([cfg["bjdongCd"]] if cfg.get("bjdongCd") else [])
            permits: list[dict[str, Any]] = []
            if data_go_kr_key:
                seen_keys: set[str] = set()
                for sg in sigungu_list:
                    for bj in bjdong_list:
                        for p in fetch_archhub_permits(
                            sigungu_cd=sg,
                            bjdong_cd=bj,
                            service_key=data_go_kr_key,
                        ):
                            dedup_key = str(
                                p.get("mgmPmsrgstPk")
                                or f"{p.get('platPlc')}|{p.get('bldNm')}|{p.get('archPmsDay') or p.get('pmsDay')}"
                            )
                            if dedup_key not in seen_keys:
                                seen_keys.add(dedup_key)
                                permits.append(p)

            arch_sites = build_sites_from_archhub(
                permits=permits,
                school_geojson=school_geojson,
                vworld_key=vworld_key,
                vworld_domain=vworld_domain,
                max_distance_m=args.max_distance,
                now_short=now_short,
            )

            # 건설CALS 도로점용허가내용 목록 API 조회 및 200m 이내 '도로굴착' 병합 (CALS_API_KEY 없을 시 건너뜀)
            if cals_api_key:
                region_tokens = [tok for tok in (school_addr.split()[:2]) if tok] or ["화성"]
                road_keywords = list(dict.fromkeys([t.replace("경기도", "경기").replace("화성시", "화성") for t in region_tokens] + ["화성"]))
                road_permits = fetch_road_occupancy_permits(
                    cals_api_key=cals_api_key,
                    region_keywords=road_keywords,
                )
                road_sites = build_sites_from_road_occupancy(
                    permits=road_permits,
                    school_geojson=school_geojson,
                    vworld_key=vworld_key,
                    vworld_domain=vworld_domain,
                    max_distance_m=args.max_distance,
                    now_short=now_short,
                )
            else:
                road_sites = []

            sites = sorted(arch_sites + road_sites, key=lambda s: s["distanceM"])

            # 직전 data.json과 비교해 동일 현장 중복 알림 방지 (상태·거리 변경 시에만 신규 알림 처리)
            school_id_str = str(cfg["id"])
            for site in sites:
                dedup_k = f"{(site.get('address') or '').strip()}|{(site.get('name') or '').strip()}"
                prev = prev_sites_index.get((school_id_str, dedup_k))
                if prev:
                    same_status = (prev.get("status") == site.get("status"))
                    same_dist = abs(float(prev.get("distanceM", -999)) - float(site.get("distanceM", 0))) < 0.5
                    if same_status and same_dist:
                        site["id"] = prev.get("id", site["id"])
                        site["detectedAt"] = prev.get("detectedAt", site["detectedAt"])
                        site["read"] = bool(prev.get("read", True))
                    else:
                        site["id"] = prev.get("id", site["id"])
                        site["read"] = False
                        site["detectedAt"] = now_short

            if sites:
                print(
                    f"[MATCH] {school_name}: 반경 {args.max_distance}m 이내 실제 공사 총 {len(sites)}건 "
                    f"(건축인허가 {len(arch_sites)}건, 도로굴착 {len(road_sites)}건)"
                )
            else:
                print(f"[MATCH] {school_name}: 반경 {args.max_distance}m 이내 실제 인허가·도로굴착 공사 0건 (감지된 주변 공사가 없습니다)")

            for site in sites:
                judgment = site.pop("_judgment", {})
                if judgment.get("is_target"):
                    pdf_path = generate_site_pdf(school_name, site, weather_alert)
                    print(f"[PDF] 생성 완료: {pdf_path}")
                    if not args.dry_run:
                        upload_pdf_to_gdrive(pdf_path, gdrive_folder_id, gdrive_sa_json)
                    target_alerts.append(f"- [{school_name}] {site['name']} ({site['distanceM']}m, {judgment.get('reason')})")

            updated_schools.append(
                {
                    "id": cfg["id"],
                    "name": school_name,
                    "address": school_addr,
                    "lat": round(lat, 6),
                    "lon": round(lon, 6),
                    "boundaryLatLng": to_wgs84_latlng_polygon(school_geojson),
                    "sites": sites,
                }
            )
    else:
        print("[INFO] DATA_GO_KR_KEY가 없어 기존 data.json의 학교/공사 목록을 유지합니다.")

    if updated_schools:
        data["schools"] = updated_schools

    # 외부 앱/이메일 알림 발송 비활성화 — 감지된 모든 공사는 data.json에 기록되어 웹사이트 내 '자동 알림함'에서만 표시됩니다.
    if target_alerts:
        print(f"[SITE ALERT] 웹사이트 자동 알림함 기록 대상 {len(target_alerts)}건 (외부 이메일 발송 비활성화)")

    if args.dry_run:
        print(f"[DRY-RUN] data.json 저장 생략 | 학교 {len(data.get('schools', []))}곳 | 기상특보: {weather_alert['title']}")
    else:
        DATA_PATH.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"[{now_str}] 동기화 완료 (학교 {len(data.get('schools', []))}곳)")


if __name__ == "__main__":
    main()
