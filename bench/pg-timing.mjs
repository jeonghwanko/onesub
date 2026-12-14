// Imported only in dedicated benchmark child processes. Measure pg's callback
// boundaries separately. Client time includes network, parsing and scheduling.
import pg from 'pg';
import { monitorEventLoopDelay } from 'node:perf_hooks';

export function observePostgres() {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  let samples;
  const connect = pg.Pool.prototype.connect;
  const query = pg.Client.prototype.query;
  pg.Pool.prototype.connect = function (callback) {
    const bucket = samples?.wait;
    const start = performance.now();
    if (typeof callback !== 'function') {
      return connect.call(this).finally(() => bucket?.push(performance.now() - start));
    }
    return connect.call(this, (err, client, release) => {
      const ms = performance.now() - start;
      bucket?.push(ms);
      if (err) console.error(JSON.stringify({ phase: 'acquire', ms, code: err.code ?? err.name }));
      callback(err, client, release);
    });
  };
  pg.Client.prototype.query = function (sql, values, callback) {
    if (!samples) return query.apply(this, arguments);
    const bucket = samples.sql;
    const start = performance.now();
    if (typeof callback !== 'function') {
      const result = query.apply(this, arguments);
      return result?.finally ? result.finally(() => bucket.push(performance.now() - start)) : result;
    }
    return query.call(this, sql, values, (err, result) => {
      bucket.push(performance.now() - start);
      callback(err, result);
    });
  };
  process.on('message', event => {
    if (event === 'start') {
      delay.reset();
      delay.enable();
      samples = { wait: [], sql: [] };
      process.send('ready');
    } else if (event === 'stop') {
      delay.disable();
      samples.loop = { p95: delay.percentile(95) / 1e6, p99: delay.percentile(99) / 1e6 };
      process.send(samples);
      samples = undefined;
    }
  });
}
