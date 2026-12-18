// Testes do A0 — redação e sanitização de dados sensíveis.
//
// Valores-sentinela EXCLUSIVOS: qualquer aparição de um sentinela numa saída
// que deveria estar protegida quebra o teste. As rotas de autenticação ainda
// não existem (Fase 1); por isso a proibição de corpo completo é verificada
// nas rotas existentes equivalentes (escrita e pesquisa) e no próprio logger.

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildApp } from '../apps/api/src/app.js';
import { prisma } from '../apps/api/src/config/prisma.js';
import {
  REDACTED,
  sanitizeLogValue,
  sanitizeSensitiveText,
  serializeErrorForLog,
  serializeRequestForLog,
  serializeResponseForLog,
} from '../apps/api/src/shared/redaction.js';
import {
  sanitizeMonitoringItemsForPersistence,
  startMonitoringRun,
} from '../apps/api/src/modules/monitoring/monitoring.service.js';

// Sentinelas únicas deste arquivo.
const S = {
  token: 'SENTINEL_A0_TOKEN_9c1f2e',
  apiKey: 'SENTINEL_A0_APIKEY_9c1f2e',
  departureToken: 'SENTINEL_A0_DEPARTURE_9c1f2e',
  bookingToken: 'SENTINEL_A0_BOOKING_9c1f2e',
  externalKey: 'SENTINEL_A0_EXTERNALKEY_9c1f2e',
  email: 'sentinel_a0_9c1f2e@example.test',
  password: 'SENTINEL_A0_PASSWORD_9c1f2e',
  cookie: 'SENTINEL_A0_COOKIE_9c1f2e',
  bearer: 'SENTINEL_A0_BEARER_9c1f2e',
  body: 'SENTINEL_A0_BODY_9c1f2e',
  preauthId: 'SENTINEL_A0_PREAUTH_9c1f2e',
};

const ALL_SENTINELS = Object.values(S);

function captureLogs() {
  const lines = [];
  return {
    lines,
    stream: {
      write(chunk) {
        lines.push(String(chunk));
        return true;
      },
    },
    text() {
      return lines.join('');
    },
  };
}

function assertNoSentinel(text, context) {
  for (const sentinel of ALL_SENTINELS) {
    assert.ok(
      !text.includes(sentinel),
      `sentinela vazou em ${context}: ${sentinel.slice(0, 24)}...`
    );
  }
}

// ---------- 1. Redação em logs de requisição ----------

test('A0: logs de requisição redigem token, api_key, tokens de voo, email, externalKey e cabeçalhos sensíveis', async (t) => {
  const logs = captureLogs();
  const app = buildApp({ logStream: logs.stream });
  t.after(() => app.close());

  const query = [
    `token=${S.token}`,
    `api_key=${S.apiKey}`,
    `departure_token=${S.departureToken}`,
    `booking_token=${S.bookingToken}`,
    `externalKey=${S.externalKey}`,
    `email=${S.email}`,
  ].join('&');

  const res = await app.inject({
    method: 'GET',
    url: `/health?${query}`,
    headers: {
      authorization: `Bearer ${S.bearer}`,
      cookie: `session=${S.cookie}`,
    },
  });

  assert.equal(res.statusCode, 200);
  const text = logs.text();
  assert.ok(text.length > 0, 'o logger deve produzir saída');
  assert.match(text, /incoming request/);
  assert.ok(!text.includes(S.token), 'token vazou no log de requisição');
  assert.ok(!text.includes(S.apiKey), 'api_key vazou no log de requisição');
  assert.ok(!text.includes(S.departureToken), 'departure_token vazou no log de requisição');
  assert.ok(!text.includes(S.bookingToken), 'booking_token vazou no log de requisição');
  assert.ok(!text.includes(S.externalKey), 'externalKey vazou no log de requisição');
  assert.ok(!text.includes(S.email), 'email vazou no log de requisição');
  assert.ok(!text.includes(S.cookie), 'cookie vazou no log de requisição');
  assert.ok(!text.includes(S.bearer), 'authorization vazou no log de requisição');
  assert.ok(text.includes(REDACTED), 'a saída deve evidenciar a redação');
  assertNoSentinel(text, 'log de requisição');
});

// ---------- 2. Redação em logs de erro ----------

