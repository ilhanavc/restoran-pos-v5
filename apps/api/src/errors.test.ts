import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { z } from 'zod';
import { RepositoryError } from '@restoran-pos/db';
import {
  AuthError,
  AUTH_MESSAGE_KEYS,
  domainError,
  toHttpError,
} from './errors.js';
import { errorHandler } from './middleware/errorHandler.js';

describe('toHttpError', () => {
  it('AuthError → correct status and envelope', () => {
    const messageKey = AUTH_MESSAGE_KEYS['AUTH_TOKEN_INVALID'];
    if (messageKey === undefined) throw new Error('missing key');
    const err = new AuthError('AUTH_TOKEN_INVALID', messageKey, 401);
    const { status, body } = toHttpError(err);
    expect(status).toBe(401);
    expect(body.error.code).toBe('AUTH_TOKEN_INVALID');
    expect(body.error.message_key).toBe('error.auth.tokenInvalid');
  });

  it('RepositoryError unique → 409 RESOURCE_CONFLICT', () => {
    const { status, body } = toHttpError(new RepositoryError('unique'));
    expect(status).toBe(409);
    expect(body.error.code).toBe('RESOURCE_CONFLICT');
  });

  it('RepositoryError foreign_key TABLE_NOT_FOUND → 404 + code passthrough', () => {
    const { status, body } = toHttpError(
      new RepositoryError('foreign_key', 'TABLE_NOT_FOUND'),
    );
    expect(status).toBe(404);
    expect(body.error.code).toBe('TABLE_NOT_FOUND');
    expect(body.error.message_key).toBe('error.resource.table_not_found');
  });

  it('RepositoryError foreign_key CUSTOMER_NOT_FOUND → 409 + code passthrough', () => {
    const { status, body } = toHttpError(
      new RepositoryError('foreign_key', 'CUSTOMER_NOT_FOUND'),
    );
    expect(status).toBe(409);
    expect(body.error.code).toBe('CUSTOMER_NOT_FOUND');
    expect(body.error.message_key).toBe('error.resource.customer_not_found');
  });

  it('RepositoryError not_found → 404 RESOURCE_NOT_FOUND', () => {
    const { status, body } = toHttpError(new RepositoryError('not_found'));
    expect(status).toBe(404);
    expect(body.error.code).toBe('RESOURCE_NOT_FOUND');
  });

  it('RepositoryError check with messageKey → pass-through', () => {
    const { status, body } = toHttpError(
      new RepositoryError('check', 'error.order.compOnClosed'),
    );
    expect(status).toBe(409);
    expect(body.error.code).toBe('ORDER_INVARIANT_VIOLATED');
    expect(body.error.message_key).toBe('error.order.compOnClosed');
  });

  it('ZodError → 400 VALIDATION_ERROR with fields', () => {
    const schema = z.object({ email: z.string().email() });
    const result = schema.safeParse({ email: 'bad' });
    if (result.success) throw new Error('expected failure');
    const { status, body } = toHttpError(result.error);
    expect(status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details).toMatchObject({ fields: expect.any(Object) });
  });

  it('unknown error → 500 INTERNAL_ERROR', () => {
    const { status, body } = toHttpError(new Error('boom'));
    expect(status).toBe(500);
    expect(body.error.code).toBe('INTERNAL_ERROR');
  });

  it('body-parser entity.parse.failed → 400 MALFORMED_REQUEST_BODY', () => {
    // Session 103: bozuk JSON gövdesi fallback 500'e düşüyordu; mobil istemci
    // geçerli bir "geçersiz istek" yanıtını "sunucu çöktü" gibi gösteriyordu.
    const err = Object.assign(new SyntaxError('Unexpected token } in JSON'), {
      type: 'entity.parse.failed',
      status: 400,
    });
    const { status, body } = toHttpError(err);
    expect(status).toBe(400);
    expect(body.error.code).toBe('MALFORMED_REQUEST_BODY');
    expect(body.error.message_key).toBe('error.request.malformedBody');
  });

  it('düz SyntaxError (parse hatası DEĞİL) → hâlâ 500', () => {
    // Guard: dal `type` alanına bakar, yalnız `instanceof SyntaxError`'a değil.
    const { status, body } = toHttpError(new SyntaxError('kod hatası'));
    expect(status).toBe(500);
    expect(body.error.code).toBe('INTERNAL_ERROR');
  });

  it('domainError ORDER_NOT_FOUND → 404 + registry message_key (not error.internal)', () => {
    // Session 78 (task_7f45a99d) regresyon guard'ı: ORDER_NOT_FOUND registry'de
    // eksikti, ~19 sipariş 404'ü 'error.internal' message_key basıyordu.
    const { status, body } = toHttpError(domainError('ORDER_NOT_FOUND', 404));
    expect(status).toBe(404);
    expect(body.error.code).toBe('ORDER_NOT_FOUND');
    expect(body.error.message_key).toBe('error.order.notFound');
  });

  it('every domainError(CODE) literal in src is registered in AUTH_MESSAGE_KEYS', () => {
    // Session 78 (task_56cd16fe) — kalıcı registry-completeness guard'ı: kaynak
    // ağacındaki her `domainError('CODE'` literali AUTH_MESSAGE_KEYS'te olmalı,
    // aksi halde 'error.internal' fallback'ine düşer (ORDER_NOT_FOUND sınıfı bug).
    // Yeni bir kod eklenip registry'ye yazılmazsa bu test kırılır.
    //
    // ⚠️ KAPSAM SINIRI (S141 güvenlik kapısı): bu tarama yalnız `domainError(`
    // literallerini görür. **19 kod** satır-içi yanıt gövdelerinde yazılıyor
    // (rate-limit handler'ları, `middleware/authenticate|authorize|bridge-token|
    // print-agent-auth`, `errors.ts`'in kendi dalları) ve buraya HİÇ girmiyor.
    // S141'de hepsi elle sayıldı → kayıtsız gerçek bulgu YOK. Taramayı genişleten
    // kişi iki yanlış-pozitife dikkat etsin: (a) TS birleşim tipi anotasyonları
    // (`code: 'A' | 'B'`), (b) kendi sabit `message_key`'ini taşıyan gövdeler.
    //
    // ⚠️ Bu test metnin GÖRÜNDÜĞÜNÜ kanıtlamaz — kullanıcıya görünen metnin
    // kontratı `code`'dur ve istemci sözlüğünden gelir (ADR-006 §2 Amd, S141).
    const srcDir = fileURLToPath(new URL('.', import.meta.url));
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir)) {
        const p = join(dir, entry);
        if (statSync(p).isDirectory()) out.push(...walk(p));
        else if (p.endsWith('.ts') && !p.endsWith('.test.ts')) out.push(p);
      }
      return out;
    };
    const re = /domainError\(\s*'([A-Z_]+)'/g;
    const missing = new Set<string>();
    for (const file of walk(srcDir)) {
      const content = readFileSync(file, 'utf8');
      let m: RegExpExecArray | null;
      while ((m = re.exec(content)) !== null) {
        const code = m[1] as string;
        if (!(code in AUTH_MESSAGE_KEYS)) missing.add(code);
      }
    }
    expect([...missing].sort()).toEqual([]);
  });

  it('all static message_keys match error.<domain>.<camelCase> format', () => {
    // ADR-006: error.<domain>.<camelCase> — `error.internal` gibi tek-segment
    // generic anahtarlar da kabul (domain'e ait olmayan sistem hataları).
    const pattern = /^error\.[a-z][a-zA-Z]+(\.[a-z][a-zA-Z]+)*$/;
    for (const [code, key] of Object.entries(AUTH_MESSAGE_KEYS)) {
      expect(key, `${code} → ${key}`).toMatch(pattern);
    }
  });
});

