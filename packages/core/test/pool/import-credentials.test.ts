import { describe, expect, it } from 'vitest';
import { parseImport } from '../../src/pool/import-credentials.js';

describe('parseImport', () => {
  it('reads a kiro.rs credentials.json array', () => {
    const text = JSON.stringify([
      {
        refreshToken: 'r1',
        clientId: 'c1',
        clientSecret: 's1',
        authMethod: 'idc',
        region: 'us-east-1',
      },
      { refreshToken: 'r2', clientId: 'c2', clientSecret: 's2', authMethod: 'idc' },
    ]);
    const { accounts, errors } = parseImport(text);
    expect(errors).toEqual([]);
    expect(accounts.map((a) => a.credentials.refreshToken)).toEqual(['r1', 'r2']);
    expect(accounts[0].credentials).toMatchObject({
      clientId: 'c1',
      clientSecret: 's1',
      region: 'us-east-1',
    });
  });

  it('merges a kiro-cli snake_case token row with its device registration pasted after it', () => {
    const text = [
      JSON.stringify({
        access_token: 'a',
        refresh_token: 'r',
        expires_at: '2026-10-29T10:00:00Z',
        region: 'us-east-1',
        start_url: 'https://view.awsapps.com/start',
      }),
      JSON.stringify({ client_id: 'cid', client_secret: 'csec', region: 'us-east-1' }),
    ].join('\n');
    const { accounts, errors } = parseImport(text, 'friend');
    expect(errors).toEqual([]);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      name: 'friend',
      source: 'import',
      startUrl: undefined,
      credentials: { refreshToken: 'r', accessToken: 'a', clientId: 'cid', clientSecret: 'csec' },
    });
    expect(accounts[0].credentials.expiresAt).toBe('2026-10-29T10:00:00.000Z');
  });

  it('keeps an IAM Identity Center start URL', () => {
    const { accounts } = parseImport(
      JSON.stringify({
        credentials: { refreshToken: 'r', clientId: 'c', clientSecret: 's' },
        startUrl: 'https://d-123.awsapps.com/start',
      }),
    );
    expect(accounts[0].startUrl).toBe('https://d-123.awsapps.com/start');
  });

  it('rejects social logins and entries without a client registration', () => {
    const { accounts, errors } = parseImport(
      JSON.stringify([
        { refreshToken: 'r1', authMethod: 'social', provider: 'Github' },
        { refreshToken: 'r2', clientId: 'c2' },
      ]),
    );
    expect(accounts).toEqual([]);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatch(/social/);
    expect(errors[1]).toMatch(/clientSecret/);
  });

  it('reads idc, builder-id and iam in any spelling as one kind', () => {
    const methods = ['idc', 'IdC', 'builder-id', 'BuilderId', 'builder_id', 'iam', 'IAM'];
    const { accounts, errors } = parseImport(
      JSON.stringify(
        methods.map((authMethod, i) => ({
          refreshToken: `r${i}`,
          clientId: 'c',
          clientSecret: 's',
          authMethod,
        })),
      ),
    );
    expect(errors).toEqual([]);
    expect(accounts).toHaveLength(methods.length);
  });

  it('rejects external identity provider (Entra ID / Okta) credentials with a clear error', () => {
    const reg = { clientId: 'c', clientSecret: 's' };
    const { accounts, errors } = parseImport(
      JSON.stringify([
        { refreshToken: 'r1', ...reg, authMethod: 'external_idp' },
        { refreshToken: 'r2', clientId: 'c', authMethod: 'Okta' },
        { refreshToken: 'r3', authMethod: 'EntraID' },
        { refreshToken: 'r4', ...reg, tokenEndpoint: 'https://idp.example.com/oauth2/token' },
        // Host checked as a parsed URL, not as a substring.
        {
          refreshToken: 'r5',
          ...reg,
          authMethod: 'idc',
          tokenEndpoint: 'https://oidc.us-east-1.amazonaws.com.idp.example.com/token',
        },
        {
          refreshToken: 'r6',
          ...reg,
          tokenEndpoint: 'https://idp.example.com/oidc.us-east-1.amazonaws.com/token',
        },
        { refreshToken: 'r7', ...reg, tokenEndpoint: 'not a url' },
      ]),
    );
    expect(accounts).toEqual([]);
    expect(errors).toHaveLength(7);
    for (const e of errors) {
      expect(e).toMatch(/external identity provider .* not supported/);
      expect(e).not.toContain('idp.example.com');
    }
  });

  it('takes OIDC credentials naming an AWS token endpoint or the IdP behind Identity Center', () => {
    const { accounts, errors } = parseImport(
      JSON.stringify([
        {
          refreshToken: 'r1',
          clientId: 'c',
          clientSecret: 's',
          tokenEndpoint: 'https://oidc.us-east-1.amazonaws.com/token',
        },
        {
          refresh_token: 'r2',
          client_id: 'c',
          client_secret: 's',
          token_endpoint: 'https://oidc.eu-central-1.amazonaws.com/token',
        },
        // Identity Center with Okta / Entra as its identity source is a normal setup.
        {
          refreshToken: 'r3',
          clientId: 'c',
          clientSecret: 's',
          authMethod: 'IdC',
          provider: 'Okta',
        },
        {
          refreshToken: 'r4',
          clientId: 'c',
          clientSecret: 's',
          authMethod: 'IdC',
          provider: 'External',
        },
        { refreshToken: 'r5', clientId: 'c', clientSecret: 's', provider: 'EntraID' },
      ]),
    );
    expect(errors).toEqual([]);
    expect(accounts.map((a) => a.credentials.refreshToken)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
  });

  it('takes an authMethod it does not know like idc, client registration still required', () => {
    const { accounts, errors } = parseImport(
      JSON.stringify([
        { refreshToken: 'r1', clientId: 'c', clientSecret: 's', authMethod: 'IdentityCenter' },
        { refreshToken: 'r2', clientId: 'c', authMethod: 'IdentityCenter' },
      ]),
    );
    expect(accounts.map((a) => a.credentials.refreshToken)).toEqual(['r1']);
    expect(errors).toEqual([expect.stringMatching(/entry 2: missing clientId \/ clientSecret/)]);
  });

  it('reports invalid JSON and text without a refresh token', () => {
    expect(() => parseImport('not json')).toThrow(/not valid JSON/);
    expect(parseImport('{"clientId":"c"}').errors[0]).toMatch(/refreshToken/);
  });
});
