import type { Ref } from "react";
import { Tabs } from "./Tabs.js";

export type LiveVideoCamera = {
  /** 카메라(감지 폰) 번호 */
  id: string;
  /** 탭 이름. 예: "안방" */
  label: string;
};

export type LiveVideoProps = {
  /** 화면 읽기 이름이자 제목. 예: "실시간 영상" */
  label: string;
  /** 영상 위 안내. 예: "저장되지 않는 실시간 영상" */
  notice: string;
  /** 아직 받은 영상이 없을 때 보이는 글자 */
  emptyText: string;
  cameras: ReadonlyArray<LiveVideoCamera>;
  /** 보고 있는 카메라. 없으면 첫 카메라 */
  current: string | null;
  onSelect: (id: string) => void;
  /** 고른 카메라의 영상을 붙일 `<video>`. 영상 연결(LiveKit)은 앱이 합니다. */
  videoRef: Ref<HTMLVideoElement>;
};

/**
 * 실시간 영상 자리(명세 03 F-LIVE-03, 05장 `ST-020`·`GD-020`, 이슈 #185). 카메라가 둘 이상이면 탭으로 바꿉니다.
 * 녹화·캡처 단추를 두지 않고, 내려받기·화면 속 화면 메뉴도 끕니다(저장 없음). 소리는 싣지 않습니다.
 */
export function LiveVideo({ label, notice, emptyText, cameras, current, onSelect, videoRef }: LiveVideoProps) {
  const camera = cameras.find((c) => c.id === current) ?? cameras[0];
  const stage = (
    <video
      ref={videoRef}
      className="cn-live-video-stage"
      aria-label={camera ? `${camera.label} 영상` : undefined}
      autoPlay
      playsInline
      muted
      disablePictureInPicture
      controlsList="nodownload noremoteplayback"
      onContextMenu={(event) => event.preventDefault()}
    />
  );
  return (
    <section className="cn-media cn-live-video" aria-label={label}>
      <strong className="text-heading text-fg-strong">{label}</strong>
      <p className="text-fg-subtle">{notice}</p>
      {!camera ? <p className="text-fg-subtle">{emptyText}</p> : null}
      {camera && cameras.length > 1 ? (
        <Tabs label="카메라" current={camera.id} onSelect={onSelect} items={cameras.map((c) => ({ key: c.id, label: c.label, content: stage }))} />
      ) : (
        <div hidden={!camera}>{stage}</div>
      )}
    </section>
  );
}
