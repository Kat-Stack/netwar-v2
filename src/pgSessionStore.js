import session from 'express-session';

const DEFAULT_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Zero-dependency PostgreSQL session store for express-session.
 * Reuses the app's existing pg.Pool and stores rows in `user_sessions (sid, sess, expire)`.
 */
export class PgSessionStore extends session.Store {
  constructor({ pool, tableName = 'user_sessions', pruneIntervalMs = 15 * 60 * 1000 } = {}) {
    super();
    if (!pool) throw new Error('PgSessionStore requires a pg.Pool instance');
    if (!/^[a-z_][a-z0-9_]*$/i.test(tableName)) {
      throw new Error(`Invalid session table name: ${tableName}`);
    }
    this.pool = pool;
    this.tableName = tableName;
    this._pruneTimer = setInterval(() => {
      this.prune().catch(() => {});
    }, pruneIntervalMs);
    this._pruneTimer.unref();
  }

  _resolveExpire(sess) {
    if (sess?.cookie?.expires) {
      const dt = new Date(sess.cookie.expires);
      if (Number.isFinite(dt.getTime())) return dt;
    }
    if (typeof sess?.cookie?.maxAge === 'number' && Number.isFinite(sess.cookie.maxAge)) {
      return new Date(Date.now() + sess.cookie.maxAge);
    }
    return new Date(Date.now() + DEFAULT_TTL_MS);
  }

  async prune() {
    if (!this.pool) return;
    await this.pool.query(`DELETE FROM ${this.tableName} WHERE expire <= NOW()`);
  }

  close() {
    if (this._pruneTimer) {
      clearInterval(this._pruneTimer);
      this._pruneTimer = null;
    }
  }

  get(sid, cb) {
    this.pool
      .query(`SELECT sess FROM ${this.tableName} WHERE sid = $1 AND expire > NOW()`, [sid])
      .then((res) => {
        if (!res.rows.length) return cb(null, null);
        const raw = res.rows[0].sess;
        const sess = typeof raw === 'string' ? JSON.parse(raw) : raw;
        cb(null, sess);
      })
      .catch((err) => cb(err));
  }

  set(sid, sess, cb) {
    const expire = this._resolveExpire(sess);
    this.pool
      .query(
        `INSERT INTO ${this.tableName} (sid, sess, expire)
         VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (sid) DO UPDATE SET sess = EXCLUDED.sess, expire = EXCLUDED.expire`,
        [sid, JSON.stringify(sess), expire]
      )
      .then(() => cb?.(null))
      .catch((err) => cb?.(err));
  }

  destroy(sid, cb) {
    this.pool
      .query(`DELETE FROM ${this.tableName} WHERE sid = $1`, [sid])
      .then(() => cb?.(null))
      .catch((err) => cb?.(err));
  }

  touch(sid, sess, cb) {
    const expire = this._resolveExpire(sess);
    this.pool
      .query(`UPDATE ${this.tableName} SET expire = $2 WHERE sid = $1`, [sid, expire])
      .then(() => cb?.(null))
      .catch((err) => cb?.(err));
  }
}
