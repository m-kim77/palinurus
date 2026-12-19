# 데이터 모델 (ERD)

Palinurus가 저장하는 모든 데이터의 엔티티와 관계를 정리한 문서입니다. 그림은 Mermaid `erDiagram`으로 그렸습니다. GitHub와 VS Code(Mermaid 미리보기)에서 그림으로 보이고, 고칠 때는 코드 블록의 텍스트만 바꾸면 됩니다.

기준: `0.1.3-impl` 브랜치, 2026-12-18. 코드가 바뀌면 이 문서도 함께 고칩니다.

## 0. 저장소 한눈에 보기

| 저장소 | 성격 | 지속성 | 무엇이 있나 |
|---|---|---|---|
| **SQLite `history.db`** (Go helper) | 관계형, 외래키 ON | 디스크, 작업 공간마다 1개 | 작업(tasks), 기억(memory_entries) |
| **helper 파일** | JSON / JSONL | 디스크 | 작업 공간 목록, 기기 ID, 감사 로그 |
| **`chrome.storage.local`** | 키-값 | 디스크, 브라우저 재시작 후에도 남음 | 설정, 프로젝트, 저장된 채팅, 자동화, 금고 암호문 |
| **`chrome.storage.session`** | 키-값 | 메모리, 브라우저를 닫으면 사라짐 | 진행 중인 채팅, 세션 권한, 금고 해제 키 |
| **IndexedDB** | 키-값 | 디스크 | 폴더 핸들, 번역 캐시 |

관계형 DB가 지켜 주는 외래키는 SQLite의 `memory_entries.task_id` 하나뿐입니다. 나머지 관계는 모두 **id 문자열이나 키 이름 규칙**으로만 이어져 있어서, 지울 때 연결된 데이터를 함께 정리하는 일은 코드가 직접 해야 합니다. 그래서 아래 그림의 관계선은 "DB가 보장하는 관계"가 아니라 "코드가 지켜야 하는 관계"로 읽어야 합니다.

`mcp-bridge/`(Node)는 디스크에 아무것도 쓰지 않습니다. 환경 변수 `PALINURUS_PORT`, `PALINURUS_TOKEN`만 읽습니다.

## 1. 전체 개요

도메인 사이의 큰 관계만 그렸습니다. 세부 필드는 2장부터 나옵니다.

```mermaid
erDiagram
    SETTINGS ||--o{ PROVIDER : "providers[]"
    SETTINGS ||--o{ ACCOUNT : "accounts[]"
    PROJECT ||--o{ PROJECT_FOLDER : "folders[]"
    PROJECT_FOLDER |o--o| FOLDER_HANDLE : "handleId (IndexedDB)"
    PROJECT ||--o{ SESSION_RIGHTS : "projectId"
    PANEL_SURFACE ||--o{ CHAT_VIEW : "chatviews:"
    CHAT_VIEW }o--o| SAVED_CHAT : "sessionId"
    CHAT_VIEW ||--o| SESSION_RIGHTS : "rights:chat:"
    CLI_SESSION ||--o| SESSION_RIGHTS : "cli-rights:"
    CLI_SESSION }o--|| WORKSPACE : "workspace_id"
    CLI_SESSION }o--o| ACCOUNT : "account_id"
    WORKSPACE ||--|| HISTORY_DB : "1 file"
    HISTORY_DB ||--o{ TASK : "tasks"
    TASK ||--o{ MEMORY_ENTRY : "task_id FK"
    AUTOPILOT_RUN ||--o{ AUTOPILOT_ITEM : "items[]"
    AUTOPILOT_ITEM |o--o| NET_RUN : "requestsId"
    SUITE ||--o{ CASE_RESULT : "results[]"
    CASE_RESULT |o--o| NET_RUN : "requestsId"
    VAULT ||--o{ VAULT_ENTRY : "entries[]"
    VAULT ||--o{ IDENTITY_PROFILE : "profiles[]"
    VAULT ||--o{ PERSONAL_FIELD : "personal[]"
```

**프로젝트와 helper 작업 공간은 서로 연결되어 있지 않습니다.** 둘 사이에 저장된 id가 없습니다. 프로젝트 폴더의 경로는 세션을 시작할 때마다 `FolderRight{path, access}`로 helper에 전달됩니다.

