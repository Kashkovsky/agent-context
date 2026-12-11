import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Predicate} from 'effect';

/** The parts of a tool result that a read notice changes. */
export interface ToolResultLike {
  readonly content: readonly unknown[];
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
}

/** Adds a text block and structured fields to a tool result; an error result is returned as it is. */
export const withNotice = <A extends ToolResultLike>(
  result: A,
  text: string,
  structured: Readonly<Record<string, unknown>>,
): A =>
  result.isError === true
    ? result
    : {
        ...result,
        content: [...result.content, {type: 'text' as const, text} satisfies CallToolResult['content'][number]],
        ...(Predicate.isObject(result.structuredContent)
          ? {structuredContent: {...result.structuredContent, ...structured}}
          : {}),
      };
