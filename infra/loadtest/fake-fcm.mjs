// 부하 시험용 가짜 FCM. 워커 Pod 의 hosts 가 fcm.googleapis.com·oauth2.googleapis.com 을 이 서버로 돌립니다(README).
// 8443(TLS): 토큰 발급과 messages:send. 정한 시간만큼 기다렸다 200 을 줍니다.
// 8080(HTTP, 시험 도구만 씀): POST /reset {"delay":"real"|숫자ms,"failFirst":n}, GET /sends
import fs from "node:fs";
import http from "node:http";
import https from "node:https";

const dir = process.env.TLS_DIR ?? "/tls";
let config = { delay: "real", failFirst: 0 };
let sends = [];

/** 운영 로그 79건(2026-12-15~24)에 맞춘 로그정규분포: 중앙값 250ms, p95 478ms, 최댓값 680ms */
function realDelay() {
  const z = Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
  return Math.min(680, 250 * Math.exp(0.394 * z));
}
const readBody = async (req) => {
  let text = "";
  for await (const c of req) text += c;
  return text;
};
const json = (res, code, body) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));

https
  .createServer({ key: fs.readFileSync(`${dir}/tls.key`), cert: fs.readFileSync(`${dir}/tls.crt`) }, async (req, res) => {
    const body = await readBody(req);
    if (req.url === "/token") return json(res, 200, { access_token: "fake", expires_in: 3600, token_type: "Bearer" });
    if (!req.url.endsWith("/messages:send")) return json(res, 404, {});
    const send = { id: JSON.parse(body).message.data.notificationId, at: Date.now(), doneAt: null, ok: false };
    const isRejected = sends.push(send) <= config.failFirst;
    setTimeout(() => {
      if (res.destroyed) return; // 워커가 제한시간에 끊음. 받아들인 것으로 세지 않음
      send.doneAt = Date.now();
      send.ok = !isRejected;
      json(res, isRejected ? 503 : 200, isRejected ? {} : { name: "fake" });
    }, config.delay === "real" ? realDelay() : config.delay);
  })
  .listen(8443);

http
  .createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/reset") {
      config = { delay: "real", failFirst: 0, ...JSON.parse((await readBody(req)) || "{}") };
      sends = [];
      return json(res, 200, config);
    }
    json(res, 200, req.url === "/sends" ? sends : { ok: true });
  })
  .listen(8080, () => console.log("fake-fcm 8443 8080"));
