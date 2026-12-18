import { StatisticsResponse as StatisticsResponseSchema, type StatisticsQueryInput, type StatisticsResponse } from "@ai-care/contracts";
import { NetworkError, type Http } from "./client.js";

export type { StatisticsResponse };

/** `GET /statistics?from=&to=`(`SW-040`, 사회복지사). 응답이 계약과 다르면 화면을 그리지 않고 `NetworkError`로 던집니다. */
export async function getStatistics(http: Http, query: StatisticsQueryInput): Promise<StatisticsResponse> {
  const search = new URLSearchParams({ from: query.from, to: query.to }).toString();
  const parsed = StatisticsResponseSchema.safeParse(await http.request<unknown>("GET", `/statistics?${search}`));
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}
