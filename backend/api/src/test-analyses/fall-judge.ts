import { LANDMARK_COUNT } from "@ai-care/contracts";
import type { DetectionConfig } from "@ai-care/shared";

// 검증용 영상 분석(F-DET-09, 이슈 #195)의 서버 판정. 감지 앱(Kotlin) `apps/detector-android/.../detect/judge/`의
// FallJudge·BodyMeasure·MotionTrack·BodyLength·PostureClassifier·FallScore를 같은 순서·같은 식으로 옮겼습니다.
// 카메라·기기 시계를 쓰지 않아 같은 좌표를 넣으면 늘 같은 결과가 나옵니다. 하나를 고치면 다른 쪽도 고칩니다.
// 사건 클립(좌표 모으기)과 활동 요약용 이동량은 판정에 쓰지 않아 옮기지 않았습니다. 시간대 맥락 가점은 시각을 모르므로 더하지 않습니다(`isSleepHours` 모름).
// 명세 부록 B 67번(판정을 두 번 구현하지 않음)·보안 확인 12/9(#308 S5)와 어긋나 보안 확인 전입니다.

export type Posture = "STANDING" | "SITTING" | "LYING" | "UNKNOWN";

/** 좌표 한 점. 영상 세로 길이를 1로 본 좌표입니다(가로도 같은 단위). */
interface Point {
  x: number;
  y: number;
}

const dist = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);

type SideRef = "CENTER" | "LEFT" | "RIGHT";
const SIDE_REFS: SideRef[] = ["CENTER", "LEFT", "RIGHT"];

/** 좌우 한 쌍의 관절. 신뢰도가 기준보다 낮은 쪽은 null입니다. */
class SidePair {
  constructor(
    readonly left: Point | null,
    readonly right: Point | null,
  ) {}

  get isSeen(): boolean {
    return this.left !== null || this.right !== null;
  }

  at(ref: SideRef): Point | null {
    if (ref === "LEFT") return this.left;
    if (ref === "RIGHT") return this.right;
    return this.left && this.right ? { x: (this.left.x + this.right.x) / 2, y: (this.left.y + this.right.y) / 2 } : null;
  }

  /** `from`에서 움직인 만큼. 두 때에 모두 보이는 같은 점끼리만 견줍니다. */
  shiftFrom(from: SidePair): Point | null {
    for (const ref of SIDE_REFS) {
      const a = from.at(ref);
      const b = this.at(ref);
      if (a && b) return { x: b.x - a.x, y: b.y - a.y };
    }
    return null;
  }

  anyPoint(): Point {
    for (const ref of SIDE_REFS) {
      const p = this.at(ref);
      if (p) return p;
    }
    throw new Error("보이는 쪽이 없습니다.");
  }

  fillFrom(other: SidePair): SidePair {
    return new SidePair(this.left ?? other.left, this.right ?? other.right);
  }
}

/** 두 관절을 이을 때의 차례: 가운데끼리 → 같은 쪽끼리 → 같은 쪽이 없을 때만 엇갈린 쪽 */
const LINKS: [SideRef, SideRef][] = [
  ["CENTER", "CENTER"],
  ["LEFT", "LEFT"],
  ["RIGHT", "RIGHT"],
  ["LEFT", "RIGHT"],
  ["RIGHT", "LEFT"],
];

function linkWith(a: SidePair, b: SidePair, refs: [SideRef, SideRef]): [Point, Point] | null {
  const from = a.at(refs[0]);
  const to = b.at(refs[1]);
  return from && to ? [from, to] : null;
}

function link(a: SidePair, b: SidePair): [Point, Point] | null {
  for (const refs of LINKS) {
    const found = linkWith(a, b, refs);
    if (found) return found;
  }
  return null;
}

/** 몸통(엉덩이 → 어깨)이 수직에서 기운 각도. 곧게 서면 0, 누우면 90 */
const torsoDegOf = (shoulder: Point, hip: Point): number => (Math.atan2(Math.abs(shoulder.x - hip.x), hip.y - shoulder.y) * 180) / Math.PI;

