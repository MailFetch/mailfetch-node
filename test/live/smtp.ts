/** Just enough SMTP to send a test email: TLS on port 465, STARTTLS on any other. Errors name only the step. */
import net from "node:net";
import tls from "node:tls";

export interface SmtpSettings {
  host: string;
  port: number;
  user: string;
  password: string;
  from: string;
}

export function settingsFromEnv(env: NodeJS.ProcessEnv): SmtpSettings | null {
  const [host, port, user, password, from] = ["HOST", "PORT", "USER", "PASSWORD", "FROM"].map(
    (name) => env[`SMOKE_SMTP_${name}`],
  );
  return host && port && user && password && from ? { host, port: Number(port), user, password, from } : null;
}

export async function sendMail(
  settings: SmtpSettings,
  to: string,
  subject: string,
  html: string,
): Promise<void> {
  const { host, port, user, password } = settings;
  const from = settings.from.replace(/^.*<|>.*$/g, "");
  let socket: net.Socket =
    port === 465 ? tls.connect({ host, port, servername: host }) : net.connect(port, host);
  /** Send a line (or only read the greeting) and check the status of the answer. */
  const step = (name: string, expected: number, line?: string): Promise<void> =>
    new Promise((resolve, reject) => {
      let answer = "";
      const finish = (error?: Error) => {
        socket.off("data", onData).off("error", onError).off("close", onError).off("timeout", onError);
        if (error) reject(error);
        else resolve();
      };
      const onError = () => finish(new Error(`SMTP: the connection failed at ${name}`));
      const onData = (data: Buffer) => {
        answer += data;
        const last = /^(\d{3}) .*\r\n$/m.exec(answer); // "250-..." lines go on
        if (last)
          finish(Number(last[1]) === expected ? undefined : new Error(`SMTP: ${name} got ${last[1]}`));
      };
      socket.on("data", onData).on("error", onError).on("close", onError).on("timeout", onError);
      if (line !== undefined) socket.write(`${line}\r\n`);
    });
  socket.setTimeout(20_000);
  try {
    await step("the greeting", 220);
    await step("EHLO", 250, "EHLO localhost");
    if (port !== 465) {
      await step("STARTTLS", 220, "STARTTLS");
      socket = tls.connect({ socket, servername: host });
      socket.setTimeout(20_000);
      await step("EHLO over TLS", 250, "EHLO localhost");
    }
    const login = Buffer.from(`\0${user}\0${password}`).toString("base64");
    await step("AUTH", 235, `AUTH PLAIN ${login}`);
    await step("MAIL FROM", 250, `MAIL FROM:<${from}>`);
    await step("RCPT TO", 250, `RCPT TO:<${to}>`);
    await step("DATA", 354, "DATA");
    const headers = [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: ${subject}`,
      `Date: ${new Date().toUTCString()}`,
    ];
    headers.push("MIME-Version: 1.0", "Content-Type: text/html; charset=utf-8");
    await step("the message", 250, `${headers.join("\r\n")}\r\n\r\n${html}\r\n.`);
  } finally {
    socket.on("error", () => {});
    socket.end("QUIT\r\n");
    socket.destroySoon();
  }
}