test('A0: logs de erro redigem credenciais em mensagem, stack e propriedades extras do erro', async (t) => {
  const logs = captureLogs();
  const app = buildApp({ logStream: logs.stream });
  t.after(() => app.close());

  app.get('/__a0_erro__', async () => {
    const error = new Error(
      `falha api_key=${S.apiKey} email=${S.email} authorization: Bearer ${S.bearer}`
    );
    error.config = { headers: { authorization: `Bearer ${S.bearer}` } };
    error.responsePayload = { raw: S.body, booking_token: S.bookingToken };
    throw error;
  });

  const res = await app.inject({ method: 'GET', url: '/__a0_erro__' });
  assert.equal(res.statusCode, 500);

  app.log.error(
    new Error(`erro direto departure_token=${S.departureToken} externalKey=${S.externalKey}`)
  );
  await new Promise((resolve) => setImmediate(resolve));

  const text = logs.text();
  assert.match(text, /"level":50/, 'deve existir log de erro');
  assertNoSentinel(text, 'log de erro');
  assert.ok(text.includes(REDACTED), 'erro deve mostrar redação');
});

// ---------- 3. Proteção de objetos aninhados e arrays ----------

test('A0: logger redige objetos aninhados, arrays e Error aninhado', async (t) => {
  const logs = captureLogs();
  const app = buildApp({ logStream: logs.stream });
  t.after(() => app.close());
  await app.ready();

  app.log.info(
    {
      user: {
        email: S.email,
        profile: { password: S.password, nested: { deeper: { api_key: S.apiKey } } },
      },
      headers: { authorization: `Bearer ${S.bearer}`, cookie: `s=${S.cookie}` },
      items: [
        { departure_token: S.departureToken },
        [{ booking_token: S.bookingToken }],
        { externalKey: S.externalKey },
      ],
      body: { qualquer: S.body },
      failure: new Error(`falha token=${S.token}`),
    },
    'estrutura aninhada'
  );
  await new Promise((resolve) => setImmediate(resolve));

  const text = logs.text();
  assert.match(text, /estrutura aninhada/);
  assertNoSentinel(text, 'objeto aninhado');
  assert.ok(text.includes(REDACTED));
});

// ---------- 4. Ausência de corpos completos em rotas de escrita e pesquisa ----------

test('A0: corpos de requisição não aparecem em log (escrita e pesquisa) e chave body é redigida', async (t) => {
  const logs = captureLogs();
  const app = buildApp({ logStream: logs.stream });
  t.after(() => app.close());

  // Rota de escrita com sentinela no corpo (cadastro de viagem).
  const created = await app.inject({
    method: 'POST',
    url: '/trips',
    payload: {
      name: `Viagem ${S.body}`,
      origin: 'São Paulo, SP, Brasil',
      destination: 'Lisboa, Portugal',
      startDate: '2027-09-01',
      endDate: '2027-09-10',
      password: S.password,
    },
  });
  assert.ok([201, 400, 500].includes(created.statusCode));

  const valid = await app.inject({
    method: 'POST',
    url: '/trips',
    payload: {
      name: `Viagem ${S.body}`,
      origin: 'São Paulo, SP, Brasil',
      destination: 'Lisboa, Portugal',
      startDate: '2027-09-01',
      endDate: '2027-09-10',
    },
  });
  assert.ok([201, 500].includes(valid.statusCode), 'sem banco pode falhar em 500; o log continua protegido');

  // Rota de pesquisa (GET com tokens na query e cabeçalho de autorização).
  const search = await app.inject({
    method: 'GET',
    url: `/trips/00000000-0000-4100-8b0e-000000000000/flights?booking_token=${S.bookingToken}`,
    headers: { authorization: `Bearer ${S.bearer}` },
  });
  assert.ok([200, 400, 404, 500].includes(search.statusCode));

  // Tentativa explícita de logar corpo completo pelo logger.
  await app.ready();
  app.log.info({ body: { email: S.email, password: S.password } }, 'corpo recebido');
  await new Promise((resolve) => setImmediate(resolve));

  const text = logs.text();
  assertNoSentinel(text, 'log de corpo/pesquisa');
  assert.match(text, /corpo recebido/);
});

// ---------- 5. Sanitização de monitoring_runs.items (contrato puro) ----------

