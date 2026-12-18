import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildAliases, containsAnyName, createPersonalInfoMasker, replaceNames, restoreNames } from "./pseudonymize.js";

// 가명 처리 (명세 04 F-RPT-02 3번, 이슈 #115). 이름·번호·주소는 모두 지어낸 값입니다.

const EVAL = new URL("../../../../eval/", import.meta.url);
const aliases = buildAliases({
  recipientName: "가상대상자01",
  careWorkerNames: ["가상지원사A", "가상지원사B", "가상지원사A"],
  staffNames: ["가상복지사01", "가상지원사A"],
  guardianNames: ["가상보호자01"],
});
const masker = (known = {}) => createPersonalInfoMasker(aliases, known);

describe("등록된 이름", () => {
  it("역할마다 가명을 주고, 같은 사람에게는 가명 하나만 준다", () => {
    expect(aliases).toEqual([
      { name: "가상대상자01", alias: "대상자A" },
      { name: "가상지원사A", alias: "지원사A" },
      { name: "가상지원사B", alias: "지원사B" },
      { name: "가상복지사01", alias: "담당자A" },
      { name: "가상보호자01", alias: "보호자A" },
    ]);
  });

  it("같은 기관 다른 대상자 이름도 가리고, 되돌릴 때는 실명 대신 \"다른 분\"을 쓴다(#897)", () => {
    const withOthers = buildAliases({ recipientName: "가상대상자01", careWorkerNames: ["가상지원사A"], otherRecipientNames: ["가상대상자02", "가상대상자03", "가상지원사A"] });
    const memo = "오늘 가상대상자02 님 집에도 들렀고 가상대상자03님 약도 챙김";
    const masked = replaceNames(memo, withOthers);
    expect(masked).toBe("오늘 다른분A 님 집에도 들렀고 다른분B님 약도 챙김");
    expect(containsAnyName(masked, withOthers)).toBe(false);
    expect(containsAnyName(memo, withOthers)).toBe(true);
    expect(restoreNames(masked, withOthers)).toBe("오늘 다른 분 님 집에도 들렀고 다른 분님 약도 챙김");
    expect(withOthers.some((entry) => entry.alias === "다른분C")).toBe(false);
  });

  it("스물여섯 명이 넘어도 가명이 겹치지 않는다", () => {
    const many = buildAliases({ recipientName: "가상대상자01", careWorkerNames: Array.from({ length: 60 }, (_, i) => `시험사람${i}`) });
    expect(new Set(many.map((entry) => entry.alias)).size).toBe(61);
    const text = many.map((entry) => entry.name).join(", ");
    expect(restoreNames(replaceNames(text, many), many)).toBe(text);
  });

  it("실명 안에 가명과 같은 글자가 있어도 되돌릴 때 두 번 바뀌지 않는다", () => {
    // `지원사A` → "가상지원사B"로 되돌린 글 속 "지원사B"가 다시 바뀌면 안 됩니다.
    const swapped = buildAliases({ recipientName: "가상대상자01", careWorkerNames: ["가상지원사B", "가상지원사A"] });
    expect(restoreNames("지원사A와 지원사B", swapped)).toBe("가상지원사B와 가상지원사A");
  });

  it("PDF에서 뽑은 글처럼 이름 사이에 공백·줄바꿈이 끼어도 찾는다", () => {
    expect(replaceNames("가상 대상자\n01 님", aliases)).toBe("대상자A 님");
    expect(containsAnyName("가상대 상자01", aliases)).toBe(true);
  });

  it("두 글자 이름은 붙어 있을 때만 바꾼다", () => {
    const short = [{ name: "이정", alias: "대상자A" }];
    expect(replaceNames("이정 님은 이 정도면 괜찮다고 함", short)).toBe("대상자A 님은 이 정도면 괜찮다고 함");
  });
});