/** 어깨와 엉덩이의 위치 */
class BodyPosition {
  constructor(
    readonly shoulder: SidePair,
    readonly hip: SidePair,
  ) {}

  /** 이동량: 어깨와 엉덩이가 `from`에서 움직인 거리의 평균 ÷ 신체 길이. 견줄 같은 점이 없으면 null */
  movementFrom(from: BodyPosition, bodyLength: number): number | null {
    const moves = [this.shoulder.shiftFrom(from.shoulder), this.hip.shiftFrom(from.hip)]
      .filter((p): p is Point => p !== null)
      .map((p) => Math.hypot(p.x, p.y) / bodyLength);
    return moves.length === 0 ? null : moves.reduce((a, b) => a + b, 0) / moves.length;
  }

  fillFrom(other: BodyPosition): BodyPosition {
    return new BodyPosition(this.shoulder.fillFrom(other.shoulder), this.hip.fillFrom(other.hip));
  }
}

/** 한 프레임에서 잰 몸의 위치와 크기 */
class BodyMeasure {
  private readonly torso: [Point, Point];
  readonly torsoDeg: number;

  constructor(
    readonly shoulder: SidePair,
    readonly hip: SidePair,
    readonly knee: SidePair,
    readonly ankle: SidePair,
    readonly boxWidth: number,
    readonly boxHeight: number,
  ) {
    const torso = link(shoulder, hip);
    if (!torso) throw new Error("어깨와 엉덩이가 각각 한쪽은 보여야 합니다.");
    this.torso = torso;
    this.torsoDeg = torsoDegOf(torso[0], torso[1]);
  }

  get torsoLength(): number {
    return dist(this.torso[0], this.torso[1]);
  }

  get shoulderToAnkle(): number | null {
    const l = link(this.shoulder, this.ankle);
    return l ? dist(l[0], l[1]) : null;
  }

  get thighVerticalRatio(): number | null {
    const l = link(this.hip, this.knee);
    if (!l) return null;
    const len = dist(l[0], l[1]);
    return len > 0 ? (l[1].y - l[0].y) / len : null;
  }

  get position(): BodyPosition {
    return new BodyPosition(this.shoulder, this.hip);
  }

  get isLandscape(): boolean {
    return this.boxWidth > this.boxHeight;
  }

  get isPortrait(): boolean {
    return this.boxHeight > this.boxWidth;
  }

  /** `from`에서 바뀐 몸통 각도. 두 프레임에 모두 보이는 같은 점끼리 잽니다. */
  torsoDegChangeFrom(from: BodyMeasure): number | null {
    for (const refs of LINKS) {
      const a = linkWith(from.shoulder, from.hip, refs);
      const b = linkWith(this.shoulder, this.hip, refs);
      if (a && b) return torsoDegOf(b[0], b[1]) - torsoDegOf(a[0], a[1]);
    }
    return null;
  }
}

/** MediaPipe 관절 번호(contracts `POSE_LANDMARKS`의 자리) */
const J = { LEFT_SHOULDER: 11, RIGHT_SHOULDER: 12, LEFT_HIP: 23, RIGHT_HIP: 24, LEFT_KNEE: 25, RIGHT_KNEE: 26, LEFT_ANKLE: 27, RIGHT_ANKLE: 28 } as const;
const JOINT_COUNT = LANDMARK_COUNT;

export type LandmarkTuple = readonly [number, number, number, number];

export interface PoseFrame {
  /** 관절 33개 `[x, y, z, 신뢰도]` */
  landmarks: readonly LandmarkTuple[];
  imageWidth: number;
  imageHeight: number;
  timestampMs: number;
}

