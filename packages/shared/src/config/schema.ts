import { z } from "zod";

// 설정 파일(config/detection.yaml)의 모양과 허용 범위. 키가 빠지거나 모르는 키가 있거나 범위를 벗어나면 실패합니다.
// 키 목록의 기준은 명세 01장 5 표입니다(표와 이 스키마가 같은지는 config.test.ts가 확인합니다).
// 값은 출발값이며 2주차 측정 뒤 설정 파일에서 고칩니다. 이 파일의 범위는 "말이 되는 값"의 한계일 뿐 기본값이 아닙니다.

const posInt = z.number().int().positive();
const posNum = z.number().positive();
const pct = z.number().int().min(1).max(100);
const weight = z.number().int().min(0).max(100);
const ratio = z.number().gt(0).lte(1);
/** 앱 버전 설정 값. Android `versionName`의 `주.부.수`이고 비어 있으면 `null`(검사하지 않음). 형식은 명세 1장 5·부록 B 257번 */
const nullableVersion = z
  .string()
  .regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, { message: "주.부.수 형식이어야 합니다" })
  .nullable();

const lyingShape = {
  torso_angle_deg: z.number().int().min(1).max(180),
  still_window_sec: posInt,
  still_move_ratio: ratio,
  baseline_ratio: posNum,
  baseline_days: posInt,
  floor_margin_ratio: ratio,
};
const lyingProfileShape = {
  floor_still_min: posInt,
  non_bedroom_still_min: posInt,
  daytime_still_min: posInt,
  sleep_still_min: posInt,
  after_recovery_still_min: posInt,
};

const alertShape = {
  send_retry_count: z.number().int().min(1).max(10),
  send_retry_delays_sec: z.array(posInt).min(1),
  escalation_hard_limit_sec: posInt.nullable(),
  recheck_stale_sec: posInt,
  recheck_summary_stale_sec: posInt,
  recovery_hold_sec: posInt,
  recovery_renotice_min: posInt,
  sweep_interval_sec: posInt,
  sweep_batch_size: posInt,
  sweep_max_batches: posInt,
  resume_limit_hour: posInt,
  call_retry_safety_sec: posInt,
  stale_message_min: posInt,
  fcm_timeout_sec: posInt,
  mock119_timeout_sec: posInt,
  push_fail_window_min: posInt,
  push_fail_rate_pct: pct,
  unobserved_confirm_sec: posInt,
  unobserved_action_sec: posInt,
  unobserved_release_sec: posInt,
  unobserved_check_interval_sec: posInt,
  unobserved_frame_gap_sec: posInt,
  call_hold_wait_min: posInt,
  call_hold_unreached_wait_sec: posInt,
  system_call_window_min: posInt,
  false_call_window_day: posInt,
  false_call_alert_count: posInt,
};
const alertProfileShape = {
  still_confirm_sec: posInt, // 낙상 후 무동작 확인. 시연 프로필만 짧게 둠 (#662)
  read_timeout_sec: posInt,
  action_timeout_sec: posInt,
  recheck_sec: posInt,
  push_ttl_sec: posInt,
  /** 대상자 한 명의 하루 자동 신고 상한(보안 SR-12). 시연 프로필만 크게 둠(#1164) */
  emergency_call_max_per_day: posInt,
  /** `system_call_window_min` 안의 시스템 전체 자동 신고 상한. 시연 프로필만 크게 둠(#1164) */
  system_call_max_count: posInt,
};

const aiShape = {
  retrain_interval_day: posInt,
  min_eval_per_label: posInt,
  max_dangerous_miss_rate: z.number().gte(0).lte(1),
};
const aiProfileShape = {
  min_train_samples: posInt,
  min_samples_per_label: posInt,
};

const fallShape = {
  score_threshold: pct,
  high_score_threshold: pct,
  clip_before_sec: posInt,
  /** 좌표 클립에서 넘어진 때 뒤의 길이(초). 클립은 앞 `clip_before_sec` + 뒤 이 값 (#785) */
  clip_after_sec: z.number().int().min(0),
  time_context_weight: weight,
  hip_drop_window_sec: posNum,
  hip_drop_ratio: ratio,
  torso_change_deg: z.number().int().min(1).max(180),
  torso_change_window_sec: posNum,
  weight_hip_drop: weight,
  weight_torso_change: weight,
  weight_box_flip: weight,
  weight_still: weight,
  /**
   * 낙상 후보 뒤 누움 조건을 볼지(F-DET-02, 01장 5, 부록 B 327번, #673). `false`이면 누움 조건 없이 무동작 확인으로 갑니다.
   * 실제로 쓰는 값은 민감도 묶음(`fall_sensitivity.presets`)이 정하고, 이 값은 묶음을 덮기 전의 공통 값입니다.
   */
  require_lying: z.boolean(),
};
const fallProfileShape = {
  still_after_lying_sec: posInt, // "누운 뒤 움직임 적음"의 기준 시간. 시연 프로필만 짧게 둠 (#662)
};

