// 부품 목록 화면의 내용. `src/index.ts`가 내보내는 부품은 모두 `parts`에 이름이 있어야 합니다(test/catalog.test.tsx가 확인).
// 이름·전화번호·주소는 실제 값을 쓰지 않습니다("홍○○", `TEST-S01` 형식).
import { useState, type ReactNode } from "react";
import {
  ActionBar,
  Alert,
  AppBar,
  AppFrame,
  AskEntry,
  Badge,
  Button,
  ButtonLink,
  Card,
  CardGrid,
  Checkbox,
  ChipLink,
  ChoiceButtons,
  ChoiceChips,
  ConfirmDialog,
  CountRing,
  DeviceRegistrationDialog,
  DoneChip,
  EmergencyBand,
  FilterBar,
  FloatingButton,
  ForbiddenNotice,
  HourBars,
  Icon,
  IconRow,
  IncidentCard,
  InfoRows,
  ListCard,
  ListGroup,
  ListRow,
  ListState,
  LiveSkeleton,
  LiveVideo,
  MediaSlot,
  Modal,
  MoreButton,
  NoticeStrip,
  PasswordInput,
  PersonRow,
  PickField,
  QrCode,
  RowLink,
  RingTimer,
  Select,
  SkeletonPlayer,
  SplitPane,
  StatGrid,
  StatTile,
  StatusBadge,
  StatusCard,
  StepList,
  Stepper,
  Switch,
  TabBar,
  Tabs,
  TextArea,
  TextInput,
  TimerBar,
  type BadgeTone,
  type ButtonSize,
  type ButtonVariant,
  type IconName,
  type SkeletonJoint,
} from "../src/index.js";

export type CatalogEntry = {
  id: string;
  title: string;
  /** 이 항목이 보여 주는 부품 이름(`src/index.ts`의 내보내기 이름) */
  parts: readonly string[];
  /** 고정 위치로 그리는 부품은 점선 칸 안에 가둡니다. */
  contained?: boolean;
  render: () => ReactNode;
};

const noop = () => {};

const BUTTON_VARIANTS: ButtonVariant[] = ["primary", "secondary", "tertiary", "danger"];
const BUTTON_SIZES: ButtonSize[] = ["xsmall", "small", "medium", "large", "xlarge"];
const BADGE_TONES: BadgeTone[] = ["primary", "information", "success", "warning", "danger", "gray"];
const ICONS: IconName[] = [
  "bread-home", "calendar", "tooltip", "my", "angle", "error-fill", "success-fill", "information-fill", "popup-close",
  "call", "sch", "refresh", "logout", "setting", "file", "pw-visible", "pw-visible-on", "urgent-danger", "complete-fill",
];

/** 서 있는 사람 모양의 시험용 좌표(33개). 모두 같은 자리에 두면 점 하나로 보이므로 대략의 위치를 줍니다. */
const POSE: SkeletonJoint[] = Array.from({ length: 33 }, (_, i): SkeletonJoint => {
  if (i <= 10) return [0.5, 0.16, 0.9];
  if (i <= 12) return [i === 11 ? 0.42 : 0.58, 0.3, 0.9];
  if (i <= 16) return [i % 2 ? 0.34 : 0.66, 0.3 + (i - 11) * 0.05, 0.9];
  if (i <= 22) return [i % 2 ? 0.32 : 0.68, 0.55, 0.9];
  if (i <= 24) return [i === 23 ? 0.45 : 0.55, 0.55, 0.9];
  return [i % 2 ? 0.45 : 0.55, 0.55 + (i - 24) * 0.04, 0.9];
});
const CLIP = {
  id: "TEST-S01",
  label: "거실",
  fps: 10,
  frames: [0, 100, 200].map((t) => ({ t, lm: POSE })),
};

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="cn-catalog-stage">
      <p className="cn-catalog-label">{title}</p>
      {children}
    </div>
  );
}

function Buttons() {
  return (
    <>
      {BUTTON_VARIANTS.map((variant) => (
        <Group key={variant} title={`Button · ${variant}`}>
          <div className="cn-catalog-row">
            {BUTTON_SIZES.map((size) => (
              <Button key={size} variant={variant} size={size}>
                {size}
              </Button>
            ))}
            <Button variant={variant} disabled>
              disabled
            </Button>
          </div>
        </Group>
      ))}
      <Group title="Button · block, ButtonLink">
        <Button block>칸을 채우는 버튼</Button>
        <div className="cn-catalog-row">
          <ButtonLink href="tel:0000" variant="danger">
            전화 걸기
          </ButtonLink>
          <ButtonLink href="#" variant="secondary">
            이동
          </ButtonLink>
          <ChipLink href="#">칩 링크</ChipLink>
        </div>
      </Group>
      <Group title="AskEntry, DoneChip">
        <div className="cn-catalog-row">
          <AskEntry label="보고서에 대해 물어보기" onClick={noop} />
          <DoneChip>확인함</DoneChip>
        </div>
      </Group>
    </>
  );
}

