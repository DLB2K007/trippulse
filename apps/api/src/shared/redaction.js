// Redação e sanitização de dados sensíveis (A0).
//
// Este módulo é a ÚNICA fonte das regras de proteção de logs e da persistência
// de `monitoring_runs.items`. Ele é usado em três pontos:
//   1. logger do Fastify (hook `logMethod` + serializers + `redact` do pino);
//   2. mensagens de erro antes de virarem log ou `failureReason`;
//   3. itens do JSONB de `monitoring_runs` antes da persistência.
//
// Defesa em profundidade: a redação estrutural (por chave) atua em objetos
// aninhados e arrays; a redação textual (por padrão) atua em strings soltas,
// URLs, stack traces e mensagens de erro. Nenhum valor sensível deve sobrar
// em nenhuma das duas camadas.
//
// Regras estruturais da revisão de segurança:
//   - Nenhum objeto passa intacto ao Pino. Request e Reply viram DTOs com
//     allowlist de campos; o resto é copiado/sanitizado recursivamente.
//   - `toJSON` nunca é executado e funções nunca são copiadas.
//   - Getteres/acessores são omitidos (inspeção por descriptors).
//   - Falha de inspeção (inclusive Proxy) nunca propaga exceção e nunca
//     devolve o objeto original.

export const REDACTED = '[REDACTED]';

const UNREADABLE = '[Unserializable]';

const MAX_DEPTH = 10;
const MAX_ARRAY_ITEMS = 1000;
const MAX_PROTO_HOPS = 20;

// Padrões textuais. A ordem importa: tokens em URL/query e cabeçalhos são
// tratados antes do padrão de e-mail.
//
// O valor de uma atribuição pode ser: aspas duplas (inclusive com espaços),
// aspas simples (inclusive com espaços) ou um token sem espaços (cobre valores
// codificados em URL, como `email=a%40b.test`). O valor entre aspas é consumido
// por inteiro para não deixar o restante de senhas com espaços exposto.
const SENSITIVE_ASSIGNMENT_PATTERN =
  /(?:[a-z0-9_-]*(?:password|passwd|senha|secret|token|apikey|credential|email)[a-z0-9_-]*|(?:proxy-)?authorization|cookie|set-cookie|(?:x-)?api[_-]?key|external[_-]?key)\s*["']?\s*[=:]\s*(?:"[^"]*"|'[^']*'|[^\s,&;}"'\]]+)/gi;

const BEARER_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

// Chaves cujo valor NUNCA deve ir para log nem para JSONB de monitoramento.
// Comparação sem diferenciar caixa e sem separadores (`-`, `_`, espaço).
const SENSITIVE_KEY_EXACT = new Set([
  'authorization',
  'proxyauthorization',
  'cookie',
  'setcookie',
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'senha',
  'secret',
  'clientsecret',
  'apikey',
  'xapikey',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'sessiontoken',
  'verificationtoken',
  'resettoken',
  'departuretoken',
  'bookingtoken',
  'preauthid',
  'externalkey',
  'email',
  'emailaddress',
  'credential',
  'credentials',
  'body',
  'payload',
  'raw',
  'rawbody',
  'rawpayload',
  'rawrequest',
  'rawresponse',
  'requestbody',
  'responsebody',
  'providerpayload',
  'providerresponse',
]);

const SENSITIVE_KEY_FRAGMENTS = [
  'password',
  'passwd',
  'passphrase',
  'senha',
  'secret',
  'token',
  'apikey',
  'authorization',
  'cookie',
  'credential',
  'email',
  'preauthid',
  'externalkey',
];

function normalizeKey(key) {
  return String(key).toLowerCase().replace(/[\s_-]/g, '');
}

/**
 * Indica se uma chave de objeto precisa ser redigida por inteiro.
 *
 * @param {string} key
 * @returns {boolean}
 */
