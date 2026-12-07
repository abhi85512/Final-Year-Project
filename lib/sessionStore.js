// Small persistent session store on SQLite so logins survive server restarts.
const session = require('express-session');
module.exports = function (db) {
  db.exec('CREATE TABLE IF NOT EXISTS sessions(sid TEXT PRIMARY KEY, data TEXT NOT NULL, expires INTEGER NOT NULL)');
  const get = db.prepare('SELECT data FROM sessions WHERE sid=? AND expires>?');
  const set = db.prepare('INSERT INTO sessions(sid,data,expires) VALUES(?,?,?) ON CONFLICT(sid) DO UPDATE SET data=excluded.data, expires=excluded.expires');
  const del = db.prepare('DELETE FROM sessions WHERE sid=?');
  const sweep = db.prepare('DELETE FROM sessions WHERE expires<=?');
  class Store extends session.Store {
    constructor() { super(); setInterval(() => sweep.run(Date.now()), 3600e3).unref(); }
    get(sid, cb) { try { const r = get.get(sid, Date.now()); cb(null, r ? JSON.parse(r.data) : null); } catch (e) { cb(e); } }
    set(sid, sess, cb) {
      try {
        const exp = sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 7 * 864e5;
        set.run(sid, JSON.stringify(sess), exp); cb && cb(null);
      } catch (e) { cb && cb(e); }
    }
    destroy(sid, cb) { try { del.run(sid); cb && cb(null); } catch (e) { cb && cb(e); } }
    touch(sid, sess, cb) { this.set(sid, sess, cb); }
  }
  return new Store();
};
