import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Path, Schema} from 'effect';
import {describe, expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {bearerTokenMatches} from '@threadnote/threadnote/team_memory_server/http';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {
  makeTeamMemoryFixture,
  TEAM_MEMORY_IDENTITY_TOOL,
  teamMemoryJsonRpc,
  writeTeamMemoryFixtureConfig,
} from '../helpers/team-memory-server.js';

const IdentityEnvelope = Schema.Struct({
  result: Schema.Struct({structuredContent: Schema.Struct({identity: Schema.Unknown})}),
});

const identityOf = (body: string) =>
  Schema.decodeUnknownSync(IdentityEnvelope)(teamMemoryJsonRpc(body)).result.structuredContent.identity;

describe('team memory server HTTP surface', () => {
  effectIt.effect('serves health without a token and refuses MCP and metrics without the bearer token', () =>
    Effect.gen(function* () {
      const fixture = yield* makeTeamMemoryFixture();
      expect((yield* fixture.request({path: '/healthz', token: null})).status).toBe(200);
      expect(yield* fixture.request({path: '/readyz', token: null})).toMatchObject({status: 200});
      for (const token of [null, 'wrong-token']) {
        const rejected = yield* fixture.request({
          body: {id: 1, jsonrpc: '2.0', method: 'tools/list', params: {}},
          headers: {'mcp-protocol-version': '2026-07-28'},
          token,
        });
        expect(rejected.status).toBe(401);
        expect(rejected.headers.get('www-authenticate')).toContain('Bearer');
        expect((yield* fixture.request({path: '/metrics', token})).status).toBe(401);
      }
      expect((yield* fixture.request({path: '/unknown'})).status).toBe(404);
      expect(bearerTokenMatches('bearer fixture', 'fixture')).toBe(true);
      expect(bearerTokenMatches('Bearer fixturE', 'fixture')).toBe(false);
      expect(bearerTokenMatches('Basic fixture', 'fixture')).toBe(false);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('resolves the gateway identity and reloads shares and the token when their files change', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* makeTeamMemoryFixture();
      const callIdentity = (token?: string) =>
        Effect.gen(function* () {
          const response = yield* fixture.request({
            body: {
              id: 2,
              jsonrpc: '2.0',
              method: 'tools/call',
              params: {
                _meta: {
                  'io.modelcontextprotocol/clientCapabilities': {},
                  'io.modelcontextprotocol/clientInfo': {name: 'identity-fixture', version: '1.0.0'},
                  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                },
                arguments: {},
                name: TEAM_MEMORY_IDENTITY_TOOL,
              },
            },
            headers: {
              'mcp-method': 'tools/call',
              'mcp-name': TEAM_MEMORY_IDENTITY_TOOL,
              'mcp-protocol-version': '2026-07-28',
              'x-forwarded-user-agent': 'cursor-agent/2.1',
            },
            ...(token === undefined ? {} : {token}),
          });
          return response;
        });

      const first = yield* callIdentity();
      expect(first.status).toBe(200);
      expect(identityOf(first.body)).toEqual({
        allowedShares: ['docs', 'mobile'],
        client: {name: 'cursor-agent/2.1', verified: false},
        principal: 'gateway',
      });

      yield* writeTeamMemoryFixtureConfig(fixture.configPath, ['docs', 'mobile', 'web-platform']);
      expect(identityOf((yield* callIdentity()).body)).toMatchObject({
        allowedShares: ['docs', 'mobile', 'web-platform'],
      });

      // An invalid change keeps the last valid config instead of dropping shares.
      yield* fs.writeFileString(fixture.configPath, '{"version": 1, "shares": []');
      expect(identityOf((yield* callIdentity()).body)).toMatchObject({
        allowedShares: ['docs', 'mobile', 'web-platform'],
      });

      yield* fs.writeFileString(path.join(fixture.directory, 'token'), 'rotated-gateway-token-value\n');
      expect((yield* callIdentity()).status).toBe(401);
      expect((yield* callIdentity('rotated-gateway-token-value')).status).toBe(200);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
