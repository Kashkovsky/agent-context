import * as Effect2 from 'effect';
import * as EffectString from 'effect/String';
import {uriSegment} from '@threadnote/store/resource-segment';

/** Expand a compact `memories/...` pointer that Threadnote returned into the user's personal memory URI. */
export function expandPersonalMemoryReference(value: string, user: string | undefined): string {
  return user !== undefined && Effect2.pipe(value, EffectString.startsWith('memories/'))
    ? `threadnote://user/${uriSegment(user)}/${value}`
    : value;
}
