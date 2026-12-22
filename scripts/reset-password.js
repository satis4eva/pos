// Until password-reset emails exist: npm run reset-password -- someone@example.com
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { hash } from '../server/auth.js';
const email = process.argv[2], pw = randomBytes(9).toString('base64url');
if (!email) { console.error('Give the email address of the account.'); process.exit(1); }
const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
const { rows } = await c.query('UPDATE members SET password_hash=$1 WHERE lower(email)=lower($2) RETURNING id', [await hash(pw), email]);
if (rows[0]) await c.query('DELETE FROM sessions WHERE member_id=$1', [rows[0].id]);
await c.end();
console.log(rows[0] ? 'New temporary password: ' + pw : 'No account has that email address.');
