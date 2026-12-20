import 'dotenv/config';
import pkg from 'pg';
const { Pool } = pkg;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // PGSSL=disable нужен только для локальной базы/тестов; на хостинге остаётся как раньше
  ssl: process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: false },
  max: Number(process.env.PG_POOL_MAX) || 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,   // не ждать соединение вечно, если база «заснула»
  statement_timeout: 30_000,         // один зависший запрос не должен держать соединение из пула бесконечно
  keepAlive: true,                   // не рвать соединение на бесплатных хостингах при простое
});

pool.on('error', (err) => console.error('[pg] idle client error', err));