/**
 * 낙상 감지 민감도 묶음 이름(F-ADM-04, 01장 5, 부록 B 327번, #673). contracts `FallSensitivityPreset`과 같은 목록입니다.
 * `sit`은 시연(앉아도 감지) 전용이라 처음 값(`fall_sensitivity.default_preset`)이 될 수 없습니다.
 */
export const FALL_SENSITIVITY_PRESETS = ["sit", "high", "normal", "low"] as const;
export type FallSensitivityPresetName = (typeof FALL_SENSITIVITY_PRESETS)[number];

/** 묶음 하나가 정하는 일곱 키. 범위는 덮을 키(`fall.*`·`alert.still_confirm_sec`)의 범위 그대로입니다. */
const fallSensitivityPresetSchema = z.strictObject({
  fall: z.strictObject({
    hip_drop_window_sec: fallShape.hip_drop_window_sec,
    hip_drop_ratio: fallShape.hip_drop_ratio,
    torso_change_window_sec: fallShape.torso_change_window_sec,
    torso_change_deg: fallShape.torso_change_deg,
    still_after_lying_sec: fallProfileShape.still_after_lying_sec,
    require_lying: fallShape.require_lying,
  }),
  alert: z.strictObject({
    still_confirm_sec: alertProfileShape.still_confirm_sec,
  }),
});
export type FallSensitivityPresetValues = z.infer<typeof fallSensitivityPresetSchema>;

const fallSensitivitySchema = z.strictObject({
  default_preset: z.enum(FALL_SENSITIVITY_PRESETS),
  presets: z.strictObject({
    sit: fallSensitivityPresetSchema,
    high: fallSensitivityPresetSchema,
    normal: fallSensitivityPresetSchema,
    low: fallSensitivityPresetSchema,
  }),
});

