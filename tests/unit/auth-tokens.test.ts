import { afterEach, describe, expect, it } from 'vitest';
import { clearWorkspace, freshEnv } from '../helpers/stack.js';

/**
 * The token pair, and the two rules that carry the whole security argument:
 *
 * 1. A refresh token is single-use. Presenting a spent one means two parties hold it,
 *    so the entire family dies — including the copy the legitimate client is holding.
 *    That is the point: a silent theft becomes a visible logout.
 * 2. An empty allowlist denies everyone. The tempting reading — "nothing configured, so
 *    let everyone in" — turns a missing env var into an open public URL.
 */

const AUTH_ENV = {
  AUTH_GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.com',
  AUTH_GOOGLE_CLIENT_SECRET: 'test-secret',
  AUTH_JWT_SECRET: 'test-jwt-secret-that-is-long-enough-for-hs256',
  AUTH_ALLOWED_EMAILS: 'yale@example.com, Someone.Else@Example.com',
};

const load = async (env: Record<string, string | undefined> = {}) => {
  await freshEnv({ ...AUTH_ENV, ...env });
  const [tokens, google, guard] = await Promise.all([
    import('../../src/auth/tokens.js'),
    import('../../src/auth/google.js'),
    import('../../src/auth/guard.js'),
  ]);
  return { tokens, google, guard };
};

const USER = { sub: 'google-123', email: 'yale@example.com', name: 'Yale' };

describe('auth tokens', () => {
  afterEach(async () => {
    await clearWorkspace();
  });

  it('round-trips an access token and rejects a tampered one', async () => {
    const { tokens } = await load();
    const token = await tokens.signAccessToken(USER);

    expect(await tokens.verifyAccessToken(token)).toMatchObject({ sub: 'google-123', email: 'yale@example.com' });

    // Flip a character at the *front* of the signature, not the end.
    //
    // An HS256 signature is 32 bytes, which base64url encodes into 43 characters —
    // 258 bits of alphabet for 256 bits of data. The last character therefore carries
    // two bits that decode to nothing, so swapping it between 'A' (000000) and 'B'
    // (000001) can leave the decoded bytes *identical* and the "forged" token verifies
    // fine. That is what this test used to do, and it made it fail roughly one run in
    // sixteen — whenever the signature happened to end in 'A'. Worse than flaky: on
    // every other run it was asserting that an untampered token is rejected, which is
    // not a property anyone wants.
    const [h, p, sig] = token.split('.');
    const forged = `${h}.${p}.${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`;
    expect(forged).not.toBe(token);
    expect(await tokens.verifyAccessToken(forged)).toBeNull();
    expect(await tokens.verifyAccessToken('not-a-jwt')).toBeNull();
  });

  it('will not verify a token signed with a different secret', async () => {
    const a = await load();
    const token = await a.tokens.signAccessToken(USER);
    // Rotating AUTH_JWT_SECRET is the blunt "log everyone out now" lever; this is what
    // makes it work.
    const b = await load({ AUTH_JWT_SECRET: 'a-completely-different-secret-value-here' });
    expect(await b.tokens.verifyAccessToken(token)).toBeNull();
  });

  it('rejects an expired access token', async () => {
    const { tokens } = await load({ AUTH_ACCESS_TTL_SEC: '-30' });
    expect(await tokens.verifyAccessToken(await tokens.signAccessToken(USER))).toBeNull();
  });

  it('rotates a refresh token, spending the old one', async () => {
    const { tokens } = await load();
    const first = await tokens.issueRefreshToken(USER);

    const rotated = await tokens.rotateRefreshToken(first);
    expect(rotated).toMatchObject({ ok: true });
    if (!rotated.ok) return;
    expect(rotated.refreshToken).not.toBe(first);
    expect(rotated.user.email).toBe('yale@example.com');
  });

  it('revokes the whole family when a spent token comes back', async () => {
    const { tokens } = await load();
    const first = await tokens.issueRefreshToken(USER);
    const rotated = await tokens.rotateRefreshToken(first);
    expect(rotated.ok).toBe(true);
    if (!rotated.ok) return;

    // The replay. Either the client resent it or someone stole it — indistinguishable.
    const replay = await tokens.rotateRefreshToken(first);
    expect(replay).toMatchObject({ ok: false, reason: 'reused' });

    // …so the *live* token dies too. This is the part worth pinning: revoking only the
    // replayed token would leave the thief's copy working if it was the thief who won
    // the race.
    expect(await tokens.rotateRefreshToken(rotated.refreshToken)).toMatchObject({ ok: false, reason: 'invalid' });
  });

  it('rejects a made-up refresh token without touching disk state', async () => {
    const { tokens } = await load();
    const real = await tokens.issueRefreshToken(USER);
    expect(await tokens.rotateRefreshToken('nope')).toMatchObject({ ok: false, reason: 'invalid' });
    // A right id with a wrong secret must not be enough.
    const id = real.split('.')[0];
    expect(await tokens.rotateRefreshToken(`${id}.wrong-secret`)).toMatchObject({ ok: false, reason: 'invalid' });
    // …and the real one still works, i.e. the failures above did not burn it.
    expect(await tokens.rotateRefreshToken(real)).toMatchObject({ ok: true });
  });

  it('expires a refresh token', async () => {
    const { tokens } = await load({ AUTH_REFRESH_TTL_DAYS: '-1' });
    const t = await tokens.issueRefreshToken(USER);
    expect(await tokens.rotateRefreshToken(t)).toMatchObject({ ok: false, reason: 'expired' });
  });

  it('logout revokes every token in the family', async () => {
    const { tokens } = await load();
    const first = await tokens.issueRefreshToken(USER);
    const rotated = await tokens.rotateRefreshToken(first);
    if (!rotated.ok) throw new Error('rotate failed');

    const fam = await tokens.familyOf(rotated.refreshToken);
    expect(fam).toBeTruthy();
    await tokens.revokeFamily(fam!);
    expect(await tokens.rotateRefreshToken(rotated.refreshToken)).toMatchObject({ ok: false, reason: 'invalid' });
  });
});

