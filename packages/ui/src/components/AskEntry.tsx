export type AskEntryProps = {
  label: string;
  onClick: () => void;
};

/** 입력칸처럼 생긴 한 줄 버튼. 누르면 질문 창을 엽니다. */
export function AskEntry({ label, onClick }: AskEntryProps) {
  return (
    <button type="button" className="cn-askentry" onClick={onClick}>
      {label}
    </button>
  );
}
