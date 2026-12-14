// 사건 화면 시안이 같이 쓰는 부품(사건 대응 st-020-response.html, 사건 기록 st-031-record.html).
// 여기를 고치면 두 시안이 함께 바뀝니다. 방향이 정해지면 packages/ui와 실제 화면으로 옮기고 지웁니다.
import "./mock-incident.css";
import { createElement as h, useState } from "react";

// 예시 데이터. 이름은 가린 이름입니다.
export const PERSON = { name: "홍○○", age: 82, gender: "여", phone: "010-0000-0000", address: "서울시 ○○구 ○○로 12, 101동 1203호" };

export const fmt = (s) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
const svg = (children, props = {}) => h("svg", { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true, ...props }, children);
export const BackIcon = () => svg(h("path", { d: "M15 5l-7 7 7 7" }));
export const PhoneIcon = () => svg(h("path", { d: "M6.6 3.5h2.6l1.3 4-2 1.3a11 11 0 0 0 6.7 6.7l1.3-2 4 1.3v2.6a2 2 0 0 1-2.2 2A17 17 0 0 1 4.6 5.700a2 2 0 0 1 2-2.2z", fill: "currentColor", stroke: "none" }));
const PauseIcon = () => svg([h("path", { key: 1, d: "M8 5v14" }), h("path", { key: 2, d: "M16 5v14" })], { strokeWidth: 3 });
const PlayIcon = () => svg(h("path", { d: "M8 5l11 7-11 7z", fill: "currentColor", stroke: "none" }));
const ReplayIcon = () => svg([h("path", { key: 1, d: "M4 12a8 8 0 1 0 2.6-5.900" }), h("path", { key: 2, d: "M4 4v4h4" })]);

// 직전 10초 그림의 예시 자세. 실제로는 감지 앱이 보낸 관절 좌표(MediaPipe 33점 가운데 아래 13점)를 프레임마다 넣습니다.
// [x, y], 그림 칸은 160 × 70. 시안에서는 카메라 탭으로 두 자세를 바꿔 봅니다.
const POSES = {
  // 옆에서 본 모습: 벽 쪽 카메라가 누운 사람을 옆에서 잡은 경우. 양 어깨·양 골반이 거의 겹칩니다.
  side: {
    head: [22, 50],
    shoulderL: [38, 49],
    shoulderR: [39, 52],
    elbowL: [50, 41],
    elbowR: [47, 57],
    wristL: [62, 37],
    wristR: [58, 59],
    hipL: [78, 51],
    hipR: [79, 54],
    kneeL: [98, 36],
    kneeR: [102, 54],
    ankleL: [112, 55],
    ankleR: [124, 57],
  },
  // 위에서 비스듬히 본 모습: 높은 곳의 카메라가 내려다본 경우. 몸의 앞면이 넓게 보입니다.
  top: {
    head: [23, 45],
    shoulderL: [39, 41],
    shoulderR: [41, 52],
    elbowL: [47, 30],
    elbowR: [53, 60],
    wristL: [58, 25],
    wristR: [66, 58],
    hipL: [79, 45],
    hipR: [80, 55],
    kneeL: [101, 40],
    kneeR: [102, 57],
    ankleL: [122, 45],
    ankleR: [123, 60],
  },
};

/**
 * 몸 부위의 굵기(반지름). 몸 크기 기준값(Figure의 unit)에 곱하는 비율이라 카메라 거리가 달라도 같은 모양입니다.
 * 실제 재생기로 옮길 때 이 표를 그대로 씁니다. 값은 시안에서 눈으로 맞춘 출발값입니다.
 */
const BODY = {
  head: 0.66,
  neck: 0.26,
  shoulder: 0.4, // 어깨·골반 둘레를 둥글게 하는 값
  hip: 0.42,
  upperArm: [0.3, 0.25], // 시작 굵기 → 끝 굵기(팔꿈치 쪽이 가늚)
  foreArm: [0.24, 0.18],
  hand: 0.22,
  thigh: [0.46, 0.34],
  calf: [0.32, 0.2],
  foot: 0.2,
};

const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
const pathOf = (points) => `${points.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join("")}Z`;

/** 두 점을 잇는 살: 양 끝 굵기가 다른 띠(사다리꼴) + 양 끝 원. 팔·다리가 관절 쪽으로 가늘어지게 합니다. */
function limb(key, a, ra, b, rb) {
  const len = dist(a, b) || 1;
  const nx = -(b[1] - a[1]) / len;
  const ny = (b[0] - a[0]) / len;
  return h(
    "g",
    { key },
    h("path", { d: pathOf([[a[0] + nx * ra, a[1] + ny * ra], [b[0] + nx * rb, b[1] + ny * rb], [b[0] - nx * rb, b[1] - ny * rb], [a[0] - nx * ra, a[1] - ny * ra]]) }),
    h("circle", { cx: a[0], cy: a[1], r: ra }),
    h("circle", { cx: b[0], cy: b[1], r: rb }),
  );
}

