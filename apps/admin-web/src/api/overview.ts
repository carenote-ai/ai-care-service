// 관리자 개요(`AD-010`, 이슈 #191) 호출. 경로·응답은 명세 06장 2-6과 `@ai-care/contracts`의 `AdminOverviewResponse`를 따릅니다.
import { AdminOverviewResponse } from "@ai-care/contracts";
import { parsed, type ApiHttp } from "./shared.js";

export interface OverviewApi {
  /**
   * `GET /admin/overview` (관리자). 오늘의 운영 숫자입니다. `includeTest`가 참이면 사건 수치에 테스트 사건을 더합니다(기본은 뺌).
   * 읽기 전용이고 조치·재배정 호출은 없습니다.
   */
  getAdminOverview(options?: { includeTest?: boolean }): Promise<AdminOverviewResponse>;
}

export function createOverviewApi({ authed }: ApiHttp): OverviewApi {
  return {
    async getAdminOverview(options) {
      const query = options?.includeTest ? "?includeTest=true" : "";
      return parsed(AdminOverviewResponse, await authed.request<unknown>("GET", `/admin/overview${query}`));
    },
  };
}
