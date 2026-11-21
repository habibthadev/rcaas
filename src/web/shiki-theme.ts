import type { ThemeRegistration } from 'shiki';

/**
 * The one syntax palette. base.css repeats these values as --syn-* for the JSON viewer, and
 * tests/theme.test.ts fails if the two drift apart.
 */
export const SYNTAX = {
  key: '#404040',
  str: '#a3400a',
  num: '#6d28d9',
  lit: '#0b5cad',
  punct: '#6b6b6b',
  comment: '#6b6b6b',
} as const;

const INK = '#000000';

export const rcaasTheme: ThemeRegistration = {
  name: 'rcaas',
  type: 'light',
  colors: { 'editor.background': '#f4f4f4', 'editor.foreground': INK },
  tokenColors: [
    {
      scope: ['comment', 'punctuation.definition.comment'],
      settings: { foreground: SYNTAX.comment, fontStyle: 'italic' },
    },
    {
      scope: ['string', 'string.quoted', 'string.template', 'punctuation.definition.string'],
      settings: { foreground: SYNTAX.str },
    },
    {
      scope: ['support.type.property-name', 'meta.object-literal.key', 'entity.name.tag.yaml'],
      settings: { foreground: SYNTAX.key },
    },
    {
      scope: ['constant.numeric'],
      settings: { foreground: SYNTAX.num },
    },
    {
      scope: ['constant.language', 'constant.character', 'support.constant'],
      settings: { foreground: SYNTAX.lit, fontStyle: 'bold' },
    },
    {
      scope: ['keyword', 'storage', 'storage.type', 'keyword.operator.new', 'keyword.control'],
      settings: { foreground: SYNTAX.lit, fontStyle: 'bold' },
    },
    {
      scope: ['entity.name.type', 'support.type', 'support.class', 'entity.name.class'],
      settings: { foreground: SYNTAX.num },
    },
    {
      scope: ['entity.name.function', 'support.function', 'variable.function'],
      settings: { foreground: INK, fontStyle: 'bold' },
    },
    {
      scope: ['punctuation', 'meta.brace', 'keyword.operator'],
      settings: { foreground: SYNTAX.punct },
    },
    {
      scope: ['variable.parameter.option', 'constant.other.option'],
      settings: { foreground: SYNTAX.lit },
    },
    {
      scope: ['entity.name.command', 'support.function.builtin.shell'],
      settings: { foreground: INK, fontStyle: 'bold' },
    },
  ],
};
