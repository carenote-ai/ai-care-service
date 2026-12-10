"""EventBridge Scheduler가 정해진 KST 시각에 부르는 함수. GitHub 워크플로를 workflow_dispatch로 실행합니다.

GitHub 예약 실행(schedule)은 8~15시간 늦거나 빠져(12/9 실측) 밤 삭제·아침 원복을 맡길 수 없어 옮겼습니다.
입력(Scheduler가 넘김): {"workflow": "infra-down.yml", "inputs": {"trigger": "scheduler"}}
토큰은 Secrets Manager(GITHUB_TOKEN_SECRET)에서 읽고 로그에 남기지 않습니다. 실패하면 Discord 운영 채널에 알리고 예외를 올려 Scheduler가 다시 시도하게 합니다.
"""
import json
import os
import urllib.request

import boto3

REPO = os.environ.get("GITHUB_REPO", "carenote-ai/ai-care-service")
ALLOWED = {"infra-up.yml", "infra-down.yml", "infra-notice.yml"}
_secrets = boto3.client("secretsmanager")


def _secret(name):
    return _secrets.get_secret_value(SecretId=name)["SecretString"].strip()


def _post(url, body, headers):
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=15) as res:
        return res.status


def dispatch(event, secret=_secret, post=_post):
    workflow = event["workflow"]
    if workflow not in ALLOWED:
        raise ValueError(f"허용하지 않은 워크플로: {workflow}")
    status = post(
        f"https://api.github.com/repos/{REPO}/actions/workflows/{workflow}/dispatches",
        {"ref": "main", "inputs": event.get("inputs", {})},
        {
            "Authorization": "Bearer " + secret(os.environ["GITHUB_TOKEN_SECRET"]),
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "ai-care-infra-scheduler",
            "Content-Type": "application/json",
        },
    )
    if status != 204:
        raise RuntimeError(f"GitHub 응답 {status}")
    return status


def handler(event, context, secret=_secret, post=_post):
    try:
        status = dispatch(event, secret, post)
        print(json.dumps({"workflow": event.get("workflow"), "status": status}))
        return {"status": status}
    except Exception as err:  # 실패를 사람에게 알리고 다시 올림(Scheduler 재시도)
        msg = f"🚨 예약 실행 실패: {event.get('workflow')} ({type(err).__name__}: {err}). GitHub에서 직접 실행하세요."
        try:
            post(secret(os.environ["DISCORD_WEBHOOK_SECRET"]), {"content": msg}, {"Content-Type": "application/json", "User-Agent": "ai-care-infra-scheduler"})
        except Exception as notify_err:
            print(f"Discord 알림 실패: {type(notify_err).__name__}")
        raise


if __name__ == "__main__":
    # 자체 시험: python3 infra_dispatch.py (AWS·GitHub 호출 없음)
    os.environ.update(GITHUB_TOKEN_SECRET="t", DISCORD_WEBHOOK_SECRET="d")
    calls = []

    def fake_post(url, body, headers):
        calls.append((url, body, headers))
        return 204

    assert handler({"workflow": "infra-down.yml", "inputs": {"trigger": "scheduler"}}, None, lambda n: "tok-" + n, fake_post) == {"status": 204}
    assert calls[0][0].endswith("/actions/workflows/infra-down.yml/dispatches")
    assert calls[0][1] == {"ref": "main", "inputs": {"trigger": "scheduler"}}
    assert calls[0][2]["Authorization"] == "Bearer tok-t"
    calls.clear()
    try:
        handler({"workflow": "build.yml"}, None, lambda n: "x", fake_post)
        raise AssertionError("허용 안 된 워크플로가 통과함")
    except ValueError:
        pass
    assert calls and calls[0][1]["content"].startswith("🚨"), "실패 알림이 Discord로 가야 함"
    calls.clear()
    try:
        handler({"workflow": "infra-up.yml"}, None, lambda n: "x", lambda u, b, h: calls.append(u) or 401)
        raise AssertionError("204가 아닌데 통과함")
    except RuntimeError:
        pass
    print("ok")