/** 사람이 없거나 어깨가 둘 다 또는 엉덩이가 둘 다 신뢰도 `minConfidence`보다 낮으면 null(`UNKNOWN`) */
function measureOf(frame: PoseFrame, minConfidence: number): BodyMeasure | null {
  if (frame.landmarks.length !== JOINT_COUNT || frame.imageWidth <= 0 || frame.imageHeight <= 0) return null;
  const aspect = frame.imageWidth / frame.imageHeight;
  const point = (joint: number): Point => {
    const lm = frame.landmarks[joint] as LandmarkTuple;
    return { x: lm[0] * aspect, y: lm[1] };
  };
  const seen = (joint: number): Point | null => ((frame.landmarks[joint] as LandmarkTuple)[3] >= minConfidence ? point(joint) : null);
  const shoulder = new SidePair(seen(J.LEFT_SHOULDER), seen(J.RIGHT_SHOULDER));
  const hip = new SidePair(seen(J.LEFT_HIP), seen(J.RIGHT_HIP));
  if (!shoulder.isSeen || !hip.isSeen) return null;
  const points = Array.from({ length: JOINT_COUNT }, (_, i) => point(i));
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  return new BodyMeasure(
    shoulder,
    hip,
    new SidePair(seen(J.LEFT_KNEE), seen(J.RIGHT_KNEE)),
    new SidePair(seen(J.LEFT_ANKLE), seen(J.RIGHT_ANKLE)),
    Math.max(...xs) - Math.min(...xs),
    Math.max(...ys) - Math.min(...ys),
  );
}

/** 판정에 쓰는 설정값(snake_case 설정 파일의 구역·키 그대로) */
export interface JudgeRules {
  lying: Pick<DetectionConfig["lying"], "torso_angle_deg" | "still_move_ratio">;
  posture: Pick<DetectionConfig["posture"], "standing_torso_deg" | "standing_thigh_ratio" | "vote_window_sec" | "min_landmark_confidence">;
  fall: Pick<
    DetectionConfig["fall"],
    | "score_threshold"
    | "hip_drop_window_sec"
    | "hip_drop_ratio"
    | "torso_change_deg"
    | "torso_change_window_sec"
    | "still_after_lying_sec"
    | "weight_hip_drop"
    | "weight_torso_change"
    | "weight_box_flip"
    | "weight_still"
    | "require_lying"
  >;
  alert: Pick<DetectionConfig["alert"], "still_confirm_sec" | "recovery_hold_sec">;
}

const MS_PER_SEC = 1000;
const secToMs = (sec: number): number => Math.round(sec * MS_PER_SEC);

/**
 * 서버로 보내는 특징값의 자릿수(소수 둘째 자리, 반올림은 절댓값이 커지는 쪽). 판정도 이 값으로만 합니다.
 * 0.005 미만은 어차피 0.00이 됩니다. 아주 작은 값은 글자가 `1e-7`처럼 지수 표기가 되어 아래 변환이 `NaN`을 내므로 먼저 0으로 돌려보냅니다(`-0`도 피함).
 */
export function roundFeature(value: number): number {
  if (!(Math.abs(value) >= 0.005)) return 0;
  const sign = value < 0 ? -1 : 1;
  return sign * Number(`${Math.round(Number(`${Math.abs(value)}e2`))}e-2`);
}

// 03 F-DET-01 "계산 기준" 표가 용어의 정의로 적은 숫자입니다(설정 키가 없음. 감지 앱 BodyLength.kt와 같음).
const BODY_LENGTH_WINDOW_MS = 10 * 60 * 1000;
const TORSO_TO_BODY_RATIO = 2.6;

class SlidingMax {
  private kept: [number, number][] = [];
  constructor(private readonly windowMs: number) {}

  add(atMs: number, value: number): void {
    while (this.kept.length > 0 && (this.kept.at(-1) as [number, number])[1] <= value) this.kept.pop();
    this.kept.push([atMs, value]);
  }

