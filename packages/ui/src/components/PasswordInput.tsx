import { useState } from "react";
import { cx } from "./cx.js";
import { Icon } from "./Icon.js";
import { TextInput, type TextInputProps } from "./TextInput.js";

export type PasswordInputProps = Omit<TextInputProps, "type" | "trailing">;

/** 비밀번호 입력란과 "비밀번호 보기" 전환 (명세 CM-010). 전환은 입력 칸 오른쪽 안의 눈 아이콘 버튼입니다. */
export function PasswordInput({ className, ...props }: PasswordInputProps) {
  const [visible, setVisible] = useState(false);
  return (
    <TextInput
      {...props}
      className={cx("cn-password", className)}
      type={visible ? "text" : "password"}
      trailing={
        <button
          type="button"
          className="cn-password-toggle"
          aria-pressed={visible}
          aria-label={visible ? "비밀번호 숨기기" : "비밀번호 보기"}
          onClick={() => setVisible((v) => !v)}
        >
          <Icon name={visible ? "pw-visible-on" : "pw-visible"} />
        </button>
      }
    />
  );
}
