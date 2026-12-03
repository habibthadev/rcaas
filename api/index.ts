import 'dotenv/config';
import { handle } from '@hono/vercel';
import { createApp } from '../src/app.js';

const app = createApp();

export const GET = handle(app);
export const OPTIONS = handle(app);
export const HEAD = handle(app);