test('A0: sanitização de monitoring_runs.items preserva campos funcionais e remove sentinelas', () => {
  const items = [
    {
      tripId: 'trip-a0-1',
      status: 'FAILED',
      stage: 'SEARCH',
      error: `SerpApi: erro do provedor api_key=${S.apiKey} email=${S.email} departure_token=${S.departureToken} externalKey=${S.externalKey} authorization: Bearer ${S.bearer}`,
      opportunityCount: 0,
      evaluatedOfferCount: 0,
      containsSimulatedData: false,
    },
    {
      tripId: 'trip-a0-2',
      status: 'SKIPPED',
      reason: 'TRIP_NOT_ACTIVE',
      detail: `viagem inativa; booking_token=${S.bookingToken} contato ${S.email}`,
      opportunityCount: 0,
      evaluatedOfferCount: 0,
      containsSimulatedData: false,
    },
    {
      tripId: 'trip-a0-3',
      status: 'OK',
      opportunityCount: 0,
      evaluatedOfferCount: 12,
      containsSimulatedData: true,
    },
  ];

  const sanitized = sanitizeMonitoringItemsForPersistence(items);
  const serialized = JSON.stringify(sanitized);

  assertNoSentinel(serialized, 'monitoring_runs.items sanitizado');

  // Campos funcionais preservados, mesma forma do contrato.
  assert.deepEqual(Object.keys(sanitized[0]).sort(), Object.keys(items[0]).sort());
  assert.equal(sanitized[0].tripId, 'trip-a0-1');
  assert.equal(sanitized[0].status, 'FAILED');
  assert.equal(sanitized[0].stage, 'SEARCH');
  assert.equal(sanitized[0].containsSimulatedData, false);
  assert.ok(sanitized[0].error.startsWith('SerpApi: erro do provedor'));
  assert.ok(sanitized[0].error.includes(REDACTED));

  assert.equal(sanitized[1].status, 'SKIPPED');
  assert.equal(sanitized[1].reason, 'TRIP_NOT_ACTIVE');
  assert.equal(sanitized[2].status, 'OK');
  assert.equal(sanitized[2].evaluatedOfferCount, 12);
  assert.equal(sanitized[2].containsSimulatedData, true);
});

test('A0: monitoring_runs.items rejeita objetos aninhados, chaves desconhecidas e tipos inválidos', () => {
  const base = {
    tripId: 'trip-a0-guard',
    status: 'FAILED',
    stage: 'SEARCH',
    error: 'falha',
    opportunityCount: 0,
    evaluatedOfferCount: 0,
    containsSimulatedData: false,
  };

  // Objeto aninhado no lugar de texto: rejeitado (não há persistência).
  assert.throws(
    () =>
      sanitizeMonitoringItemsForPersistence([
        { ...base, error: { detail: { api_key: S.apiKey }, email: S.email } },
      ]),
    TypeError
  );

  // Chave desconhecida carregando payload aninhado: rejeitada.
  assert.throws(
    () =>
      sanitizeMonitoringItemsForPersistence([
        { ...base, extra: { nested: { booking_token: S.bookingToken } } },
      ]),
    TypeError
  );

  // Status desconhecido, item não-objeto e array no topo: rejeitados.
  assert.throws(() => sanitizeMonitoringItemsForPersistence([{ ...base, status: 'OTHER' }]), TypeError);
  assert.throws(() => sanitizeMonitoringItemsForPersistence([null]), TypeError);
  assert.throws(() => sanitizeMonitoringItemsForPersistence({}), TypeError);

  // Caminho normal: tripId e campos de domínio preservados; texto sanitizado.
  const [ok] = sanitizeMonitoringItemsForPersistence([
    {
      tripId: base.tripId,
      status: 'SKIPPED',
      reason: 'TRIP_NOT_ACTIVE',
      detail: `inativa; contato ${S.email}`,
      opportunityCount: 0,
      evaluatedOfferCount: 0,
      containsSimulatedData: false,
    },
  ]);
  assert.equal(ok.tripId, 'trip-a0-guard');
  assert.equal(ok.status, 'SKIPPED');
  assert.equal(ok.reason, 'TRIP_NOT_ACTIVE');
  assert.equal(ok.opportunityCount, 0);
  assert.equal(ok.evaluatedOfferCount, 0);
  assert.equal(ok.containsSimulatedData, false);
  assertNoSentinel(JSON.stringify(ok), 'item SKIPPED sanitizado');
  for (const value of Object.values(ok)) {
    assert.ok(value === null || typeof value !== 'object', 'nenhum campo aninhado persiste');
  }
});

test('A0: sanitizeSensitiveText redige formatos usuais sem alterar texto de domínio', () => {
  const risky = [
    `token=${S.token}`,
    `Authorization: Bearer ${S.bearer}`,
    `https://serpapi.com/search.json?api_key=${S.apiKey}`,
    `departure_token=${S.departureToken}`,
    `booking_token=${S.bookingToken}`,
    `externalKey=${S.externalKey}`,
    `contato: ${S.email}`,
  ].join(' | ');

  const cleaned = sanitizeSensitiveText(risky);
  assertNoSentinel(cleaned, 'sanitizeSensitiveText');

  const benign = 'Viagem não encontrada; nenhum registro foi alterado.';
  assert.equal(sanitizeSensitiveText(benign), benign);
});

