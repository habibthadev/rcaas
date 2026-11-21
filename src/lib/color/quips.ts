import type { Oklch3 } from './model.js';

type Mood =
  | 'red'
  | 'orange'
  | 'yellow'
  | 'green'
  | 'cyan'
  | 'blue'
  | 'purple'
  | 'pink'
  | 'dark'
  | 'light'
  | 'gray';

const QUIPS: Record<Mood, readonly string[]> = {
  red: [
    'Urgent in a way nobody can explain.',
    'Stop-sign energy, minus the stopping.',
    'This color already replied all.',
  ],
  orange: [
    'Safety cone, but make it a personality.',
    'Confident enough to be a traffic hazard.',
    'The color of a deadline that moved up.',
  ],
  yellow: [
    'Loud, bright and entirely unbothered.',
    'Highlighter for text that was never important.',
    'Cheerful to the point of suspicion.',
  ],
  green: [
    'Looks like growth in a quarterly report.',
    'Suspiciously healthy.',
    'The color of a build that passed on retry.',
  ],
  cyan: [
    'Pool water that someone has to clean.',
    'Fresh from a mouthwash commercial.',
    'Cool, calm and slightly synthetic.',
  ],
  blue: [
    'Trustworthy, in the way a bank logo is.',
    'The default for decisions nobody wanted to make.',
    'Calm. Corporate. Quietly in charge.',
  ],
  purple: [
    'Royalty, or a very ambitious gradient.',
    'Almost a decision between blue and red.',
    'Mysterious until you see the invoice.',
  ],
  pink: [
    'Soft on the outside, confident on the inside.',
    'Would absolutely be the accent color.',
    'Brave enough to be noticed.',
  ],
  dark: [
    'Dark enough to hide a mistake.',
    'Practically a shadow with a hex code.',
    'Pitch black wearing a small disguise.',
  ],
  light: [
    'So pale it almost counts as white.',
    'A color that avoids conflict.',
    'Whisper-quiet, ideal for a background.',
  ],
  gray: [
    'Neutral, and proud of it.',
    'The color of a meeting that could have been an email.',
    'Beige for people who like cooler tones.',
  ],
};

function moodOf({ l, c, h }: Oklch3): Mood {
  if (c < 0.035) return 'gray';
  if (l < 0.3) return 'dark';
  if (l > 0.9) return 'light';
  if (h < 20 || h >= 350) return 'red';
  if (h < 65) return 'orange';
  if (h < 105) return 'yellow';
  if (h < 165) return 'green';
  if (h < 215) return 'cyan';
  if (h < 265) return 'blue';
  if (h < 310) return 'purple';
  return 'pink';
}

/** Deterministic for a given color, so a seeded request always returns the same joke. */
export function quipFor(color: Oklch3, hex: string): string {
  const lines = QUIPS[moodOf(color)];
  let hash = 0;
  for (const ch of hex) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return lines[hash % lines.length] ?? lines[0] ?? '';
}
