import { db } from '../src/db';
import { resetDatabase } from '../src/reset-database';

resetDatabase(db)
  .then(() => db.end())
  .catch(async (e) => {
    console.error(e);
    await db.end();
    process.exit(1);
  });
