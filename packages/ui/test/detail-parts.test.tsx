// #131: 사건 대응·사건 기록 화면에서 쓰려고 더한 부품(ButtonLink, InfoRows, MediaSlot, SplitPane, AppFrame의 wide).
import type { ReactNode } from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AppFrame, ButtonLink, ChipLink, DoneChip, InfoRows, MediaSlot, PersonRow, SplitPane, StatTile } from "../src/index.js";

afterEach(cleanup);

describe("ButtonLink", () => {
  it("버튼과 같은 모양의 링크이고 주소를 그대로 쓴다(전화 걸기)", () => {
    render(<ButtonLink href="tel:119">119에 전화하기</ButtonLink>);
    const link = screen.getByRole("link", { name: "119에 전화하기" });
    expect(link.getAttribute("href")).toBe("tel:119");
    expect(link.className).toContain("krds-btn");
    expect(link.className).toContain("primary");
  });

  it("danger는 위험 버튼 모양, secondary·크기·block이 반영된다", () => {
    render(
      <>
        <ButtonLink href="tel:119" variant="danger" size="medium">
          위험
        </ButtonLink>
        <ButtonLink href="tel:010" variant="secondary" size="medium" block>
          보조
        </ButtonLink>
      </>,
    );
    expect(screen.getByRole("link", { name: "위험" }).className).toContain("cn-danger");
    const secondary = screen.getByRole("link", { name: "보조" });
    expect(secondary.className).toContain("secondary");
    expect(secondary.className).toContain("medium");
    expect(secondary.className).toContain("cn-block");
  });
});

describe("InfoRows", () => {
  it("이름과 값을 한 줄씩 보이고 목록 이름이 읽힌다", () => {
    render(
      <InfoRows
        label="대상자 요약"
        rows={[
          { label: "성명", value: "홍○○" },
          { label: "카메라", value: <span>거실</span> },
        ]}
      />,
    );
    const list = screen.getByLabelText("대상자 요약");
    expect(within(list).getAllByRole("term").map((el) => el.textContent)).toEqual(["성명", "카메라"]);
    expect(within(list).getAllByRole("definition").map((el) => el.textContent)).toEqual(["홍○○", "거실"]);
  });
});

describe("MediaSlot", () => {
  it("이름이 붙은 영역에 안내 글자를 담는다", () => {
    render(<MediaSlot label="낙상 직전 10초">스켈레톤 재생은 준비 중입니다</MediaSlot>);
    expect(within(screen.getByRole("region", { name: "낙상 직전 10초" })).getByText("스켈레톤 재생은 준비 중입니다")).toBeTruthy();
  });
});

describe("SplitPane", () => {
  it("문서 순서는 primary → side → secondary이고 세 칸 모두 그려진다", () => {
    const { container } = render(<SplitPane primary={<p>요약</p>} side={<p>재생</p>} secondary={<p>조치</p>} />);
    expect(container.textContent).toBe("요약재생조치");
    expect(container.querySelector(".cn-split")).not.toBeNull();
  });

  it("secondary가 없어도 그려진다", () => {
    const { container } = render(<SplitPane primary={<p>요약</p>} side={<p>재생</p>} />);
    expect(container.textContent).toBe("요약재생");
  });
});

describe("AppFrame wide", () => {
  it("wide를 주면 틀에 wide 표시가 붙고, 주지 않으면 붙지 않는다", () => {
    const { container, rerender } = render(<AppFrame title="사건">본문</AppFrame>);
    expect(container.querySelector(".cn-shell")!.classList.contains("wide")).toBe(false);
    rerender(
      <AppFrame title="사건" wide>
        본문
      </AppFrame>,
    );
    expect(container.querySelector(".cn-shell")!.classList.contains("wide")).toBe(true);
  });
});

describe("ChipLink", () => {
  it("기본은 a이고 칩 링크 클래스를 붙인다", () => {
    render(<ChipLink href="/signup">담당자 가입</ChipLink>);
    const link = screen.getByRole("link", { name: "담당자 가입" });
    expect(link.getAttribute("href")).toBe("/signup");
    expect(link.className).toContain("cn-chip-link");
  });

  it("as로 넘긴 부품으로 그린다", () => {
    const Router = ({ to, ...rest }: { to: string; className?: string; children?: ReactNode }) => <a href={to} {...rest} />;
    render(
      <ChipLink as={Router} to="/guardian">
        보호자 가입
      </ChipLink>,
    );
    expect(screen.getByRole("link", { name: "보호자 가입" }).getAttribute("href")).toBe("/guardian");
  });
});

describe("StatTile", () => {
  it("이름·숫자·단위가 보이는 링크다", () => {
    render(<StatTile href="/supplements" label="보완 요청" count={1} />);
    const link = screen.getByRole("link", { name: /보완 요청/ });
    expect(link.getAttribute("href")).toBe("/supplements");
    expect(link.className).toContain("cn-stat-tile");
    expect(link.textContent).toBe("보완 요청1건");
  });

  it("as로 넘긴 부품으로 그린다", () => {
    const Router = ({ to, ...rest }: { to: string; className?: string; children?: ReactNode }) => <a href={to} {...rest} />;
    render(<StatTile as={Router} to="/extractions" label="추출 확인" count={2} />);
    expect(screen.getByRole("link", { name: /추출 확인/ }).getAttribute("href")).toBe("/extractions");
  });
});

describe("DoneChip", () => {
  it("기본 글자는 완료이고, 체크 그림은 읽어 주지 않는다", () => {
    const { container } = render(<DoneChip />);
    expect(screen.getByText("완료").className).toContain("cn-done-chip");
    expect(container.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  });
});

describe("PersonRow", () => {
  it("이름 옆 배지, 아래 설명, 오른쪽 동작을 한 줄(li)에 담는다", () => {
    render(
      <ul>
        <PersonRow name="홍○○" badge={<span>정상</span>} sub="오늘 안부확인을 마쳤습니다" action={<button type="button">입력</button>} />
      </ul>,
    );
    const row = screen.getByRole("listitem");
    expect(row.className).toContain("cn-person-row");
    expect(within(row).getByText("정상")).toBeTruthy();
    expect(within(row).getByText("오늘 안부확인을 마쳤습니다")).toBeTruthy();
    expect(within(row).getByRole("button", { name: "입력" })).toBeTruthy();
  });

  it("설명과 동작이 없으면 그 칸을 그리지 않는다", () => {
    const { container } = render(
      <ul>
        <PersonRow name="김○○" />
      </ul>,
    );
    expect(container.querySelector(".cn-person-row-sub")).toBeNull();
    expect(container.querySelector(".cn-person-row-action")).toBeNull();
  });
});