  max(nowMs: number): number | null {
    while (this.kept.length > 0 && (this.kept[0] as [number, number])[0] < nowMs - this.windowMs) this.kept.shift();
    return this.kept[0]?.[1] ?? null;
  }
}

/** 신체 길이: 최근 10분 동안 본 어깨~발목 거리의 최댓값. 서 있는 모습을 본 적이 없으면 몸통 길이 최댓값의 2.6배 */
class BodyLength {
  private readonly standing = new SlidingMax(BODY_LENGTH_WINDOW_MS);
  private readonly torso = new SlidingMax(BODY_LENGTH_WINDOW_MS);

  update(atMs: number, body: BodyMeasure, posture: Posture): number | null {
    if (posture === "STANDING") {
      const s = body.shoulderToAnkle;
      if (s !== null) this.standing.add(atMs, s);
    }
    this.torso.add(atMs, body.torsoLength);
    const standing = this.standing.max(atMs);
    const torso = this.torso.max(atMs);
    const length = standing ?? (torso !== null ? torso * TORSO_TO_BODY_RATIO : null);
    return length !== null && length > 0 ? length : null;
  }
}

function classify(rules: JudgeRules, body: BodyMeasure | null): Posture {
  if (body === null) return "UNKNOWN";
  if (body.torsoDeg >= rules.lying.torso_angle_deg) return body.isLandscape ? "LYING" : "UNKNOWN";
  const ratio = body.thighVerticalRatio;
  const isStanding = body.torsoDeg < rules.posture.standing_torso_deg && ratio !== null && ratio >= rules.posture.standing_thigh_ratio;
  return isStanding ? "STANDING" : "SITTING";
}

/** 최근 `posture.vote_window_sec` 동안 가장 많이 나온 자세. 같은 수이면 더 최근 자세 */
class PostureVote {
  private recent: [number, Posture][] = [];
  constructor(private readonly windowSec: number) {}

  add(atMs: number, posture: Posture): Posture {
    this.recent.push([atMs, posture]);
    while ((this.recent[0] as [number, Posture])[0] < atMs - secToMs(this.windowSec)) this.recent.shift();
    const counts = new Map<Posture, number>();
    for (const [, p] of this.recent) counts.set(p, (counts.get(p) ?? 0) + 1);
    const most = Math.max(...counts.values());
    for (let i = this.recent.length - 1; i >= 0; i -= 1) {
      const p = (this.recent[i] as [number, Posture])[1];
      if (counts.get(p) === most) return p;
    }
    return posture;
  }
}

export interface FallMotion {
  hipDropSpeed: number;
  torsoChangeDeg: number;
  torsoChangeSec: number;
  isBoxFlipped: boolean;
}

function strongest(a: FallMotion, b: FallMotion): FallMotion {
  const torso = b.torsoChangeDeg > a.torsoChangeDeg ? b : a;
  return {
    hipDropSpeed: Math.max(a.hipDropSpeed, b.hipDropSpeed),
    torsoChangeDeg: torso.torsoChangeDeg,
    torsoChangeSec: torso.torsoChangeSec,
    isBoxFlipped: a.isBoxFlipped || b.isBoxFlipped,
  };
}

interface Sample {
  atMs: number;
  body: BodyMeasure;
  posture: Posture;
  hipY: number;
  torsoDeg: number;
  hipDropSpeed: number;
}

const middle = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] as number;

function median(points: Point[]): Point | null {
  return points.length === 0 ? null : { x: middle(points.map((p) => p.x)), y: middle(points.map((p) => p.y)) };
}

/** 사람이 보인 프레임의 움직임 기록. 하강, 각도 변화, 박스 전환, 위치를 시간 기준으로 잽니다. */
class MotionTrack {
  private samples: Sample[] = [];
  private readonly hipWindowMs: number;
  private readonly fallWindowMs: number;
  private readonly voteWindowMs: number;
  private readonly keepMs: number;