function Inputs() {
  const [chip, setChip] = useState<string | null>("a");
  const [choice, setChoice] = useState<string | null>("b");
  const [pick, setPick] = useState<string | null>(null);
  const [num, setNum] = useState<number | null>(3);
  const [text, setText] = useState("");
  const [on, setOn] = useState(true);
  const options = [
    { value: "a", label: "거실" },
    { value: "b", label: "침실" },
    { value: "c", label: "주방" },
  ];
  return (
    <>
      <TextInput label="이름" placeholder="홍○○" hint="힌트 글" />
      <TextInput label="오류가 있는 입력" error="다시 입력해 주세요" defaultValue="TEST-S01" />
      <TextInput label="큰 입력" size="large" />
      <PasswordInput label="비밀번호" autoComplete="off" />
      <TextArea label="메모" value={text} onChange={setText} maxLength={100} hint="100자까지" />
      <Select label="선택" options={options} placeholder="고르세요" />
      <PickField label="위치 고르기" value={pick} options={options} onChange={setPick} search />
      <Checkbox label="동의합니다" description="설명 글" />
      <Switch label="켜고 끄기" checked={on} onChange={(e) => setOn(e.target.checked)} />
      <ChoiceChips label="위치" options={options} value={chip} onChange={setChip} />
      <ChoiceButtons label="정도" options={options} value={choice} onChange={setChoice} />
      <Stepper label="횟수" value={num} onChange={setNum} min={0} max={10} unit="번" />
    </>
  );
}

function Badges() {
  return (
    <>
      {(["light", "solid", "outline"] as const).map((appearance) => (
        <div key={appearance} className="cn-catalog-row">
          {BADGE_TONES.map((tone) => (
            <Badge key={tone} tone={tone} appearance={appearance}>
              {tone}
            </Badge>
          ))}
          <Badge tone="primary" appearance={appearance} size="large">
            large
          </Badge>
        </div>
      ))}
      <div className="cn-catalog-row">
        <StatusBadge level="NORMAL" />
        <StatusBadge level="CAUTION" />
        <StatusBadge level="DANGER" />
      </div>
      <div className="cn-catalog-row">
        {ICONS.map((name) => (
          <span key={name} title={name}>
            <Icon name={name} label={name} />
          </span>
        ))}
      </div>
    </>
  );
}

function Notices() {
  return (
    <>
      {(["info", "success", "warning", "danger"] as const).map((tone) => (
        <Alert key={tone} tone={tone} title={`${tone} 알림`}>
          본문 글입니다.
        </Alert>
      ))}
      <NoticeStrip onClose={noop}>알림 띠 글입니다.</NoticeStrip>
      <ForbiddenNotice onHome={noop} />
      <ListState state="loading" />
      <ListState state="empty" emptyMessage="항목이 없습니다." />
      <ListState state="error" errorMessage="불러오지 못했습니다." onRetry={noop} />
    </>
  );
}

