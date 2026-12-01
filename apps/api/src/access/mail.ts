import { checkServerIdentity } from 'node:tls';
import nodemailer from 'nodemailer';

export type MailCode = (recipient: string, code: string) => Promise<void>;

export function configureMail(env: NodeJS.ProcessEnv): MailCode | undefined {
  const mode = env.EUROFLOW_MAIL || 'off';
  if (mode === 'off') return;
  const timeouts = { connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000 };
  let transport;
  let from;
  if (mode === 'capture') {
    if (env.NODE_ENV !== 'development') throw new Error('Mail capture is available only in development');
    transport = nodemailer.createTransport({ ...timeouts, host: 'mailpit', port: 1025, ignoreTLS: true });
    from = 'euroflow@example.test';
  } else if (mode === 'smtp') {
    const { SMTP_HOST: host, SMTP_PORT, SMTP_USER: user, SMTP_PASSWORD: pass, SMTP_FROM, SMTP_TLS } = env;
    const port = Number(SMTP_PORT);
    if (!host || !user || !pass || !SMTP_FROM || !Number.isInteger(port) || port < 1 || port > 65535
      || !['implicit', 'starttls'].includes(SMTP_TLS ?? '')) {
      throw new Error('Configure SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD, SMTP_FROM and SMTP_TLS');
    }
    transport = nodemailer.createTransport({
      ...timeouts,
      host,
      port,
      secure: SMTP_TLS === 'implicit',
      requireTLS: SMTP_TLS === 'starttls',
      auth: { user, pass },
      tls: {
        minVersion: 'TLSv1.2',
        rejectUnauthorized: true,
        checkServerIdentity: (_server, certificate) => checkServerIdentity(host, certificate),
      },
    });
    from = SMTP_FROM;
  } else {
    throw new Error('EUROFLOW_MAIL must be off, smtp or development-only capture');
  }
  return async (recipient, code) => {
    if (mode === 'capture' && !recipient.endsWith('.test')) throw new Error('Mail capture requires a .test recipient');
    await transport.sendMail({
      from,
      to: recipient,
      subject: 'Your Euroflow access code',
      text: `Euroflow access code: ${code}\n\nUse this code within 10 minutes. If you did not request it, you can ignore this message.`,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
  };
}