  constructor(private readonly rules: JudgeRules) {
    this.hipWindowMs = secToMs(rules.fall.hip_drop_window_sec);
    this.fallWindowMs = secToMs(rules.fall.torso_change_window_sec);
    this.voteWindowMs = secToMs(rules.posture.vote_window_sec);
    this.keepMs = Math.max(this.hipWindowMs, this.fallWindowMs, this.voteWindowMs);
  }

  add(atMs: number, body: BodyMeasure, posture: Posture, bodyLength: number): void {
    const hipY = this.follow(
      0,
      (s) => s.hipY,
      (prev) => body.hip.shiftFrom(prev.hip)?.y ?? null,
      (prev) => body.hip.anyPoint().y - prev.hip.anyPoint().y,
    );
    const torsoDeg = this.follow(
      body.torsoDeg,
      (s) => s.torsoDeg,
      (prev) => body.torsoDegChangeFrom(prev),
      (prev) => body.torsoDeg - prev.torsoDeg,
    );
    const before = this.hipYAt(atMs - this.hipWindowMs, atMs, hipY);
    const dropSpeed = before === null ? 0 : (hipY - before) / bodyLength / this.rules.fall.hip_drop_window_sec;
    this.samples.push({ atMs, body, posture, hipY, torsoDeg, hipDropSpeed: roundFeature(dropSpeed) });
    // 구간 시작 바로 앞 표본 하나는 남겨 구간 시작의 높이를 잇는 데 씁니다.
    while (this.samples.length > 1 && (this.samples[1] as Sample).atMs <= atMs - this.keepMs) this.samples.shift();
  }

  /** 같은 점을 견줄 수 있는 가장 가까운 앞 표본에서 이어 갑니다. 없으면 바로 앞 표본과 서로 다른 쪽 점으로 견줍니다. */
  private follow(first: number, value: (s: Sample) => number, change: (prev: BodyMeasure) => number | null, crossChange: (prev: BodyMeasure) => number): number {
    const last = this.samples.at(-1);
    if (!last) return first;
    for (let i = this.samples.length - 1; i >= 0; i -= 1) {
      const sample = this.samples[i] as Sample;
      const c = change(sample.body);
      if (c !== null) return value(sample) + c;
    }
    return value(last) + crossChange(last.body);
  }

  /** `atMs`의 엉덩이 높이. 앞뒤 표본 사이를 이어 구합니다. */
  private hipYAt(atMs: number, nextMs: number, nextY: number): number | null {
    let index = -1;
    for (let i = this.samples.length - 1; i >= 0; i -= 1) {
      if ((this.samples[i] as Sample).atMs <= atMs) {
        index = i;
        break;
      }
    }
    if (index < 0) return null;
    const before = this.samples[index] as Sample;
    const after = this.samples[index + 1];
    const [afterMs, afterY] = after ? [after.atMs, after.hipY] : [nextMs, nextY];
    const ratio = (atMs - before.atMs) / (afterMs - before.atMs);
    return before.hipY + (afterY - before.hipY) * ratio;
  }

  /** 지금 프레임까지 `fall.torso_change_window_sec` 안의 동작 */
  motion(now: number): FallMotion | null {
    const window = this.samples.filter((s) => s.atMs >= now - this.fallWindowMs);
    if (window.length === 0) return null;
    let changeDeg = 0;
    let changeMs = 0;
    let upright: Sample | null = null;
    let hasPortrait = false;
    let isFlipped = false;
    for (const sample of window) {
      if (upright) {
        const deg = sample.torsoDeg - upright.torsoDeg;
        if (deg > changeDeg) {
          changeDeg = deg;
          changeMs = sample.atMs - upright.atMs;
        }
      }
      // 이미 누워 있던 사람의 관절이 한순간 튄 것을 낙상으로 보지 않도록, 누움이 아닌 자세에서 시작한 변화만 셉니다.
      if (sample.posture !== "LYING" && (upright === null || sample.torsoDeg <= upright.torsoDeg)) upright = sample;
      isFlipped = isFlipped || (hasPortrait && sample.body.isLandscape);
      hasPortrait = hasPortrait || sample.body.isPortrait;
    }
    return {
      hipDropSpeed: Math.max(...window.map((s) => s.hipDropSpeed)),
      torsoChangeDeg: roundFeature(changeDeg),
      torsoChangeSec: roundFeature(changeMs / MS_PER_SEC),
      isBoxFlipped: isFlipped,
    };
  }