function Lists() {
  return (
    <>
      <ListGroup title="지금 대응 중" count={1}>
        <ListCard label="진행 중">
          <ListRow variant="now" tone="danger" name="홍○○" chips={<Badge tone="danger">낙상</Badge>} state="1차 알림 중" meta="14:32 · 거실" href="#" leading={<CountRing tone="danger" ratio={0.6} text="1:12" />} />
        </ListCard>
      </ListGroup>
      <ListGroup title="지난 사건" count={2}>
        <ListCard label="지난 사건">
          <ListRow name="김○○" state="종료" meta="어제 09:10" result="오경보" href="#" />
          <ListRow name="TEST-S01" state="종료" meta="어제 07:00" result="미입력" resultTodo href="#" />
        </ListCard>
      </ListGroup>
      <MoreButton onClick={noop}>더 보기</MoreButton>
      <Card title="보고서 2건" titleAs="h2">
        <ul>
          <li>
            <RowLink href="#" title="홍○○" chips={<><Badge tone="gray">일일</Badge><Badge tone="danger">이상 소견</Badge></>} meta="12월 21일" />
          </li>
          <li>
            <RowLink as="button" type="button" titleLead={<Badge tone="information">읽지 않음</Badge>} title="[낙상 의심] 홍○○ 님" meta="12월 21일 12:14" />
          </li>
        </ul>
      </Card>
      <ul>
        <PersonRow name="홍○○" badge={<Badge tone="gray">대상자</Badge>} sub="TEST-S01" action={<Button size="small" variant="secondary">보기</Button>} />
      </ul>
      <StepList label="처리 단계" items={[{ text: "감지", time: "14:32", state: "done" }, { text: "1차 알림", time: "14:33", state: "current" }, { text: "2차 알림", state: "todo" }, { text: "119 접수", state: "warning" }]} />
      <InfoRows label="정보" rows={[{ label: "이름", value: "홍○○" }, { label: "기기", value: "TEST-S01" }]} />
      <IconRow title="설정" sub="알림 받기" leading="setting" trailing="angle" />
      <FilterBar
        filters={[{ name: "place", options: [{ value: "a", label: "거실" }, { value: "b", label: "침실" }], value: null }]}
        onChange={noop}
        searchPlaceholder="검색"
      />
    </>
  );
}

function Status() {
  return (
    <>
      <StatGrid label="오늘" items={[{ label: "사건", value: 2 }, { label: "기기", value: "정상" }]} />
      <CardGrid label="상태">
        <StatusCard level="NORMAL" name="홍○○" badges={<Badge tone="success">정상</Badge>} lines={["TEST-S01", "14:00 확인"]} action={<Button size="small" variant="secondary">보기</Button>} />
        <StatusCard level="DANGER" name="김○○" lines={["낙상 의심"]} />
      </CardGrid>
      <div className="cn-catalog-row">
        <StatTile label="대기" count={3} unit="건" href="#" />
        <CountRing tone="success" ratio={1} icon="wave" />
        <CountRing tone="warning" size={72} ratio={0.4} text="0:40" />
      </div>
      <TimerBar ratio={0.5} label="남은 시간 0:30" hint="곧 다음 단계로 넘어갑니다" />
      <RingTimer tone="danger" ratio={0.3} seconds={30} label="1차 알림" time="0:30" sub="응답 대기" action={<Button size="small">조치</Button>} />
      <HourBars label="시간대별 활동" bars={Array.from({ length: 12 }, (_, i) => ({ hour: i * 2, value: i === 5 ? null : (i % 4) / 4, muted: i === 5 }))} span={24} captions={["0시", "12시", "24시"]} />
      <Card title="카드 제목" aside="12/18">
        카드 본문입니다.
      </Card>
    </>
  );
}

function Incidents() {
  return (
    <>
      <IncidentCard tone="danger" title="낙상 의심" badge={<Badge tone="danger">긴급</Badge>} name="홍○○" place="거실" detectedAt="14:32" remaining="0:42" remainingLabel="남은 시간" ratio={0.4} remainingSeconds={42} actionLabel="직접 대응" onAction={noop} />
      <IncidentCard tone="warning" size="compact" title="확인 필요" name="김○○" place="침실" actionLabel="확인" onAction={noop} />
      <ActionBar note="빠진 항목 1개가 있습니다">
        <Button variant="danger">119 신고</Button>
        <Button variant="secondary">직접 대응</Button>
      </ActionBar>
    </>
  );
}

function Media() {
  return (
    <>
      <MediaSlot label="카메라 영상">영상 자리</MediaSlot>
      <LiveVideo label="실시간 영상" notice="영상이 끊기면 스켈레톤으로 바뀝니다" emptyText="영상이 없습니다" cameras={[{ id: "c1", label: "거실" }]} current="c1" onSelect={noop} videoRef={noop} />
      <SkeletonPlayer label="직전 10초" clips={[CLIP]} />
      <LiveSkeleton label="실시간 자세" cameras={[{ id: "c1", label: "거실", lm: POSE, note: "TEST-S01" }]} emptyText="자세 정보가 없습니다" />
      <QrCode value="TEST-S01" label="등록 QR" />
    </>
  );
}

function Navigation() {
  const [tab, setTab] = useState("a");
  const [bar, setBar] = useState("home");
  return (
    <>
      <AppBar title="화면 제목" onBack={noop} trailing={<Button size="small" variant="tertiary">편집</Button>} />
      <Tabs
        label="탭"
        current={tab}
        onSelect={setTab}
        items={[{ key: "a", label: "첫째", content: <p>첫째 내용</p> }, { key: "b", label: "둘째", content: <p>둘째 내용</p> }]}
      />
      <TabBar
        current={bar}
        onSelect={setBar}
        items={[{ key: "home", label: "홈", icon: "bread-home" }, { key: "cal", label: "기록", icon: "calendar", badge: { count: 2, label: "새 기록 2개" } }, { key: "my", label: "내 정보", icon: "my" }]}
      />
    </>
  );
}