## 2. helper SQLite (`history.db`)

유일한 관계형 DB입니다. 스키마는 [schema.sql](../../helper/memory/schema.sql)에 있고, 연결할 때 `foreign_keys(ON)`을 켭니다([store.go](../../helper/memory/store.go)).

- 위치
  - assistant 모드: `<작업 공간 폴더>/memory/history.db`
  - developer 모드: `~/Library/Application Support/Palinurus/workspaces/<id>/history.db`
- 삭제는 모두 소프트 삭제(`deleted_at`)이고, 모든 조회가 `deleted_at IS NULL`로 거릅니다.

```mermaid
erDiagram
    WORKSPACE ||--|| HISTORY_DB : "workspace_id"
    TASK ||--o{ MEMORY_ENTRY : "task_id"
    WORKSPACE {
        string workspace_id PK
        string mode "assistant | developer"
        string name
        string last_used
        string path
    }
    TASK {
        text id PK "UUIDv7"
        text created_at
        text updated_at
        text deleted_at "soft delete"
        text device_id "device.id"
        text workspace_id "logical link to workspaces.json"
        text workspace_mode
        text title
        text user_request
        text status "9 values"
        text current_agent
        text agent_sessions "JSON agent to session id"
        text completed_steps "JSON Step[]"
        text next_step
        text related_tabs "JSON url, title"
        text pending_request_id
        text artifacts "JSON"
    }
    MEMORY_ENTRY {
        text id PK
        text created_at
        text updated_at
        text deleted_at "soft delete"
        text device_id
        text task_id FK "nullable, REFERENCES tasks(id)"
        text category
        text status
        text summary
        text details
    }
```

인덱스: `memory_task_time (task_id, created_at)`, `memory_time (created_at)`. 테이블 `schema_version(version)`의 값은 1입니다.

### helper의 다른 파일

| 파일 | 위치 | 내용 |
|---|---|---|
| `workspaces.json` (+ `.lock`) | `~/Library/Application Support/Palinurus/` | 작업 공간 목록. 위 WORKSPACE 엔티티 |
| `device.id` | 같은 폴더, 권한 0600 | 기기 무작위 ID. 모든 행의 `device_id` |
| `audit.jsonl` (+ `.1`) | 같은 폴더 | 감사 로그 `{at, source, action, session_id?, workspace_id?, details?}`. 10 MB에서 회전 |
| `session-env.json` | `$TMPDIR/palinurus-helper-<pid>-*` | 세션 환경 변수(MCP 토큰 포함). 프로세스가 끝나면 지움 |

작업 공간을 지울 때 `delete_data`를 주면 developer 작업 공간 폴더는 지웁니다. assistant 작업 공간의 `memory/history.db`는 사용자 폴더 안에 있어서 지우지 않습니다.

## 3. 프로젝트, 폴더, 세션 권한

```mermaid
erDiagram
    PROJECTS_STATE ||--o{ PROJECT : "projects[]"
    PROJECTS_STATE ||--o{ REMEMBERED_RIGHT : "remembered"
    PROJECT ||--o{ PROJECT_FOLDER : "folders[]"
    PROJECT ||--o{ REMEMBERED_RIGHT : "projectId"
    PROJECT_FOLDER ||--o{ REMEMBERED_RIGHT : "folderId"
    PROJECT_FOLDER |o--o| FOLDER_HANDLE : "handleId = id"
    PROJECT ||--o{ LANE_RIGHTS : "projectId"
    PROJECT ||--o{ CLI_RIGHTS : "projectId"
    PROJECTS_STATE {
        key projects "local"
    }
    PROJECT {
        string id PK "UUID"
        string name "80 chars max"
    }
    PROJECT_FOLDER {
        string id PK
        string name "120 chars max"
        string handleId FK "IndexedDB folders.id"
        string path "absolute, local only"
    }
    REMEMBERED_RIGHT {
        string projectId PK
        string folderId PK
        string level "off | ro | rw"
    }
    FOLDER_HANDLE {
        string id PK "IndexedDB browser-pilot/folders"
        string name
        object handle "FileSystemDirectoryHandle"
        number addedAt
        boolean projectOnly
    }
    LANE_RIGHTS {
        key key "session: rights:chat:{conv}:{view}"
        string projectId FK
        json rights "folderId to level"
        number sessionVersion
    }
    CLI_RIGHTS {
        key key "session: cli-rights:{sessionId}"
        string projectId FK
        json rights
        number sessionVersion
        boolean internet
        json sent "path, access (absolute paths)"
        string effort
    }
```