  /** 자세 다수결과 같은 구간의 가운데 값 위치. 한 프레임이 튀어도 움직인 것으로 보지 않습니다. */
  position(now: number): BodyPosition | null {
    const recent = this.samples.filter((s) => s.atMs >= now - this.voteWindowMs).map((s) => s.body);
    if (recent.length === 0) return null;
    const pick = (f: (b: BodyMeasure) => Point | null): Point[] => recent.map(f).filter((p): p is Point => p !== null);
    return new BodyPosition(
      new SidePair(median(pick((b) => b.shoulder.left)), median(pick((b) => b.shoulder.right))),
      new SidePair(median(pick((b) => b.hip.left)), median(pick((b) => b.hip.right))),
    );
  }
}

export interface JudgeFeatures {
  hipDropSpeed: number;
  torsoAngleChangeDeg: number;
  torsoAngleChangeSec: number;
  boxRatioFlipped: boolean;
  stillSec: number;
}

export interface FallDetection {
  candidateAtMs: number;
  confirmedAtMs: number;
  score: number;
  features: JudgeFeatures;
}

/** 확인 중인 낙상 후보 하나 */
class Candidate {
  lastSeenMs: number;
  uprightSinceMs: number | null = null;
  hasRisenAfterLying = false;
  private hasLain = false;
  private stillSinceMs: number | null = null;
  private stillPosition: BodyPosition | null = null;
  private best: FallMotion | null = null;

  constructor(
    private readonly rules: JudgeRules,
    readonly startedMs: number,
    readonly isPostureOnly = false,
  ) {
    this.lastSeenMs = startedMs;
  }

  isWithinFallWindow(now: number): boolean {
    return now - this.startedMs <= secToMs(this.rules.fall.torso_change_window_sec);
  }

  collect(motion: FallMotion): void {
    this.best = this.best ? strongest(this.best, motion) : motion;
  }

  /** 무동작을 세기 시작한 자리에 그대로 있는지. 견줄 같은 관절이 없으면 null */
  isStillAt(position: BodyPosition | null, length: number | null): boolean | null {
    const from = this.stillPosition;
    if (!from) return false;
    if (position === null || length === null) return null;
    const moved = position.movementFrom(from, length);
    return moved === null ? null : moved < this.rules.lying.still_move_ratio;
  }

  lie(now: number, position: BodyPosition | null, isStill: boolean): void {
    this.uprightSinceMs = null;
    this.hasLain = true;
    if (isStill) {
      this.stillPosition = (position ? this.stillPosition?.fillFrom(position) : undefined) ?? this.stillPosition;
    } else {
      this.stillPosition = position;
      this.stillSinceMs = position ? now : null;
    }
  }

  stopLying(): void {
    this.hasRisenAfterLying = this.hasRisenAfterLying || this.hasLain;
    this.stillSinceMs = null;
    this.stillPosition = null;
  }

  stillSec(now: number): number {
    return this.stillSinceMs === null ? 0 : roundFeature((now - this.stillSinceMs) / MS_PER_SEC);
  }

  features(stillSec: number): JudgeFeatures {
    // 자세만 본 후보(`fall.require_lying`이 `false`)는 넘어지는 동작이 없으면 동작 특징값이 모두 0입니다.
    const motion = this.best ?? { hipDropSpeed: 0, torsoChangeDeg: 0, torsoChangeSec: 0, isBoxFlipped: false };
    return {
      hipDropSpeed: motion.hipDropSpeed,
      torsoAngleChangeDeg: motion.torsoChangeDeg,
      torsoAngleChangeSec: motion.torsoChangeSec,
      boxRatioFlipped: motion.isBoxFlipped,
      stillSec,
    };
  }
}

