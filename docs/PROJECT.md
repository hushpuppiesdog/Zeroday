# 프로젝트 명세 — Zeroday

> 잘 바뀌지 않는 기준만 적는다. 진행 상황은 `DEV_LOG.md`에 쓴다. `[작성 필요]`는 실제 프로젝트를 분석하고 승인받은 뒤 채우며, 예시를 사실처럼 채우지 않는다.

## 1. 개요

- 이름 / 목적 / 핵심 사용자: Zeroday – Live Options Greeks & 0DTE Replay / Webull 실시간 옵션 시세(OPRA) 그릭스·차트·과거 리플레이 대시보드
- 플랫폼 / 언어 / 프레임워크: Python (`server/server.py`, `collector.py`, SQLite `history.db`) + GitHub Pages 정적 웹(`docs/`) + GitHub Actions(`.github/workflows/daily_collect.yml`)
- 실행·테스트 방법: `START_MOCK.bat` (Mock), `START_WEBULL.bat` (실시간 `http://127.0.0.1:8791/`), `FETCH_TODAY.bat` (당일 수집)

## 2. 기능 보존 목록

| ID | 기능 | 관련 코드·이벤트 | 기대 동작 | 검사 결과 |
| --- | --- | --- | --- | --- |
| F-001 | Webull 실시간 옵션 체인·그릭스 서버 및 자동 녹화 | `server/server.py`, `server/collector.py` | OPRA 시세 폴링·핫캐시·로컬 SQLite(`server/history.db`) 녹화 | 미검증 |
| F-002 | GitHub Pages 대시보드·리플레이·MD 내보내기 | `docs/index.html`, `docs/app.js`, `docs/style.css` | 차트·어드바이저·그릭스 체인·과거 리플레이·전일 그릭스 Markdown 내보내기 | 미검증 |
| F-003 | GitHub Actions 일일 자동 수집 | `.github/workflows/daily_collect.yml` | 예약 실행 중지(수동 실행만), 실데이터 업로드는 F-004가 대체 | 중지 (DEV_LOG ERR-001·DEC-002) |
| F-004 | 전일 0DTE Markdown 로컬 수집 (매일 10:00) | `server/eod_collect.py`, `EOD_COLLECT.bat`, 작업 스케줄러 `Zeroday EOD Markdown` | Webull 과거 5분봉 → `local_archive/<종목>/<날짜>.md` (Git 제외) + `docs/data/` 웹 리플레이 데이터 GitHub push | 통과 (2026-12-02) |

## 3. 디자인

- 트레이딩 대시보드 UI (`docs/style.css`, 모바일 Webull 스타일 체인 및 라이트 모드 포함)

## 4. 성능

- 핫캐시 폴링, 멀티스레드 서버, Webull 옵션 배치 크기 제한(20건) 유지

## 5. 폴더 구조

- `server/`: 로컬 백엔드 서버·수집기 (`server/.env`, `server/history.db`는 Git 제외)
- `docs/`: GitHub Pages 대시보드(`index.html`, `app.js`, `style.css`, `data/`) + `PROJECT.md`, `DEV_LOG.md`
- `.github/workflows/`: 일일 자동 수집 워크플로
- `Basic/`: 기존 개발원칙·대화내역·트러블슈터(보존)
- `conf/`: 설정 파일
- `local_archive/`: 전일 0DTE Markdown·원본 봉·수집 로그 (Git 제외, 이 PC 전용)
- 루트: `README.md`, `CONVERSATION_HISTORY.md`(보존), `*.bat`, `AGENTS.md`, `CLAUDE.md`
- 기존 참고·이력 문서(보존): `Basic/개발원칙.md`, `Basic/대화내역.md`, `Basic/주요 오류 및 TroubleShooter.md`, `CONVERSATION_HISTORY.md`
- 이동·삭제 금지 대상: `server/`, `docs/index.html`, `docs/app.js`, `docs/style.css`, `docs/data/`, `.github/`, `Basic/`, `CONVERSATION_HISTORY.md`
- AI 탐색 제외 대상: `node_modules/`, `.git/`, 빌드·캐시 산출물, 락파일, `docs/archive/`

## 6. 데이터·보안

- `server/.env`(Webull API 키)와 `server/history.db`는 절대 Git에 커밋하지 않는다. 문서·로그에는 개인 경로·식별자를 익명화한다.