describe('errorHandler + express.json (gerçek body-parser)', () => {
  // Yukarıdaki unit test hatayı ELDE üretiyor; bu test aynı yolu GERÇEK
  // `express.json()` ile geçirir — `entity.parse.failed` varsayımı taklide
  // değil, kullandığımız Express sürümünün davranışına dayansın diye.
  const app = express();
  app.use(express.json());
  app.post('/echo', (req, res) => {
    res.status(200).json({ data: req.body });
  });
  app.use(errorHandler);

  it('bozuk JSON gövdesi → 400 MALFORMED_REQUEST_BODY (500 DEĞİL)', async () => {
    const res = await request(app)
      .post('/echo')
      .set('Content-Type', 'application/json')
      .send('{"kirik": ');

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MALFORMED_REQUEST_BODY');
  });

  it.each([
    ['corrupt gzip body', 'gzip', Buffer.from('bu gzip değil')],
    ['truncated gzip body', 'gzip', gzipSync('{"a":1}').subarray(0, 12)],
    ['unknown content encoding', 'x-bilinmeyen', Buffer.from('{}')],
  ])('%s → 400 MALFORMED_REQUEST_BODY, not 500', async (_name, encoding, body) => {
    const res = await request(app)
      .post('/echo')
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', encoding)
      .serialize((b: unknown) => b as string)
      .send(body);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MALFORMED_REQUEST_BODY');
  });

  it('a valid gzip body is still read', async () => {
    const res = await request(app)
      .post('/echo')
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'gzip')
      .serialize((b: unknown) => b as string)
      .send(gzipSync('{"saglam":true}'));

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ saglam: true });
  });

  it('our own error that merely carries a 4xx status is still 500', () => {
    // An upstream client error (e.g. a failed HTTP call) can carry `status: 400`;
    // that is our fault, not the caller's.
    const { status } = toHttpError(Object.assign(new Error('upstream'), { status: 400 }));
    expect(status).toBe(500);
  });

  it('geçerli JSON gövdesi → 200 (regresyon guard)', async () => {
    const res = await request(app)
      .post('/echo')
      .set('Content-Type', 'application/json')
      .send({ saglam: true });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ saglam: true });
  });
});