/** 의심 점수(03 F-DET-02 표). 시간대 맥락 가점은 더하지 않습니다. */
export function scoreOf(rules: JudgeRules, f: JudgeFeatures): number {
  const { fall } = rules;
  let sum = 0;
  if (f.hipDropSpeed > fall.hip_drop_ratio / fall.hip_drop_window_sec) sum += fall.weight_hip_drop;
  if (f.torsoAngleChangeDeg >= fall.torso_change_deg && f.torsoAngleChangeSec <= fall.torso_change_window_sec) sum += fall.weight_torso_change;
  if (f.boxRatioFlipped) sum += fall.weight_box_flip;
  if (f.stillSec > fall.still_after_lying_sec) sum += fall.weight_still;
  return sum;
}

/** 자세 추출 결과만으로 낙상을 판정합니다(03 F-DET-01·02). 프레임은 시각이 늘어나는 차례로 `onFrame`에 넣습니다. */
export class FallJudge {
  private readonly vote: PostureVote;
  private readonly bodyLength = new BodyLength();
  private readonly track: MotionTrack;
  private lastFrameMs: number | null = null;
  private candidate: Candidate | null = null;
  /** `fall.require_lying`이 `false`일 때 확정한 뒤 아직 일어서지 않았는지 */
  private isWaitingUpright = false;
  private standingSinceMs: number | null = null;

  constructor(private readonly rules: JudgeRules) {
    this.vote = new PostureVote(rules.posture.vote_window_sec);
    this.track = new MotionTrack(rules);
  }

  /** 시각이 앞 프레임보다 늦지 않은 프레임은 버립니다. 이 프레임에서 낙상을 확정하면 그 결과를 돌려줍니다. */
  onFrame(frame: PoseFrame): FallDetection | null {
    const now = frame.timestampMs;
    if (this.lastFrameMs !== null && now <= this.lastFrameMs) return null;
    this.lastFrameMs = now;

    const body = measureOf(frame, this.rules.posture.min_landmark_confidence);
    const rawPosture = classify(this.rules, body);
    const posture = this.vote.add(now, rawPosture);
    const length = body ? this.bodyLength.update(now, body, rawPosture) : null;

    this.updateUpright(now, posture);
    if (body !== null && length !== null) {
      this.track.add(now, body, posture, length);
      this.startCandidateIfFalling(now);
      this.startCandidateIfDown(now, posture);
    }
    return this.updateCandidate(now, posture, length);
  }

  private startCandidateIfFalling(now: number): void {
    const current = this.candidate;
    // 확인 중인 후보는 그대로 둡니다. 누웠다가 일어난 뒤 다시 넘어진 때와, 자세만 본 후보 중에 넘어지는 동작이 나온 때만 새 낙상으로 바꿉니다.
    if (current && !current.isPostureOnly && !(current.hasRisenAfterLying && !current.isWithinFallWindow(now))) return;
    const motion = this.track.motion(now);
    if (!motion) return;
    const { fall } = this.rules;
    const isHipDropped = motion.hipDropSpeed > fall.hip_drop_ratio / fall.hip_drop_window_sec;
    const isTorsoChanged = motion.torsoChangeDeg >= fall.torso_change_deg && motion.torsoChangeSec <= fall.torso_change_window_sec;
    if (isHipDropped && isTorsoChanged) this.candidate = new Candidate(this.rules, now);
  }

  /** `fall.require_lying`이 `false`일 때만: 후보가 없고 서 있지 않은 자세면 자세만 본 후보를 만듭니다. */
  private startCandidateIfDown(now: number, posture: Posture): void {
    if (this.rules.fall.require_lying || this.candidate || this.isWaitingUpright || posture === "UNKNOWN" || !this.isDown(posture)) return;
    this.candidate = new Candidate(this.rules, now, true);
  }