describe("글 속 전화번호·주민등록번호·생년월일·주소", () => {
  it.each([
    ["아들 010-0000-1234로 연락", "010-0000-1234"],
    ["아들 01000001234", "01000001234"],
    ["아들 010 0000 1234", "010 0000 1234"],
    ["+82 10-0000-1234", "10-0000-1234"],
    ["집 전화 02-000-1234", "02-000-1234"],
    ["집 전화 (031) 000-1234", "000-1234"],
    ["주민번호 400101-1000000", "400101-1000000"],
    ["생년월일: 1940. 3. 5.", "1940. 3. 5"],
    ["생일은 40년 3월 5일", "3월 5일"],
    ["1940년생이심", "1940년생"],
    ["주소: 어딘가 12-3 파란 대문", "파란 대문"],
    ["서울특별시 가상구 가상동 12-3으로 이사", "가상동"],
    ["경기도 가상시 가상구 가상로 12", "가상로 12"],
    ["가상대왕로 152, 101동 1203호", "1203호"],
    ["가상로12번길 34 앞", "번길 34"],
    ["가상동 123번지", "123번지"],
    ["303호 어르신 댁", "303호"],
    ["가상시 시험구 모의동 123-4", "123-4"],
    ["가상구 모의동 12-3", "12-3"],
    ["주소 가상시 시험구 모의동 123-4", "123-4"],
    ["가상시 시험구 모의동에 사심", "모의동"],
    ["가상군 시험면 모의리 45", "45"],
    ["모의읍 시험리 33-2", "33-2"],
    // 끝 글자가 "자동·운동·거리·계로"처럼 흔한 말과 같은 땅 이름
    ["성남시 분당구 정자동 123-4", "정자동"],
    ["성남시 분당구 정자동에 사심", "정자동"],
    ["수원시 장안구 정자동 55", "정자동"],
    ["정자동 12-3", "12-3"],
    ["종로구 청운동 12-3", "청운동"],
    ["서울 종로구 청운동 12-3", "청운동"],
    ["가상군 시험면 모거리 45", "모거리"],
    ["가상시 시험구 이동 123-4", "이동"],
    ["목동 12-3", "12-3"],
    ["퇴계로 110", "110"],
    ["종로 1가 12", "가 12"],
    ["모의동 12–3 파란 대문", "12–3"],
    ["가상대로 110", "110"],
    ["가상로 12 정문 앞", "가상로 12"],
    ["가상로 12 대문 앞", "가상로 12"],
    ["010–0000–1234", "0000–1234"],
    ["010‑0000‑1234", "0000‑1234"],
    ["010/0000/1234", "0000/1234"],
    ["02–000–1234", "000–1234"],
    ["400101–1000000", "1000000"],
  ])("%s", (text, secret) => {
    const m = masker();
    const masked = m.mask(text);
    expect(masked).not.toContain(secret);
    expect(masked).toMatch(/\[(전화번호|주민등록번호|생년월일|주소)\d+\]/);
    // 문서 추출은 메모를 원문 그대로 되돌려 저장합니다.
    expect(m.restore(masked)).toBe(text);
  });

  it("등록된 생년월일과 읍·면·동은 이름표가 없어도 가린다", () => {
    const m = masker({ birthDate: "1940-03-05", addressRegion: "서울특별시 종로구 테스트동" });
    expect(m.mask("1940-03-05, 1940년 3월 5일, 400305, 테스트동 자택, 서울특별시 종로구 테스트동")).not.toMatch(/1940|400305|테스트동|종로구/);
  });

  it.each([
    "점심 약으로 2알 복용, 운동 30분, 활동 2회",
    "산책길 20분 걸음. 거실로 다시 이동함",
    "체온 37.9℃, 혈압 152/94 mmHg, 11:00 ~ 11:50",
    "일자: 2026. 12. 3.(목) 2026-12-03",
    "주소 확인: 예",
    "서울 다시 다녀오심. 3호선을 탐",
    "말씀대로 2번 전화함. 그대로 3일 지켜봄",
    "그날 이후로 10-15분씩 걷기",
    "혈압계로 130/80 측정, 혈압은 대체로 130/80, 평소대로 120 / 70",
    "혈압계로 130 측정. 카메라로 2대 확인",
    "혈당 검사로 120 나옴, 점수로 85, 최대로 5, 진료 후로 2 키로 감소",
    "움직이면 다리 3 군데가 아픔, 앉으면 허리 5 정도로 아픔, 입원시 다리 2 cm 부음",
    "통증은 숫자로 5, 하루로 3, 침대로 2, 같은 상태로 3",
    "걷기운동 12-3, 외출시 근력운동 20-30, 팔운동 3-4",
    "이곳에서 30년 생활, 40년 생일잔치",
    "어지러우면 바로 119 신고하기로 함",
    "다시 운동 2-3세트, 잠시 이동 10-20걸음, 친구 집까지 거동 3 회",
    "식사는 주로 2 끼, 물은 하루로 3 잔 정도",
  ])("기록에 흔한 말은 건드리지 않는다: %s", (text) => {
    expect(masker().mask(text)).toBe(text);
  });

  it("보고서 문장으로 되돌릴 때는 이름만 되돌리고 번호·주소는 싣지 않는다", () => {
    const m = masker();
    const masked = m.mask("가상보호자01 010-0000-1234");
    expect(masked).toBe("보호자A [전화번호1]");
    expect(m.restoreNamesOnly(masked)).toBe("가상보호자01 (전화번호 생략)");
  });

  it("평가 세트와 시연 문서의 글에서 잘못 가리는 곳이 없다(추출 결과가 달라지지 않음)", () => {
    const m = createPersonalInfoMasker([], {});
    for (const dir of ["source/", "demo/source/"]) {
      for (const file of readdirSync(new URL(dir, EVAL)).filter((name) => name.endsWith(".txt"))) {
        const text = readFileSync(new URL(`${dir}${file}`, EVAL), "utf8").replaceAll("\r\n", "\n");
        expect(m.mask(text).match(/\[(전화번호|주민등록번호|생년월일|주소)\d+\]/g), file).toBeNull();
      }
    }
  });
});