export function isSensitiveKey(key) {
  if (typeof key !== 'string') return false;
  const normalized = normalizeKey(key);
  if (SENSITIVE_KEY_EXACT.has(normalized)) return true;
  return SENSITIVE_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

/**
 * Sanitiza texto livre: valores atribuídos a nomes sensíveis (query string,
 * formato `chave=valor`/`chave: valor`), credenciais Bearer/Basic, e-mails e
 * segredos conhecidos passados explicitamente.
 *
 * @param {string} value
 * @param {string[]} [secrets] valores conhecidos a remover literalmente
 * @returns {string}
 */
export function sanitizeSensitiveText(value, secrets = []) {
  let text = String(value);

  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      text = text.split(secret).join(REDACTED);
    }
  }

  // Bearer/Basic primeiro: `authorization: Bearer <token>` precisa perder o
  // token antes que o padrão de atribuição consuma apenas a palavra `Bearer`.
  return text
    .replace(BEARER_PATTERN, `$1 ${REDACTED}`)
    .replace(SENSITIVE_ASSIGNMENT_PATTERN, REDACTED)
    .replace(EMAIL_PATTERN, REDACTED);
}

// ---------- Inspeção segura (descriptors, sem executar getters/toJSON) ----------

function isObjectLike(value) {
  return value !== null && typeof value === 'object';
}

function safeGetOwnDescriptor(object, key) {
  try {
    return Object.getOwnPropertyDescriptor(object, key);
  } catch {
    return undefined;
  }
}

function safeGetPrototype(object) {
  try {
    return Object.getPrototypeOf(object);
  } catch {
    return undefined;
  }
}

/**
 * Lê somente propriedades de DADOS (descriptor `value`) ao longo da cadeia de
 * protótipos. Acessores/getters são ignorados (não executados). Qualquer trap
 * que lance exceção (Proxy) resulta em `undefined`.
 */
function readDataProperty(object, key) {
  let current = object;
  for (let hops = 0; hops < MAX_PROTO_HOPS; hops += 1) {
    if (!isObjectLike(current)) return undefined;
    const descriptor = safeGetOwnDescriptor(current, key);
    if (descriptor) {
      return 'value' in descriptor ? descriptor.value : undefined;
    }
    current = safeGetPrototype(current);
  }
  return undefined;
}

function safeInstanceOf(value, Constructor) {
  try {
    return value instanceof Constructor;
  } catch {
    return false;
  }
}

function safeIsArray(value) {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

// ---------- Valor sanitizado ----------

function sanitizeValue(value, { secrets = [], depth = 0, seen = new WeakSet() } = {}) {
  try {
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'string') return sanitizeSensitiveText(value, secrets);
      if (typeof value === 'function') return '[Function]';
      return value;
    }

    if (safeInstanceOf(value, Date)) {
      try {
        return new Date(Date.prototype.getTime.call(value));
      } catch {
        return UNREADABLE;
      }
    }

    if (safeInstanceOf(value, Error)) {
      return serializeErrorForLog(value, { secrets, depth, seen });
    }

    if (safeIsArray(value)) {
      if (seen.has(value)) return '[Circular]';
      if (depth >= MAX_DEPTH) return [];
      seen.add(value);
      return sanitizeArray(value, { secrets, depth, seen });
    }

    // Request/Reply (reais do Fastify ou falsos) NUNCA passam intactos:
    // viram DTOs com allowlist de campos.
    if (looksLikeRequest(value)) {
      return buildRequestDto(value, { secrets });
    }
    if (looksLikeReply(value)) {
      return buildReplyDto(value);
    }

    if (seen.has(value)) return '[Circular]';
    if (depth >= MAX_DEPTH) return '[Truncated]';
    seen.add(value);

    return sanitizeOwnProperties(value, { secrets, depth, seen });
  } catch {
    return UNREADABLE;
  }
}

