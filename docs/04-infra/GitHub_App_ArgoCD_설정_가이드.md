# GitHub App 설정 가이드 — ArgoCD 저장소 읽기용 (조직 owner 작업)

- 요청: 인프라(`asecdycom`)
- 받는 사람: carenote-ai 조직 owner
- 걸리는 시간: 10분 정도

## 왜 필요한가요

- ArgoCD(클러스터에 배포를 맡는 도구)가 비공개 저장소 `carenote-ai/ai-care-deploy`를 **읽어야** 합니다.
- 처음에는 deploy key(저장소 하나 전용 SSH 키)를 쓰려 했습니다. 그런데 조직 설정에서 deploy key가 꺼져 있어 등록이 거부됐습니다.
- 조직 설정을 바꾸는 대신 **GitHub App**을 씁니다.
  - 사람 계정에 묶이지 않습니다.
  - 실제 접속에는 1시간짜리 토큰만 쓰고, 그 토큰은 자동으로 다시 발급됩니다.
  - 권한은 **ai-care-deploy 한 저장소의 읽기**뿐입니다.

## owner에게 부탁드리는 일 (3가지)

### 1. App 만들기

`https://github.com/organizations/carenote-ai/settings/apps/new` 에서 아래처럼 입력합니다.

| 항목 | 값 |
|---|---|
| GitHub App name | `carenote-ai-argocd` (이미 쓰이는 이름이면 뒤에 숫자를 붙여 주세요) |
| Homepage URL | `https://github.com/carenote-ai/ai-care-deploy` |
| Callback URL | 비워 둠 |
| Webhook → Active | **체크 해제** |
| Repository permissions → **Contents** | **Read-only** |
| Repository permissions → Metadata | Read-only (자동으로 선택됨) |
| 그 밖의 모든 권한 | No access (기본값 그대로) |
| Where can this GitHub App be installed? | **Only on this account** |

**Create GitHub App**을 누르면 App 정보 화면이 나옵니다. 거기 보이는 **App ID**(숫자)를 적어 둡니다.

### 2. ai-care-deploy에만 설치하기

1. App 화면 왼쪽의 **Install App** → carenote-ai 옆 **Install**을 누릅니다.
2. **Only select repositories**를 고르고 `ai-care-deploy` **하나만** 선택합니다.
3. **Install**을 누릅니다.
4. 설치가 끝난 화면의 주소가 `.../settings/installations/12345678` 형태입니다. 끝의 숫자가 **Installation ID**입니다. 적어 둡니다.

### 3. 요청자를 App 관리자로 지정하기

개인키(.pem)는 요청자가 직접 만들어 바로 AWS Secrets Manager에 넣습니다. 그래야 **비밀값이 사람 사이를 오가지 않습니다.** 이를 위해 요청자에게 이 App의 관리 권한을 주세요.

- 위치: 조직 **Settings → Developer settings → GitHub Apps** 화면의 **Management**(App managers)
- 이 App만 고를 수 있으면 `carenote-ai-argocd`만, 아니면 조직 App 전체 관리자로 `asecdycom`을 추가합니다.
- GitHub 화면 개편으로 메뉴 이름이나 위치가 조금 다를 수 있습니다.

> **개인키는 만들지 않으셔도 됩니다.** 3번이 어렵다면 개인키를 만들되 메신저나 Discord로 보내지 말고, 요청자와 같이 앉아 바로 금고에 넣은 뒤 파일을 지워 주세요.

## 전달해 주실 것

| 값 | 비밀인가요 | 전달 방법 |
|---|---|---|
| App ID | 아니요 | 아무 채널이나 |
| Installation ID | 아니요 | 아무 채널이나 |
| App 이름 | 아니요 | 아무 채널이나 |
| "관리자 지정 완료" 여부 | - | 아무 채널이나 |

## 하지 말아 주세요

- Contents를 **Read and write**로 주지 마세요. ArgoCD는 읽기만 합니다.
- **All repositories**로 설치하지 마세요.
- 조직의 deploy key 정책은 바꾸지 않아도 됩니다.

## 이후 진행 (요청자 작업, 참고용)

1. App 설정 화면에서 **Generate a private key**를 눌러 `.pem`을 받습니다.
2. App ID, Installation ID, 개인키를 Secrets Manager `ai-care/argocd/repo-key`에 넣고 `.pem` 파일은 지웁니다.
3. 매일 아침 클러스터를 만든 뒤 스크립트가 이 값을 ArgoCD에 등록합니다. ArgoCD는 이 값으로 1시간짜리 토큰을 받아 저장소를 읽습니다.

### 되돌리기

App 화면 → **Advanced → Delete GitHub App**을 누르면 즉시 모든 접근이 끊깁니다. 키만 바꾸고 싶으면 개인키를 새로 만들고 옛 키를 지웁니다.

## 참고: 앞으로 비슷한 요청이 한 번 더 있을 수 있습니다

인프라 문서 3.13에는 CI가 ai-care-deploy에 이미지 태그를 **쓰는** 용도로도 deploy key를 쓴다고 적혀 있습니다. 같은 조직 설정 때문에 이것도 막히므로, CI 작업을 시작할 때 쓰기 전용 App을 하나 더 부탁드릴 수 있습니다. 읽기용 App과 권한을 섞지 않으려고 따로 만듭니다.
