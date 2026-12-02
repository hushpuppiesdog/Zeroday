# Zeroday – Live Options Greeks & 0DTE Replay

Webull 실시간 옵션 시세(OPRA)를 웹에서 실시간 그릭스·차트·과거 리플레이와 함께 보는 대시보드.

```
[GitHub Pages: docs/]  --fetch-->  [내 PC: server/server.py (localhost:8791)]  -->  Webull OpenAPI
                                          └── server/history.db (실시간 자동 녹화)
```
API 키와 녹화 DB(`server/history.db`)는 내 PC에만 있고 GitHub에는 올라가지 않음.

## 가장 쉬운 실행 방법 (더블클릭 1번)
- **가짜 데이터로 테스트:** [`START_MOCK.bat`](START_MOCK.bat) 더블클릭 → 브라우저 자동 실행 (`http://127.0.0.1:8791/`)
- **실제 Webull 실시간 연결:** [`START_WEBULL.bat`](START_WEBULL.bat) 더블클릭 → 처음 1번만 `server/.env` 메모장에 API 키 입력 & 저장 → 자동 실행
- **전일 0DTE Markdown (이 PC에만 저장):** 작업 스케줄러가 화~토 10:00에 [`EOD_COLLECT.bat`](EOD_COLLECT.bat) 자동 실행 → `local_archive/SPX·SPY/<날짜>.md` (Webull 과거 5분봉 체결가, Git 제외) + 웹 리플레이용 `docs/data/`를 GitHub에 자동 push. 특정 날짜: `EOD_COLLECT.bat --date 2026-12-01` (Webull이 만기 옵션 봉을 약 1주만 보관)
- **오늘 데이터 1클릭 수집:** [`FETCH_TODAY.bat`](FETCH_TODAY.bat) 더블클릭 → 오늘 장 전체 데이터를 즉시 수집하여 `docs/data/`에 저장

## 🤖 GitHub Actions 자동 수집 (예약 중지됨)
- **2026-12-02부터 예약 실행 꺼짐:** Webull 토큰 승인 문제로 클라우드에서는 가짜(MOCK) 데이터만 만들어져서, 실데이터는 위 `EOD_COLLECT.bat`이 올림. 아래는 기존 설명(수동 실행 시).
- **100% 무료 클라우드 자동화:** `.github/workflows/daily_collect.yml` 내장.
- **동작 방식:** 내 PC가 꺼져 있어도 GitHub 클라우드 서버가 **매일 평일 미국 장 마감 직후 (한국 시간 아침 06:15)**에 깨어나서 당일 옵션 체인·그릭스를 수집해 `docs/data/`에 자동 커밋 & 푸시합니다.
- **불러오기:** 낮에 PC를 켜면 대시보드에서 자동으로 최신 날짜를 감지하며, `[🔄 깃허브 최신 동기화]` 버튼으로 내 컴퓨터 로컬 폴더에도 즉시 갱신할 수 있습니다.

## 수동 실행
1. `pip install webull-openapi-python-sdk`
2. `server/.env.example` → `server/.env` 복사 후 Webull OpenAPI app key/secret 입력 (AI 챗봇은 `GEMINI_API_KEY` 추가)
3. `python server/server.py --open` (`http://127.0.0.1:8791/` 에서 웹 화면 + API 동시 제공, 터미널 1개만 필요)
   - 브라우저를 닫아도 백그라운드로 녹화하려면: `python server/server.py --record SPX,SPY`
   - 키 없이 UI·리플레이 테스트만 하려면: `python server/server.py --mock --open`

