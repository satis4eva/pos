import { build } from './app.js';
import { migrate } from './db.js';
import { mailer } from './mail.js';
const { DATABASE_URL, PORT = 3000, HOST = '0.0.0.0', NODE_ENV } = process.env;
if (!DATABASE_URL) { console.error('Set DATABASE_URL. See README.md.'); process.exit(1); }
const send = mailer(process.env), publicUrl = process.env.PUBLIC_URL;
if (send && !/^https?:\/\/[^/]+$/.test(publicUrl || '')) { console.error('Set PUBLIC_URL to the address people open, such as https://pos.example.com. It goes in password emails.'); process.exit(1); }
await migrate(DATABASE_URL);
const app = await build({ url: DATABASE_URL, secure: NODE_ENV === 'production', trustProxy: process.env.TRUST_PROXY === '1', signupCode: process.env.SIGNUP_CODE, send, publicUrl });
await app.listen({ port: +PORT, host: HOST });
console.log('Listening on port ' + PORT + (send ? '' : '. No mail account is set up, so password emails are off.'));
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => app.close().then(() => process.exit(0)));
