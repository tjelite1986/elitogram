/**
 * Smoke test for the review lane (P4): the unknown-scope worklist the
 * /review page reads, and the classify actions it drives.
 *
 * Runs against a RUNNING server over HTTP. Point it at a copy of the
 * database, never at production: it creates its own creators (unclassified,
 * general, S+, 18+), a member account and a few posts with generated
 * pictures, classifies them through the lane's endpoints, and removes them
 * at the end (posts and creators deleted soft, the member disabled).
 *
 *   BASE=http://localhost:3943 SMOKE_USER=... SMOKE_PASS=... node --import tsx server/scripts/smoke-review.ts
 */
import sharp from 'sharp';

const BASE = (process.env.BASE ?? 'http://localhost:3000').replace(/\/$/, '');
const USER = process.env.SMOKE_USER ?? '';
const PASS = process.env.SMOKE_PASS ?? '';

let failures = 0;
let passes = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
}

type Scope = 'general' | 'unknown' | null;
type Answer = { status: number; json: any; headers: Headers };

class Client {
  cookie = '';
  async call(method: string, path: string, scope: Scope, body?: unknown): Promise<Answer> {
    const headers: Record<string, string> = { Origin: BASE, Cookie: this.cookie };
    if (scope) headers['X-Egram-Audience'] = scope;
    let payload: BodyInit | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const r = await fetch(BASE + path, { method, headers, body: payload, redirect: 'manual' });
    const set = r.headers.get('set-cookie');
    if (set && /^eg_session=/.test(set)) this.cookie = set.split(';')[0];
    const text = await r.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: r.status, json, headers: r.headers };
  }
  get(path: string, scope: Scope = null): Promise<Answer> {
    return this.call('GET', path, scope);
  }
  async login(username: string, password: string): Promise<boolean> {
    const r = await this.call('POST', '/api/auth/login', null, { username, password });
    return r.status === 200 && !!this.cookie;
  }
}

// A small JPEG of a random colour, so its bytes are new to the library.
async function picture(): Promise<Blob> {
  const rnd = () => Math.floor(Math.random() * 256);
  const buf = await sharp({ create: { width: 64 + Math.floor(Math.random() * 64), height: 64, channels: 3, background: { r: rnd(), g: rnd(), b: rnd() } } })
    .jpeg()
    .toBuffer();
  return new Blob([new Uint8Array(buf)], { type: 'image/jpeg' });
}

async function upload(c: Client, creator: string, count: number, audience = ''): Promise<Answer> {
  const fd = new FormData();
  fd.append('caption', 'smoke review');
  if (creator) fd.append('creator', creator);
  if (audience) fd.append('audience', audience);
  for (let i = 0; i < count; i++) fd.append('files', await picture(), `smoke-${i}.jpg`);
  return c.call('POST', '/api/posts', null, fd);
}

/** The lane's creators queue, as the page reads it: samples on, unknown scope. */
const queue = async (c: Client, q = ''): Promise<any[]> =>
  ((await c.get(`/api/creators?samples=1${q ? `&q=${encodeURIComponent(q)}` : ''}`, 'unknown')).json?.items ?? []) as any[];
const inQueue = async (c: Client, handle: string): Promise<any | undefined> => (await queue(c, handle)).find((x) => x.handle === handle);
/** The lane's posts queue, as the page reads it: explore through the unknown scope. */
const lanePosts = async (c: Client): Promise<any[]> => ((await c.get('/api/explore', 'unknown')).json?.items ?? []) as any[];
const inLane = async (c: Client, postId: number): Promise<boolean> => (await lanePosts(c)).some((t) => t.id === postId);