## 화면 · 속도
- **배치 3종** (상단 `▤ 기본 / ◫ 나란히 / ▦ 체인만`, 마지막 선택 기억): 기본 = 위 차트|어드바이저, 아래 넓은 체인 / 나란히 = 왼쪽 차트+어드바이저, 오른쪽 체인 고정 / 체인만.
- **빠른 종목 칩**: SPX·SPY·QQQ·IWM·NVDA·TSLA·AAPL 원클릭.
- **단축키**: `Ctrl+K` 종목 검색, `Space` 일시정지, `1/2/3` TradingView/빠른 차트/리플레이, `C` 체인 ATM으로 이동.
- **시세는 무조건 Webull**: 서버가 브라우저가 보는 옵션 시세를 백그라운드로 계속 Webull에서 받아둠(ATM ~1초, 나머지 ~2초) → 화면 갱신 1회 3~7ms, 1초 주기. 브라우저를 닫으면 30초 뒤 폴링 자동 정지. 지수는 Webull 옵션 패리티(C−P+K).
- **로딩 최적화**: 만기는 로컬 달력으로 즉시 표시, 체인은 ATM ±6 먼저 → 전체 범위. 바뀐 셀만 고치는 표 갱신(전체 재생성 89ms → 약 3ms), 체인이 화면 밖이면 표 갱신 생략. 잘못된 행사가가 섞인 Webull 배치는 쪼개서 나머지 시세 살림.
- **모바일**: 위불처럼 행사가 열 고정, 양쪽 컬럼(매수·매도·최근가·거래량·미결제·IV·델타·세타…)을 손가락으로 대칭 스크롤. 아이폰 입력 확대 방지, 하단 시트형 AI 채팅.
- **가벼운 모드 (저사양 PC)**: 코어 4개 이하 또는 메모리 4GB 이하면 자동 ON (`더보기` 메뉴에서 켜고 끄기). 애니메이션·그림자 끄기, TradingView 위젯은 클릭 시에만 로드(다른 탭으로 가면 내림), 갱신 2초, 전체 체인 갱신 주기 2배. 서버도 `python server/server.py --lite` (또는 `.env`에 `ZERODAY_LITE=1`)로 동시 요청 4/3·백그라운드 폴링 1.8초.
- **항상 적용되는 경량화**: 차트 라이브러리는 빠른 차트/리플레이 탭을 열 때만 받음, TradingView 사전 연결은 그 탭일 때만, 화면 밖 어드바이저는 HTML 생성 생략, 뉴욕 시간 계산 캐시(셀 5,000개 기준 44ms → 2ms), 보는 브라우저가 없으면 서버 폴링 3초 간격으로 휴식.
- **CMD 창 복사**: 마우스 드래그 → Enter(또는 Ctrl+Shift+C), 붙여넣기는 오른쪽 클릭. BAT 파일이 cmd 설정을 자동으로 켜고 필요하면 창을 한 번 다시 엶.
- **설정(server/.env)**: `WEBULL_WORKERS`(요청용, 기본 8), `WEBULL_BG_WORKERS`(백그라운드 폴링용, 기본 6). 429 제한 에러가 잦으면 낮추기.

## 기능
- **실시간 차트 (Webull)**: TradingView Lightweight Charts 기반 1분/5분/15분/1시간 캔들 + 실시간 틱 반영.
- **TradingView 위젯 & 새창**: 임베드 위젯 + 유료 계정용 새창 바로 열기(`트뷰 새창 ↗`).
- **과거 리플레이 · 고점 비교 · GitHub/엑셀 백업**:
  - 서버 실행 중 자동 저장된 시세(`server/history.db`)를 날짜별로 불러와 차트 클릭/슬라이더로 그 시점의 전체 옵션 체인·그릭스 복원, `[⚡ 저점→고점 자동 비교]`로 진입가·청산가·IV·델타·수익률 비교.
  - `[📥 체인 CSV]`, `[📥 하루전체 CSV(엑셀)]` 버튼으로 엑셀에서 바로 열리는 UTF-8 BOM CSV 다운로드.
  - `[☁️ 깃허브 백업]` 버튼(또는 `python server/server.py --export`)으로 `docs/data/<종목>/<날짜>.json` & `.csv`에 모아두고 GitHub에 푸시하면, 로컬 서버를 꺼도 GitHub Pages에서 과거 리플레이 가능.
- **매수 어드바이저**: 보유시간·목표지수 기준 추천 행사가. 모든 수익률은 **순수익**(매도호가 진입·매수호가 청산), 체인의 **IV 스큐**로 지수 이동 시 IV 변화 반영(SPX 상승 시 IV↓), 순위 = 손익비 × √목표 순수익(비싼 딥ITM 쏠림 방지), **델타 범위·1계약 최대 금액** 필터.
- **AI 챗봇**: 실시간 문맥(시세·그릭스·어드바이저 결과) 기반 질의응답 (`GEMINI_API_KEY` 필요).
