# 학교앞공사알리미 (무서버 교육시설 안전성평가 자동화 사이트)

## 시작하기 (Windows 기준)
1. 이 압축 파일을 **`C:\학교앞공사알리미`** 폴더에 풉니다. (Google Drive 동기화 폴더 `G:`가 아닌 `C:` 드라이브 권장)
2. **안티그래비티(Antigravity)**에서 `C:\학교앞공사알리미` 폴더를 엽니다.
3. `docs/학교앞 공사 알리미.pdf`와 `scripts/sync_data.py`를 바탕으로 공공데이터 API 키 연동과 GitHub Pages 배포를 진행합니다.

## GitHub Secrets 등록 항목 (무료 자동 가동용)
- `DATA_GO_KR_KEY`: 공공데이터포털(건축HUB, 도로점용, 기상청 특보) 인증키
- `VWORLD_API_KEY`: 브이월드(연속지적도 WFS, 배경지도) 인증키
- `SMTP_USER` / `SMTP_PASS` / `ALERT_TO_EMAIL`: 이메일 알림 발송용 Gmail 앱 비밀번호 및 수신 주소
- `GDRIVE_FOLDER_ID` / `GDRIVE_SERVICE_ACCOUNT_JSON`: Google Drive PDF 자동 보관용 (선택)
