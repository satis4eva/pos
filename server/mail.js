import nodemailer from 'nodemailer';

/** Returns send({ to, subject, text }), or null when no mail account is set up. */
export function mailer(env) {
  const { SMTP_HOST: host, SMTP_PORT, SMTP_USER: user, SMTP_PASSWORD: pass, MAIL_FROM } = env;
  if (!host) return null;
  const port = +(SMTP_PORT || 465), from = MAIL_FROM || user;
  if (!from) throw new Error('Set MAIL_FROM or SMTP_USER, so that emails have a sender.');
  // Port 465 is encrypted from the start. On any other port the connection must be upgraded before the password is sent.
  const t = nodemailer.createTransport({ host, port, secure: port === 465, requireTLS: !!user, auth: user ? { user, pass } : undefined, connectionTimeout: 15e3, greetingTimeout: 15e3, socketTimeout: 30e3, disableFileAccess: true, disableUrlAccess: true });
  return m => t.sendMail({ from, ...m });
}