// ---------- 5b. Complementos da revisão do A0 ----------

test('A0: atribuições textuais cobrem aspas com espaços, email/emailaddress e valores codificados em URL', () => {
  const withQuotes = [
    'password="minha senha forte"',
    "password='outra senha forte'",
    `password="${S.password} com espaco"`,
    `password='${S.password} outro espaco'`,
    `senha="${S.password} final"`,
    `api_key="${S.apiKey} com espaco"`,
    `token='${S.token} com espaco'`,
  ];
  for (const input of withQuotes) {
    const cleaned = sanitizeSensitiveText(input);
    assert.ok(cleaned.includes(REDACTED), `sem redação: ${input}`);
    assert.ok(!cleaned.includes('senha forte'), `parte da senha exposta: ${cleaned}`);
    assert.ok(!cleaned.includes('outra senha'), `parte da senha exposta: ${cleaned}`);
    assert.ok(!cleaned.includes('com espaco'), `parte do valor exposta: ${cleaned}`);
    assert.ok(!cleaned.includes('outro espaco'), `parte do valor exposta: ${cleaned}`);
    assertNoSentinel(cleaned, 'atribuição entre aspas');
  }

  const emailInputs = [
    `email=${S.email}`,
    `email=${encodeURIComponent(S.email)}`,
    `emailaddress=${encodeURIComponent(S.email)}`,
    `emailAddress="${encodeURIComponent(S.email)}"`,
    `emailaddress='${encodeURIComponent(S.email)}'`,
    `api_key=${encodeURIComponent(`${S.apiKey} com espaco`)}`,
    `password=${encodeURIComponent(`${S.password} com espaco`)}`,
  ];
  for (const input of emailInputs) {
    const cleaned = sanitizeSensitiveText(input);
    assert.ok(cleaned.includes(REDACTED), `sem redação: ${input}`);
    assertNoSentinel(cleaned, 'atribuição de email/URL');
    assert.ok(!cleaned.includes('example.test'), `domínio do email exposto: ${cleaned}`);
    assert.ok(!cleaned.includes('%40'), `email codificado exposto: ${cleaned}`);
    assert.ok(!cleaned.includes('com%20espaco'), `parte do valor codificado exposta: ${cleaned}`);
  }
});

test('A0: instâncias de classe arbitrária são sanitizadas sem executar toJSON', () => {
  class Credencial {
    constructor() {
      this.api_key = S.apiKey;
      this.password = S.password;
      this.token = S.token;
      this.nested = { email: S.email, safe: 'ok' };
    }
  }

  const sanitized = sanitizeLogValue(new Credencial());
  const serialized = JSON.stringify(sanitized);
  assertNoSentinel(serialized, 'instância de classe');
  assert.equal(sanitized.api_key, REDACTED);
  assert.equal(sanitized.password, REDACTED);
  assert.equal(sanitized.token, REDACTED);
  assert.equal(sanitized.nested.email, REDACTED);
  assert.equal(sanitized.nested.safe, 'ok');

  let toJsonCalls = 0;
  class ComToJson {
    toJSON() {
      toJsonCalls += 1;
      return { password: S.password, token: S.token, api_key: S.apiKey };
    }
  }
  const fromJson = sanitizeLogValue(new ComToJson());
  assert.equal(toJsonCalls, 0, 'toJSON não pode ser executado');
  assertNoSentinel(JSON.stringify(fromJson), 'instância com toJSON');
  assert.equal(fromJson.password, undefined);

  class ToJsonComFalha {
    constructor() {
      this.password = S.password;
    }
    toJSON() {
      toJsonCalls += 1;
      throw new Error('falha');
    }
  }
  const fallback = sanitizeLogValue(new ToJsonComFalha());
  assert.equal(toJsonCalls, 0, 'toJSON que lança também não é executado');
  assertNoSentinel(JSON.stringify(fallback), 'instância com toJSON que falha');
  assert.equal(fallback.password, REDACTED);
});

test('A0: error.name é sanitizado antes de virar type e preauthId é chave sensível', () => {
  const error = new Error('falha genérica');
  error.name = `ErroToken token=${S.token}`;
  const serialized = serializeErrorForLog(error);
  assertNoSentinel(JSON.stringify(serialized), 'error.name');
  assert.ok(serialized.type.includes(REDACTED), 'type deve mostrar redação');

  const withPreauth = sanitizeLogValue({
    preauthId: S.preauthId,
    nested: { preauthId: S.preauthId },
  });
  assertNoSentinel(JSON.stringify(withPreauth), 'preauthId');
  assert.equal(withPreauth.preauthId, REDACTED);
  assert.equal(withPreauth.nested.preauthId, REDACTED);
});

