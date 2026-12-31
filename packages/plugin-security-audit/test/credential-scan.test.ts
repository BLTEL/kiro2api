import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { scanCredentials } from '../src/credential-scan.js';

const OPENAI_KEY = `sk-proj-${'A1b2C3d4E5f6G7h8I9j0K1l2'}`;
const GITHUB_TOKEN = `ghp_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'}`;
const AWS_KEY = 'AKIA1234567890ABCDEF';
const JWT =
  'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

describe('credential scan — positives', () => {
  it.each([
    ['bound password', 'password=hunter2'],
    ['Chinese bound password', '密码：abc123'],
    ['bound numeric password', 'password: 123456'],
    ['ASCII key bound to field', 'api_key = "abc123def"'],
    ['API key in prose', 'use this token: abc123def'],
    ['multiline assignment', 'token =\n  abc123def'],
    ['bare OpenAI key', OPENAI_KEY],
    ['bare GitHub token', GITHUB_TOKEN],
    ['bare AWS access key', AWS_KEY],
    ['bare JWT', JWT],
    ['Bearer header', `Authorization: Bearer ${'abcdefghijklmnop1234'}`],
    ['PEM private key', '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----'],
  ])('%s', (_name, text) => {
    expect(scanCredentials(text, 2).hit).toBe(true);
  });
});

describe('credential scan — negatives', () => {
  it.each([
    ['asking what an API key is', 'Please explain what an API key is.'],
    ['field mention only', 'The password field is required.'],
    ['type annotation', 'apiKey: string'],
    ['env reference', 'api_key = process.env.API_KEY'],
    ['function call', 'token = await getToken()'],
    ['placeholder value', 'my api key is your_api_key_here'],
    ['repeated placeholder', `sk-${'x'.repeat(30)}`],
    ['Chinese field discussion', '这里讨论密码字段怎么命名'],
    ['clean prose', 'the weather is nice today'],
    ['numeric budget near token word', 'Our token budget is 200000.'],
  ])('%s', (_name, text) => {
    expect(scanCredentials(text, 2).hit).toBe(false);
  });
});

describe('strictness (CREDENTIAL_SCAN_MIN_INDICATORS)', () => {
  it('a bare known-format key scores 2 (format + value shape)', () => {
    expect(scanCredentials(OPENAI_KEY, 2).hit).toBe(true);
    expect(scanCredentials(OPENAI_KEY, 3).hit).toBe(false);
  });

  it('a bound short password scores 3 (value + binding + nearby word)', () => {
    expect(scanCredentials('password=hunter2', 3).hit).toBe(true);
    expect(scanCredentials('password=hunter2', 4).hit).toBe(false);
  });

  it('a field-bound known-format key scores 4 and passes the strictest setting', () => {
    const text = `api_key: "${OPENAI_KEY}"`;
    expect(scanCredentials(text, 4).hit).toBe(true);
  });
});

describe('performance', () => {
  it('scans a 128k single-line text in under a second', () => {
    const text = `token ${'Ab1c2d3 '.repeat(16_000)}`.slice(0, 128_000);
    expect(text.length).toBe(128_000);
    const started = performance.now();
    const result = scanCredentials(text, 4);
    const elapsed = performance.now() - started;
    expect(result.hit).toBe(false);
    expect(elapsed).toBeLessThan(1000);
  });
});
