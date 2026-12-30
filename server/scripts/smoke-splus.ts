/**
 * Smoke test for class S+ (creators.audience = 'splus'), the per-user switch
 * that hides it, and the "without picture" filter of the creator list.
 *
 * Runs against a RUNNING server over HTTP. Point it at a copy of the database,
 * never at production: it reclassifies one creator (and restores it), flips
 * the test user's hide switch, and sets a PIN when the user has none.
 *
 *   BASE=http://localhost:3901 SMOKE_USER=... SMOKE_PASS=... [SMOKE_PIN=4321] node --import tsx server/scripts/smoke-splus.ts
 */
const BASE = (process.env.BASE ?? 'http://localhost:3000').replace(/\/$/, '');
const USER = process.env.SMOKE_USER ?? '';
const PASS = process.env.SMOKE_PASS ?? '';
const PIN = process.env.SMOKE_PIN ?? '4321';

const cookies: Record<string, string> = {};
let failures = 0;
let passes = 0;

function check(name: string, ok: boolean, detail = ''): void {
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
}

type Scope = 'general' | 'unknown' | null;

async function call(method: string, path: string, scope: Scope, body?: unknown): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { Origin: BASE, Cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ') };
  if (scope) headers['X-Egram-Audience'] = scope;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  for (const c of r.headers.getSetCookie()) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    cookies[pair.slice(0, i)] = pair.slice(i + 1);
  }
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: r.status, json };
}

const get = (path: string, scope: Scope = null) => call('GET', path, scope);
const listed = async (handle: string, scope: Scope = null, extra = ''): Promise<any | undefined> =>
  ((await get(`/api/creators?q=${encodeURIComponent(handle)}${extra}`, scope)).json?.items ?? []).find((c: any) => c.handle === handle);
const inFeed = async (path: string, creatorId: number): Promise<boolean> => ((await get(path)).json?.items ?? []).some((p: any) => p.author?.type === 'creator' && p.author.id === creatorId);

