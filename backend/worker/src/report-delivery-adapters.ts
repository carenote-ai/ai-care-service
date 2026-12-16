import type { Logger } from "@ai-care/shared";
import type { ReportMail, ReportMailSender, ReportPdfRenderer } from "@ai-care/shared/reports";
import { SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import nodemailer from "nodemailer";
import puppeteer from "puppeteer-core";

// 보고서 전달의 바깥 연결(메일·PDF)입니다 (명세 04 F-RPT-08, 이슈 #143).
// 메일: `SMTP_HOST`가 있으면 그 SMTP(로컬 Mailpit), 없으면 SES v2 `SendEmail`(Raw). 보내는 주소는 `SES_FROM_ADDRESS`입니다.
// AWS 키는 코드·환경변수에 넣지 않고 SDK 기본 자격 증명을 씁니다.

const messageOf = (from: string, mail: ReportMail) => ({
  from,
  to: mail.to,
  subject: mail.subject,
  text: mail.text,
  attachments: [{ filename: mail.attachment.filename, content: Buffer.from(mail.attachment.content), contentType: mail.attachment.contentType }],
});

/** 보내는 주소가 없으면 `null`이고, 기관 전달은 실패로 남습니다. */
export function createReportMailSender(env: NodeJS.ProcessEnv, logger: Logger): ReportMailSender | null {
  const from = env.SES_FROM_ADDRESS?.trim();
  if (!from) {
    logger.warn("보내는 주소가 없어 기관 메일을 보낼 수 없음", { key: "SES_FROM_ADDRESS" });
    return null;
  }
  const host = env.SMTP_HOST?.trim();
  if (host) {
    const transport = nodemailer.createTransport({ host, port: Number(env.SMTP_PORT?.trim() || 25), secure: false });
    return {
      async send(mail) {
        await transport.sendMail(messageOf(from, mail));
      },
    };
  }
  // 첨부가 있는 메일 원문(MIME)은 nodemailer로 만들고 SES에는 원문만 넘깁니다. 클라이언트는 하나를 재사용합니다.
  const composer = nodemailer.createTransport({ streamTransport: true, buffer: true });
  const client = new SESv2Client(env.AWS_REGION?.trim() ? { region: env.AWS_REGION.trim() } : {});
  return {
    async send(mail) {
      const built = await composer.sendMail(messageOf(from, mail));
      await client.send(
        new SendEmailCommand({ FromEmailAddress: from, Destination: { ToAddresses: [mail.to] }, Content: { Raw: { Data: built.message as Buffer } } }),
      );
    },
  };
}

/**
 * HTML을 Chromium으로 PDF로 바꿉니다. 한 번 만들 때마다 브라우저를 켜고 닫아, 쉬는 동안 메모리를 쓰지 않습니다.
 * 한 번에 하나씩만 만듭니다. 보고서 큐는 한 번에 여러 건을 받는데, 브라우저를 동시에 여러 개 켜면 정기 워커의 메모리 한도를 넘깁니다.
 * 컨테이너에서는 Chromium의 샌드박스를 쓸 수 없어 끄고, 대신 스크립트 실행과 바깥 요청을 모두 막습니다.
 */
export function createPdfRenderer(env: NodeJS.ProcessEnv): ReportPdfRenderer {
  const renderOnce = async (html: string): Promise<Uint8Array> => {
    const executablePath = env.CHROMIUM_PATH?.trim();
    if (!executablePath) throw new Error("CHROMIUM_PATH가 없어 PDF를 만들 수 없습니다");
    const browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    try {
      const page = await browser.newPage();
      await page.setJavaScriptEnabled(false);
      await page.setRequestInterception(true);
      page.on("request", (request) => void (request.url().startsWith("data:") ? request.continue() : request.abort()));
      await page.setContent(html);
      return await page.pdf({ format: "A4", margin: { top: "15mm", bottom: "15mm", left: "12mm", right: "12mm" } });
    } finally {
      await browser.close();
    }
  };
  let previous: Promise<unknown> = Promise.resolve();
  return {
    render(html) {
      const current = previous.then(() => renderOnce(html));
      // 앞 작업이 실패해도 다음 작업은 이어서 합니다.
      previous = current.catch(() => undefined);
      return current;
    },
  };
}
