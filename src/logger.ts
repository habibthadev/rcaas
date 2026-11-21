import { pino, type Logger } from 'pino';
import { getEnv } from './env.js';

let instance: Logger | undefined;

export function getLogger(): Logger {
  if (instance) return instance;
  const env = getEnv();
  instance = pino({
    level: env.NODE_ENV === 'test' ? 'silent' : env.LOG_LEVEL,
    base: { service: 'rcaas' },
    redact: ['req.headers.authorization', 'req.headers.cookie'],
    ...(env.NODE_ENV === 'development'
      ? { transport: { target: 'pino-pretty', options: { colorize: true } } }
      : {}),
  });
  return instance;
}