- `FOLDER_HANDLE`에서 `projectOnly`가 없는 레코드는 프로젝트와 상관없이 연결된 폴더입니다.
- 프로젝트를 지우면([folders.ts](../../src/lib/projects/folders.ts)) `projects`와 `remembered` 항목, 그리고 `projectOnly` 폴더 핸들이 함께 지워집니다.
- `rights:*`, `cli-rights:*`는 바로 지우지 않습니다. 다음에 세션을 복원할 때 프로젝트가 없으면 그때 버립니다. 그 사이에는 고아 데이터로 남습니다.

## 4. 채팅과 패널 세션

```mermaid
erDiagram
    PANEL_SURFACE ||--o{ CHAT_VIEW : "chatviews:{surface}"
    CHAT_VIEW ||--|| LIVE_CHAT : "chat:{surface}:{view}"
    CHAT_VIEW ||--o| UI_STATE : "ui:chat:..."
    CLI_SESSION ||--o| UI_STATE : "ui:cli:{sessionId}"
    LIVE_CHAT }o--o| SAVED_CHAT : "sessionId"
    SAVED_CHAT_INDEX ||--o{ SAVED_CHAT : "id"
    PANEL_SURFACE {
        string surface PK "window:{id} | tab:{id}"
        key views "session: chatviews:{surface} (v1, v2...)"
    }
    LIVE_CHAT {
        key key "session: chat:{surface}[:v{n}]"
        json items
        json history
        number lastTabId
        json aliases
        json scope
        json secrets "typed password values"
        string sessionId FK "SAVED_CHAT.id"
    }
    UI_STATE {
        key key "session"
        string draft "20k chars max"
        string view "chat | raw"
    }
    SAVED_CHAT_INDEX {
        key key "local: chats:index (50 max)"
    }
    SAVED_CHAT {
        string id PK "local: chats:item:{id}"
        string title
        number createdAt
        number updatedAt
        number messageCount
        string model
        json items "masked"
        json history "masked, trimmed"
    }
```

- 진행 중인 채팅(`LIVE_CHAT`)은 session 저장소에 있고, 창이나 탭을 닫으면 지워집니다. 패널을 열 때도 한 번 정리합니다.
- 저장된 채팅은 50개가 넘으면 가장 오래된 것부터 지웁니다. 저장할 때 개인정보를 가립니다.

## 5. 자동화, 오토파일럿, 요청 기록

```mermaid
erDiagram
    AUTOMATION_STORE ||--o{ SUITE : "suites[]"
    SUITE ||--o{ SUITE_RUN : "history[]"
    SUITE ||--o{ CASE_RESULT : "results[]"
    CASE_RESULT |o--o| NET_RUN : "requestsId"
    AUTOPILOT_INDEX ||--o{ AUTOPILOT_RUN : "id"
    AUTOPILOT_RUN ||--o{ AUTOPILOT_ITEM : "items[]"
    AUTOPILOT_ITEM ||--o| ITEM_LOG : "autopilotLog:{runId}:{itemId}"
    AUTOPILOT_ITEM |o--o| NET_RUN : "requestsId"
    NET_RUN_INDEX ||--o{ NET_RUN : "id"
    AUTOMATION_STORE {
        key key "local: automation"
        string activeSuiteId FK
    }
    SUITE {
        string id PK
        string name
        string text
        string startUrl
        boolean stopOnFail
        string resetMode
    }
    SUITE_RUN {
        string suiteId PK
        number startedAt PK "meta.startedAt"
    }
    CASE_RESULT {
        string requestsId FK "NET_RUN.id"
        string screenshot
    }
    AUTOPILOT_RUN {
        string id PK "local: autopilot:{id}, 10 max"
        string model
        string goal
        string doneWhen
        json plan
        json columns
        json limits
    }
    AUTOPILOT_ITEM {
        number id PK "position in run"
        string text
        string status
        json values
        number attempts
        string requestsId FK "NET_RUN.id"
    }
    ITEM_LOG {
        json steps
        string endUrl
        string screenshot
        string answer
    }
    NET_RUN {
        string id PK "local: netruns:item:{id}"
        string title
        string suiteName "copied text, no id"
        number savedAt
        string status
        json entries
        json console
        number bytes "50 MB total"
    }
```

