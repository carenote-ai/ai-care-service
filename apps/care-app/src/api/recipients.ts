import type { DashboardItem } from "@ai-care/contracts";
import type { Http } from "./client.js";

/** 담당 대상자 목록(대시보드 모양, 명세 6장 8-4). 생활지원사 홈의 "오늘 대상자 목록"에 씁니다. */
export function listDashboardRecipients(http: Http): Promise<DashboardItem[]> {
  return http.request<DashboardItem[]>("GET", "/recipients?view=dashboard");
}