// ---------- 5c. Regressões da revisão de segurança ----------

class FakeRequest {
  constructor() {
    this.id = 'fake-request';
    this.method = `POST email=${S.email}`;
    this.url = `/rota?api_key=${S.apiKey}`;
    this.headers = {
      host: `token=${S.token}`,
      authorization: `Bearer ${S.bearer}`,
      cookie: `session=${S.cookie}`,
      'x-api-key': S.apiKey,
      'x-contato': `email=${S.email}`,
    };
    this.raw = { authorization: `Bearer ${S.bearer}`, password: S.password };
    this.body = { password: S.password, email: S.email };
    this.query = { token: S.token };
    this.password = S.password;
    this.extra = S.externalKey;
    this.remoteAddress = `email=${S.email}`;
    this.remotePort = S.bookingToken;
  }
}

class FakeReply {
  constructor() {
    this.statusCode = 503;
    this.send = () => {};
    this.raw = { authorization: `Bearer ${S.bearer}` };
    this.request = { headers: { cookie: `s=${S.cookie}` } };
    this.headers = { authorization: `Bearer ${S.bearer}` };
    this.body = { password: S.password };
    this.password = S.password;
  }
}

const REQUEST_DTO_KEYS = ['method', 'url', 'host', 'remoteAddress', 'remotePort', 'headers'];

test('A0: FakeRequest e FakeReply são convertidos em DTO seguro no primeiro nível e aninhados', async (t) => {
  const fakeReq = new FakeRequest();
  const fakeReply = new FakeReply();

  const reqDto = sanitizeLogValue(fakeReq);
  assertNoSentinel(JSON.stringify(reqDto), 'FakeRequest DTO');
  for (const key of Object.keys(reqDto)) {
    assert.ok(REQUEST_DTO_KEYS.includes(key), `campo fora da allowlist: ${key}`);
  }
  for (const forbidden of ['raw', 'body', 'query', 'params', 'password', 'extra', 'id', 'log']) {
    assert.equal(forbidden in reqDto, false, `campo proibido presente: ${forbidden}`);
  }
  assert.ok(reqDto.method.includes(REDACTED));
  assert.ok(reqDto.url.includes(REDACTED));
  assert.equal(reqDto.host, REDACTED);
  assert.ok(reqDto.remoteAddress.includes(REDACTED));
  assert.equal('remotePort' in reqDto, false, 'remotePort não numérico é descartado');
  assert.equal(reqDto.headers.authorization, REDACTED);
  assert.equal(reqDto.headers.cookie, REDACTED);
  assert.equal(reqDto.headers['x-api-key'], REDACTED);
  assert.ok(reqDto.headers['x-contato'].includes(REDACTED));

  const replyDto = sanitizeLogValue(fakeReply);
  assert.deepEqual(replyDto, { statusCode: 503 });
  assertNoSentinel(JSON.stringify(replyDto), 'FakeReply DTO');

  const logs = captureLogs();
  const app = buildApp({ logStream: logs.stream });
  t.after(() => app.close());
  await app.ready();

  app.log.info({ req: fakeReq, res: fakeReply }, 'fakes no topo');
  app.log.info({ outer: { inner: { request: fakeReq, reply: fakeReply } } }, 'fakes aninhados');
  app.log.info(fakeReq, 'fake request solto');
  app.log.info(fakeReply, 'fake reply solto');
  await new Promise((resolve) => setImmediate(resolve));

  const text = logs.text();
  assert.match(text, /fakes no topo/);
  assert.match(text, /fakes aninhados/);
  assertNoSentinel(text, 'FakeRequest/FakeReply nos logs');
});

