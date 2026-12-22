import { migrate } from '../server/db.js';
await migrate(process.env.DATABASE_URL);
