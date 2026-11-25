import { Type, type Static } from "typebox";
import { closedObject } from "./closed-object.js";
import { stringLiteralUnion } from "./string-literal-union.js";

export const SessionTaskStateSchema = stringLiteralUnion([
  "active",
  "waiting",
  "parked",
  "done",
  "dropped",
]);

export const SessionTaskInputSchema = closedObject({
  state: SessionTaskStateSchema,
  line: Type.String({ minLength: 1, maxLength: 240 }),
});

export const SessionTaskSchema = closedObject({
  ...SessionTaskInputSchema.properties,
  revision: Type.Integer({ minimum: 1 }),
  updatedAt: Type.Number({ minimum: 0 }),
  inferred: Type.Optional(Type.Literal(true)),
  seen: Type.Optional(Type.Literal(true)),
});

export type SessionTaskInput = Static<typeof SessionTaskInputSchema>;
export type SessionTask = Static<typeof SessionTaskSchema>;
