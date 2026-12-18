// `GET /visit-log-schema` 응답을 정의에서 만듭니다(F-VLOG-01 3번). 서버는 이 값을 그대로 내주고, 정의를 고치면 응답도 함께 바뀝니다.
import { z } from "zod";
import { VisitLogInput, VisitLogInputFieldName, type VisitLogSchemaResponse } from "./api.js";
import { VISIT_LOG_CHOICES, VISIT_LOG_SCHEMA_VERSION } from "./fields.js";
import {
  PHONE_ONLY_FIELDS,
  VISIT_LOG_ALWAYS_REQUIRED,
  VISIT_LOG_REQUIRED_UNLESS_MISSED_CALL,
  VISIT_ONLY_FIELDS,
} from "./rules.js";

/** 메모 최대 길이. 정의(`memo`의 `max`)에서 읽습니다. */
function memoMaxLength(): number {
  const json = z.toJSONSchema(VisitLogInput.shape.memo) as { anyOf?: { maxLength?: number }[]; maxLength?: number };
  const found = json.maxLength ?? json.anyOf?.find((part) => part.maxLength !== undefined)?.maxLength;
  if (found === undefined) throw new Error("memo의 최대 길이가 정의에 없습니다.");
  return found;
}

/** `backdateDays`는 설정 `visit_log.backdate_days`입니다(#398). contracts는 설정 파일을 읽지 않아 부르는 쪽이 넘깁니다. */
export function buildVisitLogSchemaResponse(backdateDays: number): VisitLogSchemaResponse {
  const names = VisitLogInputFieldName.options;
  const visitOnly = new Set<string>(VISIT_ONLY_FIELDS);
  const phoneOnly = new Set<string>(PHONE_ONLY_FIELDS);
  const always = new Set<string>(VISIT_LOG_ALWAYS_REQUIRED);
  const choices = VISIT_LOG_CHOICES as Record<string, z.ZodEnum | undefined>;
  return {
    schemaVersion: VISIT_LOG_SCHEMA_VERSION,
    jsonSchema: z.toJSONSchema(VisitLogInput) as Record<string, unknown>,
    fields: names.map((name) => ({
      name,
      choices: choices[name] ? [...(choices[name] as z.ZodEnum).options].map(String) : null,
      serviceType: visitOnly.has(name) ? "VISIT" : phoneOnly.has(name) ? "PHONE" : null,
      isAlwaysRequired: always.has(name),
    })),
    rules: {
      alwaysRequired: [...VISIT_LOG_ALWAYS_REQUIRED],
      requiredUnlessMissedCall: [...VISIT_LOG_REQUIRED_UNLESS_MISSED_CALL],
      visitOnly: [...VISIT_ONLY_FIELDS],
      phoneOnly: [...PHONE_ONLY_FIELDS],
      memoMaxLength: memoMaxLength(),
      backdateDays,
    },
  };
}