const commonShape = {
  lying: z.strictObject(lyingShape),
  fall: z.strictObject(fallShape),
  posture: z.strictObject({
    standing_torso_deg: z.number().int().min(1).max(90),
    standing_thigh_ratio: ratio,
    vote_window_sec: posNum,
    min_landmark_confidence: z.number().gte(0).lte(1),
  }),
  alert: z.strictObject(alertShape),
  outbox: z.strictObject({
    poll_interval_sec: posNum,
    republish_after_sec: posNum,
    publish_timeout_sec: posNum,
  }),
  audit: z.strictObject({
    fallback_save_timeout_sec: posInt,
    fallback_alert_interval_min: posInt,
  }),
  /** 기기 보안 이벤트 몰림 알림 `DEVICE_SECURITY_EVENT_BURST`(02 F-OPS-05, 03 F-NTF-05, 부록 B 337번). 보안 확인 12/9(#308 S6 나), 키 이름은 `[제안]` */
  security: z.strictObject({
    /** 같은 기기의 보안 이벤트를 세는 시간(분) */
    device_event_burst_window_min: posInt,
    /** 그 시간 안에 이 횟수 이상이면 알림. 1이면 보안 이벤트마다 알리게 되어 2부터 받습니다. */
    device_event_burst_count: z.number().int().min(2),
  }),
  incident: z.strictObject({
    merge_window_sec: posInt,
    live_link_ttl_min: posInt,
    live_extend_max_count: posInt,
    skeleton_stream_fps: posInt,
    reopen_window_min: posInt,
    contact_view_after_close_min: posInt,
    contact_view_extend_min: posInt,
    contact_view_extend_max_count: posInt,
    dispatch_check_min: posInt,
    dispatch_reply_min: posInt,
  }),
  device: z.strictObject({
    heartbeat_interval_sec: posInt,
    landmark_batch_interval_min: posInt,
    inference_fps: posInt,
    thermal_fps_steps: z.array(posInt).min(1),
    offline_threshold_sec: posInt,
    offline_escalate_min: posInt,
    offline_repeat_hour: posInt,
    clock_skew_max_sec: posInt,
    config_poll_min: posInt,
    low_battery_pct: pct,
    high_temp_c: z.number().int().min(30).max(100),
    dark_warn_min: posInt,
    dark_luma_threshold: z.number().int().min(0).max(255),
    dark_confirm_sec: posInt,
    camera_fail_min: posInt,
    state_poll_sec: posInt,
    state_poll_incident_sec: posInt,
    incident_unreachable_stop_min: posInt,
    min_supported_app_version: nullableVersion,
  }),
  /** API 앞 프록시 단계 수(Fastify `trustProxy`). 운영은 ALB 한 단계(12/16 인프라 확인, #641) */
  http: z.strictObject({ trust_proxy_hops: posInt }),
  realtime: z.strictObject({ ws_ping_interval_sec: posInt }),
  /**
   * 실시간 열람. `video_width`·`video_height`·`video_fps`는 감지 앱의 영상 송출 화질이고 감지 설정 응답(`detection.live`)으로 갑니다 (F-LIVE-03 7번, 부록 B 365번, #1019).
   * `stream_resume_hold_sec`는 느려져 멈춘 송출을 다시 보내기 전의 지연이고 같은 응답으로 갑니다 (F-DET-07, 부록 B 366번, #1017).
   */
  live: z.strictObject({
    video_fallback_sec: posInt,
    ws_ticket_ttl_sec: posInt,
    video_width: posInt,
    video_height: posInt,
    video_fps: posInt,
    stream_resume_hold_sec: posInt,
  }),
  report: z.strictObject({
    daily_batch_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    daily_backfill_day: posInt,
    worker_concurrency: posInt,
    low_uptime_pct: pct,
    server_alive_interval_sec: posInt,
    server_down_gap_sec: posInt,
    llm_timeout_sec: posInt,
    generate_retry_count: posInt,
    resend_max_count: posInt,
    /** 보고서 메일 하루(KST) 상한과 그중 사건 보고서 몫 (T-41, #901). 몫은 상한보다 작아야 합니다. */
    mail_daily_limit: posInt,
    mail_incident_reserve: z.number().int().nonnegative(),
  }),
  /** 안부확인 소급 입력 기간(F-VLOG-02 `[제안]`, 01장 5, #398). 날 수이고 오늘부터 이만큼 전까지 입력할 수 있습니다. */
  visit_log: z.strictObject({ backdate_days: posInt }),
  upload: z.strictObject({
    pdf_max_mb: posInt,
    pdf_max_pages: posInt,
    /** 이 크기(pt) 이하 글자는 숨긴 글자로 보고 추출에서 뺌(보안 SR-03) */
    pdf_hidden_font_max_pt: posNum,
    /** 채우기 색 R·G·B가 모두 이 값 이상이면 흰 글씨로 보고 뺌(0~255, 보안 SR-03) */
    pdf_hidden_color_min: z.number().int().min(0).max(255),
  }),
  /** 규칙 기반 LLM 가드레일(보안 SR-03·SR-07) */
  guardrail: z.strictObject({
    /** 응답에 시스템 프롬프트의 한글이 이만큼 이어서 나오면 막음(공백·기호·영문 JSON 키는 빼고 셈) */
    prompt_leak_min_chars: posInt,
  }),
  help: z.strictObject({ request_max_per_hour: posInt, cancel_grace_sec: posInt }),
  auth: z.strictObject({
    access_token_ttl_min: posInt,
    refresh_token_ttl_day: posInt,
    admin_refresh_token_ttl_day: posInt,
    refresh_expiring_notice_day: posInt,
    refresh_reuse_grace_sec: posInt,
    session_max_day: posInt,
    login_fail_max_count: posInt,
    login_lock_min: posInt,
    inactive_warn_day: posInt,
    device_code_ttl_min: posInt,
    guardian_invite_ttl_hour: posInt,
    admin_code_ttl_min: posInt,
    admin_code_max_attempts: posInt,
    admin_code_resend_sec: posInt,
    /** 가입 API를 같은 IP에서 1분에 받는 최대 횟수. `[제안]` 보안 확인 전 (#641, 부록 B 27번) */
    signup_rate_per_min: posInt,
    /** 가입 횟수를 세는 Redis 응답을 기다리는 최대 시간(초). 넘으면 세지 않고 가입을 받음. `[제안]` 보안 확인 전 (#641, 부록 B 27번) */
    signup_rate_redis_timeout_sec: posInt,
    min_supported_version: nullableVersion,
    security_blocked_version: nullableVersion,
  }),
  retention: z.strictObject({
    offline_cache_day: posInt,
    draft_hour: posInt,
    clip_after_report_day: posInt,
    /** 사건 직전 10초 좌표의 최장 보관(사건 종료 뒤 날 수). `[제안]` 보안 확인 전 (#639) */
    clip_max_after_close_day: posInt,
    pdf_after_confirm_day: posInt,
    heartbeat_day: posInt,
    admin_code_after_expire_hour: posInt,
    deleted_user_anonymize_day: posInt,
  }),
  /**
   * 규칙이 놓친 낙상의 섀도 기록 전용 메시지 (03 F-DET-02, 07장 6, 부록 B 320번·부록 C, #612). `[제안]`, 보안 확인 전.
   * 서버는 `record_keep_day`(보존 정리)와 `model_sha256`(섀도 모델 받기 API, #651)을 읽습니다. 나머지 세 키는 감지 앱(#596)이 읽는 값이라 서버는 검사만 합니다.
   */
  shadow: z.strictObject({
    /** 모델 점수(0~1)가 이 값 이상이면 보냄 */
    record_threshold: ratio,
    record_min_interval_sec: posInt,
    record_max_per_day: posInt,
    record_keep_day: posInt,
    /**
     * 감지 앱이 받아 쓸 섀도 모델 파일의 SHA-256(16진수 소문자 64자). `null`이면 내려줄 모델이 없습니다(03 F-DET-02 "모델 파일", 06장 3-9, 부록 B 323번).
     * 감지 설정 응답의 `detection.shadow.modelSha256`(contracts `ShadowModelSha256`과 같은 형식)이고, 감지 값이라 설정 버전 해시에도 들어갑니다.
     */
    model_sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/, { message: "16진수 소문자 64자여야 합니다" })
      .nullable(),
  }),
  ai: z.strictObject(aiShape),
  chat: z.strictObject({
    chunk_max_chars: posInt,
    chunk_overlap_chars: z.number().int().min(0),
    top_k: posInt,
    ann_min_rows: posInt,
    llm_timeout_sec: posInt,
    rate_limit_per_min: posInt,
    max_concurrency: posInt,
  }),
  /** 관리자가 고르는 낙상 감지 민감도 묶음(F-ADM-04, #673). 묶음을 덮는 일은 `applyFallSensitivityPreset`이 합니다. */
  fall_sensitivity: fallSensitivitySchema,
};