async function main(): Promise<void> {
  if (!USER || !PASS) throw new Error('Set SMOKE_USER and SMOKE_PASS');
  const login = await call('POST', '/api/auth/login', null, { username: USER, password: PASS });
  check('login', login.status === 200, `HTTP ${login.status}`);
  const me0 = (await get('/api/me')).json;
  check('me carries hide_splus, off by default', me0?.user?.hide_splus === false, JSON.stringify(me0?.user?.hide_splus));

  // --- Without picture -------------------------------------------------------
  const all = (await get('/api/creators')).json?.items ?? [];
  const noPic = (await get('/api/creators?nopic=1')).json?.items ?? [];
  check('nopic list has items', noPic.length > 0);
  let withPicture = 0;
  for (const c of noPic.slice(0, 8)) if ((await get(`/api/creators/${encodeURIComponent(c.handle)}`)).json?.has_avatar !== false) withPicture++;
  check('nopic list holds no profile with a picture', withPicture === 0, `${withPicture} with a picture`);
  let pictured: any = null;
  for (const c of all) {
    if ((await get(`/api/creators/${encodeURIComponent(c.handle)}`)).json?.has_avatar === true) {
      pictured = c;
      break;
    }
  }
  if (pictured) check('a profile with a picture is left out of nopic', !(await listed(pictured.handle, null, '&nopic=1')) && !!(await listed(pictured.handle)), pictured.handle);
  else console.log('skip pictured profile: none on the first page');

  // --- With picture, from Instagram -------------------------------------------
  const hasPic = (await get('/api/creators?haspic=1')).json?.items ?? [];
  check('haspic list has items', hasPic.length > 0);
  let withoutPicture = 0;
  for (const c of hasPic.slice(0, 8)) if ((await get(`/api/creators/${encodeURIComponent(c.handle)}`)).json?.has_avatar !== true) withoutPicture++;
  check('haspic list holds no profile without a picture', withoutPicture === 0, `${withoutPicture} without a picture`);
  check('haspic and nopic share no profile', !hasPic.some((c: any) => noPic.some((n: any) => n.id === c.id)));
  const fromIg = (await get('/api/creators?src=instagram')).json?.items ?? [];
  check('instagram list has items', fromIg.length > 0);
  check('every profile from Instagram names its account', fromIg.every((c: any) => typeof c.instagram === 'string' && /^[a-z0-9._]{1,30}$/i.test(c.instagram)));
  let notInstagram = 0;
  for (const c of fromIg.slice(0, 8)) {
    const posts = (await get(`/api/creators/${encodeURIComponent(c.handle)}/posts`)).json?.items ?? [];
    if (posts.length === 0) notInstagram++;
  }
  check('profiles from Instagram hold posts', notInstagram === 0, `${notInstagram} without posts`);
  const other = all.find((c: any) => !fromIg.some((i: any) => i.id === c.id) && !c.instagram);
  if (other) check('a profile with no Instagram post is left out of src=instagram', !(await listed(other.handle, null, '&src=instagram')) && !!(await listed(other.handle)), other.handle);
  else console.log('skip non-Instagram profile: none on the first page');
  const both = (await get('/api/creators?src=instagram&nopic=1')).json?.items ?? [];
  let wrong = 0;
  for (const c of both.slice(0, 8)) if (typeof c.instagram !== 'string' || (await get(`/api/creators/${encodeURIComponent(c.handle)}`)).json?.has_avatar !== false) wrong++;
  check('filters combine', wrong === 0, `${wrong} of ${Math.min(both.length, 8)} outside one of the filters`);
  const scopedIg = (await get('/api/creators?src=instagram', 'general')).json?.items ?? [];
  check('a scoped list never names an Instagram account', scopedIg.every((c: any) => !('instagram' in c)));

  // --- Classify S+ -----------------------------------------------------------
  const X = all.find((c: any) => !c.adult && c.post_count > 0 && (c.audience === 'unknown' || c.audience === 'general'));
  check('a non-adult creator with posts to work with', !!X);
  if (!X) return;
  const before: string = X.audience;
  const h = encodeURIComponent(X.handle);
  const tile = (await get(`/api/creators/${h}/posts`)).json?.items?.[0];
  check('X has a post tile', !!tile?.id);

  const bogus = await call('POST', '/api/creators-classify', null, { handles: [X.handle], audience: 'bogus' });
  check('an unknown class is refused', bogus.status === 400, `HTTP ${bogus.status}`);
  const postSplus = await call('PATCH', `/api/posts/${tile.id}`, null, { audience: 'splus' });
  check('a post cannot be classified S+ (creators only)', postSplus.status === 400, `HTTP ${postSplus.status}`);

  const mark = await call('POST', '/api/creators-classify', null, { handles: [X.handle], audience: 'splus' });
  check('bulk classify X as S+', mark.status === 200 && mark.json?.updated?.includes(X.handle), JSON.stringify(mark.json));
  try {
    check('list shows X as splus', (await listed(X.handle))?.audience === 'splus');
    check('profile shows X as splus', (await get(`/api/creators/${h}`)).json?.audience === 'splus');
    check('search names X as splus', ((await get(`/api/search?q=${h}`)).json?.creators ?? []).find((c: any) => c.handle === X.handle)?.audience === 'splus');
    check('post of X says splus', (await get(`/api/posts/${tile.id}`)).json?.audience === 'splus', JSON.stringify((await get(`/api/posts/${tile.id}`)).json?.audience));

    // S+ is in neither scope.
    for (const scope of ['general', 'unknown'] as const) {
      check(`${scope} scope: X is not listed`, !(await listed(X.handle, scope)));
      check(`${scope} scope: profile of X is not found`, (await get(`/api/creators/${h}`, scope)).status === 404);
      check(`${scope} scope: post of X is not found`, (await get(`/api/posts/${tile.id}`, scope)).status === 404);
      check(`${scope} scope: media of X is not served`, (await get(`/m/${tile.media_id}/t`, scope)).status === 404);
    }

    // The viewer's switch.
    const hide = await call('PATCH', '/api/me', null, { hide_splus: true });
    check('hide switch saved', hide.status === 200 && (await get('/api/me')).json?.user?.hide_splus === true);
    check('hidden: X is not listed', !(await listed(X.handle)));
    check('hidden: profile of X is not found', (await get(`/api/creators/${h}`)).status === 404);
    check('hidden: posts of X are not listed', (await get(`/api/creators/${h}/posts`)).status === 404);
    check('hidden: post of X is not found', (await get(`/api/posts/${tile.id}`)).status === 404);
    check('hidden: search does not name X', !((await get(`/api/search?q=${h}`)).json?.creators ?? []).some((c: any) => c.handle === X.handle));
    check('hidden: feed, explore feed and videos hold no post of X', !(await inFeed('/api/feed', X.id)) && !(await inFeed('/api/explore-feed', X.id)) && !(await inFeed('/api/videos', X.id)));
    const show = await call('PATCH', '/api/me', null, { hide_splus: false });
    check('switch off: X is listed again', show.status === 200 && !!(await listed(X.handle)) && (await get(`/api/posts/${tile.id}`)).status === 200);

    // The profile form sets and clears the class; 18+ is still its own flag.
    const viaPatchAdult = await call('PATCH', `/api/creators/${h}`, null, { audience: 'adult' });
    check('profile edit refuses audience=adult', viaPatchAdult.status === 400, `HTTP ${viaPatchAdult.status}`);
    const toGeneral = await call('PATCH', `/api/creators/${h}`, null, { audience: 'general' });
    check('profile edit sets general', toGeneral.status === 200 && toGeneral.json?.audience === 'general', JSON.stringify(toGeneral.json?.audience));
    const toSplus = await call('PATCH', `/api/creators/${h}`, null, { audience: 'splus' });
    check('profile edit sets S+', toSplus.status === 200 && toSplus.json?.audience === 'splus', JSON.stringify(toSplus.json?.audience));

    // 18+ wins over S+ and is not downgraded in bulk.
    if (!me0.user.has_pin) await call('POST', '/api/me/pin', null, { pin: PIN, password: PASS });
    const unlock = await call('POST', '/api/adult/unlock', null, { pin: PIN });
    if (unlock.status === 200) {
      const adult = await call('POST', '/api/creators-classify', null, { handles: [X.handle], audience: 'adult' });
      check('bulk classify X as 18+', adult.status === 200 && adult.json?.updated?.includes(X.handle), JSON.stringify(adult.json));
      check('18+ wins: X is shown as adult', (await listed(X.handle))?.audience === 'adult');
      const down = await call('POST', '/api/creators-classify', null, { handles: [X.handle], audience: 'splus' });
      check('an 18+ profile is not downgraded to S+', down.json?.updated?.length === 0 && down.json?.skipped?.[0]?.handle === X.handle, JSON.stringify(down.json));
      const off = await call('PATCH', `/api/creators/${h}`, null, { adult: false });
      check('18+ taken off again on the profile', off.status === 200 && off.json?.audience === 'splus', JSON.stringify(off.json?.audience));
      await call('POST', '/api/adult/lock', null, {});
    } else console.log(`skip 18+ checks: unlock answered ${unlock.status} (set SMOKE_PIN)`);
  } finally {
    await call('PATCH', '/api/me', null, { hide_splus: false });
    const reset = await call('POST', '/api/creators-classify', null, { handles: [X.handle], audience: before === 'general' ? 'general' : 'unknown' });
    check(`X restored to ${before}`, reset.json?.updated?.includes(X.handle) && (await listed(X.handle))?.audience === before, JSON.stringify(reset.json));
  }
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exitCode = failures ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
