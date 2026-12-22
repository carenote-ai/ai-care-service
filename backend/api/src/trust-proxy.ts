import { BlockList, isIP } from "node:net";

// 요청 IP를 ALB 뒤 실제 사용자 주소로 읽기 위한 Fastify `trustProxy` 함수 (이슈 #641, 12/16 인프라 확인: ALB 한 단계).
// Fastify 5는 `trustProxy`에 숫자(단계 수)만 주면 바로 앞 연결이 진짜 프록시인지 확인할 수 없어 아무것도 믿지 않습니다.
// 그래서 "오른쪽에서 `hops`단계까지, 그리고 그 주소가 사설망(VPC 안의 ALB)일 때만" 믿습니다.
// - 인터넷에서 pod로 바로 붙은 연결(공인 IP)은 믿지 않아, `X-Forwarded-For`를 꾸며도 그대로 그 연결 주소를 씁니다.
// - ALB는 받은 `X-Forwarded-For` 끝에 보낸 사람 IP를 붙이므로(append), 그 앞에 꾸며 넣은 값은 읽지 않습니다.

const PRIVATE = new BlockList();
PRIVATE.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE.addSubnet("127.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("fc00::", 7, "ipv6");
PRIVATE.addAddress("::1", "ipv6");

function isPrivateAddress(address: string): boolean {
  const plain = address.startsWith("::ffff:") && isIP(address.slice(7)) === 4 ? address.slice(7) : address;
  const family = isIP(plain);
  if (family === 0) return false;
  return PRIVATE.check(plain, family === 4 ? "ipv4" : "ipv6");
}

/** `hops`단계까지의 사설망 프록시만 믿는 `trustProxy` 함수. `hop`은 바로 앞 연결이 0입니다. */
export function trustPrivateProxies(hops: number): (address: string, hop: number) => boolean {
  return (address, hop) => hop < hops && isPrivateAddress(address);
}