test('A0: Request e Reply reais do Fastify viram DTO seguro (primeiro nível e aninhados)', async (t) => {
  const logs = captureLogs();
  const app = buildApp({ logStream: logs.stream });
  t.after(() => app.close());

  let capturedRequest;
  let capturedReply;
  app.post('/__a0_real_fastify__', async (request, reply) => {
    capturedRequest = request;
    capturedReply = reply;
    app.log.info({ req: request, res: reply }, 'real fastify');
    app.log.info({ outer: { inner: { request, reply } } }, 'real fastify aninhado');
    app.log.info(request, 'real fastify request solto');
    app.log.info(reply, 'real fastify reply solto');
    return { ok: true };
  });

  const res = await app.inject({
    method: 'POST',
    url: `/__a0_real_fastify__?token=${S.token}&email=${S.email}`,
    headers: {
      authorization: `Bearer ${S.bearer}`,
      cookie: `session=${S.cookie}`,
      'x-api-key': S.apiKey,
      'x-contato': S.email,
    },
    payload: { password: S.password, email: S.email, token: S.token },
  });
  assert.equal(res.statusCode, 200);
  await new Promise((resolve) => setImmediate(resolve));

  const text = logs.text();
  assert.match(text, /real fastify/);
  assert.match(text, /real fastify aninhado/);
  assertNoSentinel(text, 'Request/Reply reais do Fastify');

  const reqDto = sanitizeLogValue(capturedRequest);
  assertNoSentinel(JSON.stringify(reqDto), 'Request real sanitizada');
  for (const key of Object.keys(reqDto)) {
    assert.ok(REQUEST_DTO_KEYS.includes(key), `campo fora da allowlist: ${key}`);
  }
  for (const forbidden of ['raw', 'body', 'query', 'params', 'log']) {
    assert.equal(forbidden in reqDto, false, `campo proibido presente: ${forbidden}`);
  }
  assert.equal(reqDto.method, 'POST');
  assert.ok(reqDto.url.includes(REDACTED));
  assert.equal(reqDto.headers.authorization, REDACTED);
  assert.equal(reqDto.headers.cookie, REDACTED);
  assert.equal(reqDto.headers['x-api-key'], REDACTED);

  const replyDto = sanitizeLogValue(capturedReply);
  assert.deepEqual(replyDto, { statusCode: 200 });
});

test('A0: toJSON malicioso de objetos simples e de classes aninhadas nunca é executado', async (t) => {
  let plainCalls = 0;
  let nestedCalls = 0;

  const plain = {
    password: S.password,
    safe: 'ok',
    toJSON() {
      plainCalls += 1;
      return { password: S.password, token: S.token };
    },
  };

  class InnerEvil {
    constructor() {
      this.email = S.email;
      this.safe = 'inner';
    }
    toJSON() {
      nestedCalls += 1;
      return { api_key: S.apiKey, token: S.token };
    }
  }

  class OuterEvil {
    constructor() {
      this.inner = new InnerEvil();
      this.password = S.password;
      this.toJSON = () => {
        nestedCalls += 1;
        return { token: S.token, api_key: S.apiKey };
      };
    }
  }

  const plainSanitized = sanitizeLogValue(plain);
  assert.equal(plainCalls, 0, 'toJSON de objeto simples não pode executar');
  assert.equal('toJSON' in plainSanitized, false, 'toJSON não pode ser copiado');
  assert.equal(typeof plainSanitized.toJSON, 'undefined');
  assert.equal(plainSanitized.password, REDACTED);
  assert.equal(plainSanitized.safe, 'ok');

  const outerSanitized = sanitizeLogValue(new OuterEvil());
  assert.equal(nestedCalls, 0, 'toJSON de classe aninhada não pode executar');
  assert.equal('toJSON' in outerSanitized, false);
  assert.equal(outerSanitized.password, REDACTED);
  assert.equal(outerSanitized.inner.email, REDACTED);
  assert.equal(outerSanitized.inner.safe, 'inner');
  assert.ok(!JSON.stringify(outerSanitized).includes('toJSON'));

  const logs = captureLogs();
  const app = buildApp({ logStream: logs.stream });
  t.after(() => app.close());
  await app.ready();

  app.log.info({ data: plain, nested: new OuterEvil() }, 'tojson malicioso');
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(plainCalls, 0, 'pino também não pode executar toJSON');
  assert.equal(nestedCalls, 0, 'pino também não pode executar toJSON aninhado');
  assertNoSentinel(logs.text(), 'toJSON malicioso');
  assert.match(logs.text(), /tojson malicioso/);
});

test('A0: getter que lança exceção é omitido sem interromper o logger nem a rota HTTP', async (t) => {
  const logs = captureLogs();
  const app = buildApp({ logStream: logs.stream });
  t.after(() => app.close());

  const poisoned = { safe: 'ok' };
  Object.defineProperty(poisoned, 'montar', {
    enumerable: true,
    get() {
      throw new Error(`getter ${S.token} ${S.password}`);
    },
  });

  const sanitized = sanitizeLogValue(poisoned);
  assert.deepEqual(sanitized, { safe: 'ok' });

  app.get('/__a0_getter__', async () => {
    app.log.info(poisoned, 'getter malicioso');
    app.log.info({ nested: poisoned }, 'getter aninhado');
    return { ok: true };
  });

  const res = await app.inject({ method: 'GET', url: '/__a0_getter__' });
  assert.equal(res.statusCode, 200, 'getter não pode derrubar a rota');
  await new Promise((resolve) => setImmediate(resolve));

  assert.match(logs.text(), /getter malicioso/);
  assert.match(logs.text(), /getter aninhado/);
  assertNoSentinel(logs.text(), 'getter que lança');
});

