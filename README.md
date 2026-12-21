# 학교앞공사알리미

교육시설 안전성평가 대상(학교 경계 4m 이내 의무, 4~50m 영향거리·특수공사, 50~200m 주변 참고) 건설공사를 공공데이터로 자동 감시하고 서류 검토·공문 작성을 지원하는 무서버 웹 애플리케이션입니다.

- **배포 주소**: `https://ntpsb7-ai.github.io/school-alert/`
- **실시간 중계 서버**: Cloudflare Worker ([cloudflare_worker.js](./cloudflare_worker.js))

## 주요 구성
- `index.html`: 전면 지도(V-World WMTS + 연속지적도 WMS, OSM/Esri 자동 폴백) + 플로팅 유리 UI, 전국 학교 즉시 검색(`schools_index.json`), 200m 실시간 건축HUB 조회, 위치 미확인 인허가 수동 측정 연동, 좌·우 PDF 비교 뷰어 및 K-에듀파인 별지 제10·11·15호 공문 자동 생성
- `cloudflare_worker.js`: 학교알리미(`schoolinfo.go.kr`) 검색, 건축HUB 인허가·착공신고 실시간 조회(2024~2026 신설 행정구 신·구 코드 동시 조회·병합 포함)
- `scripts/sync_data.py` + `.github/workflows/sync.yml`: 매일 2회(10:00, 15:00 KST) 등록 학교(`schools_config.json`) 주변 공사·기상특보 자동 수집 및 `data.json` 갱신
- `scripts/build_schools_index.py` + `.github/workflows/build_schools_index.yml`: 주 1회(일요일 03:00 KST) 전국 학교 인덱스(`schools_index.json`) 자동 갱신

## GitHub Secrets / Cloudflare Worker 환경변수
- `DATA_GO_KR_KEY` (Worker에서는 `API_KEY`): 공공데이터포털(건축HUB, 행안부 법정동코드, 기상특보) 인증키
- `VWORLD_API_KEY` / `VWORLD_DOMAIN`: 브이월드 배경지도(WMTS)·연속지적도(WMS)·주소/좌표 변환 인증키
- `SCHOOLINFO_API_KEY`: 학교알리미 전국 학교 정보 API 인증키
- `CALS_API_KEY`: 건설CALS 도로점용허가 API 인증키 (선택)
- `GDRIVE_FOLDER_ID` / `GDRIVE_SERVICE_ACCOUNT_JSON`: Google Drive PDF 보관용 (선택)