async function main(): Promise<void> {
  if (!USER || !PASS) throw new Error('Set SMOKE_USER and SMOKE_PASS');
  const admin = new Client();
  check('admin login', await admin.login(USER, PASS));
  const tag = Date.now().toString(36);
  const U1 = `smokerev-u1-${tag}`;
  const U2 = `smokerev-u2-${tag}`;
  const U3 = `smokerev-u3-${tag}`;
  const U4 = `smokerev-u4-${tag}`;
  const G = `smokerev-g-${tag}`;
  const S = `smokerev-s-${tag}`;
  const X = `smokerev-x-${tag}`;
  const A = `smokerev-a-${tag}`;
  const U6 = `smokerev-u6-${tag}`;
  const memberName = `smokerev-m-${tag}`;
  const memberPass = `pass-${tag}-${Math.random().toString(36).slice(2)}`;
  const posts: number[] = [];
  let memberId = 0;
  const member = new Client();
  try {
    // --- Fixtures -------------------------------------------------------------
    for (const h of [U1, U2, U3, U4, G, S, A, U6]) check(`create creator ${h}`, (await admin.call('POST', '/api/creators', null, { handle: h })).status === 201);
    check('create 18+ creator X', (await admin.call('POST', '/api/creators', null, { handle: X, adult: true })).status === 201);
    check('G classified general', (await admin.call('POST', '/api/creators-classify', null, { handles: [G], audience: 'general' })).json?.updated?.includes(G) === true);
    check('S classified S+', (await admin.call('POST', '/api/creators-classify', null, { handles: [S], audience: 'splus' })).json?.updated?.includes(S) === true);
    const mk = await admin.call('POST', '/api/admin/users', null, { username: memberName, password: memberPass });
    memberId = mk.json?.id ?? 0;
    check('create member', mk.status === 201 && memberId > 0, JSON.stringify(mk.json));
    check('member login', await member.login(memberName, memberPass));

    const upU1 = await upload(admin, U1, 1);
    const postUnknown = upU1.json?.id;
    if (Number.isInteger(postUnknown)) posts.push(postUnknown);
    check('admin upload under U1 is unclassified', upU1.status === 201 && upU1.json?.audience === 'unknown', JSON.stringify(upU1.json));
    const upU1b = await upload(admin, U1, 1);
    if (Number.isInteger(upU1b.json?.id)) posts.push(upU1b.json.id);
    check('second upload under U1 accepted', upU1b.status === 201);
    const upU2 = await upload(admin, U2, 1);
    if (Number.isInteger(upU2.json?.id)) posts.push(upU2.json.id);
    check('admin upload under U2 accepted', upU2.status === 201);
    // A member's upload under a general creator is held for review.
    const upHeld = await upload(member, G, 1);
    const postReview = upHeld.json?.id;
    if (Number.isInteger(postReview)) posts.push(postReview);
    check('member upload under G is held for review', upHeld.status === 201 && (await admin.get(`/api/posts/${postReview}`, 'unknown')).json?.audience === 'unknown');
    const upGeneral = await upload(admin, G, 1, 'general');
    const postGeneral = upGeneral.json?.id;
    if (Number.isInteger(postGeneral)) posts.push(postGeneral);
    check('admin upload under G can be general at once', upGeneral.status === 201 && upGeneral.json?.audience === 'general', JSON.stringify(upGeneral.json));
    const upA = await upload(admin, A, 1);
    const postAdult = upA.json?.id;
    if (Number.isInteger(postAdult)) posts.push(postAdult);
    check('upload under A accepted', upA.status === 201);
    const markA = await admin.call('PATCH', `/api/posts/${postAdult}`, null, { audience: 'adult' });
    check('the post under A is marked 18+', markA.status === 200 && (markA.json?.adult === true || markA.json?.out_of_scope === true), `${markA.status} ${JSON.stringify(markA.json)}`);

    // --- Creators tab: the queue ----------------------------------------------
    const u1 = await inQueue(admin, U1);
    check('queue lists unclassified U1', !!u1);
    check('queue row carries samples of U1 posts', Array.isArray(u1?.samples) && u1.samples.length >= 1 && u1.samples.length <= 3, `${u1?.samples?.length} samples`);
    check('queue row counts the unclassified posts', u1?.post_count === 2, `${u1?.post_count}`);
    check('queue lists unclassified U2', !!(await inQueue(admin, U2)));
    check('queue leaves out general G', !(await inQueue(admin, G)));
    check('queue leaves out S+ S', !(await inQueue(admin, S)));
    check('queue leaves out 18+ X while locked', !(await inQueue(admin, X)));

    // --- Creators tab: classify removes from the queue --------------------------
    const one = await admin.call('POST', '/api/creators-classify', null, { handles: [U2], audience: 'general' });
    check('classify U2 general updates it', one.status === 200 && one.json?.updated?.includes(U2) === true, JSON.stringify(one.json));
    check('U2 leaves the queue', !(await inQueue(admin, U2)));
    check('U2 is general outside the lane', ((await admin.get(`/api/creators?q=${encodeURIComponent(U2)}`)).json?.items ?? []).find((c: any) => c.handle === U2)?.audience === 'general');

    // --- Creators tab: a bulk call classifies a whole shown batch ---------------
    const bulk = await admin.call('POST', '/api/creators-classify', null, { handles: [U3, U4], audience: 'splus' });
    check('bulk classify updates the whole batch', bulk.status === 200 && [U3, U4].every((h) => bulk.json?.updated?.includes(h)), JSON.stringify(bulk.json));
    check('the batch leaves the queue', !(await inQueue(admin, U3)) && !(await inQueue(admin, U4)));

    // --- Posts tab: the queue ------------------------------------------------------
    check('posts queue holds the unclassified post', await inLane(admin, postUnknown));
    check('posts queue holds the held-for-review post', await inLane(admin, postReview));
    check('posts queue leaves out the general post', !(await inLane(admin, postGeneral)));
    check('posts queue leaves out the 18+ post', !(await inLane(admin, postAdult)));

    // --- Posts tab: per-post classify ------------------------------------------------
    const pc = await admin.call('PATCH', `/api/posts/${postUnknown}`, null, { audience: 'general' });
    check('moderator classifies the unclassified post general', pc.status === 200, `${pc.status} ${JSON.stringify(pc.json)}`);
    check('the classified post states general', (await admin.get(`/api/posts/${postUnknown}`)).json?.audience === 'general');
    check('the classified post leaves the posts queue', !(await inLane(admin, postUnknown)));
    const pa = await admin.call('PATCH', `/api/posts/${postReview}`, null, { audience: 'adult' });
    check('moderator marks the held post 18+', pa.status === 200 && (pa.json?.adult === true || pa.json?.out_of_scope === true), `${pa.status} ${JSON.stringify(pa.json)}`);
    check('the 18+ post leaves the posts queue', !(await inLane(admin, postReview)));

    // --- Creators tab: 18+ sticks ------------------------------------------------
    const mark = await admin.call('POST', '/api/creators-classify', null, { handles: [U6], audience: 'adult' });
    check('classify U6 18+ updates it', mark.status === 200 && mark.json?.updated?.includes(U6) === true);
    const down = await admin.call('POST', '/api/creators-classify', null, { handles: [U6], audience: 'general' });
    check('an 18+ profile is not downgraded in bulk', down.json?.updated?.length === 0 && (down.json?.skipped ?? []).some((s: any) => s.handle === U6), JSON.stringify(down.json));

    // --- Permission gates --------------------------------------------------------------
    const noBulk = await member.call('POST', '/api/creators-classify', null, { handles: [G], audience: 'unknown' });
    check('a member without the profiles permission cannot bulk-classify', noBulk.status === 403, `${noBulk.status}`);
    const ownUp = await upload(member, '', 1);
    const ownId = ownUp.json?.id;
    if (Number.isInteger(ownId)) posts.push(ownId);
    const noPost = await member.call('PATCH', `/api/posts/${ownId}`, null, { audience: 'general' });
    check('a member cannot classify their own post', noPost.status === 403, `${noPost.status} ${JSON.stringify(noPost.json)}`);
    check('the refused classification changed nothing', (await member.get(`/api/posts/${ownId}`)).json?.audience === 'unknown');
  } finally {
    for (const id of posts) await admin.call('DELETE', `/api/posts/${id}`, null).catch(() => undefined);
    for (const h of [U1, U2, U3, U4, G, S, X, A, U6]) await admin.call('DELETE', `/api/creators/${h}`, null).catch(() => undefined);
    if (memberId) await admin.call('PATCH', `/api/admin/users/${memberId}`, null, { disabled: true }).catch(() => undefined);
  }
  console.log(`\n${passes} passed, ${failures} failed`);
  if (failures > 0) process.exit(1);
}

void main();