- 요청 기록(`NET_RUN`)은 전체 50 MB를 넘으면 오래된 것부터 지웁니다. 이때 `CASE_RESULT.requestsId`와 `AUTOPILOT_ITEM.requestsId`는 그대로 남아 **없는 기록을 가리키게** 됩니다.
- `NET_RUN`은 스위트를 id가 아니라 이름(`suiteName`) 문자열로만 기억합니다.

## 6. 금고와 개인정보

```mermaid
erDiagram
    VAULT_BLOB ||--|| VAULT_PAYLOAD : "AES-256-GCM"
    VAULT_PAYLOAD ||--o{ VAULT_ENTRY : "entries[]"
    VAULT_PAYLOAD ||--o{ IDENTITY_PROFILE : "profiles[]"
    VAULT_PAYLOAD ||--o{ PERSONAL_FIELD : "personal[]"
    VAULT_ENTRY }|--|| SAVED_LOGIN : "{base}_id + {base}_pw"
    IDENTITY_PROFILE ||--o{ AUTOFILL_GRANT : "autoFill[]"
    PERSONAL_FIELD ||--|| PERSONAL_META : "same id"
    CLI_SESSION ||--o{ SESSION_VALUE : "owner"
    CLI_SESSION ||--o| MASK_REFS : "owner"
    MASK_REFS }o--o{ PERSONAL_FIELD : "id:updatedAt"
    MASK_REFS }o--o{ SESSION_VALUE : "fieldId"
    VAULT_BLOB {
        key key "local: vault"
        number version
        string salt "16 bytes"
        string iv "12 bytes"
        string ciphertext
        number iterations "PBKDF2 600k"
    }
    VAULT_ENTRY {
        string key PK
        string label
        string value
        string kind "secret | snippet"
        json origins
    }
    SAVED_LOGIN {
        string base PK "logical, two entries"
    }
    IDENTITY_PROFILE {
        string id PK
        string label
        string name
        string birthDate
        string phone
        boolean isDefault
    }
    AUTOFILL_GRANT {
        string origin
        string consentHash
    }
    PERSONAL_FIELD {
        string id PK "UUIDv7"
        string label
        string group
        string type
        boolean aiVisible
        json allowedOrigins
        string value
    }
    PERSONAL_META {
        key key "local: personalMetadata (no values)"
        string id PK
    }
    SESSION_VALUE {
        key key "session: terminalSessionValues"
        string fieldId PK
        string owner FK
        string value "plaintext, session only"
    }
    MASK_REFS {
        key key "session: personalSessionMaskRefs"
        string owner PK
    }
```

- 금고를 연 동안에는 AES 키 원본이 `session.vaultSessionKey`에 있습니다. 30분(기본값) 동안 쓰지 않으면 잠깁니다.
- 금고는 백업에 들어가지 않습니다.
- 금고 **밖에** 평문으로 남는 민감한 값:
  - local: `settings.providers[].apiKey`, `settings.bridge.token`, `settings.web.braveKey`, `fixedHeaders`의 헤더 값
  - session: `reconIdentities`(쿠키, Authorization), 진행 중 채팅의 `secrets[]`

## 7. 설정