/**
 * 운영 알림 재시도 값(`common.alert`의 세 키)의 모양. 설정 파일 전체가 틀려도 이 세 키만 따로 읽어
 * 설정값 이상 알림을 보낼 때 씁니다(#95). 범위는 위 `alertShape` 그대로입니다. 다른 키는 무시합니다.
 */
export const opsAlertPolicyConfigSchema = z.object({
  send_retry_count: alertShape.send_retry_count,
  send_retry_delays_sec: alertShape.send_retry_delays_sec,
  mock119_timeout_sec: alertShape.mock119_timeout_sec,
});

/** 프로필을 합친 뒤 `fall.*`의 모양. 지난 설정 버전의 보관 값을 다시 읽을 때도 씁니다(#95). */
export const fallConfigSchema = z.strictObject({ ...fallShape, ...fallProfileShape });

/** 프로필마다 달라지는 키. 파일의 `common`에는 두지 않고 `profiles.<이름>` 아래에만 둡니다. */
const profileSchema = z.strictObject({
  lying: z.strictObject(lyingProfileShape),
  fall: z.strictObject(fallProfileShape),
  alert: z.strictObject(alertProfileShape),
  ai: z.strictObject(aiProfileShape),
});

const commonFileSchema = z.strictObject({
  ...commonShape,
});

// 프로필을 늘리거나 값 형식(숫자·문자열·불리언·숫자 목록·`null` 밖의 문자열 목록·객체 등)을 더하면
// 설정값 조회 계약(`packages/contracts/src/settings/index.ts`의 `DetectionProfile`·`DetectionSettingValue`)도 함께 고칩니다.
// 어긋나면 API가 기동 때 멈춥니다(`backend/api/src/settings`, #198).
export const PROFILE_NAMES = ["operation", "demo"] as const;
export type ProfileName = (typeof PROFILE_NAMES)[number];

