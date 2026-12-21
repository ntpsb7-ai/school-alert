#!/usr/bin/env python3
"""
전국 초·중·고 학교 기본정보 인덱스(schools_index.json) 생성 스크립트

- 학교알리미 Open API(https://www.schoolinfo.go.kr/openApi.do?apiType=0)를
  전국 시·도/시·군·구 코드(index.html의 KR_SIDO_SGG 기준)로 순회 수집합니다.
- 매 검색 시 250곳을 실시간 호출하지 않고 브라우저에서 schools_index.json 1회 로드 후
  학교명만으로 즉시 자동완성 검색이 가능하도록 경량 필드로 저장합니다.
  * n: 학교명, sc: sidoCode, gc: sggCode, a: 주소, k: 학교급(초/중/고), lat/lng: 좌표(존재 시)
- API 오류 또는 비정상 0건(임계치 미만) 발생 시 기존 schools_index.json을 덮어쓰지 않고 보존합니다.
"""

from __future__ import annotations

import json
import os
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import requests

ROOT_DIR = Path(__file__).resolve().parent.parent
INDEX_HTML_PATH = ROOT_DIR / "index.html"
OUTPUT_PATH = ROOT_DIR / "schools_index.json"
KST = timezone(timedelta(hours=9))

SCHOOL_KINDS = [
    ("02", "초"),
    ("03", "중"),
    ("04", "고"),
]

# index.html 파싱 실패 시 사용하는 최소 폴백
FALLBACK_SIDO_SGG: list[dict[str, Any]] = [
    {"sido": "11", "sidoNm": "서울특별시", "sggs": [["11170", "용산구"], ["11650", "서초구"]]},
    {"sido": "41", "sidoNm": "경기도", "sggs": [["41590", "화성시"]]},
]


def load_dotenv_file() -> None:
    env_path = ROOT_DIR / ".env"
    if not env_path.exists():
        return
    for raw in env_path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = val


def load_sido_sgg_from_index_html() -> list[dict[str, Any]]:
    """index.html에 정의된 KR_SIDO_SGG 배열을 파싱해 전국 시·도/시·군·구 코드를 추출합니다."""
    if not INDEX_HTML_PATH.exists():
        return FALLBACK_SIDO_SGG
    text = INDEX_HTML_PATH.read_text(encoding="utf-8")
    m = re.search(r"const\s+KR_SIDO_SGG\s*=\s*(\[[\s\S]*?\]);", text)
    if not m:
        return FALLBACK_SIDO_SGG

    raw_js = m.group(1)
    # JS 객체 리터럴 키(sido, sidoNm, sggs)를 JSON 표준 큰따옴표로 변환
    json_like = re.sub(r'(\{|,)\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*:', r'\1"\2":', raw_js)
    try:
        parsed = json.loads(json_like)
        if isinstance(parsed, list) and len(parsed) >= 10:
            return parsed
    except Exception as exc:
        print(f"[WARN] index.html KR_SIDO_SGG 파싱 실패 — 폴백 사용: {exc}")
    return FALLBACK_SIDO_SGG


def to_float_or_none(val: Any) -> float | None:
    try:
        f = float(str(val or "").strip())
        if f != 0.0 and -180.0 <= f <= 180.0:
            return round(f, 6)
    except Exception:
        pass
    return None


def fetch_bucket_with_retry(
    session: requests.Session,
    api_key: str,
    sido_code: str,
    sgg_code: str,
    knd_code: str,
    max_retries: int = 3,
) -> list[dict[str, Any]]:
    url = "https://www.schoolinfo.go.kr/openApi.do"
    params = {
        "apiKey": api_key,
        "apiType": "0",
        "sidoCode": sido_code,
        "sggCode": sgg_code,
        "schulKndCode": knd_code,
    }
    for attempt in range(1, max_retries + 1):
        try:
            resp = session.get(url, params=params, timeout=15)
            resp.raise_for_status()
            payload = resp.json()
            result_code = str(payload.get("resultCode") or "").lower()
            if result_code and result_code not in ("success", "00", "0"):
                msg = payload.get("resultMsg") or result_code
                if attempt < max_retries:
                    time.sleep(0.5 * attempt)
                    continue
                print(f"[WARN] 학교알리미 응답 오류 ({sido_code}/{sgg_code}/{knd_code}): {msg}")
                return []
            rows = payload.get("list") or payload.get("data") or []
            return rows if isinstance(rows, list) else []
        except Exception as exc:
            if attempt < max_retries:
                time.sleep(0.6 * attempt)
                continue
            print(f"[WARN] 요청 실패 ({sido_code}/{sgg_code}/{knd_code}): {exc}")
            return []
    return []


