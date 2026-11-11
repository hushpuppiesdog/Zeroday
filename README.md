# Zeroday – 0DTE Live Greeks

Webull 실시간 옵션 시세(OPRA)를 웹에서 실시간 그릭스와 함께 보는 대시보드. 상단 검색창에 종목(TSLA, NVDA, SPX …)을 입력해 추가/삭제.

```
[GitHub Pages: docs/]  --fetch-->  [내 PC: server/server.py (localhost:8791)]  -->  Webull OpenAPI
```
API 키는 내 PC의 `server/.env`에만 있고 GitHub에는 올라가지 않음.

## 실행
1. `pip install webull-openapi-python-sdk`
2. `server/.env.example` → `server/.env` 복사 후 Webull OpenAPI app key/secret 입력
3. `python server/server.py`  (처음엔 Webull 앱에서 2FA 승인이 필요할 수 있음)
   - 키 없이 UI만 보려면 `python server/server.py --mock`
4. 웹: GitHub Pages 주소(Settings → Pages → `main` / `/docs`) 또는 로컬 `docs/index.html`

## 참고
- 0DTE 심볼은 오늘(뉴욕 기준) 만기 OCC 심볼을 ATM ±N 행사가로 생성 (SPX→`SPXW`, NDX→`NDXP`, RUT→`RUTW`). 0DTE가 없는 종목은 "데이터 없음"으로 표시.
- Webull 응답에 그릭스가 있으면 그것을 사용, 없으면 mid 가격에서 IV를 역산해 Black-Scholes로 계산(노란색 표시).
- 응답 필드가 다르면 `http://127.0.0.1:8791/api/raw?symbols=<OCC심볼>` 로 원본 확인.