describe('auth allowlist', () => {
  it('matches case-insensitively and ignores surrounding whitespace', async () => {
    const { google } = await load();
    expect(google.isAllowed('yale@example.com')).toBe(true);
    expect(google.isAllowed('YALE@Example.com')).toBe(true);
    expect(google.isAllowed('someone.else@example.com')).toBe(true);
    expect(google.isAllowed('stranger@example.com')).toBe(false);
  });

  it('lets nobody in when the list is empty', async () => {
    const { google } = await load({ AUTH_ALLOWED_EMAILS: '' });
    expect(google.isAllowed('yale@example.com')).toBe(false);
    expect(google.isAllowed('anyone@anywhere.com')).toBe(false);
  });

  it('does not treat gmail-style dots or plus tags as the same address', async () => {
    // Google does, but we are comparing strings, and quietly accepting
    // yale+anything@ would widen a list whose whole job is to be narrow.
    const { google } = await load();
    expect(google.isAllowed('yale+test@example.com')).toBe(false);
  });
});

describe('auth configuration', () => {
  it('is off when nothing is configured, and says so', async () => {
    const { guard } = await freshEnv({
      AUTH_GOOGLE_CLIENT_ID: undefined,
      AUTH_GOOGLE_CLIENT_SECRET: undefined,
      AUTH_JWT_SECRET: undefined,
    }).then(() => import('../../src/auth/guard.js')).then((guard) => ({ guard }));
    expect(guard.isAuthEnabled()).toBe(false);
    expect(() => guard.assertAuthConfig()).not.toThrow();
    expect(guard.describeAuthState()).toContain('DISABLED');
  });

  it('refuses to start half-configured', async () => {
    // Two of three set is the dangerous state: someone believes the door is locked.
    const { guard } = await load({ AUTH_JWT_SECRET: undefined });
    expect(guard.isAuthEnabled()).toBe(false);
    expect(() => guard.assertAuthConfig()).toThrow(/AUTH_JWT_SECRET/);
  });

  it('warns when the gate is on but nobody is allowed through', async () => {
    const { guard } = await load({ AUTH_ALLOWED_EMAILS: '' });
    expect(guard.isAuthEnabled()).toBe(true);
    expect(guard.describeAuthState()).toContain('EMPTY');
  });

  it('guards every API path except the ones sign-in itself needs', async () => {
    const { guard } = await load();
    expect(guard.isPublicApiPath('/api/auth/config')).toBe(true);
    expect(guard.isPublicApiPath('/api/auth/google/start')).toBe(true);
    expect(guard.isPublicApiPath('/api/auth/refresh')).toBe(true);
    // Everything else, including endpoints nobody has written yet.
    expect(guard.isPublicApiPath('/api/roles')).toBe(false);
    expect(guard.isPublicApiPath('/api/dispatch')).toBe(false);
    expect(guard.isPublicApiPath('/api/auth/me')).toBe(false);
    expect(guard.isPublicApiPath('/api/something-invented-later')).toBe(false);
  });
});
