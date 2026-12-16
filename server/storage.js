/**
 * Attachment storage. Production: a private Supabase Storage bucket.
 * Local dev without SUPABASE_URL: files in ./data/uploads.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BUCKET = process.env.SUPABASE_BUCKET || 'claim-files';
const useSupabase = !!process.env.SUPABASE_URL;

let client;
let bucketReady;
function supa() {
  if (!client) {
    if (!process.env.SUPABASE_SERVICE_ROLE_KEY) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set.');
    const { createClient } = require('@supabase/supabase-js');
    client = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return client;
}
function ensureBucket() {
  return (bucketReady ||= (async () => {
    const { error } = await supa().storage.getBucket(BUCKET);
    if (error) {
      const r = await supa().storage.createBucket(BUCKET, { public: false });
      if (r.error && !/exist/i.test(r.error.message)) throw r.error;
    }
  })().catch((e) => { bucketReady = null; throw e; }));
}

function localDir() {
  if (process.env.VERCEL) throw new Error('SUPABASE_URL is not set, so attachments cannot be stored. Add it in Vercel.');
  const dir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'uploads');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Saves a file and returns its storage key. */
async function put(buffer, mime, ext) {
  const key = `${new Date().toISOString().slice(0, 7)}/${crypto.randomUUID()}${ext}`;
  if (useSupabase) {
    await ensureBucket();
    const { error } = await supa().storage.from(BUCKET).upload(key, buffer, { contentType: mime, upsert: false });
    if (error) throw error;
  } else {
    const full = path.join(localDir(), key);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, buffer);
  }
  return key;
}

async function remove(keys) {
  keys = keys.filter(Boolean);
  if (!keys.length) return;
  try {
    if (useSupabase) await supa().storage.from(BUCKET).remove(keys);
    else for (const k of keys) fs.rmSync(safeLocal(k), { force: true });
  } catch (e) {
    console.error('[storage] remove failed:', e.message);
  }
}

function safeLocal(key) {
  const dir = localDir();
  const full = path.resolve(dir, key);
  if (!full.startsWith(dir + path.sep)) throw new Error('Bad file key');
  return full;
}

/** Sends the file to the browser: a short-lived signed link on Supabase, the file itself locally. */
async function send(res, key, name, download) {
  if (useSupabase) {
    const { data, error } = await supa().storage.from(BUCKET).createSignedUrl(key, 120, download ? { download: name } : undefined);
    if (error) throw error;
    return res.redirect(data.signedUrl);
  }
  const full = safeLocal(key);
  if (!fs.existsSync(full)) return res.status(404).json({ error: 'Attachment file is missing.' });
  res.set('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${encodeURIComponent(name)}"`);
  res.sendFile(full);
}

module.exports = { put, remove, send, useSupabase };