function sanitizeArray(array, { secrets, depth, seen }) {
  let length;
  try {
    const descriptor = safeGetOwnDescriptor(array, 'length');
    length = descriptor && typeof descriptor.value === 'number' ? descriptor.value : 0;
  } catch {
    return UNREADABLE;
  }
  if (!Number.isFinite(length) || length < 0) return UNREADABLE;

  const total = Math.min(Math.floor(length), MAX_ARRAY_ITEMS);
  const sanitized = [];
  for (let index = 0; index < total; index += 1) {
    const descriptor = safeGetOwnDescriptor(array, String(index));
    if (!descriptor) {
      sanitized.push(undefined);
      continue;
    }
    if (!('value' in descriptor)) {
      // Elemento acessor: omitido sem executar o getter.
      sanitized.push(undefined);
      continue;
    }
    sanitized.push(sanitizeValue(descriptor.value, { secrets, depth: depth + 1, seen }));
  }
  if (length > total) sanitized.push('[Truncated]');
  return sanitized;
}

function sanitizeOwnProperties(object, { secrets, depth, seen }) {
  let descriptors;
  try {
    descriptors = Object.getOwnPropertyDescriptors(object);
  } catch {
    return UNREADABLE;
  }
  if (!isObjectLike(descriptors)) return UNREADABLE;

  const sanitized = {};
  for (const key of Object.keys(descriptors)) {
    const descriptor = descriptors[key];
    if (!descriptor || descriptor.enumerable !== true) continue;
    // Propriedades acessoras (getters/setters) são omitidas sem execução.
    if (!('value' in descriptor)) continue;
    // `toJSON` nunca é copiado nem executado.
    if (key === 'toJSON') continue;

    if (isSensitiveKey(key)) {
      sanitized[key] = REDACTED;
      continue;
    }

    const entry = descriptor.value;
    if (typeof entry === 'function') continue;

    const result = sanitizeValue(entry, { secrets, depth: depth + 1, seen });
    if (result !== undefined) {
      sanitized[key] = result;
    }
  }
  return sanitized;
}

// ---------- Request/Reply: detecção e DTOs ----------

// Para o Fastify real, `method`/`url`/`headers` são acessores no protótipo;
// os valores de dados ficam em `request.raw`. A leitura por descriptor nunca
// executa esses acessores e cai para `raw` quando necessário.
function readRequestField(request, key) {
  const direct = readDataProperty(request, key);
  if (direct !== undefined) return direct;
  const raw = readDataProperty(request, 'raw');
  if (isObjectLike(raw)) return readDataProperty(raw, key);
  return undefined;
}

function readReplyStatusCode(reply) {
  const direct = readDataProperty(reply, 'statusCode');
  if (direct !== undefined) return direct;
  const raw = readDataProperty(reply, 'raw');
  if (isObjectLike(raw)) return readDataProperty(raw, 'statusCode');
  return undefined;
}

function looksLikeRequest(value) {
  const method = readRequestField(value, 'method');
  if (typeof method !== 'string') return false;
  const url = readRequestField(value, 'url');
  if (typeof url !== 'string') return false;
  const headers = readRequestField(value, 'headers');
  return isObjectLike(headers);
}

function looksLikeReply(value) {
  const statusCode = readReplyStatusCode(value);
  if (typeof statusCode !== 'number') return false;
  const raw = readDataProperty(value, 'raw');
  if (isObjectLike(raw)) return true;
  const request = readDataProperty(value, 'request');
  if (isObjectLike(request)) return true;
  const send = readDataProperty(value, 'send');
  return typeof send === 'function';
}

function sanitizeHeaders(headers, { secrets = [] } = {}) {
  if (!isObjectLike(headers)) return {};
  let descriptors;
  try {
    descriptors = Object.getOwnPropertyDescriptors(headers);
  } catch {
    return {};
  }
  if (!isObjectLike(descriptors)) return {};

  const sanitized = {};
  for (const name of Object.keys(descriptors)) {
    const descriptor = descriptors[name];
    if (!descriptor || descriptor.enumerable !== true) continue;
    if (!('value' in descriptor)) continue;
    if (name === 'toJSON') continue;
    if (isSensitiveKey(name)) {
      sanitized[name] = REDACTED;
      continue;
    }
    const value = descriptor.value;
    if (typeof value === 'function') continue;
    sanitized[name] = sanitizeValue(value, { secrets });
  }
  return sanitized;
}

