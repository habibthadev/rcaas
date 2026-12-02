/** Formats offered by the live demo chips on the homepage. */
export const DEMO_FORMATS = [
  'hex',
  'rgb',
  'rgba',
  'hsl',
  'hsla',
  'hwb',
  'hsv',
  'lab',
  'lch',
  'oklab',
  'oklch',
  'cmyk',
  'name',
];

/** Questions on the homepage. Answers may contain inline `<code>` markup. */
export const FAQ: { q: string; a: string }[] = [
  {
    q: 'Is it free?',
    a: 'Yes. There is no signup, no key and no paid tier. The only limit is a per-IP rate limit, and every response tells you where you stand.',
  },
  {
    q: 'Are the colors actually random?',
    a: 'They are sampled in OKLCH and mapped into sRGB, so hues are spread evenly and you do not get a pile of muddy browns. Add a <code>seed</code> and the same seed always gives the same colors.',
  },
  {
    q: 'How do I get the same color again?',
    a: 'Every response includes the seed it used. Send it back as <code>seed</code>. You can also invent your own, for example <code>seed=user-42</code>, to give every record a stable color.',
  },
  {
    q: 'Which formats can it return?',
    a: 'Hex, RGB, RGBA, HSL, HSLA, HWB, HSV, Lab, LCH, OKLab, OKLCH, CMYK and the nearest color name from a list of about 32,000. Use <code>format=all</code> to get every one at once.',
  },
  {
    q: 'Can I call it from the browser?',
    a: 'Yes. CORS is open on every <code>/v1</code> endpoint, so a plain <code>fetch</code> works from any origin.',
  },
  {
    q: 'What is the rate limit?',
    a: 'The default is 60 requests a minute per IP. Responses carry <code>RateLimit-Remaining</code> and <code>RateLimit-Reset</code>, and a 429 carries <code>Retry-After</code>. Ask for up to 100 colors in one call with <code>/v1/colors</code>.',
  },
  {
    q: 'Why OKLCH?',
    a: 'Equal steps in OKLCH look equal to people. That makes it the right space for palettes, gradients and anything where you adjust lightness or chroma on purpose.',
  },
  {
    q: 'Can I run my own?',
    a: 'It is one Hono app with no database. The self-hosting page covers the environment variables and a Vercel deploy.',
  },
];
