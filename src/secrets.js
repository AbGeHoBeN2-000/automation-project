'use strict';

// Secret vault. Values are encrypted with AES-256-GCM before they touch the database
// and are never sent back through the API. Templates read them as {{secrets.NAME}}.

const crypto = require('node:crypto');
const { encrypt, decrypt } = require('./crypto');

const newId = () => crypto.randomBytes(8).toString('hex');
const nowIso = () => new Date().toISOString();

function createSecretStore({ db, masterKey }) {
  function list(ownerId) {
    return db.all('SELECT id, name, created_at, updated_at FROM secrets WHERE owner_id = ? ORDER BY name ASC', ownerId)
      .map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at, updatedAt: r.updated_at }));
  }

  function exists(ownerId, name) {
    return !!db.get('SELECT 1 AS x FROM secrets WHERE owner_id = ? AND name = ?', ownerId, name);
  }

  function set(ownerId, name, value) {
    const now = nowIso();
    const enc = encrypt(masterKey, value);
    if (exists(ownerId, name)) {
      db.run('UPDATE secrets SET value_enc = ?, updated_at = ? WHERE owner_id = ? AND name = ?', enc, now, ownerId, name);
    } else {
      db.run('INSERT INTO secrets (id, owner_id, name, value_enc, created_at, updated_at) VALUES (?,?,?,?,?,?)', newId(), ownerId, name, enc, now, now);
    }
    const row = db.get('SELECT id, name, created_at, updated_at FROM secrets WHERE owner_id = ? AND name = ?', ownerId, name);
    return { id: row.id, name: row.name, createdAt: row.created_at, updatedAt: row.updated_at };
  }

  function remove(ownerId, name) {
    return db.run('DELETE FROM secrets WHERE owner_id = ? AND name = ?', ownerId, name).changes > 0;
  }

  // Map of name -> plain value for one owner. A value that cannot be decrypted is skipped.
  function getMap(ownerId) {
    const out = {};
    for (const row of db.all('SELECT name, value_enc FROM secrets WHERE owner_id = ?', ownerId)) {
      try {
        out[row.name] = decrypt(masterKey, row.value_enc);
      } catch {
        out[row.name] = '';
      }
    }
    return out;
  }

  return { list, exists, set, remove, getMap };
}

module.exports = { createSecretStore };
