import { readFileSync } from 'node:fs';
import { it, expect } from 'vitest';

// A separate empty local database with the alpha and beta grants installed.
// Do not share with the PostgreSQL store suite, which truncates legacy rows.
const url = process.env['ONESUB_TEST_MIGRATION'];
const sql = (name: string) => readFileSync(new URL('../../sql/' + name + '.sql', import.meta.url), 'utf8');

it.skipIf(!url)('imports confirmed legacy data once, preserving the source and rejecting mixed ownership', async () => {
  if (new URL(url!).hostname !== '127.0.0.1') throw new Error('Use a disposable loopback database');
  const { Client } = await import('pg');
  const db = new Client(url);
  await db.connect();
  try {
    await db.query(sql('schema'));
    await db.query(sql('tenants'));
    await db.query(sql('tenants'));
    const migration = sql('migrate-single-app');
    await db.query(`INSERT INTO public.onesub_subscriptions
      (original_transaction_id,user_id,product_id,platform,status,expires_at,purchased_at,will_renew)
      VALUES ('sub','alice','pro','apple','active',now()+interval '1 month',now(),true);
      INSERT INTO public.onesub_purchases(transaction_id,user_id,product_id,platform,type,purchased_at)
      VALUES ('tx','alice','pass','apple','non_consumable',now());
      SET onesub.migrate_to = 'alpha';
      SET onesub.confirm_single_app = 'beta'`);
    await expect(db.query(migration)).rejects.toThrow(/ownership/);
    await db.query("ROLLBACK; SET onesub.confirm_single_app = 'alpha'");
    await db.query(migration);
    for (const table of ['onesub_subscriptions', 'onesub_purchases']) {
      const { rows } = await db.query(`SELECT to_jsonb(s) AS original, to_jsonb(d) - 'app_id' AS copied
        FROM public.${table} s CROSS JOIN onesub_mt.${table} d WHERE d.app_id = 'alpha'`);
      expect(rows).toHaveLength(1);
      expect(rows[0].copied).toEqual(rows[0].original);
    }
    await expect(db.query(migration)).rejects.toThrow(/empty destination/);
    await db.query('ROLLBACK');
  } finally {
    await db.end();
  }
});