def build_index() -> int:
    load_dotenv_file()
    api_key = (os.getenv("SCHOOLINFO_API_KEY") or "").strip()
    if not api_key:
        print("[ERROR] SCHOOLINFO_API_KEY 환경변수가 설정되지 않았습니다. 기존 schools_index.json을 보존합니다.")
        return 1

    sido_sgg_list = load_sido_sgg_from_index_html()
    total_sggs = sum(len(s.get("sggs") or []) for s in sido_sgg_list)
    print(f"[INFO] 전국 {len(sido_sgg_list)}개 시·도, {total_sggs}개 시·군·구 × 초·중·고 수집 시작")

    session = requests.Session()
    session.headers.update({"User-Agent": "SchoolAlertIndexBuilder/1.0"})

    collected: list[dict[str, Any]] = []
    seen_keys: set[str] = set()
    fail_buckets = 0
    total_buckets = 0

    for sido_entry in sido_sgg_list:
        sido_code = str(sido_entry["sido"])
        for sgg_pair in sido_entry.get("sggs") or []:
            sgg_code = str(sgg_pair[0])
            for knd_code, knd_label in SCHOOL_KINDS:
                total_buckets += 1
                rows = fetch_bucket_with_retry(session, api_key, sido_code, sgg_code, knd_code)

                # 강원(51->42), 전북(52->45) 구 코드 폴백
                if not rows and sido_code in ("51", "52"):
                    legacy_sido = "42" if sido_code == "51" else "45"
                    legacy_sgg = legacy_sido + sgg_code[2:]
                    rows = fetch_bucket_with_retry(session, api_key, legacy_sido, legacy_sgg, knd_code)

                if not rows:
                    fail_buckets += 1

                for row in rows:
                    name = str(row.get("SCHUL_NM") or "").strip()
                    if not name:
                        continue
                    addr = str(row.get("SCHUL_RDNMA") or row.get("ADRES") or "").strip()
                    code = str(row.get("SCHUL_CODE") or "").strip()
                    dedup_key = code or f"{sgg_code}|{name}|{addr}"
                    if dedup_key in seen_keys:
                        continue
                    seen_keys.add(dedup_key)

                    item: dict[str, Any] = {
                        "n": name,
                        "sc": sido_code,
                        "gc": str(row.get("ADRCD_CD") or sgg_code)[:5],
                        "a": addr,
                        "k": knd_label,
                    }
                    lat = to_float_or_none(row.get("LTTUD") or row.get("Y_CRD"))
                    lng = to_float_or_none(row.get("LGTUD") or row.get("X_CRD"))
                    if lat is not None and lng is not None:
                        item["lat"] = lat
                        item["lng"] = lng
                    collected.append(item)

                # API 과부하 방지용 짧은 지연 (0.12초)
                time.sleep(0.12)

    # 비정상 0건 또는 극단적 누락(< 500건) 시 기존 schools_index.json 보존
    if len(collected) < 500:
        print(
            f"[WARN] 수집된 학교 수({len(collected)}건)가 비정상적으로 적습니다 "
            f"(전체 버킷 {total_buckets}, 빈 응답 {fail_buckets}). 기존 schools_index.json을 보존합니다."
        )
        return 1

    collected.sort(key=lambda x: (x["n"], x["gc"]))
    now_str = datetime.now(KST).strftime("%Y-%m-%d %H:%M KST")
    payload = {
        "updatedAt": now_str,
        "count": len(collected),
        "schools": collected,
    }

    # 용량 최소화를 위해 공백 없는 minified JSON으로 저장
    raw_json = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    OUTPUT_PATH.write_text(raw_json, encoding="utf-8")
    size_kb = OUTPUT_PATH.stat().st_size / 1024.0
    print(f"[DONE] schools_index.json 저장 완료: {len(collected)}개 학교 ({size_kb:.1f} KB, {now_str})")
    return 0


if __name__ == "__main__":
    sys.exit(build_index())