/**
 * 직전 10초 그림: 사람 모양 그림자 + 옅은 뼈대 선.
 * 받는 자료는 관절 좌표뿐입니다. 그림자는 같은 좌표에 부위별 살(가늘어지는 팔·다리, 어깨와 골반을 이은 몸통, 목, 머리, 손, 발)을 붙이고,
 * 흐림 + 경계 세우기 필터로 이음매를 녹여 한 덩어리 몸처럼 보이게 합니다. 굵기는 추정값이라 실제 체형이 아닙니다.
 * 좌표 떨림 다듬기(앞뒤 프레임 평균, 신뢰도 낮은 점 처리 등)는 화면 표시에만 씁니다(12/14 사용자 결정).
 * 낙상 판정과 서버의 점수 재계산은 원본 좌표를 그대로 씁니다.
 */
export function Figure({ pose = "side" }) {
  const p = POSES[pose];
  const neck = mid(p.shoulderL, p.shoulderR);
  const pelvis = mid(p.hipL, p.hipR);
  // 몸 크기 기준값. 어깨 폭을 쓰되, 옆에서 보면 양 어깨가 겹쳐 폭이 0에 가까워지므로 몸통 길이의 0.28배보다 작아지지 않게 합니다.
  const unit = Math.max(dist(p.shoulderL, p.shoulderR), dist(neck, pelvis) * 0.28);
  const r = (ratio) => ratio * unit;
  // 손·발은 팔뚝·종아리 방향으로 조금 더 뻗은 점
  const beyond = (a, b, k) => [b[0] + ((b[0] - a[0]) / (dist(a, b) || 1)) * k, b[1] + ((b[1] - a[1]) / (dist(a, b) || 1)) * k];
  const sides = [
    ["L", p.shoulderL, p.elbowL, p.wristL, p.hipL, p.kneeL, p.ankleL],
    ["R", p.shoulderR, p.elbowR, p.wristR, p.hipR, p.kneeR, p.ankleR],
  ];
  const bones = [[p.head, neck, pelvis], [p.shoulderL, p.shoulderR], [p.hipL, p.hipR], ...sides.flatMap(([, s, e, w, hp, k, a]) => [[s, e, w], [hp, k, a]])];
  const joints = [p.head, ...sides.flatMap((side) => side.slice(1))];
  return h(
    "svg",
    { className: "figure", viewBox: "0 0 160 70", "aria-hidden": true },
    h(
      "defs",
      null,
      // 이음매를 녹이는 필터: 살짝 흐린 뒤 경계를 다시 세웁니다
      h("filter", { id: "mock-body-melt", x: "-10%", y: "-20%", width: "120%", height: "140%" }, h("feGaussianBlur", { in: "SourceGraphic", stdDeviation: 1.5 }), h("feColorMatrix", { values: "1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 16 -6" })),
    ),
    h("ellipse", { className: "mock-figure-floor", cx: 76, cy: 63, rx: 64, ry: 4 }),
    h(
      "g",
      { className: "mock-figure-body" },
      h(
        "g",
        { filter: "url(#mock-body-melt)" },
        h("ellipse", { cx: p.head[0], cy: p.head[1], rx: r(BODY.head), ry: r(BODY.head) * 0.9 }),
        limb("neck", p.head, r(BODY.neck), neck, r(BODY.neck)),
        // 몸통: 어깨 선, 골반 선, 그 사이 면
        limb("sh", p.shoulderL, r(BODY.shoulder), p.shoulderR, r(BODY.shoulder)),
        limb("hp", p.hipL, r(BODY.hip), p.hipR, r(BODY.hip)),
        h("path", { d: pathOf([p.shoulderL, p.hipL, p.hipR, p.shoulderR]) }),
        limb("tl", p.shoulderL, r(BODY.shoulder), p.hipL, r(BODY.hip) * 0.9),
        limb("tr", p.shoulderR, r(BODY.shoulder), p.hipR, r(BODY.hip) * 0.9),
        sides.map(([id, s, e, w, hp, k, a]) =>
          h(
            "g",
            { key: id },
            limb("ua", s, r(BODY.upperArm[0]), e, r(BODY.upperArm[1])),
            limb("fa", e, r(BODY.foreArm[0]), w, r(BODY.foreArm[1])),
            limb("hd", w, r(BODY.hand), beyond(e, w, r(0.3)), r(BODY.hand) * 0.8),
            limb("th", hp, r(BODY.thigh[0]), k, r(BODY.thigh[1])),
            limb("cf", k, r(BODY.calf[0]), a, r(BODY.calf[1])),
            limb("ft", a, r(BODY.foot), beyond(k, a, r(0.5)), r(BODY.foot) * 0.9),
          ),
        ),
      ),
    ),
    // 뼈대 선과 관절 점: 자세를 읽는 보조라 옅게
    h(
      "g",
      { className: "mock-figure-bones" },
      bones.map((points, i) => h("path", { key: i, d: pathOf(points).slice(0, -1) })),
      joints.map(([x, y], i) => h("circle", { key: `j${i}`, cx: x, cy: y, r: 1.1 })),
    ),
  );
}

