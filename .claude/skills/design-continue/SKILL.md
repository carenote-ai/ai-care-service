---
name: design-continue
description: 돌봄 앱 화면 디자인 다듬기 작업을 이어받는다. "디자인 이어서", "디자인 계속", "디자인 작업 이어서 하자"처럼 말하면 반드시 이 스킬을 쓴다(handoff-start가 아니라 이 스킬). 인수인계 이슈가 아니라 작업 브랜치 feat/cw-home-design-polish의 .claude/handoff/디자인.md를 읽는다.
---

# 디자인 이어서

이 스킬과 인수인계 파일은 작업 브랜치 `feat/cw-home-design-polish`에만 있다. 경로는 모두 저장소 루트 기준이다.

1. 브랜치를 확인한다.
   - `git status -sb`, `git branch --show-current`
   - 지금 브랜치가 `feat/cw-home-design-polish`가 아니면 바꾸지 말고 알린다(다른 세션이 같은 폴더를 쓸 수 있음). 사용자가 바꾸라고 하면 `git fetch origin` 뒤 `git switch feat/cw-home-design-polish`.
   - `git fetch origin` 뒤 `git status -sb`로 원격보다 뒤처졌는지 본다. 뒤처졌고 커밋 안 된 변경이 없으면 `git pull --ff-only`.
2. `.claude/handoff/디자인.md`를 끝까지 읽는다. "작업 방식"과 "디자인 규칙"은 이번 세션 내내 지킨다.
3. 실제 상태를 확인한다(문서보다 실제가 우선, 다르면 다르다고 말한다):
   - `git log --oneline origin/main..HEAD`
   - `gh pr list --state open --search "head:feat/cw-home-design-polish"`로 PR이 생겼는지 본다.
4. 브라우저 창에 `preview_start` `care-app-real`을 띄우고 `resize_window` mobile로 맞춘다.
   - `.claude/launch.json`은 git에 없다. 없거나 `care-app-real`이 없으면 아래 설정을 넣어 만든다(있는 설정은 지우지 않는다).
     ```json
     { "name": "care-app-real", "runtimeExecutable": "env", "runtimeArgs": ["VITE_USE_MOCK_API=false", "pnpm", "--filter", "@ai-care/care-app", "dev"], "port": 5173 }
     ```
   - 화면이 안 뜨면 의존성(`pnpm install`), `@ai-care/ui` 빌드(`pnpm --filter @ai-care/ui build`), Docker 백엔드(api 3000)를 확인한다. 새 컴퓨터 준비는 `.claude/dev-env/풀스택_개발환경.md`.
   - 로그인 화면이면 사용자에게 어느 역할로 로그인할지 묻고 기다린다(비밀번호는 입력하지 않는다).
5. 짧게 보고한다: 브랜치·커밋 상태, 커밋 안 된 변경, 남은 일 중 먼저 할 것 하나 추천.
6. 사용자가 화면을 보며 말하는 대로 고치고, 고친 뒤 화면 수치·스크린샷으로 확인하고, 시험 명령을 돌린다.
7. 세션을 마칠 때나 사용자가 "정리해줘"라고 하면 `.claude/handoff/디자인.md`의 "지금 상태"·"디자인 규칙"·"PR 본문에 적을 것"·"남은 일"을 갱신한다. 다른 컴퓨터에서 이어지도록 갱신한 파일은 이 브랜치에 커밋하고, push는 사용자에게 확인받고 한다.
8. PR을 병합하기 전에 `.claude/handoff/디자인.md`와 `.claude/skills/design-continue/`를 브랜치에서 지운다(팀 저장소에 남기지 않음). PR 본문에 적을 것은 지우기 전에 PR 본문으로 옮긴다.
