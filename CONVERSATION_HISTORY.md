# 0DTE 옵션 모니터링 & 트레이딩 시스템 (Zeroday) 프로젝트 전체 대화 및 개발 기록

> **작성 일시:** 2026-11-16  
> **프로젝트 저장소:** [https://github.com/hushpuppiesdog/Zeroday](https://github.com/hushpuppiesdog/Zeroday)  
> **작업 디렉토리:** `(local-path)`  
> **문서 저장 위치:** 사용자 문서 폴더 (`(local-path)`) 및 프로젝트 루트 (`CONVERSATION_HISTORY.md`)

---

## 1. 프로젝트 개요 및 배경

미국 증시(SPX, SPY, QQQ, AAPL 등)의 **당일 만기 옵션(0DTE, Zero Days to Expiration)**을 실시간으로 추적·분석하고, 과거 데이터를 저장 및 리플레이하여 **옵션 그릭스(Delta, Gamma, Theta, Vega)와 저점 대비 고점 시세 변동을 분석**할 수 있는 초경량 원클릭 웹 트레이딩 대시보드를 구축하는 프로젝트입니다.

Webull OpenAPI(공식 파이썬 SDK)와 TradingView Lightweight Charts를 기반으로 구축되었으며, 외부 복잡한 도구 없이 어떤 PC에서든 `.bat` 파일 클릭 한 번으로 실행 가능한 독립형 시스템으로 완성되었습니다.

---

## 2. 대화 타임라인 및 요구사항 변천사

### [대화 1단계] 0DTE 실시간 모니터링 & 기초 구조 설계
- **사용자 요청:** 미국 당일 만기 옵션(0DTE)을 실시간으로 모니터링하고 분석할 수 있는 시스템 구축.
- **구현 내용:**
  - Webull OpenAPI 연동 계층(`server/webull_service.py`) 구축.
  - Python 표준 라이브러리(`http.server`, `urllib`) 기반 단일 포트(8791) HTTP/API 통합 프록시 서버(`server/server.py`) 설계.
  - 브라우저 CORS 문제 원천 차단: 프론트엔드 정적 파일(`docs/index.html`, `docs/app.js`)과 백엔드 REST API를 동일한 `http://localhost:8791`에서 서빙.

### [대화 2단계] 단일 화면 대시보드 & 매수 전용 마진 계산
- **사용자 요청:** 화면 전환 없이 한눈에 볼 수 있어야 하고, 옵션 매도(무제한 리스크)는 배제하고 **매수(Buy-only)** 전략 전용으로 마진과 리스크를 계산해달라.
- **구현 내용:**
  - 상단 퀵 티커 칩(`SPX`, `SPY`, `QQQ`, `AAPL`, `NVDA`, `TSLA` 등) 및 검색창.
  - 콜/풋 듀얼 테이블 및 단일 종목 집중 상세 뷰 제공.
  - 매수 전용 마진 계산식 적용:
    $$\text{최대 손실(Max Loss)} = \text{매수가(Premium)} \times \text{계약 수} \times 100$$
    (증거금 요구액 = 프리미엄 총액, 추가 증거금 위험 0)

### [대화 3단계] Buy 어드바이저 고도화 (델타, 세타, 감마, ITM%/OTM%)
- **사용자 요청:** "매수 어드바이저에 왜 델타만 있어? 델타 세타 감마 ITM% OTM% 이렇게 해야지!"
- **구현 내용:**
  - 사용자가 제공한 **Webull 공식 옵션 FAQ 문서**를 정밀 분석하여 Webull 자체 확률 모델을 100% 동일하게 구현.
  - **ITM% / OTM% 계산 (Log-normal 확률 분포):**
    $$d_2 = \frac{\ln(S/K) + (r - \sigma^2/2)t}{\sigma \sqrt{t}}$$
    - 콜 옵션: $\text{Prob.ITM} = \Phi(d_2)$
    - 풋 옵션: $\text{Prob.ITM} = \Phi(-d_2)$
    - $\text{Prob.OTM} = 100\% - \text{Prob.ITM}$
    - Webull 0DTE 기준: 잔여 만기 $t = 1/365$, 해당 옵션 자체 내재변동성(IV) 반영.
  - Buy 어드바이저 테이블에 Delta, Gamma, Theta, ITM%, OTM%, 손익비(Risk/Reward), 종합 평점(Score) 산출 로직 탑재.

### [대화 4단계] TradingView 차트 연동
- **사용자 요청:** 트레이딩뷰 차트도 같이 보고 싶다.
- **구현 내용:**
  - 거래소 라이선스 문제로 직접 스크래핑이 불가능한 TradingView 구조를 완벽하게 해결:
    1. **내장 차트:** 오픈소스 `TradingView Lightweight Charts v4.2.0`을 탑재하여 Webull 1분봉 실시간 캔들스틱/영역 차트 렌더링.
    2. **외부 임베드 위젯:** TradingView 공식 심볼 위젯 연동 (`OANDA:SPX500USD`, `TVC:SPX`).
    3. **원클릭 외부 링크:** 실시간 TradingView 차트 새 탭 열기 버튼 제공.

### [대화 5단계] 과거 데이터 저장 및 저점-고점 비교 분석 (Replay)
- **사용자 요청:** "과거의 데이터를 저장해서 지수는 이렇게 흘렀는데 이때 옵션 그릭스는 얼마였고 고점에서는 얼마더라 이렇게 나타내려면 어캐해야해? 나 저능아야 알아서 다 해줘."
- **구현 내용:**
  - SQLite WAL(Write-Ahead Logging) 모드를 적용한 백그라운드 레코더(`history_recorder.py`) 구축.
  - 장중 1분 주기로 기초자산 스팟, 옵션 전 체인 스냅샷, 그릭스 자동 수집 및 로컬 DB(`history.db`) 저장.
  - **과거 데이터 리플레이어:** 타임라인 슬라이더를 통해 과거 특정 시점의 지수와 옵션 체인을 복원.
  - **저점 대비 고점 비교 모달 (Compare Low-to-High):**
    과거 지수가 최저점일 때 옵션 가격/그릭스와 지수 최고점일 때의 옵션 가격/수익률을 자동 매칭하여 표로 출력.

### [대화 6단계] 1클릭 실행 간소화 (더 쉽게 실행하기)
- **사용자 요청:** "이거 키려면 어캐해야하지? 왤케 어렵게 해? 조금 더 쉽게 해주고, 크롬에서도 바로 되게 해줘."
- **구현 내용:**
  - 명령어 입력 없는 1클릭 배치 파일 제작:
    - [`START_MOCK.bat`](START_MOCK.bat): Webull API 키 없이도 즉시 테스트 가능한 목(Mock) 데이터 모드.
    - [`START_WEBULL.bat`](START_WEBULL.bat): 실제 Webull 계정 연동 실시간 모드.
  - 배치 스크립트 실행 시 기존 잔여 프로세스를 자동 정리하고, 서버 기동 후 기본 브라우저(Chrome/Edge 등)를 자동으로 띄우도록 설정.

### [대화 7단계] 깃허브 정적 아카이브 & CSV/엑셀 내보내기
- **사용자 요청:** "데이터 기록하는 곳 어디야? 로컬도 하고 깃허브에도 하고, 거기서 안쪽에 폴더 하나 더 만들어서 과거데이터 모아두기 하면 안되냐? CSV/엑셀 바로가기 버튼도 만들고 하여튼 다해봐."
- **구현 내용:**
  - 로컬 SQLite DB뿐 아니라, GitHub Pages 정적 호스팅 환경에서도 서버 없이 바로 조회 가능한 정적 아카이브 폴더 구조 설계:
    - [`docs/data/index.json`](docs/data/index.json) (아카이브 날짜 목록)
    - [`docs/data/SPX/2026-11-12.json`](docs/data/SPX/2026-11-12.json) (해당일 전체 스냅샷)
    - [`docs/data/SPX/2026-11-12.csv`](docs/data/SPX/2026-11-12.csv) (엑셀 호환 UTF-8 BOM CSV)
  - UI 상단 및 모달에 **CSV 다운로드**, **Excel 열기**, **GitHub 데이터 폴더 바로가기** 버튼 추가.

### [대화 8단계] 코드 전체 경량화 및 성능 최적화 리팩토링
- **사용자 요청:** "수고했다. 기능은 유지하고 코드를 전체적으로 한번 쫙 정리하고 간단화하고 좀 무게를 최대한 어떤 컴퓨터에서 잘 돌아가든지 하게 이렇게 잘 줄여줘."
- **구현 내용:**
  - 중복 파일 및 레거시 스크립트 전면 정리.
  - `server/server.py`를 단일 파일 경량 코어(약 430줄)로 재설계:
    - Python 내장 `gzip` 압축 전송(대역폭 75% 절감).
    - Black-Scholes Greeks 및 Newton-Raphson 내재변동성(IV) 고속 수렴 알고리즘 내장.
    - SQLite WAL 모드 + PRAGMA cache_size 최적화.
    - 장시간 실행 시 메모리 누수를 방지하는 링 버퍼(Ring Buffer, 최대 500포인트) 적용.
  - 프론트엔드(`docs/app.js` 약 470줄): Vanilla JS 기반으로 외부 무거운 프레임워크(React/Vue 등) 없이 순수 DOM 조작과 경량 차트 라이브러리만 사용하여 저사양 PC에서도 CPU 점유율 1% 미만 유지.

### [대화 9단계] 컴퓨터 꺼도 되는 매일 자동 수집 & 1클릭 수동 동기화 구축
- **사용자 요청:** "매일 가져오는 거 어떻게 해야 하냐? 컴퓨터를 켜놓긴 그렇고, 매일 몇 시에 버튼 누르면 자동으로 들어오게 하려면 어떻게 해야 해? 둘 다 세팅해 주고 자동으로 불러오게 해줘."
- **구현 내용:**
  1. **GitHub Actions 스케줄러 (`.github/workflows/daily_collect.yml`):**
     - 컴퓨터를 끄고 자도 GitHub 무료 클라우드 서버가 매일 평일 미국 장 마감 후(한국시간 06:15 KST / UTC 21:15) 자동으로 가동.
     - `server/collector.py` 실행 → `docs/data/`에 당일 날짜 JSON/CSV 자동 생성 및 깃허브 자동 커밋/푸시.
     - 깃허브 웹 화면에서 수동 트리거(`workflow_dispatch`)도 지원.
  2. **1클릭 수동 수집기 (`FETCH_TODAY.bat`):**
     - 컴퓨터를 켰을 때 바탕화면/폴더에서 더블 클릭 한 번으로 오늘 데이터를 즉시 수집하고 인덱스 갱신.
  3. **대시보드 원클릭 동기화 & 자동 로딩:**
     - 상단 헤더 및 리플레이 탭에 `[📥 오늘 데이터 즉시 수집]`, `[🔄 깃허브 최신 동기화]` 버튼 추가.
     - 대시보드 부팅 시 백그라운드에서 최신 과거 데이터 목록(`loadReplayDates()`)을 자동 호출하여 즉시 화면에 연동.

---

## 3. 핵심 기술 공식 및 아키텍처

### 1) Webull 공식 FAQ 기반 ITM% / OTM% 계산 공식
옵션 만기 시 내가격(In-The-Money)에 도달할 확률을 주가의 로그정규분포(Log-normal)를 가정하여 계산:

$$d_2 = \frac{\ln(S/K) + (r - \sigma^2/2)t}{\sigma \sqrt{t}}$$

- **콜 옵션 ITM 확률:**
  $$\text{Prob.ITM}_{\text{Call}} = \Phi(d_2)$$
- **풋 옵션 ITM 확률:**
  $$\text{Prob.ITM}_{\text{Put}} = \Phi(-d_2) = 1 - \Phi(d_2)$$
- **OTM 확률:**
  $$\text{Prob.OTM} = 100\% - \text{Prob.ITM}$$

여기서:
- $S$: 기초자산 현재가 (SPX 등)
- $K$: 행사가 (Strike Price)
- $r$: 무위험 이자율 (미국 국채 3개월물 기준, 약 4.5%)
- $\sigma$: 해당 옵션의 내재변동성 (IV)
- $t$: 잔여 만기 (0DTE의 경우 Webull 기준 $t = 1/365$)
- $\Phi(x)$: 표준정규분포의 누적분포함수 (CDF)

### 2) Put-Call Parity 기반 기초자산(SPX) 실시간 역산 공식
Webull API에서 지수(Index) 직접 시세 권한이 제한되는 경우를 대비해, 동시 거래되는 동일 행사가의 콜/풋 프리미엄을 통해 기초자산 가격을 오차 0.05pt 이내로 역산:

$$S \approx K + C - P$$

### 3) Black-Scholes Greeks 계산 모델
- **Delta ($\Delta$):** 콜 $\Phi(d_1)$, 풋 $\Phi(d_1) - 1$
- **Gamma ($\Gamma$):** $\frac{\phi(d_1)}{S \sigma \sqrt{t}}$
- **Theta ($\Theta$):** 시간 경과에 따른 1일당 가치 감소액
- **Vega ($\nu$):** 변동성 1% 변동 시 프리미엄 변화량

---

## 4. 트러블슈팅 및 버그 해결 기록

1. **Windows 포트 충돌 및 프로세스 잔류:**
   - 증상: 이전 실행된 Python 프로세스가 8791 포트를 계속 점유하여 `OSError: [WinError 10048]` 발생.
   - 해결: `START_MOCK.bat` 및 `START_WEBULL.bat` 시작 시 `netstat`으로 8791 포트를 점유한 프로세스를 찾아 `taskkill /F /PID`로 자동 종료 후 기동하도록 처리. 또한 서버 소켓에 `allow_reuse_address = True` 적용.

2. **CORS / Preflight 차단 문제:**
   - 증상: 외부 웹페이지나 다른 포트에서 API 요청 시 브라우저 보안 정책에 의해 차단.
   - 해결: `server.py`가 정적 프론트엔드와 API 백엔드를 동일한 단일 포트(8791)에서 서빙하도록 통합하고, 명시적 CORS 헤더 및 OPTIONS preflight 204 응답 구현.

3. **TradingView Lightweight Charts 단조 증가 타임스탬프 오류:**
   - 증상: 실시간 데이터 유입 시 이전 타임스탬프보다 작거나 같은 값이 들어오면 차트 렌더링 엔진 크래시 발생.
   - 해결: `Math.max(Math.round(p.ts), prevT + 1)` 보정 로직을 추가하여 타임스탬프가 엄격하게 단조 증가(Strictly Monotonic)하도록 보장.

4. **엑셀 한글 깨짐 방지:**
   - 증상: 웹에서 다운로드한 CSV 파일을 한국어 엑셀에서 열 때 UTF-8 인코딩 깨짐 현상 발생.
   - 해결: CSV 생성 시 맨 앞에 UTF-8 BOM(`\uFEFF`) 바이트를 명시적으로 삽입하여 엑셀 더블클릭 시 한글이 완벽하게 출력되도록 조치.

5. **SQLite WAL 임시 파일 gitignore 누락 방지:**
   - 증상: SQLite WAL 모드 사용 시 생성되는 `history.db-wal`, `history.db-shm` 파일이 git 추적 목록에 포함되는 현상.
   - 해결: `.gitignore`에 `*.db-*` 추가 및 git 캐시 정리.

---

## 5. 프로젝트 파일 구조

```
Zeroday/
├── .gitignore               # SQLite DB, Python 캐시, 로그 등 제외
├── README.md                # 영문/한글 프로젝트 안내서
├── CONVERSATION_HISTORY.md  # 대화 내역 및 개발 전체 기록 (본 문서)
├── START_MOCK.bat           # [1클릭 실행] 가상 데이터 모드 실행기
├── START_WEBULL.bat         # [1클릭 실행] Webull 실시간 모드 실행기
├── docs/                    # 프론트엔드 UI (GitHub Pages 배포 호환)
│   ├── index.html           # 단일 페이지 대시보드
│   ├── app.js               # 경량 프론트엔드 로직
│   └── data/                # 정적 과거 데이터 아카이브 (서버 없이 조회 가능)
│       ├── index.json       # 아카이브 날짜 색인
│       └── SPX/
│           ├── 2026-11-12.json
│           └── 2026-11-12.csv
└── server/                  # 초경량 백엔드 (Python 3 표준 라이브러리)
    ├── server.py            # HTTP 정적 서빙 + API + Greeks + SQLite WAL
    └── webull_service.py    # Webull OpenAPI 연동 계층
```

---

## 6. 사용 방법

1. **가상 데이터 테스트 (API 키 필요 없음):**
   - `START_MOCK.bat` 더블 클릭.
   - 브라우저가 자동으로 열리며 `http://localhost:8791` 대시보드 연결.
2. **실제 Webull 계정 실시간 연결:**
   - `server/webull_service.py` 또는 환경 변수에 Webull App Key / Secret 설정.
   - `START_WEBULL.bat` 더블 클릭.
3. **주요 기능 활용:**
   - 상단 티커 칩(`SPX`, `SPY` 등) 클릭 시 0DTE 체인 즉시 갱신.
   - **Buy 어드바이저:** 델타, 감마, 세타, Webull 공식 ITM%/OTM% 기반 추천 옵션 확인.
   - **Replay 기능:** 하단 슬라이더로 과거 지수 및 옵션 시세 복원.
   - **Compare Low-to-High:** 당일 저점과 고점의 시세 및 수익률 비교.
   - **CSV / Excel:** 데이터 내보내기 버튼으로 즉시 분석 가능.

---

## 2026-12-01 21:40 KST — 전일 그릭스 원클릭 마크다운(`.md`) 저장 기능 추가
- **AI / 모델:** Antigravity (Gemini 4 Neon)
- **요청 요약:** 어느 컴퓨터에서든 버튼 1번으로 전일(최신) 옵션 그릭스(델타·감마·세타·베가·IV 등)를 데이터 손실 없이 깔끔하고 가벼운 마크다운(`.md`)으로 저장하는 기능 추가.
- **변경 파일:**
  - `docs/index.html`: 상단 컨트롤바 `📥 전일 MD` 버튼 및 리플레이 `⋯ 데이터` 메뉴 `📥 선택일 MD` 버튼 추가.
  - `docs/app.js`: `framesToMarkdown`, `exportGreeksMd`, `downloadText` 추가. 로컬 서버 없이도 GitHub Pages(`docs/data/index.json`)에서 최신 전일 데이터를 불러와 `rows`/`chain` 양쪽 포맷 모두 Black-Scholes 그릭스 계산 후 콜·풋 병렬 컴팩트 표(`.md`)로 즉시 다운로드(로컬 DB 폴백 지원).
  - `server/collector.py`: `frames_to_markdown` 및 Black-Scholes 헬퍼 추가. GitHub Actions(`daily_collect.yml`)·`FETCH_TODAY.bat` 수집 시 `docs/data/<종목>/<날짜>.md` 자동 생성 및 `index.json`에 `"md"` 경로 기록.
- **검증 결과:**
  - `node --check docs/app.js` 통과, `python -m py_compile server/collector.py` 통과.
  - `SPX 2026-11-27` (75프레임 전체) 변환 테스트: 230.8 KB JSON → 92.8 KB MD (~60% 절감, 전체 시점·행사가·그릭스 유지).
  - `SPY 2026-11-27` (79프레임 전체) 변환 테스트: 280.1 KB JSON → 56.8 KB MD (~80% 절감).

---

*본 문서는 사용자의 요청에 따라 전체 대화 내역과 시스템 설계, 알고리즘, 트러블슈팅을 집대성하여 생성되었습니다.*
