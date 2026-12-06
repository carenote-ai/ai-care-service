#!/bin/sh
# 풀스택 개발 환경 점검. 읽기만 하고 아무것도 설치하거나 바꾸지 않습니다.
# 사용: sh .claude/dev-env/check-fullstack.sh   (어느 폴더에서 실행해도 됨. macOS, Windows Git Bash)
# 끝나는 값: [없음] 항목 수. 0이면 모두 준비된 것입니다.
# 설치 방법: 같은 폴더의 풀스택_개발환경.md

GUIDE=".claude/dev-env/풀스택_개발환경.md"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

OS=other
case "$(uname -s)" in
  Darwin) OS=mac ;;
  MINGW*|MSYS*|CYGWIN*) OS=win ;;
  Linux) OS=linux ;;
esac

MISS=0
WARN=0
ok()   { printf '[있음] %s: %s\n' "$1" "$2"; }
miss() { printf '[없음] %s: %s (안내: %s)\n' "$1" "$2" "$3"; MISS=$((MISS + 1)); }
warn() { printf '[확인] %s: %s (안내: %s)\n' "$1" "$2" "$3"; WARN=$((WARN + 1)); }
info() { printf '[참고] %s: %s\n' "$1" "$2"; }
have() { command -v "$1" >/dev/null 2>&1; }
first_line() { "$@" 2>&1 | head -n 1 | tr -d '\r'; }

# Windows 경로를 이 셸이 읽는 경로로 바꾼다
topath() {
  if [ "$OS" = win ] && have cygpath && [ -n "$1" ]; then cygpath -u "$1"; else printf '%s' "$1"; fi
}

# 환경변수 값. Windows에서는 이 터미널에 안 보여도 사용자 환경변수에 저장된 값을 읽는다
uservar() {
  eval "v=\${$1:-}"
  if [ -z "$v" ] && [ "$OS" = win ] && have powershell; then
    v="$(powershell -NoProfile -Command "[Environment]::GetEnvironmentVariable('$1','User')" 2>/dev/null | tr -d '\r')"
  fi
  printf '%s' "$v"
}

# 실행 파일 찾기: Windows는 .exe도 본다
exe() {
  if [ -f "$1" ]; then printf '%s' "$1"; elif [ -f "$1.exe" ]; then printf '%s' "$1.exe"; fi
}

echo "풀스택 개발 환경 점검 (운영체제: $OS)"
echo
echo "== 서버 작업에 필요한 것 =="

# Git
if have git; then ok "Git" "$(first_line git --version)"; else miss "Git" "git 명령이 없음" "Git과 GitHub CLI"; fi

# GitHub CLI와 로그인
if have gh; then
  if gh auth status >/dev/null 2>&1; then
    ok "GitHub CLI" "$(first_line gh --version), 로그인됨"
  else
    warn "GitHub CLI" "설치됨, 로그인 안 됨. 사용자가 직접 gh auth login" "Git과 GitHub CLI"
  fi
else
  miss "GitHub CLI" "gh 명령이 없음" "Git과 GitHub CLI"
fi

# Node.js
if have node; then
  NODE_V="$(first_line node -v)"
  if [ -f "$ROOT/.nvmrc" ]; then
    WANT="$(tr -d ' v\r\n' < "$ROOT/.nvmrc")"
    case "${NODE_V#v}" in
      "${WANT%%.*}".*) ok "Node.js" "$NODE_V (.nvmrc $WANT)" ;;
      *) warn "Node.js" "$NODE_V 인데 저장소 .nvmrc는 $WANT" "Node.js" ;;
    esac
  else
    ok "Node.js" "$NODE_V"
  fi
else
  miss "Node.js" "node 명령이 없음" "Node.js"
fi

# pnpm
if have pnpm; then ok "pnpm" "$(first_line pnpm -v)"; else miss "pnpm" "pnpm 명령이 없음" "pnpm"; fi

# Docker
if have docker; then
  ok "Docker 명령" "$(first_line docker --version)"
  if docker compose version >/dev/null 2>&1; then
    ok "Docker Compose" "$(first_line docker compose version)"
  else
    miss "Docker Compose" "docker compose 가 동작하지 않음" "Docker Desktop"
  fi
  if docker info >/dev/null 2>&1; then
    ok "Docker 엔진" "실행 중"
  else
    warn "Docker 엔진" "꺼져 있음. Docker Desktop을 켠 뒤 다시 점검" "Docker Desktop"
  fi
else
  miss "Docker" "docker 명령이 없음" "Docker Desktop"
fi

# WSL (Windows에서 Docker Desktop이 씀)
if [ "$OS" = win ]; then
  if have wsl && wsl -l -q >/dev/null 2>&1; then
    ok "WSL" "설치됨"
  else
    miss "WSL" "WSL이 없거나 배포판이 없음" "WSL"
  fi
fi

# AWS CLI (선택)
if have aws; then
  ok "AWS CLI" "$(first_line aws --version)"
else
  info "AWS CLI" "없음. infra/local/verify.sh 를 돌릴 때만 필요 (안내: AWS CLI)"