  /** 확정 뒤 선 자세가 `alert.recovery_hold_sec` 이상 이어지면 다시 자세만 본 후보를 만들 수 있게 합니다. */
  private updateUpright(now: number, posture: Posture): void {
    if (posture === "UNKNOWN") return;
    if (posture === "STANDING") {
      this.standingSinceMs ??= now;
      if (now - this.standingSinceMs >= secToMs(this.rules.alert.recovery_hold_sec)) this.isWaitingUpright = false;
    } else {
      this.standingSinceMs = null;
    }
  }

  /** 무동작 확인에 넣는 자세. `require_lying`이 참이면 `LYING`만, 거짓이면 `STANDING`이 아닌 자세 */
  private isDown(posture: Posture): boolean {
    return this.rules.fall.require_lying ? posture === "LYING" : posture !== "STANDING";
  }

  private updateCandidate(now: number, posture: Posture, length: number | null): FallDetection | null {
    const current = this.candidate;
    if (!current) return null;
    if (current.isWithinFallWindow(now)) {
      const motion = this.track.motion(now);
      if (motion) current.collect(motion);
    }
    if (posture === "UNKNOWN") return null;
    const wasUnseenLong = now - current.lastSeenMs >= secToMs(this.rules.alert.still_confirm_sec);
    current.lastSeenMs = now;
    if (!this.isDown(posture)) {
      if (wasUnseenLong) {
        this.candidate = null;
      } else {
        this.recover(current, now);
      }
      return null;
    }
    const position = this.track.position(now);
    const isStill = current.isStillAt(position, length);
    if (wasUnseenLong && isStill !== true) {
      // 오래 보이지 않다가 다른 자리에 누워 있으면 그 낙상이 이어진 것으로 볼 수 없습니다.
      this.candidate = null;
      return null;
    }
    current.lie(now, position, isStill !== false);
    return this.confirm(current, now);
  }

  private recover(current: Candidate, now: number): void {
    current.stopLying();
    current.uprightSinceMs ??= now;
    if (now - current.uprightSinceMs >= secToMs(this.rules.alert.recovery_hold_sec)) this.candidate = null;
  }

  private confirm(current: Candidate, now: number): FallDetection | null {
    const { fall, alert } = this.rules;
    const stillSec = current.stillSec(now);
    if (stillSec < alert.still_confirm_sec) return null;
    const features = current.features(stillSec);
    const total = scoreOf(this.rules, features);
    const threshold = fall.score_threshold;
    // `fall.require_lying`이 거짓이면 점수가 모자라도 무동작 기준 시간을 '넘은' 첫 프레임에 확정합니다.
    const isPostureEnough = !fall.require_lying && stillSec > alert.still_confirm_sec;
    if (threshold !== null && threshold !== undefined && (total >= threshold || isPostureEnough)) {
      this.candidate = null;
      this.isWaitingUpright = !fall.require_lying;
      return { candidateAtMs: current.startedMs, confirmedAtMs: now, score: total, features };
    }
    // "누운 뒤 움직임 적음"은 기준 시간을 '넘어야' 점수가 붙어서, 무동작 확인이 막 끝난 프레임에는 아직 빠져 있을 수 있습니다.
    if (fall.require_lying && stillSec > fall.still_after_lying_sec) this.candidate = null;
    return null;
  }
}

/** 좌표 프레임 전체를 판정해 처음 확정한 낙상을 돌려줍니다. 없으면 null */
export function judgeFrames(rules: JudgeRules, frames: readonly PoseFrame[]): FallDetection | null {
  const judge = new FallJudge(rules);
  for (const frame of frames) {
    const detection = judge.onFrame(frame);
    if (detection) return detection;
  }
  return null;
}