/**
 * 직전 10초 재생 자리.
 *  - live: "실시간" 탭을 둘지(사건 대응만. 사건 기록은 false)
 *  - expired: 보존 기간이 지나 재생할 것이 없음(사건 기록)
 */
export function Player({ tick, live = true, expired = false }) {
  const [tab, setTab] = useState("clip");
  const [cam, setCam] = useState("거실");
  const [playing, setPlaying] = useState(true);
  const at = playing ? tick % 11 : 4;
  return h(
    "section",
    { className: "mock-card", "aria-label": "영상" },
    !live
      ? h("h2", null, "낙상 직전 10초")
      : h(
      "div",
      { className: "mock-tabs", role: "tablist" },
      h("button", { type: "button", role: "tab", "aria-selected": tab === "clip", onClick: () => setTab("clip") }, "직전 10초"),
      h("button", { type: "button", role: "tab", "aria-selected": tab === "live", onClick: () => setTab("live") }, "실시간"),
    ),
    expired
      ? h("div", { className: "mock-player mock-player-live" }, h("strong", null, "보존 기간이 지났습니다"), h("span", null, "직전 10초 좌표는 보존 기간까지만 볼 수 있습니다"))
      : tab === "clip"
      ? h(
          "div",
          { className: "mock-player" },
          h("span", { className: "mock-player-tag" }, `${cam} · 낙상 직전 10초 · 반복`),
          // 시안: 거실 카메라는 옆에서 본 모습, 안방 카메라는 위에서 비스듬히 본 모습
          h(Figure, { pose: cam === "거실" ? "side" : "top" }),
          h(
            "div",
            { className: "mock-player-ctl" },
            h("button", { type: "button", "aria-label": playing ? "일시정지" : "재생", onClick: () => setPlaying((v) => !v) }, playing ? h(PauseIcon) : h(PlayIcon)),
            h("span", null, `0:${String(at).padStart(2, "0")}`),
            h("div", { className: "mock-player-track", "aria-hidden": true }, h("span", { style: { width: `${at * 10}%` } })),
            h("span", null, "0:10"),
            h("button", { type: "button", "aria-label": "다시 보기" }, h(ReplayIcon)),
          ),
        )
      : h("div", { className: "mock-player mock-player-live" }, h("strong", null, "실시간 (P1)"), h("span", null, "저장되지 않는 실시간 영상 · 남은 열람 9:12"), h("span", null, "10분 연장은 사건당 3번까지")),
    expired ? null : h(
      "div",
      { className: "mock-cams", role: "group", "aria-label": "카메라" },
      ["거실", "안방"].map((name) => h("button", { key: name, type: "button", "aria-pressed": cam === name, onClick: () => setCam(name) }, name)),
    ),
  );
}

/** 조치 확인(ST-021). 이름을 가장 크게, 고른 조치, 종료 수단, 메모, 취소·확인. */
export const SHEET_OUT_MS = 260;
export function Sheet({ button, onCancel, onConfirm }) {
  const [means, setMeans] = useState(null);
  const [closing, setClosing] = useState(false);
  const ready = !button.means || means !== null;
  // 닫히는 움직임이 끝난 뒤에 창을 없앱니다. 움직임을 줄인 설정이면 바로 닫습니다.
  const close = (after) => {
    if (closing) return;
    if (globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches) return after();
    setClosing(true);
    globalThis.setTimeout(after, SHEET_OUT_MS);
  };
  return h(
    "div",
    { className: `mock-sheet-back${closing ? " closing" : ""}`, onClick: (e) => e.target === e.currentTarget && close(onCancel) },
    h(
      "section",
      { className: `mock-sheet mock-tone-${button.tone}`, role: "dialog", "aria-modal": true, "aria-label": "조치 확인" },
      h("p", { className: "mock-sheet-name" }, `${PERSON.name} 님`),
      h("p", { className: "mock-sheet-act" }, button.confirm),
      // "직접 대응"은 버튼 이름에서 "출동"이 빠져 여기서 풀어 씁니다(명세 ST-021, 팀장 결정 12/4)
      button.detail ? h("p", { className: "mock-sheet-detail" }, button.detail) : null,
      button.means
        ? h(
            "div",
            { className: "mock-field" },
            h("span", null, "어떻게 확인했나요?"),
            h("div", { className: "mock-picks" }, ["화면만 보고", "전화", "방문"].map((m) => h("button", { key: m, type: "button", "aria-pressed": means === m, onClick: () => setMeans(m) }, m))),
          )
        : null,
      h("label", { className: "mock-field" }, h("span", null, "메모(선택, 200자)"), h("textarea", { maxLength: 200, placeholder: "남길 내용이 있으면 적어 주세요" })),
      h(
        "div",
        { className: "mock-actions-row" },
        h("button", { type: "button", className: "mock-act gray", onClick: () => close(onCancel) }, "취소"),
        h("button", { type: "button", className: `mock-act wide ${button.cls}`, disabled: !ready, onClick: () => close(onConfirm) }, "확인"),
      ),
    ),
  );
}