export const fileSchema = z.strictObject({
  profile: z.enum(PROFILE_NAMES),
  common: commonFileSchema,
  profiles: z.strictObject({ operation: profileSchema, demo: profileSchema }),
});

/** 프로필을 합친 뒤의 설정. 코드는 이 모양으로만 읽습니다. */
export const configSchema = z
  .strictObject({
    lying: z.strictObject({ ...lyingShape, ...lyingProfileShape }),
    fall: fallConfigSchema,
    posture: commonShape.posture,
    alert: z.strictObject({ ...alertShape, ...alertProfileShape }),
    outbox: commonShape.outbox,
    audit: commonShape.audit,
    security: commonShape.security,
    incident: commonShape.incident,
    device: commonShape.device,
    http: commonShape.http,
    realtime: commonShape.realtime,
    live: commonShape.live,
    report: commonShape.report,
    visit_log: commonShape.visit_log,
    upload: commonShape.upload,
    guardrail: commonShape.guardrail,
    help: commonShape.help,
    auth: commonShape.auth,
    retention: commonShape.retention,
    shadow: commonShape.shadow,
    ai: z.strictObject({ ...aiShape, ...aiProfileShape }),
    chat: commonShape.chat,
    fall_sensitivity: commonShape.fall_sensitivity,
  })
  .superRefine((cfg, ctx) => {
    // 키 하나만으로 정할 수 없는 조건. 어긋나면 어느 키가 문제인지 경로로 알립니다.
    if (cfg.alert.send_retry_delays_sec.length !== cfg.alert.send_retry_count - 1) {
      ctx.addIssue({
        code: "custom",
        path: ["alert", "send_retry_delays_sec"],
        message: "길이가 alert.send_retry_count - 1과 같아야 합니다",
      });
    }
    if (cfg.retention.clip_max_after_close_day < cfg.retention.clip_after_report_day) {
      ctx.addIssue({
        code: "custom",
        path: ["retention", "clip_max_after_close_day"],
        message: "retention.clip_after_report_day보다 짧을 수 없습니다",
      });
    }
    if (cfg.report.mail_incident_reserve >= cfg.report.mail_daily_limit) {
      ctx.addIssue({
        code: "custom",
        path: ["report", "mail_incident_reserve"],
        message: "report.mail_daily_limit보다 작아야 합니다",
      });
    }
    if (cfg.outbox.publish_timeout_sec >= cfg.outbox.republish_after_sec) {
      ctx.addIssue({
        code: "custom",
        path: ["outbox", "publish_timeout_sec"],
        message: "outbox.republish_after_sec보다 짧아야 합니다",
      });
    }
    const steps = cfg.device.thermal_fps_steps;
    const decreasing = steps.every((fps, i) => fps < (i === 0 ? cfg.device.inference_fps : (steps[i - 1] ?? 0)));
    if (!decreasing) {
      ctx.addIssue({
        code: "custom",
        path: ["device", "thermal_fps_steps"],
        message: "device.inference_fps보다 낮고 차례로 줄어야 합니다",
      });
    }
    if (cfg.ai.min_samples_per_label > cfg.ai.min_train_samples) {
      ctx.addIssue({
        code: "custom",
        path: ["ai", "min_samples_per_label"],
        message: "ai.min_train_samples보다 클 수 없습니다",
      });
    }
    if (cfg.chat.chunk_overlap_chars >= cfg.chat.chunk_max_chars) {
      ctx.addIssue({
        code: "custom",
        path: ["chat", "chunk_overlap_chars"],
        message: "chat.chunk_max_chars보다 작아야 합니다",
      });
    }
    if (cfg.device.state_poll_incident_sec > cfg.device.state_poll_sec) {
      ctx.addIssue({
        code: "custom",
        path: ["device", "state_poll_incident_sec"],
        message: "device.state_poll_sec보다 길 수 없습니다",
      });
    }
    // '시연(앉아도 감지)'는 시연 전용이라 처음 값으로 둘 수 없습니다(01장 5, 부록 B 327번).
    if (cfg.fall_sensitivity.default_preset === "sit") {
      ctx.addIssue({
        code: "custom",
        path: ["fall_sensitivity", "default_preset"],
        message: "sit(시연 전용)은 처음 값이 될 수 없습니다",
      });
    }
  });

export type DetectionConfig = z.infer<typeof configSchema>;