```mermaid
erDiagram
    SETTINGS ||--o{ PROVIDER : "providers[]"
    SETTINGS ||--o{ ACCOUNT : "accounts[]"
    SETTINGS }o--o| PROVIDER : "activeProviderId, translate.*ProviderId"
    SETTINGS }o--o| WORKSPACE : "terminal.lastWorkspaceId"
    PROVIDER ||..o| APTITUDE : "kind + baseUrl + model"
    PROVIDER ||..o{ USAGE_RECORD : "providerKind + model"
    ACCOUNT ||--o{ EFFORT_CHOICE : "agent|accountId"
    SETTINGS {
        key key "local: settings (singleton)"
        string activeProviderId FK
        json translate
        json web
        json bridge "enabled, port, token"
        json terminal
        json startWith "connection | account, id"
    }
    PROVIDER {
        string id PK
        string name
        string kind
        string baseUrl
        string apiKey "plaintext"
        string model
    }
    ACCOUNT {
        string id PK
        string cli
        string name
        json env "CODEX_HOME, CLAUDE_CONFIG_DIR..."
    }
    APTITUDE {
        string key PK "kind|baseUrl|model"
        string verdict
        json tasks
    }
    USAGE_RECORD {
        string id PK "local: usage, 2000 max"
        string source "chat | automation | delegate"
        string providerKind
        string model
        number promptTokens
        number outputTokens
    }
    EFFORT_CHOICE {
        string key PK "agent|accountId"
        string level
    }
```

점선(`..`)은 id가 아니라 **값을 조합해서** 이어지는 관계입니다. 그래서 공급자 이름을 바꿔도 연결이 유지되지만, 모델이나 주소를 바꾸면 끊깁니다.

## 8. 그림에 넣지 않은 키

| 저장소 | 키 | 용도 |
|---|---|---|
| local | `allowRules` | 사용자 버튼 규칙 `{id, site, text, effect, exact?}[]` |
| local | `autoAllowLog` | 자동 허용 기록, 300개까지 |
| local | `autonomy`, `autonomyKinds` | 권한 단계 |
| local | `vaultAutoLockMinutes` | 금고 자동 잠금 시간 |
| local | `nativeAuditQueue` | helper로 보낼 감사 이벤트 대기열 |
| local | `terminalEndedSession` | 마지막으로 끝난 CLI 세션 |
| session | `translateTabs` | 탭별 번역 상태 |
| session | `pendingPrompt`, `terminalNotification:{windowId}`, `ownSwitch.{tabId}`, `personalMaskTab:{tabId}`, `vaultLastActiveAt` | 일시적인 신호 |
| IndexedDB | `bp-translate` / `text`, `image` | 번역 캐시, 각각 30000개와 3000개까지 |

키처럼 보이지만 저장소 키가 **아닌** 것: 알림 ID(`palinurus-wait:` 등), Web Lock 이름(`palinurus-projects` 등), `chatClientId`의 `chat:{view}`.

## 9. 설계 문서와 다른 점, 정리할 것

1. **`memory_entries.task_id`**: [0.1.3-cli-terminal.ko.md](0.1.3-cli-terminal.ko.md)의 스키마는 그냥 `TEXT`인데, 코드는 `REFERENCES tasks(id)`이고 외래키가 켜져 있습니다. 코드가 더 엄격하니 설계 문서를 고치면 됩니다.
2. **절대 경로 저장 위치**: `ProjectFolder.path`의 주석은 "chrome.storage.local에만 둔다"고 하지만, `cli-rights:{sessionId}.sent[].path`가 session 저장소에도 절대 경로를 둡니다.
3. **잠금 사유 저장**: [0.1.3-workspaces.ko.md](../../design/0.1.3-workspaces.ko.md)는 잠금 사유와 공간별 차단을 "따로 저장한다"고 하는데, 코드에서 해당 저장 키를 찾지 못했습니다(실행 중 콜백만 있음).
4. **신원 프로필과 개인정보 필드 통합**: 설계 문서에 "[결정 필요]"로 남아 있고, 코드는 두 배열로 따로 둡니다.
5. **끊어지는 참조**: 요청 기록을 지워도 `requestsId`가 남고, 프로젝트를 지워도 `rights:`/`cli-rights:`가 다음 복원 때까지 남습니다. 설계 문서에는 이 동작이 적혀 있지 않습니다.
6. **PRIVACY.md**: `history.db`, `device.id`, IndexedDB 저장소가 빠져 있습니다. 이미 C33([0.1.3-ux-fixes.ko.md](0.1.3-ux-fixes.ko.md))으로 기록돼 있습니다.