test('A0: Proxy com traps que lançam não propaga exceção nem grava o objeto original', async (t) => {
  const target = { password: S.password, token: S.token, api_key: S.apiKey, safe: 'ok' };
  const throwing = new Proxy(target, {
    ownKeys() {
      throw new Error(`ownKeys ${S.token}`);
    },
    getOwnPropertyDescriptor() {
      throw new Error(`descriptor ${S.apiKey}`);
    },
    get() {
      throw new Error(`get ${S.password}`);
    },
    getPrototypeOf() {
      throw new Error(`proto ${S.email}`);
    },
  });

  const sanitized = sanitizeLogValue(throwing);
  assert.notEqual(sanitized, target, 'falha de sanitização nunca devolve o original');
  assert.notEqual(sanitized, throwing);
  assertNoSentinel(JSON.stringify(sanitized), 'Proxy com traps que lançam');

  const partial = new Proxy(
    { password: S.password, token: S.token },
    {
      ownKeys() {
        return ['password', 'token'];
      },
      getOwnPropertyDescriptor() {
        throw new Error('descriptor bloqueado');
      },
    }
  );
  const partialSanitized = sanitizeLogValue(partial);
  assert.notEqual(partialSanitized, partial);
  assertNoSentinel(JSON.stringify(partialSanitized), 'Proxy parcial');

  const revoked = Proxy.revocable({ password: S.password }, {});
  revoked.revoke();
  const revokedSanitized = sanitizeLogValue(revoked.proxy);
  assertNoSentinel(JSON.stringify(revokedSanitized), 'Proxy revogado');

  const logs = captureLogs();
  const app = buildApp({ logStream: logs.stream });
  t.after(() => app.close());
  await app.ready();

  app.log.info(throwing, 'proxy que lanca');
  app.log.info({ nested: partial, revoked: revoked.proxy }, 'proxies aninhados');
  await new Promise((resolve) => setImmediate(resolve));

  assert.match(logs.text(), /proxy que lanca/);
  assertNoSentinel(logs.text(), 'Proxy nos logs');
});

test('A0: objetos circulares e profundidade máxima são truncados sem vazar sentinelas', async (t) => {
  const circular = { safe: 'ok', password: S.password, token: S.token };
  circular.self = circular;
  const loopArray = [];
  loopArray.push(loopArray);
  circular.arr = loopArray;

  const sanitized = sanitizeLogValue(circular);
  assert.equal(sanitized.self, '[Circular]');
  assert.equal(sanitized.arr[0], '[Circular]');
  assert.equal(sanitized.password, REDACTED);
  assertNoSentinel(JSON.stringify(sanitized), 'objeto circular');

  let deep = {
    password: S.password,
    token: S.token,
    email: S.email,
    api_key: S.apiKey,
    leaf: S.departureToken,
  };
  for (let level = 0; level < 25; level += 1) {
    deep = { level, child: deep };
  }
  const deepSanitized = sanitizeLogValue(deep);
  const deepJson = JSON.stringify(deepSanitized);
  assertNoSentinel(deepJson, 'profundidade máxima');
  assert.ok(deepJson.includes('[Truncated]'));

  const logs = captureLogs();
  const app = buildApp({ logStream: logs.stream });
  t.after(() => app.close());
  await app.ready();

  app.log.info(circular, 'circular');
  app.log.info(deep, 'profundo');
  await new Promise((resolve) => setImmediate(resolve));

  assert.match(logs.text(), /circular/);
  assert.match(logs.text(), /profundo/);
  assertNoSentinel(logs.text(), 'circular/profundo nos logs');
});

