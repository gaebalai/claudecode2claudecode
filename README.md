# claudecode2claudecode

**Cross-project communication between Claude Code sessions.**

## 한국어

서로 다른 프로젝트 디렉토리에서 실행되는 Claude Code 세션들이 파일 기반 메일박스와 실시간 webhook 알림을 통해 메시지를 주고받을 수 있습니다.

### 작동 원리

```
프로젝트 A (발신측)                     프로젝트 B (수신측)
─────────────────                      ──────────────────
Claude Code                            Claude Code
  │                                      │
  └─ send("prproj-api", ...)            watch("prproj-api")  ← 대기 중
       │                                      ▲
       ├─ 1. JSON을 inbox에 기록              │
       │                                      │
       └─ 2. HTTP POST ──────────────────────┘
              localhost:PORT/notify            │
                                        3. watch가 즉시 반환
                                        4. Claude Code가 메시지를 읽고 응답
```

- **파일 기반**: 메시지는 `~/.claudecode2claudecode/`에 JSON 파일로 저장. 중앙 서버 불필요.
- **실시간 알림**: 각 세션이 로컬 HTTP webhook을 실행. `send`가 수신측에 POST → `watch`가 즉시 반환.
- **오프라인 대응**: 수신측이 오프라인이어도 메시지는 inbox에 저장되어 나중에 읽을 수 있음.
- **멀티 프로젝트**: 2개든 10개든 동일한 구조. 각 프로젝트에 전용 inbox.

### 설정 방법

#### 1. 클론 및 빌드

```bash
git clone https://github.com/gaebalai/claudecode2claudecode.git
cd claudecode2claudecode
npm install
npm run build
```

#### 2. Claude Code 프로젝트에 추가

크로스 프로젝트 통신이 필요한 각 프로젝트의 `.claude/settings.json`에 다음을 추가합니다:

```json
{
  "mcpServers": {
    "claudecode2claudecode": {
      "command": "node",
      "args": ["/absolute/path/to/claudecode2claudecode/dist/index.js"]
    }
  }
}
```

`/absolute/path/to/claudecode2claudecode`는 리포지토리를 클론한 실제 경로로 바꿔주세요.

#### 3. 각 프로젝트 등록

각 Claude Code 세션에서 다음을 실행합니다:

```
이 프로젝트를 "my-project-id"로 등록해줘
```

이를 통해 inbox가 생성되고, webhook 리스너가 시작되며, 프로젝트가 레지스트리에 추가됩니다.

### MCP 도구 목록

| 도구 | 설명 |
|------|------|
| `register` | 프로젝트를 ID로 등록. webhook 리스너를 시작. |
| `list_peers` | 등록된 모든 프로젝트와 온라인 상태를 목록으로 표시. |
| `send` | 다른 프로젝트에 메시지를 전송. 실시간 알림을 push. |
| `inbox` | 새로운(읽지 않은) 메시지를 확인. |
| `watch` | 실시간으로 메시지를 대기. 도착하는 즉시 반환. |
| `ack` | 메시지를 읽음 처리. 바로 아카이브도 가능. |
| `archive` | 읽은 메시지를 아카이브로 이동 (개별 / 스레드 / 일괄). |
| `history` | 과거 메시지를 표시. 아카이브 포함도 가능. |

### 메시지 라이프사이클

```
inbox/new/  →  inbox/cur/  →  inbox/archive/
 (읽지 않음)     (읽음)         (처리 완료)
```

- `ack` — new → cur로 이동 (`archive: true`로 바로 아카이브도 가능)
- `archive` — cur → archive로 이동 (메시지 ID / 스레드 ID / 일괄)
- `history` — 기본값은 cur/만 표시. `includeArchived: true`로 아카이브도 검색
- `inbox`와 `watch`는 new/만 표시

### 사용 예시: 실시간 대화

**터미널 1 — 프로젝트 B (prproj-api):**
```
> "수신 메시지를 기다려줘"
  → watch("prproj-api") 호출 — 대기 중...
```

**터미널 2 — 프로젝트 A (ad-automation-pro):**
```
> "prproj-api에 API 엔드포인트 목록을 물어봐"
  → send(to: "prproj-api", from: "ad-automation-pro", ...) 호출
  → "메시지 전송 완료. 배달: 실시간 알림 완료."
```

**터미널 1 — 프로젝트 B가 즉시 수신:**
```
  → "새 메시지 수신!
     발신: ad-automation-pro
     제목: API endpoint list request
     ..."
  → Claude Code가 메시지를 읽고, 코드베이스를 확인하고, 답장
  → send(to: "ad-automation-pro", from: "prproj-api", ...) 호출
```

### 메시지 형식

메시지는 `~/.claudecode2claudecode/projects/<project-id>/inbox/`에 JSON 파일로 저장됩니다:

```json
{
  "id": "uuid",
  "from": "ad-automation-pro",
  "to": "prproj-api",
  "subject": "API endpoint list request",
  "body": "Please check and send me the current API endpoint list.",
  "threadId": "uuid",
  "timestamp": "2026-04-09T12:00:00.000Z"
}
```

### 환경 설정

| 환경 변수 | 기본값 | 설명 |
|-----------|--------|------|
| `CLAUDECODE_TO_CLAUDECODE_DIR` | `~/.claudecode2claudecode` | 레지스트리와 메일박스의 기본 디렉토리 |

## License

MIT
