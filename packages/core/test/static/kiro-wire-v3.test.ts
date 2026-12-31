/**
 * Static guard: the upstream wire is kiro-cli V3 (KAS) only.
 *
 * 网关只模拟 kiro-cli `chat --v3`(KAS)一套 wire(见 PITFALLS「kiro-cli V3(KAS)的 wire」)。
 * V2(Rust 引擎)的专属形态一旦回流,上游看到的就是两套客户端拼出来的请求——没有任何真实
 * 客户端这样发。这里扫描去掉注释后的 `src/`,钉死这些 V2 遗留不再出现:
 *   - target `AmazonCodeWhispererStreamingService.*`、UA service `codewhispererstreaming`
 *   - REST 路径 `…kiro.dev/generateAssistantResponse` / `…kiro.dev/mcp`
 *   - body 的 `envState`、assistant 的 `messageId`
 * `origin` 的取值不是 V2 的判别子(V3 交互会话同样发 `KIRO_CLI`,非交互会话发 `AI_EDITOR`),这里钉的是
 * 来源:只能取自 client profile,字面量只许出现在 `kiro/client-profile.ts` 的兜底快照里。
 * GetUsageLimits 仍由 kiro-cli 的 Rust 外壳发,它的 `AmazonCodeWhispererService` target 不在此列。
 *
 * ## 放行的另一个主机:社交登录的刷新
 *
 * GitHub / Google 登录的凭据由 Kiro 自己的 auth service 刷新
 * (`prod.us-east-1.auth.desktop.kiro.dev`),不是 AWS SSO OIDC。这是 KAS / shell 两个身份之外
 * 唯一放行的主机,**来源同样是参考实现、未抓包验证**。这里钉死:字面量只许出现在
 * `kiro/token-manager.ts` 一处、region 不拼进 host、只有 `socialRefreshTokenOf()` 为真的凭据
 * 能走到它,而且 OIDC 那条路遇到社交凭据必须抛错而不是发给 AWS。
 *
 * ## 放行的偏离:`tokentype: API_KEY`
 *
 * fixture 的 `kas` / `shell` 两个身份都是设备码登录录出来的,没有 Kiro API Key 的样本,而
 * API Key 做 bearer 时上游要靠这个头区分凭据类型。**来源:参考实现,未抓包验证**。这是 KAS
 * 身份之外唯一有意的头偏离,所以这里显式放行**一处**并钉死它:只许出现在
 * `kiro/provider.ts`,且只在 `apiKeyOf()` 为真时发——别的账号一个字节都不变。
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SRC_ROOT, stripComments, walkTsFiles } from '../helpers/static-scan.js';

/** 上游 body 的构造点;`messageId` 只在这里查(SSE 响应自己也有同名的 `msg_…` id)。 */
const isWireBodyBuilder = (rel: string) =>
  rel.startsWith(path.join('kiro', 'model', 'requests')) ||
  rel === path.join('claude', 'converter.ts');

const FORBIDDEN: Array<[string, RegExp, (rel: string) => boolean]> = [
  ['V2 streaming target', /AmazonCodeWhispererStreamingService/, () => true],
  ['V2 UA service id', /codewhispererstreaming/, () => true],
  ['V2 REST paths', /kiro\.dev\/(generateAssistantResponse|mcp)\b/, () => true],
  ['V2 envState', /\benvState\b/, () => true],
  [
    'origin literal outside the client profile',
    /['"](KIRO_CLI|AI_EDITOR)['"]/,
    (rel) => rel !== path.join('kiro', 'client-profile.ts'),
  ],
  ['V2 assistant messageId', /\bmessageId\b/, isWireBodyBuilder],
];

describe('upstream wire is kiro-cli V3 only', () => {
  const files = walkTsFiles(SRC_ROOT);

  it('scans a non-trivial set of source files', () => {
    expect(files.length).toBeGreaterThan(40);
  });

  for (const [label, pattern, inScope] of FORBIDDEN) {
    it(`no ${label} in src/`, () => {
      const hits = files
        .map((f) => path.relative(SRC_ROOT, f))
        .filter(inScope)
        .filter((rel) =>
          pattern.test(stripComments(fs.readFileSync(path.join(SRC_ROOT, rel), 'utf8'))),
        );
      expect(hits).toEqual([]);
    });
  }

  it('the messageId scope still covers the wire body builders', () => {
    expect(
      files.map((f) => path.relative(SRC_ROOT, f)).filter(isWireBodyBuilder).length,
    ).toBeGreaterThan(2);
  });

  describe('the social login refresh host', () => {
    const TOKEN_MANAGER = path.join('kiro', 'token-manager.ts');
    /** The host as it goes on the wire, in any string literal. */
    const HOST = /prod\.us-east-1\.auth\.desktop\.kiro\.dev/g;

    it('is written in no source file but the token manager', () => {
      const hits = files
        .map((f) => path.relative(SRC_ROOT, f))
        .filter((rel) => {
          HOST.lastIndex = 0;
          return HOST.test(stripComments(fs.readFileSync(path.join(SRC_ROOT, rel), 'utf8')));
        });
      expect(hits).toEqual([TOKEN_MANAGER]);
    });

    it('has one construction site and is reached only by a social credential', () => {
      const source = stripComments(fs.readFileSync(path.join(SRC_ROOT, TOKEN_MANAGER), 'utf8'));
      // One literal (the `SOCIAL_REFRESH_HOST` constant); everything else refers to it.
      expect(source.match(HOST)).toHaveLength(1);
      // The OIDC region is never interpolated into it: a social refresh is us-east-1 only.
      expect(source).toMatch(/const SOCIAL_REFRESH_HOST = 'prod\.us-east-1\.auth\.desktop/);
      // The request is guarded by the discriminator, not by a bare `authMethod` read.
      const fn = source.slice(source.indexOf('export async function refreshSocialToken'));
      expect(fn.slice(0, fn.indexOf('axios'))).toMatch(/socialRefreshTokenOf\(credentials\)/);
      // And the OIDC path refuses a social credential rather than sending it to AWS.
      const oidc = source.slice(
        source.indexOf('export async function refreshToken'),
        source.indexOf('export async function refreshSocialToken'),
      );
      expect(oidc).toMatch(/socialRefreshTokenOf\(credentials\)[\s\S]{0,120}throw new Error/);
    });
  });

  describe('the one allowed deviation: tokentype: API_KEY', () => {
    const PROVIDER = path.join('kiro', 'provider.ts');
    /** The header as it goes on the wire: a key named `tokentype`, in any casing. */
    const HEADER_KEY = /\btokentype\s*:/gi;

    it('is written in no source file but the provider', () => {
      const hits = files
        .map((f) => path.relative(SRC_ROOT, f))
        .filter((rel) => {
          HEADER_KEY.lastIndex = 0;
          return HEADER_KEY.test(stripComments(fs.readFileSync(path.join(SRC_ROOT, rel), 'utf8')));
        });
      expect(hits).toEqual([PROVIDER]);
    });

    it('is sent only when the credential is an API key', () => {
      const source = stripComments(fs.readFileSync(path.join(SRC_ROOT, PROVIDER), 'utf8'));
      // The header has exactly one construction site, and it is guarded by `apiKeyOf(...)`:
      // a credential of any other kind cannot reach it.
      expect(source.match(HEADER_KEY)).toHaveLength(1);
      const builder = source.slice(source.indexOf('function apiKeyTokenTypeHeader'));
      expect(builder).toMatch(/apiKeyOf\(credentials\)\s*\?\s*\{\s*tokentype:\s*'API_KEY'\s*\}/);
    });
  });
});