test('A0: serializers sanitizam method, url, host, remoteAddress, remotePort e statusCode', () => {
  const requestDto = serializeRequestForLog({
    method: `GET email=${S.email}`,
    url: `/busca?api_key=${S.apiKey}&token=${S.token}`,
    headers: {
      host: `host token=${S.token}`,
      authorization: `Bearer ${S.bearer}`,
      cookie: `session=${S.cookie}`,
      'x-api-key': S.apiKey,
      'x-contact': S.email,
    },
    ip: `email=${S.email}`,
    socket: { remoteAddress: `email=${S.email}`, remotePort: S.externalKey },
    raw: { authorization: `Bearer ${S.bearer}`, password: S.password },
    body: { password: S.password },
    query: { token: S.token },
    password: S.password,
  });

  assertNoSentinel(JSON.stringify(requestDto), 'serializer de requisição');
  assert.ok(requestDto.method.includes(REDACTED));
  assert.ok(requestDto.url.includes(REDACTED));
  assert.ok(requestDto.host.includes(REDACTED));
  assert.ok(requestDto.remoteAddress.includes(REDACTED));
  assert.equal('remotePort' in requestDto, false);
  assert.equal(requestDto.headers.authorization, REDACTED);
  assert.equal(requestDto.headers.cookie, REDACTED);
  assert.equal(requestDto.headers['x-api-key'], REDACTED);
  assert.ok(requestDto.headers['x-contact'].includes(REDACTED));
  for (const forbidden of ['raw', 'body', 'query', 'password']) {
    assert.equal(forbidden in requestDto, false);
  }

  const invalidReply = serializeResponseForLog({
    statusCode: `200 ${S.token}`,
    body: { password: S.password, email: S.email },
    raw: { authorization: `Bearer ${S.bearer}` },
  });
  assert.deepEqual(invalidReply, {});
  assertNoSentinel(JSON.stringify(invalidReply), 'serializer de resposta inválida');

  assert.deepEqual(serializeResponseForLog({ statusCode: 404 }), { statusCode: 404 });
  assert.deepEqual(serializeResponseForLog({ statusCode: 99 }), {});
  assert.deepEqual(serializeResponseForLog({ statusCode: 600 }), {});
  assert.deepEqual(serializeResponseForLog({ statusCode: '200' }), {});

  const numericWithExtras = serializeResponseForLog({
    statusCode: 403,
    headers: { authorization: `Bearer ${S.bearer}` },
    password: S.password,
    raw: { cookie: S.cookie },
  });
  assert.deepEqual(numericWithExtras, { statusCode: 403 });
  assertNoSentinel(JSON.stringify(numericWithExtras), 'serializer de resposta com extras');
});

// ---------- 6. JSONB efetivamente persistido sem sentinelas ----------

async function databaseAvailable() {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return true;
  } catch {
    return false;
  }
}

test('A0: monitoring_runs.items persistido no PostgreSQL não contém sentinelas', async (t) => {
  if (!(await databaseAvailable())) {
    t.skip('PostgreSQL indisponível em DATABASE_URL: teste de persistência JSONB não executado.');
    return;
  }

  const run = await startMonitoringRun({
    now: new Date('2027-05-01T12:00:00.000Z'),
    trips: [{ id: 'trip-a0-persist', name: 'A0', destination: 'Lisboa', startDate: '2027-06-10', endDate: '2027-07-01' }],
    search: async () => {
      throw new Error(
        `falha no provedor api_key=${S.apiKey} email=${S.email} booking_token=${S.bookingToken}`
      );
    },
    opportunities: async () => ({ summary: { evaluatedOfferCount: 0, containsSimulatedData: false }, opportunities: [] }),
  });

  t.after(async () => {
    await prisma.monitoringRun.deleteMany({ where: { id: run.runId } });
  });

  const row = await prisma.monitoringRun.findUnique({ where: { id: run.runId } });
  assert.ok(row, 'run persistida');

  const persisted = JSON.stringify({ items: row.items, failureReason: row.failureReason });
  assertNoSentinel(persisted, 'JSONB persistido');
  assertNoSentinel(JSON.stringify(run), 'resposta da API de monitoramento');

  const item = row.items.find((entry) => entry.tripId === 'trip-a0-persist');
  assert.ok(item, 'item funcional preservado');
  assert.equal(item.tripId, 'trip-a0-persist');
  assert.equal(item.status, 'FAILED');
  assert.equal(item.stage, 'SEARCH');
  assert.equal(item.opportunityCount, 0);
  assert.equal(item.evaluatedOfferCount, 0);
  assert.equal(item.containsSimulatedData, false);
  assert.deepEqual(
    Object.keys(item).sort(),
    ['containsSimulatedData', 'error', 'evaluatedOfferCount', 'opportunityCount', 'stage', 'status', 'tripId']
  );
  for (const value of Object.values(item)) {
    assert.ok(value === null || typeof value !== 'object', 'JSONB persistido sem objetos aninhados');
  }
  assert.ok(item.error.includes(REDACTED), 'mensagem de erro deve estar sanitizada');
  assert.ok(item.error.startsWith('falha no provedor'), 'contexto funcional preservado');
});
