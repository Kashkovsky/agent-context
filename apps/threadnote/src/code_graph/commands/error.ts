import {Schema} from 'effect';

export class CodeGraphCommandError extends Schema.TaggedError<CodeGraphCommandError, {readonly brand: unique symbol}>()(
  'CodeGraphCommandError',
  {
    cause: Schema.optionalKey(Schema.Defect()),
    message: Schema.String,
  },
) {}
