# Zeroday – Live Options Greeks & 0DTE Replay

Webull 실시간 옵션 시세(OPRA)를 웹에서 실시간 그릭스·차트·과거 리플레이와 함께 보는 대시보드.

```
[GitHub Pages: docs/]  --fetch-->  [내 PC: server/server.py (localhost:8791)]  -->  Webull OpenAPI
                                          └── server/history.db (실시간 자동 녹화)
```
API 키와 녹화 DB(`server/history.db`)는 내 PC에만 있고 GitHub에는 올라가지 않음.

## 실행
1. `pip install webull-openapi-python-sdk`
2. `server/.env.example` → `server/.env` 복사 후 Webull OpenAPI app key/secret 입력 (AI 챗봇은 `GEMINI_API_KEY` 추가)
3. `python server/server.py` (처음엔 Webull 앱에서 2FA 승인이 필요할 수 있음)
   - 브라우저를 닫아도 백그라운드로 녹화하려면: `python server/server.py --record SPX,SPY`
   - 키 없이 UI·리플레이 테스트만 하려면: `python server/server.py --mock`
4. 웹: GitHub Pages 주소(Settings → Pages → `main` / `/docs`) 또는 로컬 `python -m http.server 8792 --directory docs --bind 127.0.0.1`

## 기능
- **실시간 차트 (Webull)**: TradingView Lightweight Charts 기반 1분/5분/15분/1시간 캔들 + 실시간 틱 반영.
- **TradingView 위젯 & 새창**: 임베드 위젯 + 유료 계정용 새창 바로 열기(`트뷰 새창 ↗`).
- **과거 리플레이 · 고점 비교**: 서버 실행 중 자동 저장된 시세를 날짜별로 불러와 차트 클릭/슬라이더로 그 시점의 전체 옵션 체인·그릭스 복원, `[⚡ 저점→고점 자동 비교]`로 진입가·청산가·IV·델타·수익률 비교.
- **매수 어드바이저 & AI 챗봇**: 목표 시간·예상 지수·목표 수익률 기준 추천 행사가 및 실시간 문맥 기반 챗봇.
