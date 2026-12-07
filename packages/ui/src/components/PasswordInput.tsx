import { useState } from "react";
import { Button } from "./Button.js";
import { Icon } from "./Icon.js";
import { TextInput, type TextInputProps } from "./TextInput.js";

export type PasswordInputProps = Omit<TextInputProps, "type">;

/** 비밀번호 입력란과 "비밀번호 보기" 전환 (명세 CM-010). */
export function PasswordInput(props: PasswordInputProps) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="cn-password">
      <TextInput {...props} type={visible ? "text" : "password"} />
      <Button
        variant="tertiary"
        size="xsmall"
        aria-pressed={visible}
        onClick={() => setVisible((v) => !v)}
      >
        <Icon name={visible ? "pw-visible-on" : "pw-visible"} />
        {visible ? "비밀번호 숨기기" : "비밀번호 보기"}
      </Button>
    </div>
  );
}