/**
 * DTO seguro de Request: somente allowlist de campos. `raw`, `body`, `query`,
 * `params`, `log` e propriedades arbitrárias ficam de fora.
 */
function buildRequestDto(request, { secrets = [] } = {}) {
  const method = readRequestField(request, 'method');
  const url = readRequestField(request, 'url');
  const rawHeaders = readRequestField(request, 'headers');
  const headers = sanitizeHeaders(rawHeaders, { secrets });

  const directSocket = readDataProperty(request, 'socket');
  const raw = readDataProperty(request, 'raw');
  const rawSocket = isObjectLike(raw) ? readDataProperty(raw, 'socket') : undefined;
  const socket = isObjectLike(directSocket) ? directSocket : rawSocket;

  const directIp = readDataProperty(request, 'ip');
  const socketAddress = isObjectLike(socket) ? readDataProperty(socket, 'remoteAddress') : undefined;
  const socketPort = isObjectLike(socket) ? readDataProperty(socket, 'remotePort') : undefined;
  const directPort = readDataProperty(request, 'remotePort');

  const remoteAddress =
    typeof directIp === 'string'
      ? directIp
      : typeof socketAddress === 'string'
        ? socketAddress
        : readDataProperty(request, 'remoteAddress');
  const remotePort =
    Number.isInteger(directPort) && directPort >= 0 && directPort <= 65535
      ? directPort
      : Number.isInteger(socketPort) && socketPort >= 0 && socketPort <= 65535
        ? socketPort
        : undefined;

  const dto = {};
  if (typeof method === 'string') dto.method = sanitizeSensitiveText(method, secrets);
  if (typeof url === 'string') dto.url = sanitizeSensitiveText(url, secrets);
  if (typeof headers.host === 'string') dto.host = headers.host;
  if (typeof remoteAddress === 'string') {
    dto.remoteAddress = sanitizeSensitiveText(remoteAddress, secrets);
  }
  if (remotePort !== undefined) dto.remotePort = remotePort;
  dto.headers = headers;
  return dto;
}

/**
 * DTO seguro de Reply: somente `statusCode`, validado como inteiro HTTP.
 */
function buildReplyDto(reply) {
  const statusCode = readReplyStatusCode(reply);
  if (Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599) {
    return { statusCode };
  }
  return {};
}

/**
 * Serializa um Error para log sem propriedades arbitrárias (que podem conter
 * resposta bruta de provedor, `config`, `request`, etc.) e com mensagem/stack
 * sanitizadas.
 *
 * @param {unknown} error
 * @param {object} [options]
 * @param {string[]} [options.secrets]
 * @param {number} [options.depth]
 * @param {WeakSet<object>} [options.seen]
 * @returns {object|unknown}
 */
export function serializeErrorForLog(error, { secrets = [], depth = 0, seen = new WeakSet() } = {}) {
  try {
    if (error === null || typeof error !== 'object') {
      return sanitizeValue(error, { secrets, depth, seen });
    }

    if (seen.has(error)) {
      return '[Circular]';
    }
    if (depth >= MAX_DEPTH) {
      return REDACTED;
    }
    seen.add(error);

    const name = readDataProperty(error, 'name');
    const message = readDataProperty(error, 'message');
    const stack = readDataProperty(error, 'stack');
    const code = readDataProperty(error, 'code');
    const statusCode = readDataProperty(error, 'statusCode');
    const cause = readDataProperty(error, 'cause');

    const serialized = {
      type: typeof name === 'string' ? sanitizeSensitiveText(name, secrets) : 'Error',
      message:
        typeof message === 'string' ? sanitizeSensitiveText(message, secrets) : sanitizeSensitiveText(String(message ?? ''), secrets),
      stack: typeof stack === 'string' ? sanitizeSensitiveText(stack, secrets) : undefined,
    };

    if (typeof code === 'string' || typeof code === 'number') {
      serialized.code = sanitizeSensitiveText(String(code), secrets);
    }
    if (typeof statusCode === 'number' && Number.isFinite(statusCode)) {
      serialized.statusCode = statusCode;
    }
    if (cause !== undefined) {
      serialized.cause = serializeErrorForLog(cause, {
        secrets,
        depth: depth + 1,
        seen,
      });
    }

    return serialized;
  } catch {
    return UNREADABLE;
  }
}

