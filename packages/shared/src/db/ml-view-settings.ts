// 학습용 뷰 설정 한 줄 맞추기 (명세 08 F-AI-01 4번, 이슈 #201).
// 뷰 `ml_training_incidents`는 끝난 지 `incident.reopen_window_min`이 지난 사건만 보여 줍니다. SQL 뷰는 설정 파일을 읽지 못하므로
// API가 켜질 때 설정 파일의 값을 `ml_view_settings` 한 줄에 덮어씁니다. 값은 설정 파일에만 두고 여기에는 기본값을 두지 않습니다.
import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "./schema/index.js";

export async function syncMlViewSettings(db: Pick<NodePgDatabase<typeof schema>, "insert">, values: { reopenWindowMin: number }): Promise<void> {
  await db
    .insert(schema.mlViewSettings)
    .values({ reopenWindowMin: values.reopenWindowMin })
    .onConflictDoUpdate({ target: schema.mlViewSettings.singleton, set: { reopenWindowMin: sql`excluded.reopen_window_min` } });
}
