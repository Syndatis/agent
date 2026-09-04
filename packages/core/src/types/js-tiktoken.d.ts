/**
 * Type declarations for optional js-tiktoken dependency
 */

declare module 'js-tiktoken' {
  export interface TikToken {
    encode(text: string): Uint32Array;
    decode(tokens: Uint32Array): string;
  }

  export function getEncoding(encoding: string): any;
}