function Layouts() {
  return (
    <>
      <div className="cn-catalog-contained">
        <AppFrame title="앱 틀" onBack={noop} banner={<NoticeStrip onClose={noop}>띠 글</NoticeStrip>} nav={<TabBar current="home" onSelect={noop} items={[{ key: "home", label: "홈", icon: "bread-home" }, { key: "my", label: "내 정보", icon: "my" }]} />}>
          <p>본문</p>
        </AppFrame>
      </div>
      <SplitPane primary={<Card title="왼쪽">주 칸</Card>} side={<Card title="오른쪽">옆 칸</Card>} secondary={<Card title="아래">아래 칸</Card>} />
    </>
  );
}

function Floating() {
  return (
    <div className="cn-catalog-contained">
      <EmergencyBand onClick={noop} sticky>
        긴급 띠 글입니다
      </EmergencyBand>
      <FloatingButton label="질문" onClick={noop} />
    </div>
  );
}

function Dialogs() {
  return (
    <>
      <div className="cn-catalog-contained">
        <Modal open onClose={noop} title="창 제목" actions={<Button>확인</Button>}>
          창 내용입니다.
        </Modal>
      </div>
      <div className="cn-catalog-contained">
        <ConfirmDialog open title="정말 하시겠어요?" confirmLabel="하기" cancelLabel="취소" onConfirm={noop} onCancel={noop} tone="danger">
          되돌릴 수 없습니다.
        </ConfirmDialog>
      </div>
      <div className="cn-catalog-contained">
        <DeviceRegistrationDialog
          onClose={noop}
          locationOptions={[{ value: "living", label: "거실" }, { value: "bed", label: "침실" }]}
          labelMax={20}
          canMakeQr
          issueCode={() => new Promise(() => {})}
          getCodeStatus={() => new Promise(() => {})}
          qrText={() => null}
          errorText={() => "오류"}
          blockedText="등록할 수 없습니다."
        />
      </div>
    </>
  );
}

export const ENTRIES: readonly CatalogEntry[] = [
  { id: "buttons", title: "버튼", parts: ["Button", "ButtonLink", "ChipLink", "AskEntry", "DoneChip"], render: () => <Buttons /> },
  { id: "inputs", title: "입력", parts: ["TextInput", "PasswordInput", "TextArea", "Select", "PickField", "Checkbox", "Switch", "ChoiceChips", "ChoiceButtons", "Stepper"], render: () => <Inputs /> },
  { id: "badges", title: "배지와 아이콘", parts: ["Badge", "StatusBadge", "Icon"], render: () => <Badges /> },
  { id: "notices", title: "알림과 상태 글", parts: ["Alert", "NoticeStrip", "ForbiddenNotice", "ListState"], render: () => <Notices /> },
  { id: "lists", title: "목록", parts: ["ListGroup", "ListCard", "ListRow", "MoreButton", "RowLink", "PersonRow", "StepList", "InfoRows", "IconRow", "FilterBar"], render: () => <Lists /> },
  { id: "status", title: "상태와 수치", parts: ["StatGrid", "CardGrid", "StatusCard", "StatTile", "CountRing", "TimerBar", "RingTimer", "HourBars", "Card"], render: () => <Status /> },
  { id: "incidents", title: "사건 카드와 조치", parts: ["IncidentCard", "ActionBar"], render: () => <Incidents /> },
  { id: "media", title: "영상과 자세", parts: ["MediaSlot", "LiveVideo", "SkeletonPlayer", "LiveSkeleton", "QrCode"], render: () => <Media /> },
  { id: "navigation", title: "머리줄과 탭", parts: ["AppBar", "Tabs", "TabBar"], render: () => <Navigation /> },
  { id: "layouts", title: "화면 틀", parts: ["AppFrame", "SplitPane"], render: () => <Layouts /> },
  { id: "floating", title: "떠 있는 것", parts: ["EmergencyBand", "FloatingButton"], contained: true, render: () => <Floating /> },
  { id: "dialogs", title: "창", parts: ["Modal", "ConfirmDialog", "DeviceRegistrationDialog"], render: () => <Dialogs /> },
];