fi

echo
echo "== 앱 작업(Android)에 필요한 것 =="

# Android SDK 위치
AH_ENV="${ANDROID_HOME:-}"
AH="$(uservar ANDROID_HOME)"
SDK=""
if [ -n "$AH" ] && [ -d "$(topath "$AH")" ]; then
  SDK="$(topath "$AH")"
  if [ -z "$AH_ENV" ]; then
    ok "ANDROID_HOME" "$AH (사용자 환경변수에 있음. 새 터미널부터 보임)"
  else
    ok "ANDROID_HOME" "$AH"
  fi
else
  DEF=""
  [ "$OS" = mac ] && DEF="$HOME/Library/Android/sdk"
  [ "$OS" = win ] && [ -n "${LOCALAPPDATA:-}" ] && DEF="$(topath "$LOCALAPPDATA")/Android/Sdk"
  [ "$OS" = linux ] && DEF="$HOME/Android/Sdk"
  if [ -n "$DEF" ] && [ -d "$DEF" ]; then
    SDK="$DEF"
    warn "ANDROID_HOME" "SDK는 $DEF 에 있는데 환경변수가 없음" "환경변수"
  else
    miss "Android SDK" "SDK 폴더가 없음" "Android Studio와 SDK"
  fi
fi

if [ -n "$SDK" ]; then
  # adb
  ADB="$(exe "$SDK/platform-tools/adb")"
  if [ -n "$ADB" ]; then ok "platform-tools" "$(first_line "$ADB" version)"; else miss "platform-tools" "adb가 없음" "Android Studio와 SDK"; fi

  # SDK 플랫폼
  PLATS="$(ls "$SDK/platforms" 2>/dev/null | tr '\n' ' ')"
  if [ -n "$PLATS" ]; then ok "SDK 플랫폼" "$PLATS"; else miss "SDK 플랫폼" "platforms 폴더가 비어 있음" "Android Studio와 SDK"; fi

  # build-tools
  BTS="$(ls "$SDK/build-tools" 2>/dev/null | tr '\n' ' ')"
  if [ -n "$BTS" ]; then ok "build-tools" "$BTS"; else miss "build-tools" "build-tools 폴더가 비어 있음" "Android Studio와 SDK"; fi

  # Command-line Tools
  if [ -d "$SDK/cmdline-tools/latest" ]; then
    ok "Command-line Tools" "있음"
  else
    miss "Command-line Tools" "cmdline-tools/latest 가 없음" "Android Studio와 SDK"
  fi

  # 에뮬레이터와 가상 기기
  EMU="$(exe "$SDK/emulator/emulator")"
  if [ -n "$EMU" ]; then
    AVDS="$("$EMU" -list-avds 2>/dev/null | tr -d '\r' | grep -v '^INFO' | tr '\n' ' ')"
    if [ -n "$AVDS" ]; then
      ok "에뮬레이터" "가상 기기: $AVDS"
    else
      miss "가상 기기(AVD)" "에뮬레이터는 있는데 가상 기기가 없음" "에뮬레이터"
    fi
  else
    miss "에뮬레이터" "emulator가 없음" "에뮬레이터"
  fi

  # 연결된 기기 (참고)
  if [ -n "$ADB" ]; then
    DEVS="$("$ADB" devices 2>/dev/null | tr -d '\r' | awk 'NR > 1 && $2 == "device" { printf "%s ", $1 }')"
    if [ -n "$DEVS" ]; then info "연결된 기기" "$DEVS"; else info "연결된 기기" "없음 (에뮬레이터를 켜거나 폰을 USB로 연결하면 보임)"; fi
  fi
fi

# JDK
JH_ENV="${JAVA_HOME:-}"
JH="$(uservar JAVA_HOME)"
if [ -n "$JH" ] && [ -n "$(exe "$(topath "$JH")/bin/java")" ]; then
  JV="$(first_line "$(exe "$(topath "$JH")/bin/java")" -version)"
  if [ -z "$JH_ENV" ]; then
    ok "JAVA_HOME" "$JV (사용자 환경변수에 있음. 새 터미널부터 보임)"
  else
    ok "JAVA_HOME" "$JV"
  fi
else
  JDEF=""
  [ "$OS" = mac ] && JDEF="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
  [ "$OS" = win ] && JDEF="/c/Program Files/Android/Android Studio/jbr"
  if [ -n "$JDEF" ] && [ -n "$(exe "$JDEF/bin/java")" ]; then
    warn "JAVA_HOME" "Android Studio의 JDK는 있는데 환경변수가 없음" "환경변수"
  else
    miss "JDK" "JAVA_HOME이 없고 Android Studio의 JDK도 없음" "Android Studio와 SDK"
  fi
fi

echo
if [ "$MISS" -eq 0 ] && [ "$WARN" -eq 0 ]; then
  echo "결과: 모두 준비됨"
else
  echo "결과: 없음 $MISS 개, 확인 $WARN 개. 설치 방법은 $GUIDE 의 해당 절을 봅니다."
fi
exit "$MISS"