/**
 * Sanitiza um valor arbitrário para log: objetos aninhados, arrays, strings,
 * Date e Error. Chaves sensíveis são redigidas por inteiro.
 *
 * @param {unknown} value
 * @param {object} [options]
 * @param {string[]} [options.secrets]
 * @returns {unknown}
 */
export function sanitizeLogValue(value, options = {}) {
  return sanitizeValue(value, options);
}

// ---------- Serializers do logger (pino/Fastify) ----------

/**
 * Serializer de requisição: converte em DTO seguro (allowlist). Nunca inclui
 * corpo, query, raw ou propriedades arbitrárias; redige cabeçalhos sensíveis
 * e sanitiza method, URL, host e endereço de conexão.
 */
export function serializeRequestForLog(request) {
  try {
    if (!isObjectLike(request)) return sanitizeValue(request, {});
    return buildRequestDto(request, {});
  } catch {
    return UNREADABLE;
  }
}

/**
 * Serializer de erro: só campos seguros, com mensagem e stack sanitizadas.
 */
export function serializeErrorSerializer(error) {
  try {
    return serializeErrorForLog(error);
  } catch {
    return UNREADABLE;
  }
}

/**
 * Serializer de resposta: apenas o status code validado.
 */
export function serializeResponseForLog(reply) {
  try {
    if (!isObjectLike(reply)) return {};
    return buildReplyDto(reply);
  } catch {
    return UNREADABLE;
  }
}

// Caminhos do `redact` do pino como segunda camada de defesa (a primeira é o
// hook `logMethod`, que sanitiza qualquer estrutura antes do pino).
export const PINO_REDACT_PATHS = Object.freeze([
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
  'headers["x-api-key"]',
  '*.authorization',
  '*.cookie',
  '*.set-cookie',
  '*.password',
  '*.token',
  '*.apiKey',
  '*.api_key',
  '*.departure_token',
  '*.booking_token',
  '*.preauthId',
  '*.externalKey',
  '*.email',
  '*.body',
  '*.payload',
]);

/**
 * Hook de log do pino: sanitiza TODOS os argumentos antes de entregar ao
 * método de log (objetos aninhados e arrays inclusos).
 *
 * @param {Array<unknown>} args
 * @param {Function} method
 */
export function sanitizeLogMethod(args, method) {
  const sanitized = args.map((argument) => {
    const result = sanitizeValue(argument, {});
    // Um objeto que falhou na inspeção vira marcador textual; no primeiro
    // argumento isso faria o Pino tratá-lo como mensagem e descartar a
    // mensagem real. Envolve em objeto para preservar a linha de log.
    if (isObjectLike(argument) && !isObjectLike(result)) {
      return { unreadable: result };
    }
    return result;
  });
  return method.apply(this, sanitized);
}

/**
 * Opções de logger seguras para o Fastify.
 *
 * @param {object} [options]
 * @param {string} [options.level] nível de log (default `info`)
 * @param {object} [options.stream] destino alternativo do pino (testes)
 * @returns {object} opções aceitas por `Fastify({ logger })`
 */
export function createLoggerOptions({ level = 'info', stream } = {}) {
  const options = {
    level,
    redact: {
      paths: [...PINO_REDACT_PATHS],
      censor: REDACTED,
    },
    serializers: {
      req: serializeRequestForLog,
      res: serializeResponseForLog,
      err: serializeErrorSerializer,
    },
    hooks: {
      logMethod: sanitizeLogMethod,
    },
  };

  if (stream) {
    options.stream = stream;
  }

  return options;
}
