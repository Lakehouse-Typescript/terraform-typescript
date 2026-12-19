import type { SourceLocated } from './source.js';
import type { JsonValue } from './json.js';

export interface Body extends SourceLocated {
  readonly items: readonly BodyItem[];
}

export type BodyItem = Attribute | Block;

export interface Attribute extends SourceLocated {
  readonly kind: 'attribute';
  readonly name: string;
  readonly value: Expression;
  readonly jsonValue?: JsonValue;
}

export interface Block extends SourceLocated {
  readonly kind: 'block';
  readonly type: string;
  readonly labels: readonly string[];
  readonly body: Body;
}

export type Expression =
  | LiteralExpression
  | VariableExpression
  | TraversalExpression
  | TupleExpression
  | ObjectExpression
  | FunctionCallExpression
  | AccessExpression
  | UnaryExpression
  | BinaryExpression
  | ConditionalExpression
  | ForExpression
  | GroupExpression;

export interface LiteralExpression extends SourceLocated {
  readonly kind: 'literal';
  readonly value: string | boolean | null;
  readonly literalType: 'string' | 'number' | 'boolean' | 'null';
  readonly quotedTemplate?: string;
}

export interface VariableExpression extends SourceLocated {
  readonly kind: 'variable';
  readonly name: string;
}

export interface TraversalExpression extends SourceLocated {
  readonly kind: 'traversal';
  readonly root: string;
  readonly steps: readonly TraversalStep[];
}

export type TraversalStep =
  | { readonly kind: 'attribute'; readonly name: string }
  | { readonly kind: 'index'; readonly expression: Expression }
  | { readonly kind: 'splat'; readonly legacy?: boolean };

export interface TupleExpression extends SourceLocated {
  readonly kind: 'tuple';
  readonly items: readonly Expression[];
}

export interface ObjectExpression extends SourceLocated {
  readonly kind: 'object';
  readonly items: readonly ObjectItem[];
}

export interface ObjectItem extends SourceLocated {
  readonly key: Expression;
  readonly value: Expression;
}

export interface FunctionCallExpression extends SourceLocated {
  readonly kind: 'call';
  readonly name: string;
  readonly arguments: readonly CallArgument[];
}

export interface AccessExpression extends SourceLocated {
  readonly kind: 'access';
  readonly expression: Expression;
  readonly steps: readonly TraversalStep[];
}

export interface CallArgument {
  readonly expression: Expression;
  readonly expand: boolean;
}

export interface UnaryExpression extends SourceLocated {
  readonly kind: 'unary';
  readonly operator: '!' | '-';
  readonly operand: Expression;
}

export interface BinaryExpression extends SourceLocated {
  readonly kind: 'binary';
  readonly operator: string;
  readonly left: Expression;
  readonly right: Expression;
}

export interface ConditionalExpression extends SourceLocated {
  readonly kind: 'conditional';
  readonly condition: Expression;
  readonly whenTrue: Expression;
  readonly whenFalse: Expression;
}

export interface ForExpression extends SourceLocated {
  readonly kind: 'for';
  readonly collection: Expression;
  readonly keyVariable?: string;
  readonly valueVariable: string;
  readonly keyExpression?: Expression;
  readonly valueExpression: Expression;
  readonly condition?: Expression;
  readonly grouping: boolean;
}

export interface GroupExpression extends SourceLocated {
  readonly kind: 'group';
  readonly expression: Expression;
}
