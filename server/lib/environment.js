// Which database and which file store this process may use.
//
// Vercel's storage integrations hand the SAME database address and file-store
// key to Preview as to Production. A preview build runs `server/migrate.js` like
// any other, so a pushed branch could alter the live schema, and the preview's
// own address -- open to anybody who has it -- would serve and write live data.
// That previews are cancelled today is one setting in a dashboard; this is the
// wall behind it.
//
// So a preview never reads DATABASE_URL or BLOB_READ_WRITE_TOKEN. It has its own,
// PREVIEW_DATABASE_URL and PREVIEW_BLOB_READ_WRITE_TOKEN, and without the first
// the build fails: nothing is better than a preview on live data.
//
// Pure on purpose (it takes the environment), so the rule can be tested.

const isPreview = (env) => env.VERCEL_ENV === 'preview';

// Host and database name. Neon reaches one database by two hosts, with and
// without "-pooler", and they count as the same one.
function place(address) {
  try {
    const url = new URL(address);
    return `${url.hostname.toLowerCase().replace(/-pooler(?=\.)/, '')}${url.pathname}`;
  } catch {
    return String(address);
  }
}

export function databaseAddress(env = process.env) {
  if (!isPreview(env)) return env.DATABASE_URL || '';
  const own = env.PREVIEW_DATABASE_URL || '';
  if (!own) throw new Error('A preview needs a database of its own: PREVIEW_DATABASE_URL is not set. It never uses DATABASE_URL.');
  const live = [env.DATABASE_URL, env.DATABASE_URL_UNPOOLED, env.POSTGRES_URL, env.POSTGRES_URL_NON_POOLING].filter(Boolean).map(place);
  if (live.includes(place(own))) throw new Error('PREVIEW_DATABASE_URL names the same database as DATABASE_URL. A preview needs a database of its own.');
  return own;
}

// '' means files go to the disk, which on a serverless preview is read-only: an
// upload there fails, and nothing reaches the live store.
export function fileStoreKey(env = process.env) {
  if (!isPreview(env)) return env.BLOB_READ_WRITE_TOKEN || '';
  const own = env.PREVIEW_BLOB_READ_WRITE_TOKEN || '';
  if (own && own === env.BLOB_READ_WRITE_TOKEN) throw new Error('PREVIEW_BLOB_READ_WRITE_TOKEN is the live file store. A preview needs a store of its own.');
  return own;
}
