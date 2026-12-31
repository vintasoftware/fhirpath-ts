import type { R4Bases, R4Elements, R4ReferenceTargets } from '../r4/generated/element-tables.ts'
import type { R4Resources, R4TypeOf } from '../r4/generated/type-maps.ts'
import type {
  EmptyContextMap,
  InferredHostValueDeclarations,
  LookupContextMap,
  MergeContextMaps,
  NormalizeContextMap,
  TypedValueLike,
} from './context-maps.ts'
import type { InferenceSourceStepLimit, InferenceTokenLimit } from './inference-limits.ts'
import type {
  CompactArithmeticRules,
  CompactCalendarUnit,
  CompactExactTypeName,
  CompactFastFunctionName,
  CompactFunctionRules,
  CompactInfixParselets,
  CompactLambdaArgument0Name,
  CompactLambdaArgument1Name,
  CompactLambdaArgument2Name,
  CompactOperatorRules,
  CompactPrefixParselets,
  CompactPrimitiveSystems,
  CompactQuantityTypeName,
  CompactTypeOperatorRules,
  CompactValueKinds,
} from './metadata-compact.ts'

type NameToken = ['name', string]
type KeywordToken = ['keyword', string]
type SymbolToken = ['symbol', string]
// `selector` stands for a whole instance selector (CollapseInstanceSelectors).
type LiteralToken = ['string' | 'number' | 'date' | 'dateTime' | 'time' | 'selector', string]
type SpecialToken = ['special', 'this' | 'index' | 'total']
type UnsafeToken = ['unsafe']
type TypeToken = NameToken | KeywordToken | SymbolToken | LiteralToken | SpecialToken | UnsafeToken
type TypeTokens = TypeToken[]
type ScanFailure = { readonly opaque: true }

type Letter =
  | 'A'
  | 'B'
  | 'C'
  | 'D'
  | 'E'
  | 'F'
  | 'G'
  | 'H'
  | 'I'
  | 'J'
  | 'K'
  | 'L'
  | 'M'
  | 'N'
  | 'O'
  | 'P'
  | 'Q'
  | 'R'
  | 'S'
  | 'T'
  | 'U'
  | 'V'
  | 'W'
  | 'X'
  | 'Y'
  | 'Z'
  | 'a'
  | 'b'
  | 'c'
  | 'd'
  | 'e'
  | 'f'
  | 'g'
  | 'h'
  | 'i'
  | 'j'
  | 'k'
  | 'l'
  | 'm'
  | 'n'
  | 'o'
  | 'p'
  | 'q'
  | 'r'
  | 's'
  | 't'
  | 'u'
  | 'v'
  | 'w'
  | 'x'
  | 'y'
  | 'z'
  | '_'

type Digit = '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9'
type HexDigit = Digit | 'a' | 'b' | 'c' | 'd' | 'e' | 'f' | 'A' | 'B' | 'C' | 'D' | 'E' | 'F'
type IdentifierPart = Letter | Digit
type Whitespace = ' ' | '\t' | '\r' | '\n' | '\f'
type Keyword = 'and' | 'or' | 'xor' | 'implies' | 'div' | 'mod' | 'in' | 'contains' | 'is' | 'as' | 'true' | 'false'
type OneCharacterSymbol =
  '=' | '~' | '<' | '>' | '+' | '-' | '*' | '|' | '&' | '(' | ')' | '[' | ']' | '{' | '}' | '.' | ',' | '%' | ':'
type SimpleEscape = "'" | '"' | '`' | '/' | '\\' | 'f' | 'n' | 'r' | 't'

type Step<Steps extends unknown[]> = [...Steps, 0]

/**
 * A semantic-token and source-step bounded tokenizer matching the runtime
 * vocabulary. Instance selectors collapse here because a branch in `ParseOperand`
 * for a name before `{` costs about 4k API surface instantiations, also for
 * expressions without one.
 */
type Tokenize<Source extends string> = Source extends `${string}{${string}:${string}`
  ? Scan<Source, [], []> extends infer Tokens extends TypeTokens
    ? CollapseInstanceSelectors<Tokens>
    : ScanFailure
  : Scan<Source, [], []>

/**
 * Replace each instance selector, `Type { name: value, ... }` or `Type {:}`,
 * with one selector token, as the runtime parser reads a type name before
 * `{`. The token is typed `unknown[]`: the generated interfaces promise the
 * code sets of required bindings, which the runtime does not check in a built
 * value. The element values are not inferred, and each runs in its own
 * variable scope, so none of its bindings leave the selector.
 */
type CollapseInstanceSelectors<Tokens extends TypeTokens, Out extends TypeTokens = []> = Tokens extends [
  infer Token extends TypeToken,
  ...infer Rest extends TypeTokens,
]
  ? Token extends ['name', infer Type extends string]
    ? Rest extends [['symbol', '{'], ...infer Body extends TypeTokens]
      ? CollapseSelectorBody<Type, Body, Out>
      : Type extends 'FHIR'
        ? Rest extends [
            ['symbol', '.'],
            ['name', infer Local extends string],
            ['symbol', '{'],
            ...infer Body extends TypeTokens,
          ]
          ? CollapseSelectorBody<Local, Body, Out>
          : CollapseInstanceSelectors<Rest, [...Out, Token]>
        : CollapseInstanceSelectors<Rest, [...Out, Token]>
    : CollapseInstanceSelectors<Rest, [...Out, Token]>
  : Out

type CollapseSelectorBody<Type extends string, Body extends TypeTokens, Out extends TypeTokens> = Body extends [
  ['symbol', ':'],
  ['symbol', '}'],
  ...infer Rest extends TypeTokens,
]
  ? CollapseInstanceSelectors<Rest, [...Out, ['selector', Type]]>
  : Body extends [['name' | 'keyword', string], ['symbol', ':'], ...infer Values extends TypeTokens]
    ? AfterInstanceElements<Values, []> extends infer Rest
      ? Rest extends TypeTokens
        ? CollapseInstanceSelectors<Rest, [...Out, ['selector', Type]]>
        : ScanFailure
      : ScanFailure
    : ScanFailure

/** The tokens after the `}` that closes an instance selector; ScanFailure when it never closes. */
type AfterInstanceElements<Tokens extends TypeTokens, Depth extends unknown[]> = Tokens extends [
  infer Token extends TypeToken,
  ...infer Rest extends TypeTokens,
]
  ? Token extends ['symbol', '{']
    ? AfterInstanceElements<Rest, [...Depth, 0]>
    : Token extends ['symbol', '}']
      ? Depth extends [unknown, ...infer Outer extends unknown[]]
        ? AfterInstanceElements<Rest, Outer>
        : Rest
      : AfterInstanceElements<Rest, Depth>
  : ScanFailure

type Scan<Source extends string, Tokens extends TypeTokens, Steps extends unknown[]> = Source extends ''
  ? Tokens
  : Steps['length'] extends InferenceSourceStepLimit
    ? ScanFailure
    : Source extends `${infer Character}${infer Rest}`
      ? Character extends Whitespace
        ? Scan<Rest, Tokens, Step<Steps>>
        : Character extends Letter
          ? ReadIdentifier<Rest, Character, Tokens, Step<Steps>>
          : Character extends Digit
            ? ReadNumber<Rest, Character, Tokens, Step<Steps>>
            : Character extends "'"
              ? ReadQuoted<Rest, '', "'", 'string', Tokens, Step<Steps>>
              : Character extends '`'
                ? ReadQuoted<Rest, '', '`', 'name', Tokens, Step<Steps>>
                : Character extends '@'
                  ? ReadTemporal<Rest, Tokens, Step<Steps>>
                  : Character extends '$'
                    ? ReadSpecial<Rest, '', Tokens, Step<Steps>>
                    : Character extends '/'
                      ? ScanAfterSlash<Rest, Tokens, Step<Steps>>
                      : Character extends '!'
                        ? ScanAfterBang<Rest, Tokens, Step<Steps>>
                        : Character extends '<' | '>'
                          ? ScanComparison<Rest, Character, Tokens, Step<Steps>>
                          : Character extends OneCharacterSymbol
                            ? EmitAndScan<Rest, ['symbol', Character], Tokens, Step<Steps>>
                            : ScanFailure
      : ScanFailure

type ReadIdentifier<
  Source extends string,
  Acc extends string,
  Tokens extends TypeTokens,
  Steps extends unknown[],
> = Source extends ''
  ? EmitFinal<Acc extends Keyword ? ['keyword', Acc] : ['name', Acc], Tokens>
  : Steps['length'] extends InferenceSourceStepLimit
    ? ScanFailure
    : Source extends `${infer Character}${infer Rest}`
      ? Character extends IdentifierPart
        ? ReadIdentifier<Rest, `${Acc}${Character}`, Tokens, Step<Steps>>
        : EmitAndScan<Source, Acc extends Keyword ? ['keyword', Acc] : ['name', Acc], Tokens, Steps>
      : ScanFailure

type ReadNumber<
  Source extends string,
  Acc extends string,
  Tokens extends TypeTokens,
  Steps extends unknown[],
> = Source extends ''
  ? EmitFinal<['number', Acc], Tokens>
  : Steps['length'] extends InferenceSourceStepLimit
    ? ScanFailure
    : Source extends `${infer Character}${infer Rest}`
      ? Character extends Digit
        ? ReadNumber<Rest, `${Acc}${Character}`, Tokens, Step<Steps>>
        : Character extends 'L'
          ? EmitAndScan<Rest, ['number', `${Acc}L`], Tokens, Step<Steps>>
          : Character extends '.'
            ? Rest extends `${infer Fraction}${string}`
              ? Fraction extends Digit
                ? ReadFraction<Rest, `${Acc}.`, Tokens, Step<Steps>>
                : EmitAndScan<Source, ['number', Acc], Tokens, Steps>
              : EmitAndScan<Source, ['number', Acc], Tokens, Steps>
            : EmitAndScan<Source, ['number', Acc], Tokens, Steps>
      : ScanFailure

type ReadFraction<
  Source extends string,
  Acc extends string,
  Tokens extends TypeTokens,
  Steps extends unknown[],
> = Source extends ''
  ? EmitFinal<['number', Acc], Tokens>
  : Steps['length'] extends InferenceSourceStepLimit
    ? ScanFailure
    : Source extends `${infer Character}${infer Rest}`
      ? Character extends Digit
        ? ReadFraction<Rest, `${Acc}${Character}`, Tokens, Step<Steps>>
        : EmitAndScan<Source, ['number', Acc], Tokens, Steps>
      : ScanFailure

/**
 * A quoted token's kind. A string that contains a unicode escape becomes
 * `'string-wide'`: its text is still a string, but not one the type level can
 * spell, so the token carries `string` and no literal payload.
 */
type QuotedKind = 'string' | 'string-wide' | 'name' | 'unsafe'

type ReadQuoted<
  Source extends string,
  Acc extends string,
  Quote extends "'" | '`',
  Kind extends QuotedKind,
  Tokens extends TypeTokens,
  Steps extends unknown[],
> = Source extends ''
  ? ScanFailure
  : Steps['length'] extends InferenceSourceStepLimit
    ? ScanFailure
    : Source extends `${infer Character}${infer Rest}`
      ? Character extends Quote
        ? EmitAndScan<
            Rest,
            Kind extends 'string'
              ? ['string', Acc]
              : Kind extends 'string-wide'
                ? ['string', string]
                : Kind extends 'name'
                  ? ['name', Acc]
                  : UnsafeToken,
            Tokens,
            Step<Steps>
          >
        : Character extends '\\'
          ? ReadEscape<Rest, Acc, Quote, Kind, Tokens, Step<Steps>>
          : ReadQuoted<
              Rest,
              Kind extends 'string' | 'name' ? `${Acc}${Character}` : '',
              Quote,
              Kind,
              Tokens,
              Step<Steps>
            >
      : ScanFailure

type ReadEscape<
  Source extends string,
  Acc extends string,
  Quote extends "'" | '`',
  Kind extends QuotedKind,
  Tokens extends TypeTokens,
  Steps extends unknown[],
> = Source extends ''
  ? ScanFailure
  : Steps['length'] extends InferenceSourceStepLimit
    ? ScanFailure
    : Source extends `${infer Character}${infer Rest}`
      ? Character extends 'u'
        ? ReadUnicodeEscape<Rest, Acc, Quote, Kind, Tokens, Step<Steps>, []>
        : Character extends SimpleEscape
          ? ReadQuoted<
              Rest,
              Kind extends 'string' | 'name' ? `${Acc}${Escaped<Character>}` : '',
              Quote,
              Kind,
              Tokens,
              Step<Steps>
            >
          : // A backslash that starts no escape is dropped.
            ReadQuoted<Source, Acc, Quote, Kind, Tokens, Step<Steps>>
      : ScanFailure

type ReadUnicodeEscape<
  Source extends string,
  Acc extends string,
  Quote extends "'" | '`',
  Kind extends QuotedKind,
  Tokens extends TypeTokens,
  Steps extends unknown[],
  Digits extends unknown[],
> = Digits['length'] extends 4
  ? ReadQuoted<
      Source,
      '',
      Quote,
      Kind extends 'name' ? 'unsafe' : Kind extends 'string' ? 'string-wide' : Kind,
      Tokens,
      Steps
    >
  : Source extends ''
    ? ScanFailure
    : Steps['length'] extends InferenceSourceStepLimit
      ? ScanFailure
      : Source extends `${infer Character}${infer Rest}`
        ? Character extends HexDigit
          ? ReadUnicodeEscape<Rest, Acc, Quote, Kind, Tokens, Step<Steps>, [...Digits, 0]>
          : ScanFailure
        : ScanFailure

type Escaped<Character extends SimpleEscape> = Character extends 'f'
  ? '\f'
  : Character extends 'n'
    ? '\n'
    : Character extends 'r'
      ? '\r'
      : Character extends 't'
        ? '\t'
        : Character

type ReadTemporal<
  Source extends string,
  Tokens extends TypeTokens,
  Steps extends unknown[],
> = Source extends `T${infer Rest}`
  ? Steps['length'] extends InferenceSourceStepLimit
    ? ScanFailure
    : ReadClock<Rest, 'T', Tokens, Step<Steps>, 'time'>
  : ReadFixedDigits<Source, '', Steps, [], 4> extends infer Year
    ? Year extends [infer Rest extends string, infer Value extends string, infer NextSteps extends unknown[]]
      ? ReadDateAfterYear<Rest, Value, Tokens, NextSteps>
      : ScanFailure
    : ScanFailure

type ReadDateAfterYear<
  Source extends string,
  Value extends string,
  Tokens extends TypeTokens,
  Steps extends unknown[],
> = Source extends `-${infer Rest}`
  ? HasTwoDigits<Rest> extends true
    ? Steps['length'] extends InferenceSourceStepLimit
      ? ScanFailure
      : ReadFixedDigits<Rest, `${Value}-`, Step<Steps>, [], 2> extends infer Month
        ? Month extends [infer Tail extends string, infer NextValue extends string, infer NextSteps extends unknown[]]
          ? ReadDateAfterMonth<Tail, NextValue, Tokens, NextSteps>
          : ScanFailure
        : ScanFailure
    : FinishDate<Source, Value, Tokens, Steps>
  : FinishDate<Source, Value, Tokens, Steps>

type ReadDateAfterMonth<
  Source extends string,
  Value extends string,
  Tokens extends TypeTokens,
  Steps extends unknown[],
> = Source extends `-${infer Rest}`
  ? HasTwoDigits<Rest> extends true
    ? Steps['length'] extends InferenceSourceStepLimit
      ? ScanFailure
      : ReadFixedDigits<Rest, `${Value}-`, Step<Steps>, [], 2> extends infer Day
        ? Day extends [infer Tail extends string, infer NextValue extends string, infer NextSteps extends unknown[]]
          ? FinishDate<Tail, NextValue, Tokens, NextSteps>
          : ScanFailure
        : ScanFailure
    : FinishDate<Source, Value, Tokens, Steps>
  : FinishDate<Source, Value, Tokens, Steps>

type FinishDate<
  Source extends string,
  Value extends string,
  Tokens extends TypeTokens,
  Steps extends unknown[],
> = Source extends `T${infer Rest}`
  ? Steps['length'] extends InferenceSourceStepLimit
    ? ScanFailure
    : Rest extends `${infer First}${string}`
      ? First extends Digit
        ? ReadClock<Rest, `${Value}T`, Tokens, Step<Steps>, 'dateTime'>
        : EmitTemporal<Rest, ['dateTime', `${Value}T`], Tokens, Step<Steps>>
      : EmitFinal<['dateTime', `${Value}T`], Tokens>
  : EmitTemporal<Source, ['date', Value], Tokens, Steps>

type ReadClock<
  Source extends string,
  Value extends string,
  Tokens extends TypeTokens,
  Steps extends unknown[],
  Kind extends 'time' | 'dateTime',
> =
  ReadFixedDigits<Source, Value, Steps, [], 2> extends infer Hour
    ? Hour extends [infer Rest extends string, infer NextValue extends string, infer NextSteps extends unknown[]]
      ? ReadClockAfterHour<Rest, NextValue, Tokens, NextSteps, Kind>
      : ScanFailure
    : ScanFailure

type ReadClockAfterHour<
  Source extends string,
  Value extends string,
  Tokens extends TypeTokens,
  Steps extends unknown[],
  Kind extends 'time' | 'dateTime',
> = Source extends `:${infer Rest}`
  ? HasTwoDigits<Rest> extends true
    ? Steps['length'] extends InferenceSourceStepLimit
      ? ScanFailure
      : ReadFixedDigits<Rest, `${Value}:`, Step<Steps>, [], 2> extends infer Minute
        ? Minute extends [infer Tail extends string, infer NextValue extends string, infer NextSteps extends unknown[]]
          ? ReadClockAfterMinute<Tail, NextValue, Tokens, NextSteps, Kind>
          : ScanFailure
        : ScanFailure
    : FinishClock<Source, Value, Tokens, Steps, Kind>
  : FinishClock<Source, Value, Tokens, Steps, Kind>

type ReadClockAfterMinute<
  Source extends string,
  Value extends string,
  Tokens extends TypeTokens,
  Steps extends unknown[],
  Kind extends 'time' | 'dateTime',
> = Source extends `:${infer Rest}`
  ? HasTwoDigits<Rest> extends true
    ? Steps['length'] extends InferenceSourceStepLimit
      ? ScanFailure
      : ReadFixedDigits<Rest, `${Value}:`, Step<Steps>, [], 2> extends infer Second
        ? Second extends [infer Tail extends string, infer NextValue extends string, infer NextSteps extends unknown[]]
          ? ReadClockFraction<Tail, NextValue, Tokens, NextSteps, Kind>
          : ScanFailure
        : ScanFailure
    : FinishClock<Source, Value, Tokens, Steps, Kind>
  : FinishClock<Source, Value, Tokens, Steps, Kind>

type ReadClockFraction<
  Source extends string,
  Value extends string,
  Tokens extends TypeTokens,
  Steps extends unknown[],
  Kind extends 'time' | 'dateTime',
> = Source extends `.${infer Rest}`
  ? Rest extends `${infer First}${string}`
    ? First extends Digit
      ? Steps['length'] extends InferenceSourceStepLimit
        ? ScanFailure
        : ReadFractionDigits<Rest, `${Value}.`, Tokens, Step<Steps>, Kind>
      : FinishClock<Source, Value, Tokens, Steps, Kind>
    : FinishClock<Source, Value, Tokens, Steps, Kind>
  : FinishClock<Source, Value, Tokens, Steps, Kind>

type ReadFractionDigits<
  Source extends string,
  Value extends string,
  Tokens extends TypeTokens,
  Steps extends unknown[],
  Kind extends 'time' | 'dateTime',
> = Source extends `${infer Character}${infer Rest}`
  ? Character extends Digit
    ? Steps['length'] extends InferenceSourceStepLimit
      ? ScanFailure
      : ReadFractionDigits<Rest, `${Value}${Character}`, Tokens, Step<Steps>, Kind>
    : FinishClock<Source, Value, Tokens, Steps, Kind>
  : FinishClock<'', Value, Tokens, Steps, Kind>

type FinishClock<
  Source extends string,
  Value extends string,
  Tokens extends TypeTokens,
  Steps extends unknown[],
  Kind extends 'time' | 'dateTime',
> = Kind extends 'time'
  ? EmitTemporal<Source, ['time', Value], Tokens, Steps>
  : Source extends `Z${infer Rest}`
    ? Steps['length'] extends InferenceSourceStepLimit
      ? ScanFailure
      : EmitTemporal<Rest, ['dateTime', `${Value}Z`], Tokens, Step<Steps>>
    : Source extends `${infer Sign}${infer Rest}`
      ? Sign extends '+' | '-'
        ? HasOffsetTail<Rest> extends true
          ? ConsumeCharacters<Source, Steps, [], 6> extends infer Offset
            ? Offset extends [infer Tail extends string, infer NextSteps extends unknown[]]
              ? EmitTemporal<Tail, ['dateTime', Value], Tokens, NextSteps>
              : ScanFailure
            : ScanFailure
          : EmitTemporal<Source, ['dateTime', Value], Tokens, Steps>
        : EmitTemporal<Source, ['dateTime', Value], Tokens, Steps>
      : EmitFinal<['dateTime', Value], Tokens>

type ReadFixedDigits<
  Source extends string,
  Value extends string,
  Steps extends unknown[],
  Seen extends unknown[],
  Count extends number,
> = Seen['length'] extends Count
  ? [Source, Value, Steps]
  : Source extends `${infer Character}${infer Rest}`
    ? Character extends Digit
      ? Steps['length'] extends InferenceSourceStepLimit
        ? ScanFailure
        : ReadFixedDigits<Rest, `${Value}${Character}`, Step<Steps>, [...Seen, 0], Count>
      : ScanFailure
    : ScanFailure

type HasTwoDigits<Source extends string> = Source extends `${infer First}${infer Rest}`
  ? First extends Digit
    ? Rest extends `${infer Second}${string}`
      ? Second extends Digit
        ? true
        : false
      : false
    : false
  : false

type TwoDigitRest<Source extends string> = Source extends `${infer First}${infer Rest}`
  ? First extends Digit
    ? Rest extends `${infer Second}${infer Tail}`
      ? Second extends Digit
        ? Tail
        : never
      : never
    : never
  : never

type HasOffsetTail<Source extends string> =
  TwoDigitRest<Source> extends infer AfterHour
    ? [AfterHour] extends [never]
      ? false
      : AfterHour extends `:${infer AfterColon}`
        ? [TwoDigitRest<AfterColon>] extends [never]
          ? false
          : true
        : false
    : false

type ConsumeCharacters<
  Source extends string,
  Steps extends unknown[],
  Seen extends unknown[],
  Count extends number,
> = Seen['length'] extends Count
  ? [Source, Steps]
  : Source extends `${infer _Character}${infer Rest}`
    ? Steps['length'] extends InferenceSourceStepLimit
      ? ScanFailure
      : ConsumeCharacters<Rest, Step<Steps>, [...Seen, 0], Count>
    : ScanFailure

type EmitTemporal<
  Source extends string,
  Token extends LiteralToken,
  Tokens extends TypeTokens,
  Steps extends unknown[],
> = Source extends '' ? EmitFinal<Token, Tokens> : EmitAndScan<Source, Token, Tokens, Steps>

type ReadSpecial<
  Source extends string,
  Acc extends string,
  Tokens extends TypeTokens,
  Steps extends unknown[],
> = Source extends ''
  ? EmitSpecial<Acc, '', Tokens, Steps>
  : Steps['length'] extends InferenceSourceStepLimit
    ? ScanFailure
    : Source extends `${infer Character}${infer Rest}`
      ? Character extends IdentifierPart
        ? ReadSpecial<Rest, `${Acc}${Character}`, Tokens, Step<Steps>>
        : EmitSpecial<Acc, Source, Tokens, Steps>
      : ScanFailure

type EmitSpecial<
  Name extends string,
  Rest extends string,
  Tokens extends TypeTokens,
  Steps extends unknown[],
> = Name extends 'this' | 'index' | 'total'
  ? Rest extends ''
    ? EmitFinal<['special', Name], Tokens>
    : EmitAndScan<Rest, ['special', Name], Tokens, Steps>
  : ScanFailure

type ScanAfterSlash<Source extends string, Tokens extends TypeTokens, Steps extends unknown[]> = Source extends ''
  ? EmitFinal<['symbol', '/'], Tokens>
  : Steps['length'] extends InferenceSourceStepLimit
    ? ScanFailure
    : Source extends `${infer Character}${infer Rest}`
      ? Character extends '/'
        ? SkipLineComment<Rest, Tokens, Step<Steps>>
        : Character extends '*'
          ? SkipBlockComment<Rest, Tokens, Step<Steps>>
          : EmitAndScan<Source, ['symbol', '/'], Tokens, Steps>
      : ScanFailure

type SkipLineComment<Source extends string, Tokens extends TypeTokens, Steps extends unknown[]> = Source extends ''
  ? Tokens
  : Steps['length'] extends InferenceSourceStepLimit
    ? ScanFailure
    : Source extends `${infer Character}${infer Rest}`
      ? Character extends '\n'
        ? Scan<Rest, Tokens, Step<Steps>>
        : SkipLineComment<Rest, Tokens, Step<Steps>>
      : ScanFailure

type SkipBlockComment<Source extends string, Tokens extends TypeTokens, Steps extends unknown[]> = Source extends ''
  ? ScanFailure
  : Steps['length'] extends InferenceSourceStepLimit
    ? ScanFailure
    : Source extends `${infer Character}${infer Rest}`
      ? Character extends '*'
        ? SkipBlockCommentAfterStar<Rest, Tokens, Step<Steps>>
        : SkipBlockComment<Rest, Tokens, Step<Steps>>
      : ScanFailure

type SkipBlockCommentAfterStar<
  Source extends string,
  Tokens extends TypeTokens,
  Steps extends unknown[],
> = Source extends ''
  ? ScanFailure
  : Steps['length'] extends InferenceSourceStepLimit
    ? ScanFailure
    : Source extends `${infer Character}${infer Rest}`
      ? Character extends '/'
        ? Scan<Rest, Tokens, Step<Steps>>
        : Character extends '*'
          ? SkipBlockCommentAfterStar<Rest, Tokens, Step<Steps>>
          : SkipBlockComment<Rest, Tokens, Step<Steps>>
      : ScanFailure

type ScanAfterBang<Source extends string, Tokens extends TypeTokens, Steps extends unknown[]> = Source extends ''
  ? ScanFailure
  : Steps['length'] extends InferenceSourceStepLimit
    ? ScanFailure
    : Source extends `${infer Character}${infer Rest}`
      ? Character extends '=' | '~'
        ? EmitAndScan<Rest, ['symbol', `!${Character}`], Tokens, Step<Steps>>
        : ScanFailure
      : ScanFailure

type ScanComparison<
  Source extends string,
  Operator extends '<' | '>',
  Tokens extends TypeTokens,
  Steps extends unknown[],
> = Source extends ''
  ? EmitFinal<['symbol', Operator], Tokens>
  : Steps['length'] extends InferenceSourceStepLimit
    ? ScanFailure
    : Source extends `${infer Character}${infer Rest}`
      ? Character extends '='
        ? EmitAndScan<Rest, ['symbol', `${Operator}=`], Tokens, Step<Steps>>
        : EmitAndScan<Source, ['symbol', Operator], Tokens, Steps>
      : ScanFailure

type EmitAndScan<
  Source extends string,
  Token extends TypeToken,
  Tokens extends TypeTokens,
  Steps extends unknown[],
> = Tokens['length'] extends InferenceTokenLimit ? ScanFailure : Scan<Source, [...Tokens, Token], Steps>

type EmitFinal<Token extends TypeToken, Tokens extends TypeTokens> = Tokens['length'] extends InferenceTokenLimit
  ? ScanFailure
  : [...Tokens, Token]

type InferenceState = [types: string, targets: string]
type VariableBinding = [name: string, value: InferenceState]
type VariableBindings = VariableBinding[]
type BindingState = VariableBindings | 'opaque'
type InferenceEnvironment = [
  bindings: BindingState,
  rootTypes: string,
  rootTargets: string,
  host: object,
  activeHostDeclarations: string,
]
type DefaultEnvironment = [[], 'unknown', never, EmptyContextMap, never]
type EnvironmentCarrier<Environment extends InferenceEnvironment> = { readonly __environment: Environment }
type HostValueCarrier<Value> = { readonly __hostValue: Value }
/**
 * The literal strings a state's values are known to be. String literals and
 * navigation to a required-binding code attach it, and the union forms (`|`,
 * `union`, `combine`, `iif`, `coalesce`) merge it.
 * It survives only through paths that return a subset of their input: the
 * `['input']` function rules, `select` over an argument, an index, and a
 * group. Every result that computes a new value, arithmetic and string
 * functions included, builds a fresh state without it, which falls back to the
 * string type. Keep that invariant: a rule that passes a state through while
 * changing its values must rebuild the state (see `ArithmeticState`). The
 * precision check accepts any literal union, so only `operators.test.ts` checks
 * the texts.
 */
type LiteralCarrier<Literals extends string> = { readonly __literals: Literals }
type LiteralsOf<State> = State extends LiteralCarrier<infer Literals extends string> ? Literals : never
/** The carrier for the union of two states' literals, or nothing when either side has none. */
type UnionLiterals<Left, Right> =
  Left extends LiteralCarrier<infer LeftLiterals extends string>
    ? Right extends LiteralCarrier<infer RightLiterals extends string>
      ? LiteralCarrier<LeftLiterals | RightLiterals>
      : unknown
    : unknown
/** The carrier for the literals of every member of a state union, or nothing when one member has none. */
type CollapsedLiterals<States extends InferenceState> =
  NonEmptyStates<States> extends infer Members
    ? [Members] extends [never]
      ? unknown
      : [Members extends LiteralCarrier<string> ? true : false] extends [true]
        ? LiteralCarrier<LiteralsOf<Members>>
        : unknown
    : unknown
/** An empty member contributes no values, so it neither adds nor removes literals, as in `UnionState`. */
type NonEmptyStates<States extends InferenceState> = States extends States
  ? StateKind<States> extends 'empty'
    ? never
    : States
  : never
type OpaqueState = ['opaque', never]
type UnknownState = ['unknown', never]
type EmptyState = [never, never]
type CoreOf<State extends InferenceState> =
  State extends HostValueCarrier<infer Value> ? [State[0], State[1]] & HostValueCarrier<Value> : [State[0], State[1]]
type HostValueOf<State extends InferenceState> = State extends HostValueCarrier<infer Value> ? Value : never
type EnvironmentOf<State extends InferenceState> =
  State extends EnvironmentCarrier<infer Environment> ? Environment : DefaultEnvironment
type BindingsOf<State extends InferenceState> = EnvironmentOf<State>[0]
type RootTypesOf<State extends InferenceState> = EnvironmentOf<State>[1]
type RootTargetsOf<State extends InferenceState> = EnvironmentOf<State>[2]
type HostContextOf<State extends InferenceState> = EnvironmentOf<State>[3]
type ActiveHostDeclarationsOf<State extends InferenceState> = EnvironmentOf<State>[4]
type CopyEnvironment<State extends InferenceState, Environment extends InferenceState> =
  Environment extends EnvironmentCarrier<infer Existing> ? State & EnvironmentCarrier<Existing> : State
type StateKind<State extends InferenceState> = [State[0]] extends [never]
  ? 'empty'
  : State[0] extends 'opaque'
    ? 'opaque'
    : State[0] extends 'unknown'
      ? 'unknown'
      : 'known'
type IsOpaqueState<State extends InferenceState> = StateKind<State> extends 'opaque' ? true : false
type IsUnknownState<State extends InferenceState> = StateKind<State> extends 'unknown' ? true : false
type Values = InferenceState[]
type BinaryOperatorFrame = ['binary', string, number, InferenceState]
type UnaryOperatorFrame = ['unary', number]
type OperatorFrame = BinaryOperatorFrame | UnaryOperatorFrame
type Operators = OperatorFrame[]
type GroupFrame = ['group', Values, Operators, InferenceState]
type IndexFrame = ['index', Values, Operators, InferenceState]
type CallFrame = ['call', Values, Operators, InferenceState, InferenceState, string, InferenceState[]]
type DefineVariableFrame = ['define-variable', Values, Operators, InferenceState, InferenceState, string]
type DelimiterFrame = GroupFrame | IndexFrame | CallFrame | DefineVariableFrame
type Frames = DelimiterFrame[]
type ParseMode = 'operand' | 'operator' | 'member'

type FastMiss = { readonly fastMiss: true }

/** Parse and infer one expression without retaining an intermediate type-level AST. */
export type InferTypeExpression<
  Expression extends string,
  Input extends string,
  Context extends object = EmptyContextMap,
> =
  HasHostContext<Context> extends true
    ? InferSlowExpression<Expression, Input, Context>
    : FastExpression<Expression, Input> extends infer Fast
      ? Fast extends InferenceState
        ? PublicResult<Fast>
        : InferSlowExpression<Expression, Input, Context>
      : unknown[]

type InferSlowExpression<Expression extends string, Input extends string, Context extends object> =
  Tokenize<Expression> extends infer Tokens
    ? Tokens extends TypeTokens
      ? NeedsTokenPolicy<Expression> extends true
        ? TokenPolicy<Tokens> extends infer Policy
          ? Policy extends 'unsafe'
            ? unknown[]
            : Policy extends 'binding-fallback'
              ? InferParsed<Tokens, Input, Context, false, true>
              : InferParsed<Tokens, Input, Context, Policy extends 'environment' ? true : false>
          : unknown[]
        : InferParsed<Tokens, Input, Context, false>
      : unknown[]
    : unknown[]

type HasHostContext<Context extends object> = Context extends {
  env?: infer Env
  vars?: infer Vars
  functions?: infer Functions
}
  ? keyof Env | keyof Vars | keyof Functions extends never
    ? false
    : true
  : false

type NeedsTokenPolicy<Expression extends string> = Expression extends
  `${string}%${string}` | `${string}defineVariable${string}` | `${string}\\u${string}`
  ? true
  : false

type InferParsed<
  Tokens extends TypeTokens,
  Input extends string,
  HostContext extends object,
  TrackEnvironment extends boolean,
  BindingFallback extends boolean = false,
> =
  ParseLoop<
    Tokens,
    [],
    [],
    [],
    InputState<Input, HostContext, TrackEnvironment, BindingFallback>,
    'operand'
  > extends infer Result
    ? Result extends InferenceState
      ? PublicResult<Result>
      : unknown[]
    : unknown[]

/**
 * Model-known chains use a bounded shortcut. Four unrestricted steps may be
 * followed by two zero-argument calls. Anything with general argument syntax,
 * operators, trivia, or unknown names takes the tokenizer and stack parser.
 */
type FastExpression<Expression extends string, Input extends string> = Expression extends `${infer Root}.${infer Rest}`
  ? Root extends keyof R4Resources & string
    ? FastChain<Rest, [Root, never], []>
    : FastInputChain<Expression, Input>
  : Expression extends keyof R4Resources & string
    ? [Expression, never]
    : FastInputChain<Expression, Input>

type FastInputChain<Expression extends string, Input extends string> =
  FastInputState<Input> extends infer Context extends InferenceState
    ? Context[0] extends 'unknown' | 'opaque'
      ? FastMiss
      : FastChain<Expression, Context, []>
    : FastMiss

type FastChain<
  Expression extends string,
  State extends InferenceState,
  Steps extends unknown[],
> = Steps['length'] extends 6
  ? FastMiss
  : Steps['length'] extends 4
    ? FastNoArgumentTail<Expression> extends true
      ? FastChainStep<Expression, State, Steps>
      : FastMiss
    : FastChainStep<Expression, State, Steps>

type FastNoArgumentTail<Expression extends string> = Expression extends `${infer First}().${infer Second}()`
  ? First extends CompactFastFunctionName
    ? Second extends CompactFastFunctionName
      ? true
      : false
    : false
  : Expression extends `${infer Only}()`
    ? Only extends CompactFastFunctionName
      ? true
      : false
    : false

type FastChainStep<
  Expression extends string,
  State extends InferenceState,
  Steps extends unknown[],
> = Expression extends `${infer Segment}.${infer Rest}`
  ? FastStep<Segment, State> extends infer Next
    ? Next extends InferenceState
      ? FastChain<Rest, Next, [...Steps, 0]>
      : FastMiss
    : FastMiss
  : FastStep<Expression, State>

type FastStep<Segment extends string, State extends InferenceState> = Segment extends `${infer Name}[${infer Index}]`
  ? Index extends Digit
    ? FastNavigate<State, Name>
    : FastMiss
  : Segment extends `${infer Name}()`
    ? Name extends CompactFastFunctionName
      ? FastCallResult<ApplyCall<State, Name, []>>
      : FastMiss
    : Segment extends `${infer Name}(${infer Argument})`
      ? Name extends 'ofType' | 'as'
        ? Argument extends keyof R4TypeOf & string
          ? ShortText<Argument, 32> extends true
            ? FastCallResult<Narrow<State, Argument>>
            : FastMiss
          : FastMiss
        : Name extends 'select'
          ? IdentifierText<Argument> extends true
            ? FastNavigate<State, Argument> extends infer Projection
              ? Projection extends InferenceState
                ? FastCallResult<ApplyCall<State, Name, [Projection]>>
                : FastMiss
              : FastMiss
            : FastMiss
          : Name extends CompactFastFunctionName
            ? FastArgumentShape<Argument> extends true
              ? ShortSafeArgument<Argument> extends true
                ? FastCallResult<ApplyCall<State, Name, [UnknownState]>>
                : FastMiss
              : FastMiss
            : FastMiss
      : FastNavigate<State, Segment>

type FastNavigate<State extends InferenceState, Name extends string> =
  Navigate<State, Name> extends infer Result
    ? Result extends InferenceState
      ? Result[0] extends 'unknown' | 'opaque'
        ? FastMiss
        : Result
      : FastMiss
    : FastMiss

type FastCallResult<State extends InferenceState> = State[0] extends 'unknown' | 'opaque' ? FastMiss : State

type FastArgumentShape<Argument extends string> = Argument extends `'${infer Left}', '${infer Right}'`
  ? PlainStringContent<Left> extends true
    ? PlainStringContent<Right>
    : false
  : Argument extends `'${infer Content}'`
    ? PlainStringContent<Content>
    : Argument extends Digit | `${Digit}, ${Digit}`
      ? true
      : Argument extends `${infer Field} = '${infer Value}'`
        ? IdentifierText<Field> extends true
          ? PlainStringContent<Value>
          : false
        : false

type PlainStringContent<Content extends string> = Content extends `${string}'${string}` ? false : true

type IdentifierText<Text extends string> =
  ShortText<Text, InferenceTokenLimit> extends true
    ? Text extends `${infer Character}${infer Rest}`
      ? Character extends Letter
        ? IdentifierTail<Rest>
        : false
      : false
    : false

type IdentifierTail<Text extends string> = Text extends ''
  ? true
  : Text extends `${infer Character}${infer Rest}`
    ? Character extends IdentifierPart
      ? IdentifierTail<Rest>
      : false
    : false

type ShortSafeArgument<
  Argument extends string,
  Seen extends unknown[] = [],
  Quoted extends boolean = false,
> = Argument extends ''
  ? Quoted extends false
    ? true
    : false
  : Seen['length'] extends 24
    ? false
    : Argument extends `${infer Character}${infer Rest}`
      ? Character extends "'"
        ? ShortSafeArgument<Rest, [...Seen, 0], Quoted extends true ? false : true>
        : Character extends '\\' | '`' | '(' | ')' | '[' | ']' | '{' | '}'
          ? false
          : ShortSafeArgument<Rest, [...Seen, 0], Quoted>
      : false

type ShortText<Text extends string, Limit extends number, Seen extends unknown[] = []> = Text extends ''
  ? true
  : Seen['length'] extends Limit
    ? false
    : Text extends `${infer _Character}${infer Rest}`
      ? ShortText<Rest, Limit, [...Seen, 0]>
      : false

/** Exposed only for compile-time tokenizer boundary and parity tests. */
export type TokenizationStatus<Expression extends string> =
  Tokenize<Expression> extends TypeTokens ? Tokenize<Expression>['length'] : 'opaque'

/** Exposed only for generated compile-time parity checks. */
export type FastSlowInferenceParity<Expression extends string, Input extends string> =
  FastExpression<Expression, Input> extends infer Fast
    ? Fast extends InferenceState
      ? EqualTypes<PublicResult<Fast>, InferSlowExpression<Expression, Input, EmptyContextMap>>
      : true
    : true

type EqualTypes<Left, Right> =
  (<Type>() => Type extends Left ? 1 : 2) extends <Type>() => Type extends Right ? 1 : 2
    ? (<Type>() => Type extends Right ? 1 : 2) extends <Type>() => Type extends Left ? 1 : 2
      ? true
      : false
    : false

type ParseLoop<
  Tokens extends TypeTokens,
  Stack extends Values,
  Ops extends Operators,
  Delimiters extends Frames,
  Context extends InferenceState,
  Mode extends ParseMode,
> = Mode extends 'operand'
  ? ParseOperand<Tokens, Stack, Ops, Delimiters, Context>
  : Mode extends 'member'
    ? ParseMember<Tokens, Stack, Ops, Delimiters, Context>
    : ParseOperator<Tokens, Stack, Ops, Delimiters, Context>

type ParseOperand<
  Tokens extends TypeTokens,
  Stack extends Values,
  Ops extends Operators,
  Delimiters extends Frames,
  Context extends InferenceState,
> = Tokens extends []
  ? OpaqueState
  : Tokens extends [infer Token extends TypeToken, ...infer Rest extends TypeTokens]
    ? Token extends ['name', infer Name extends string]
      ? Rest extends [['symbol', '('], ...infer AfterOpen extends TypeTokens]
        ? StartCall<AfterOpen, Stack, Ops, Delimiters, Context, Context, Name>
        : ParseLoop<Rest, [...Stack, NameState<Name, Context>], Ops, Delimiters, Context, 'operator'>
      : Token extends ['keyword', infer Word extends string]
        ? Word extends 'true' | 'false'
          ? ParseLoop<
              Rest,
              [...Stack, CopyEnvironment<['System.Boolean', never], Context>],
              Ops,
              Delimiters,
              Context,
              'operator'
            >
          : Word extends 'as' | 'contains' | 'in' | 'is'
            ? Rest extends [['symbol', '('], ...infer AfterOpen extends TypeTokens]
              ? StartCall<AfterOpen, Stack, Ops, Delimiters, Context, Context, Word>
              : ParseLoop<Rest, [...Stack, NameState<Word, Context>], Ops, Delimiters, Context, 'operator'>
            : OpaqueState
        : Token extends ['number', infer Number extends string]
          ? ParseNumberOperand<Number, Rest, Stack, Ops, Delimiters, Context>
          : Token extends LiteralToken
            ? ParseLoop<
                Rest,
                [...Stack, CopyEnvironment<LiteralState<Token>, Context>],
                Ops,
                Delimiters,
                Context,
                'operator'
              >
            : Token extends ['special', infer Special extends 'this' | 'index' | 'total']
              ? ParseLoop<Rest, [...Stack, SpecialState<Special, Context>], Ops, Delimiters, Context, 'operator'>
              : Token extends ['symbol', '%']
                ? ParseExternal<Rest, Stack, Ops, Delimiters, Context>
                : Token extends ['symbol', '(']
                  ? ParseLoop<Rest, [], [], [['group', Stack, Ops, Context], ...Delimiters], Context, 'operand'>
                  : Token extends ['symbol', '{']
                    ? Rest extends [['symbol', '}'], ...infer AfterEmpty extends TypeTokens]
                      ? ParseLoop<
                          AfterEmpty,
                          [...Stack, CopyEnvironment<EmptyState, Context>],
                          Ops,
                          Delimiters,
                          Context,
                          'operator'
                        >
                      : OpaqueState
                    : Token extends ['symbol', infer Unary extends '+' | '-']
                      ? ParseLoop<
                          Rest,
                          Stack,
                          [...Ops, ['unary', PrefixBindingPower<Unary>]],
                          Delimiters,
                          Context,
                          'operand'
                        >
                      : Token extends ['symbol', ')']
                        ? CloseEmptyCall<Rest, Stack, Ops, Delimiters>
                        : OpaqueState
    : OpaqueState

type ParseNumberOperand<
  NumberText extends string,
  Tokens extends TypeTokens,
  Stack extends Values,
  Ops extends Operators,
  Delimiters extends Frames,
  Context extends InferenceState,
> = NumberText extends `${string}L`
  ? ContinueOperand<Tokens, [...Stack, CopyEnvironment<['System.Long', never], Context>], Ops, Delimiters, Context>
  : Tokens extends [['string', string], ...infer Rest extends TypeTokens]
    ? ContinueOperand<Rest, [...Stack, CopyEnvironment<['System.Quantity', never], Context>], Ops, Delimiters, Context>
    : Tokens extends [['name', infer Unit extends string], ...infer Rest extends TypeTokens]
      ? Unit extends CompactCalendarUnit
        ? ContinueOperand<
            Rest,
            [...Stack, CopyEnvironment<['System.Quantity', never], Context>],
            Ops,
            Delimiters,
            Context
          >
        : ContinueNumber<NumberText, Tokens, Stack, Ops, Delimiters, Context>
      : ContinueNumber<NumberText, Tokens, Stack, Ops, Delimiters, Context>

type ContinueNumber<
  NumberText extends string,
  Tokens extends TypeTokens,
  Stack extends Values,
  Ops extends Operators,
  Delimiters extends Frames,
  Context extends InferenceState,
> = ContinueOperand<
  Tokens,
  [
    ...Stack,
    CopyEnvironment<
      NumberText extends `${string}.${string}`
        ? ['System.Decimal', never]
        : // Ten or more digits may leave the 32-bit Integer range, where the
          // runtime reads a Long or a Decimal: unknown rather than number.
          NumberText extends `${infer _0}${infer _1}${infer _2}${infer _3}${infer _4}${infer _5}${infer _6}${infer _7}${infer _8}${infer _9}${string}`
          ? UnknownState
          : ['System.Integer', never],
      Context
    >,
  ],
  Ops,
  Delimiters,
  Context
>

type ContinueOperand<
  Tokens extends TypeTokens,
  Stack extends Values,
  Ops extends Operators,
  Delimiters extends Frames,
  Context extends InferenceState,
> = ParseLoop<Tokens, Stack, Ops, Delimiters, Context, 'operator'>

type ParseExternal<
  Tokens extends TypeTokens,
  Stack extends Values,
  Ops extends Operators,
  Delimiters extends Frames,
  Context extends InferenceState,
> = Tokens extends [infer Token extends TypeToken, ...infer Rest extends TypeTokens]
  ? Token extends ['name' | 'string', infer Name extends string]
    ? ParseLoop<Rest, [...Stack, ExternalState<Name, Context>], Ops, Delimiters, Context, 'operator'>
    : OpaqueState
  : OpaqueState

type ParseMember<
  Tokens extends TypeTokens,
  Stack extends Values,
  Ops extends Operators,
  Delimiters extends Frames,
  Context extends InferenceState,
> = Stack extends [...infer Before extends Values, infer Focus extends InferenceState]
  ? Tokens extends [infer Token extends TypeToken, ...infer Rest extends TypeTokens]
    ? Token extends ['name' | 'keyword', infer Name extends string]
      ? Name extends 'true' | 'false'
        ? OpaqueState
        : Rest extends [['symbol', '('], ...infer AfterOpen extends TypeTokens]
          ? StartCall<AfterOpen, Before, Ops, Delimiters, Context, Focus, Name>
          : ParseLoop<Rest, [...Before, MemberState<Focus, Name>], Ops, Delimiters, Context, 'operator'>
      : Token extends ['special', infer Special extends 'this' | 'index' | 'total']
        ? ParseLoop<Rest, [...Before, SpecialState<Special, Focus>], Ops, Delimiters, Context, 'operator'>
        : OpaqueState
    : OpaqueState
  : OpaqueState

type ParseOperator<
  Tokens extends TypeTokens,
  Stack extends Values,
  Ops extends Operators,
  Delimiters extends Frames,
  Context extends InferenceState,
> = Tokens extends []
  ? Delimiters extends []
    ? FinishRoot<Stack, Ops>
    : OpaqueState
  : Tokens extends [infer Token extends TypeToken, ...infer Rest extends TypeTokens]
    ? Token extends ['symbol', '.']
      ? ParseLoop<Rest, Stack, Ops, Delimiters, Context, 'member'>
      : Token extends ['symbol', '[']
        ? Stack extends [...Values, InferenceState]
          ? ParseLoop<Rest, [], [], [['index', Stack, Ops, Context], ...Delimiters], Context, 'operand'>
          : OpaqueState
        : Token extends ['symbol', ']' | ')'] | ['symbol', ',']
          ? CloseDelimited<Token[1], Rest, Stack, Ops, Delimiters, Context>
          : Token extends ['symbol' | 'keyword', infer Operator extends string]
            ? Operator extends 'is' | 'as'
              ? ParseTypeOperator<Operator, Rest, Stack, Ops, Delimiters, Context>
              : Operator extends keyof CompactInfixParselets
                ? PushBinary<Operator, ParseletBindingPower<Operator>, Rest, Stack, Ops, Delimiters, Context>
                : OpaqueState
            : Token extends ['name', 'asc' | 'desc']
              ? // `asc` or `desc` ends a `sort()` key; the key's type does not reach the result.
                Delimiters[0] extends { 0: 'call'; 5: 'sort' }
                ? Rest extends [['symbol', ',' | ')'], ...TypeTokens]
                  ? ParseOperator<Rest, Stack, Ops, Delimiters, Context>
                  : OpaqueState
                : OpaqueState
              : OpaqueState
    : OpaqueState

type StartCall<
  Tokens extends TypeTokens,
  OuterStack extends Values,
  OuterOps extends Operators,
  Delimiters extends Frames,
  OuterContext extends InferenceState,
  Focus extends InferenceState,
  Name extends string,
> = Name extends 'ofType' | 'as'
  ? StartTypeFunctionCall<Tokens, OuterStack, OuterOps, Delimiters, OuterContext, Focus>
  : Name extends 'defineVariable'
    ? StartDefineVariableCall<Tokens, OuterStack, OuterOps, Delimiters, OuterContext, Focus>
    : ParseLoop<
        Tokens,
        [],
        [],
        [['call', OuterStack, OuterOps, OuterContext, Focus, Name, []], ...Delimiters],
        ArgumentContext<Name, 0, Focus, OuterContext>,
        'operand'
      >

type StartTypeFunctionCall<
  Tokens extends TypeTokens,
  OuterStack extends Values,
  OuterOps extends Operators,
  Delimiters extends Frames,
  OuterContext extends InferenceState,
  Focus extends InferenceState,
> =
  ConsumeTypeName<Tokens> extends [infer TypeName extends string, infer Rest extends TypeTokens]
    ? Rest extends [['symbol', ')'], ...infer AfterClose extends TypeTokens]
      ? NormalizeTarget<TypeName> extends infer Target
        ? [Target] extends [never]
          ? OpaqueState
          : Target extends keyof R4TypeOf & string
            ? ParseLoop<
                AfterClose,
                [...OuterStack, Narrow<Focus, Target>],
                OuterOps,
                Delimiters,
                OuterContext,
                'operator'
              >
            : OpaqueState
        : OpaqueState
      : OpaqueState
    : OpaqueState

type StartDefineVariableCall<
  Tokens extends TypeTokens,
  OuterStack extends Values,
  OuterOps extends Operators,
  Delimiters extends Frames,
  OuterContext extends InferenceState,
  Focus extends InferenceState,
> = Tokens extends [['string', infer Name extends string], ...infer Rest extends TypeTokens]
  ? Rest extends [['symbol', ')'], ...infer AfterClose extends TypeTokens]
    ? ParseLoop<
        AfterClose,
        [...OuterStack, ApplyDefineVariable<Focus, Name, Focus>],
        OuterOps,
        Delimiters,
        OuterContext,
        'operator'
      >
    : Rest extends [['symbol', ','], ...infer AfterComma extends TypeTokens]
      ? ParseLoop<
          AfterComma,
          [],
          [],
          [['define-variable', OuterStack, OuterOps, OuterContext, Focus, Name], ...Delimiters],
          ArgumentContext<'defineVariable', 1, Focus, OuterContext>,
          'operand'
        >
      : OpaqueState
  : OpaqueState

type CloseEmptyCall<
  Tokens extends TypeTokens,
  Stack extends Values,
  Ops extends Operators,
  Delimiters extends Frames,
> = Stack extends []
  ? Ops extends []
    ? Delimiters extends [
        [
          'call',
          infer OuterStack extends Values,
          infer OuterOps extends Operators,
          infer OuterContext extends InferenceState,
          infer Focus extends InferenceState,
          infer Name extends string,
          infer Args extends InferenceState[],
        ],
        ...infer OuterFrames extends Frames,
      ]
      ? Args extends []
        ? ParseLoop<
            Tokens,
            [...OuterStack, ApplyCall<Focus, Name, []>],
            OuterOps,
            OuterFrames,
            OuterContext,
            'operator'
          >
        : OpaqueState
      : OpaqueState
    : OpaqueState
  : OpaqueState

type CloseDelimited<
  Delimiter extends string,
  Tokens extends TypeTokens,
  Stack extends Values,
  Ops extends Operators,
  Delimiters extends Frames,
  Context extends InferenceState,
> = Ops extends [...infer Remaining extends Operators, infer Top extends OperatorFrame]
  ? ReduceOne<Stack, Top> extends infer Reduced
    ? Reduced extends Values
      ? CloseDelimited<Delimiter, Tokens, Reduced, Remaining, Delimiters, Context>
      : OpaqueState
    : OpaqueState
  : Stack extends [infer Result extends InferenceState]
    ? ResumeDelimiter<Delimiter, Tokens, Result, Delimiters>
    : OpaqueState

type ResumeDelimiter<
  Delimiter extends string,
  Tokens extends TypeTokens,
  Result extends InferenceState,
  Delimiters extends Frames,
> = Delimiters extends [infer Frame extends DelimiterFrame, ...infer OuterFrames extends Frames]
  ? Frame extends [
      'group',
      infer OuterStack extends Values,
      infer OuterOps extends Operators,
      infer OuterContext extends InferenceState,
    ]
    ? Delimiter extends ')'
      ? ParseLoop<Tokens, [...OuterStack, Result], OuterOps, OuterFrames, OuterContext, 'operator'>
      : OpaqueState
    : Frame extends [
          'index',
          infer OuterStack extends Values,
          infer OuterOps extends Operators,
          infer OuterContext extends InferenceState,
        ]
      ? Delimiter extends ']'
        ? ParseLoop<Tokens, IndexResult<OuterStack, Result>, OuterOps, OuterFrames, OuterContext, 'operator'>
        : OpaqueState
      : Frame extends [
            'call',
            infer OuterStack extends Values,
            infer OuterOps extends Operators,
            infer OuterContext extends InferenceState,
            infer Focus extends InferenceState,
            infer Name extends string,
            infer Args extends InferenceState[],
          ]
        ? Delimiter extends ','
          ? ParseLoop<
              Tokens,
              [],
              [],
              [['call', OuterStack, OuterOps, OuterContext, Focus, Name, [...Args, Result]], ...OuterFrames],
              ArgumentContext<Name, [...Args, Result]['length'], Focus, OuterContext>,
              'operand'
            >
          : Delimiter extends ')'
            ? ParseLoop<
                Tokens,
                [...OuterStack, ApplyCall<Focus, Name, [...Args, Result]>],
                OuterOps,
                OuterFrames,
                OuterContext,
                'operator'
              >
            : OpaqueState
        : Frame extends [
              'define-variable',
              infer OuterStack extends Values,
              infer OuterOps extends Operators,
              infer OuterContext extends InferenceState,
              infer Focus extends InferenceState,
              infer Name extends string,
            ]
          ? Delimiter extends ')'
            ? ParseLoop<
                Tokens,
                [...OuterStack, ApplyDefineVariable<Focus, Name, Result>],
                OuterOps,
                OuterFrames,
                OuterContext,
                'operator'
              >
            : OpaqueState
          : OpaqueState
  : OpaqueState

type PushBinary<
  Operator extends string,
  BindingPower extends number,
  Tokens extends TypeTokens,
  Stack extends Values,
  Ops extends Operators,
  Delimiters extends Frames,
  Context extends InferenceState,
> = Ops extends [...infer Remaining extends Operators, infer Top extends OperatorFrame]
  ? GreaterThanOrEqual<OperatorBindingPower<Top>, BindingPower> extends true
    ? ReduceOne<Stack, Top> extends infer Reduced
      ? Reduced extends Values
        ? PushBinary<Operator, BindingPower, Tokens, Reduced, Remaining, Delimiters, Context>
        : OpaqueState
      : OpaqueState
    : ParseLoop<Tokens, Stack, [...Ops, ['binary', Operator, BindingPower, Context]], Delimiters, Context, 'operand'>
  : ParseLoop<Tokens, Stack, [['binary', Operator, BindingPower, Context]], Delimiters, Context, 'operand'>

type FinishRoot<Stack extends Values, Ops extends Operators> = Ops extends [
  ...infer Remaining extends Operators,
  infer Top extends OperatorFrame,
]
  ? ReduceOne<Stack, Top> extends infer Reduced
    ? Reduced extends Values
      ? FinishRoot<Reduced, Remaining>
      : OpaqueState
    : OpaqueState
  : Stack extends [infer Result extends InferenceState]
    ? Result
    : OpaqueState

type ReduceOne<Stack extends Values, Operator extends OperatorFrame> = Operator extends UnaryOperatorFrame
  ? Stack extends [...infer Before extends Values, infer Operand extends InferenceState]
    ? [...Before, ApplyUnary<Operand>]
    : OpaqueState
  : Operator extends ['binary', infer Name extends string, number, infer Environment extends InferenceState]
    ? Stack extends [
        ...infer Before extends Values,
        infer Left extends InferenceState,
        infer Right extends InferenceState,
      ]
      ? [...Before, ApplyBinary<Name, Left, Right, Environment>]
      : OpaqueState
    : OpaqueState

/** A sign gives the types that `*` by an Integer gives: a Quantity or the number's own kind. */
type ApplyUnary<Operand extends InferenceState> = CopyEnvironment<
  IsOpaqueState<Operand> extends true ? OpaqueState : ArithmeticState<'*', Operand, ['System.Integer', never]>,
  Operand
>

type ApplyBinary<
  Name extends string,
  Left extends InferenceState,
  Right extends InferenceState,
  Environment extends InferenceState,
> = Name extends keyof CompactOperatorRules
  ? CopyEnvironment<ApplyOperatorRule<CompactOperatorRules[Name], Name, Left, Right>, Environment>
  : CopyEnvironment<OpaqueState, Environment>

type ApplyOperatorRule<Rule, Name extends string, Left extends InferenceState, Right extends InferenceState> =
  IsOpaqueState<Left> extends true
    ? OpaqueState
    : IsOpaqueState<Right> extends true
      ? OpaqueState
      : Rule extends readonly ['fixed', infer Type extends string]
        ? [LocalTypeName<Type>, never]
        : Rule extends readonly ['arithmetic']
          ? ArithmeticState<Name, Left, Right>
          : Rule extends readonly ['union']
            ? UnionState<Left, Right>
            : OpaqueState

/**
 * The type of an arithmetic result, as `arithmeticTypes` in the analyzer gives
 * it. The evaluator reads each pair of items on its own and builds a new System
 * value, so the state is rebuilt with no literal carrier and no operand FHIR
 * type: `'a' + 'b'` is a `System.String`, `birthDate + 1 day` a `System.Date`.
 * `ApplyBinary` puts the environment back.
 */
type ArithmeticState<Operator extends string, Left extends InferenceState, Right extends InferenceState> =
  StateKind<Left> extends 'empty'
    ? EmptyState
    : StateKind<Right> extends 'empty'
      ? EmptyState
      : StateKind<Left> extends 'known'
        ? StateKind<Right> extends 'known'
          ? ArithmeticPairs<ArithmeticPairType<Operator, Left[0], Right[0]>>
          : UnknownState
        : UnknownState

/** The union of every pair's type; one pair without a type makes the result unknown. */
type ArithmeticPairs<Types extends string> = 'unproven' extends Types ? UnknownState : [Types, never]

/** The type of each pair of candidate types, or `unproven` where the evaluator throws or the checker cannot name it. */
type ArithmeticPairType<Operator extends string, Left extends string, Right extends string> = Left extends Left
  ? Right extends Right
    ? ArithmeticKindPair<Operator, Left, Right, KindOfType<Left>, KindOfType<Right>>
    : never
  : never

/**
 * The type of one pair, from the rule `ARITHMETIC_PAIR_RULES` gives its kinds
 * and operator (`CompactArithmeticRules`), or `unproven` where it gives none.
 */
type ArithmeticKindPair<
  Operator extends string,
  Left extends string,
  Right extends string,
  LeftKind extends string,
  RightKind extends string,
> = `${LeftKind},${RightKind}` extends infer Pair extends keyof CompactArithmeticRules
  ? Operator extends keyof CompactArithmeticRules[Pair]
    ? ArithmeticRuleResult<CompactArithmeticRules[Pair][Operator], Left, Right>
    : 'unproven'
  : 'unproven'

/** A rule result: a System type, the System type of an operand, or the wider numeric kind of both. */
type ArithmeticRuleResult<Rule, Left extends string, Right extends string> = Rule extends 'left'
  ? SystemOf<Left>
  : Rule extends 'right'
    ? SystemOf<Right>
    : Rule extends 'wider' | 'wider-whole'
      ? WiderNumericResult<Rule, WiderNumericKind<NumericKindOf<Left>, NumericKindOf<Right>>>
      : Rule extends string
        ? Rule
        : 'unproven'

/** `wider-whole` is `div`: a Decimal gives an Integer. */
type WiderNumericResult<Rule, Kind extends string> = Rule extends 'wider-whole'
  ? Kind extends 'Decimal'
    ? 'System.Integer'
    : `System.${Kind}`
  : `System.${Kind}`

/**
 * The behavior kind of one value of a type, as `itemKindOfTypeName` reads it:
 * a Quantity specialization is a Quantity, and any other type has the kind of
 * its System twin (`CompactValueKinds`); else `Other`.
 */
type KindOfType<Type extends string> = Type extends CompactQuantityTypeName
  ? 'Quantity'
  : [SystemOf<Type>] extends [never]
    ? 'Other'
    : SystemOf<Type> extends keyof CompactValueKinds
      ? CompactValueKinds[SystemOf<Type>]
      : 'Other'

/** The System type a type name behaves as, as `systemTypeOfName` finds it. */
type SystemOf<Type extends string> = Type extends `System.${string}` ? Type : PrimitiveSystem<Type>

/*
 * The numeric kinds are the one rule this mirror writes itself: the runtime
 * computes `widerKind` and `numericKindOf` as values, and a type cannot call them.
 */
type NumericKindOf<Type extends string> =
  SystemOf<Type> extends 'System.Long' ? 'Long' : SystemOf<Type> extends 'System.Decimal' ? 'Decimal' : 'Integer'

type WiderNumericKind<Left extends string, Right extends string> = 'Decimal' extends Left | Right
  ? 'Decimal'
  : 'Long' extends Left | Right
    ? 'Long'
    : 'Integer'

type ParseTypeOperator<
  Operator extends 'is' | 'as',
  Tokens extends TypeTokens,
  Stack extends Values,
  Ops extends Operators,
  Delimiters extends Frames,
  Context extends InferenceState,
> =
  ConsumeTypeName<Tokens> extends [infer TypeName extends string, infer Rest extends TypeTokens]
    ? NormalizeTarget<TypeName> extends infer Target
      ? [Target] extends [never]
        ? OpaqueState
        : Target extends keyof R4TypeOf & string
          ? ApplyTypeWithPrecedence<Operator, Target, Rest, Stack, Ops, Delimiters, Context>
          : OpaqueState
      : OpaqueState
    : OpaqueState

type ApplyTypeWithPrecedence<
  Operator extends 'is' | 'as',
  Target extends keyof R4TypeOf & string,
  Tokens extends TypeTokens,
  Stack extends Values,
  Ops extends Operators,
  Delimiters extends Frames,
  Context extends InferenceState,
> = Ops extends [...infer Remaining extends Operators, infer Top extends OperatorFrame]
  ? GreaterThanOrEqual<OperatorBindingPower<Top>, ParseletBindingPower<Operator>> extends true
    ? ReduceOne<Stack, Top> extends infer Reduced
      ? Reduced extends Values
        ? ApplyTypeWithPrecedence<Operator, Target, Tokens, Reduced, Remaining, Delimiters, Context>
        : OpaqueState
      : OpaqueState
    : ApplyTypeResult<Operator, Target, Tokens, Stack, Ops, Delimiters, Context>
  : ApplyTypeResult<Operator, Target, Tokens, Stack, Ops, Delimiters, Context>

type ApplyTypeResult<
  Operator extends 'is' | 'as',
  Target extends keyof R4TypeOf & string,
  Tokens extends TypeTokens,
  Stack extends Values,
  Ops extends Operators,
  Delimiters extends Frames,
  Context extends InferenceState,
> = Stack extends [...infer Before extends Values, infer Operand extends InferenceState]
  ? ParseLoop<
      Tokens,
      [...Before, ApplyTypeOperator<CompactTypeOperatorRules[Operator], Operand, Target>],
      Ops,
      Delimiters,
      Context,
      'operator'
    >
  : OpaqueState

type ApplyTypeOperator<Rule, Operand extends InferenceState, Target extends string> =
  IsOpaqueState<Operand> extends true
    ? CopyEnvironment<OpaqueState, Operand>
    : Rule extends readonly ['fixed', infer Type extends string]
      ? CopyEnvironment<[LocalTypeName<Type>, never], Operand>
      : Rule extends readonly ['narrow']
        ? Narrow<Operand, Target>
        : CopyEnvironment<OpaqueState, Operand>

type ConsumeTypeName<Tokens extends TypeTokens> = Tokens extends [
  ['name', infer First extends string],
  ...infer Rest extends TypeTokens,
]
  ? ConsumeTypeNameTail<Rest, First>
  : never

type ConsumeTypeNameTail<Tokens extends TypeTokens, Acc extends string> = Tokens extends [
  ['symbol', '.'],
  ['name', infer Part extends string],
  ...infer Rest extends TypeTokens,
]
  ? ConsumeTypeNameTail<Rest, `${Acc}.${Part}`>
  : [Acc, Tokens]

type NormalizeTarget<Target extends string> = Target extends `FHIR.${infer Local}`
  ? Local extends keyof R4TypeOf
    ? Local
    : never
  : Target extends keyof R4TypeOf
    ? Target
    : `System.${Target}` extends keyof R4TypeOf
      ? `System.${Target}`
      : never

type ApplyCall<Input extends InferenceState, Name extends string, Args extends InferenceState[]> =
  IsOpaqueState<Input> extends true
    ? CopyEnvironment<OpaqueState, Input>
    : Name extends keyof CompactFunctionRules
      ? ApplyResultRule<CompactFunctionRules[Name], Input, Args>
      : HostFunctionState<Input, Name>

type HostFunctionState<Input extends InferenceState, Name extends string> =
  LookupContextMap<FunctionsOf<HostContextOf<Input>>, Name> extends infer Declaration
    ? [Declaration] extends [never]
      ? CopyEnvironment<OpaqueState, Input>
      : Name extends ActiveHostDeclarationsOf<Input>
        ? CopyEnvironment<UnknownState, Input>
        : Declaration extends { readonly overloads: infer Overloads extends readonly unknown[] }
          ? InferHostOverloads<Overloads, Input, Name>
          : InferHostDeclaration<Declaration, Input, Name>
    : CopyEnvironment<OpaqueState, Input>

type InferHostOverloads<Overloads extends readonly unknown[], Input extends InferenceState, Name extends string> =
  MatchingHostOverloads<Overloads, Input> extends infer Matching extends readonly unknown[]
    ? Matching extends readonly [infer Only]
      ? InferHostDeclaration<Only, Input, Name>
      : Matching extends readonly []
        ? CopyEnvironment<UnknownState, Input>
        : InferAmbiguousHostOverloads<Matching, Input>
    : CopyEnvironment<UnknownState, Input>

type MatchingHostOverloads<
  Overloads extends readonly unknown[],
  Input extends InferenceState,
  Matching extends readonly unknown[] = [],
> = Overloads extends readonly [infer Head, ...infer Tail]
  ? HostDeclarationAccepts<Head, Input> extends true
    ? MatchingHostOverloads<Tail, Input, [...Matching, Head]>
    : MatchingHostOverloads<Tail, Input, Matching>
  : Matching

type InferAmbiguousHostOverloads<
  Declarations extends readonly unknown[],
  Input extends InferenceState,
  Result extends InferenceState = EmptyState,
> = Declarations extends readonly [infer Head, ...infer Tail]
  ? InferAmbiguousHostOverloads<Tail, Input, MergeStates<Result, AmbiguousHostResult<Head, Input>>>
  : StateKind<Result> extends 'empty'
    ? CopyEnvironment<UnknownState, Input>
    : CopyEnvironment<Result, Input>

type AmbiguousHostResult<Declaration, Input extends InferenceState> = Declaration extends {
  readonly signature?: infer Signature
}
  ? Signature extends { readonly result?: infer Result }
    ? Result extends { readonly types?: infer Types }
      ? Types extends readonly string[]
        ? HostSignatureResult<Types[number], Input>
        : CopyEnvironment<UnknownState, Input>
      : CopyEnvironment<UnknownState, Input>
    : CopyEnvironment<UnknownState, Input>
  : CopyEnvironment<UnknownState, Input>

type HostDeclarationAccepts<Declaration, Input extends InferenceState> = Declaration extends {
  readonly signature?: infer Signature
}
  ? Signature extends { readonly input?: infer InputSpec }
    ? InputSpec extends { readonly types?: infer Declared }
      ? Declared extends readonly string[]
        ? IsUnknownState<Input> extends true
          ? true
          : TypesOverlap<Input[0], Declared[number]>
        : true
      : true
    : true
  : true

type TypesOverlap<Left extends string, Right extends string> = true extends (
  Left extends Left
    ? Right extends Right
      ? IsDeclaredSubtype<LocalTypeName<Left>, LocalTypeName<Right>> extends true
        ? true
        : IsDeclaredSubtype<LocalTypeName<Right>, LocalTypeName<Left>>
      : never
    : never
)
  ? true
  : false

type InferHostDeclaration<Declaration, Input extends InferenceState, Name extends string> = Declaration extends {
  readonly criteria?: true
}
  ? CopyEnvironment<['System.Boolean', never], Input>
  : Declaration extends { readonly signature?: infer Signature }
    ? Signature extends { readonly result?: infer Result }
      ? Result extends { readonly types?: infer Types }
        ? Types extends readonly string[]
          ? HostSignatureResult<Types[number], Input>
          : InferHostBody<Declaration, Input, Name>
        : InferHostBody<Declaration, Input, Name>
      : InferHostBody<Declaration, Input, Name>
    : InferHostBody<Declaration, Input, Name>

/**
 * The declared result alone, whatever the focus and the caller. So a call on a
 * focus of mixed types, or to a column that reads `%resource`, has the type it
 * has on the column's own class.
 */
type HostSignatureResult<Types extends string, Input extends InferenceState> = [Types] extends [never]
  ? CopyEnvironment<EmptyState, Input>
  : WideTypeName<Types> extends true
    ? CopyEnvironment<UnknownState, Input>
    : LocalTypeName<Types> extends keyof R4TypeOf
      ? CopyEnvironment<[LocalTypeName<Types>, never], Input>
      : CopyEnvironment<UnknownState, Input>

type InferHostBody<Declaration, Input extends InferenceState, Name extends string> =
  HostBodySource<Declaration> extends infer Body
    ? Body extends string
      ? string extends Body
        ? CopyEnvironment<UnknownState, Input>
        : InferEmbeddedState<
              Body,
              WithHostCallEnvironment<Input, Declaration, ActiveHostDeclarationsOf<Input> | Name>
            > extends infer Result
          ? Result extends InferenceState
            ? CopyEnvironment<Result, Input>
            : CopyEnvironment<UnknownState, Input>
          : CopyEnvironment<UnknownState, Input>
      : CopyEnvironment<UnknownState, Input>
    : CopyEnvironment<UnknownState, Input>

/** The body text of an expression-defined function; `undefined` when it has none to read, never `never`, which would erase the call's result. */
type HostBodySource<Declaration> = Declaration extends { readonly expression: infer Body }
  ? Body extends string
    ? Body
    : Body extends { readonly source: infer Source extends string }
      ? Source
      : undefined
  : undefined

type WithHostCallEnvironment<Input extends InferenceState, Declaration, Active extends string> = CoreOf<Input> &
  EnvironmentCarrier<
    [
      VisibleBindings<BindingsOf<Input>, OwnEnvNames<Declaration>>,
      RootTypesOf<Input>,
      RootTargetsOf<Input>,
      OverlayFunctionContext<HostContextOf<Input>, Declaration>,
      Active,
    ]
  >

/** The names a function's own `env` binds, which hide its caller's variables in the body. */
type OwnEnvNames<Declaration> = Declaration extends { readonly env?: infer Local }
  ? keyof NormalizeContextMap<Local>
  : never

/** The caller's bindings, with each hidden one under a name that no expression reads. */
type VisibleBindings<Bindings extends BindingState, Hidden> = {
  [Index in keyof Bindings]: Bindings[Index] extends [infer Name, infer Value]
    ? Name extends Hidden
      ? ['', Value]
      : Bindings[Index]
    : Bindings[Index]
}

type OverlayFunctionContext<Context extends object, Declaration> = {
  env: MergeContextMaps<
    EnvOf<Context>,
    InferredHostValueDeclarations<
      Declaration extends { readonly env?: infer Local } ? Local : EmptyContextMap,
      Declaration extends { readonly envTypes?: infer Local } ? Local : EmptyContextMap
    >
  >
  vars: [OwnEnvNames<Declaration>] extends [never]
    ? VarsOf<Context>
    : Omit<NormalizeContextMap<VarsOf<Context>>, OwnEnvNames<Declaration>>
  functions: FunctionsOf<Context>
}

type ApplyDefineVariable<
  Input extends InferenceState,
  Name extends string,
  Value extends InferenceState,
> = BindVariable<ApplyResultRule<CompactFunctionRules['defineVariable'], Input, []>, Name, Value>

type ApplyResultRule<Rule, Input extends InferenceState, Args extends InferenceState[]> = Rule extends readonly [
  'fixed',
  infer Type extends string,
]
  ? CopyEnvironment<[LocalTypeName<Type>, never], Input>
  : Rule extends readonly ['input']
    ? Input
    : Rule extends readonly ['argument', infer Index extends number]
      ? ArgumentState<Args, Index> extends infer Argument extends InferenceState
        ? CopyEnvironment<Argument, Input>
        : CopyEnvironment<UnknownState, Input>
      : Rule extends readonly ['union', infer Sources extends 'input' | number]
        ? CombineRuleSources<Sources, Input, Args> extends infer Combined extends InferenceState
          ? CopyEnvironment<Combined, Input>
          : CopyEnvironment<UnknownState, Input>
        : Rule extends readonly ['arguments-union']
          ? CopyEnvironment<UnionArguments<Args>, Input>
          : Rule extends readonly ['reference-targets']
            ? [Input[1]] extends [never]
              ? CopyEnvironment<UnknownState, Input>
              : CopyEnvironment<[Input[1], never], Input>
            : Rule extends readonly ['number-or-quantity', infer Type extends string]
              ? CopyEnvironment<NumberOrQuantityState<Input, Type>, Input>
              : Rule extends readonly ['unknown']
                ? CopyEnvironment<UnknownState, Input>
                : CopyEnvironment<OpaqueState, Input>

// The analyzer's `number-or-quantity` rule: a number gives Type, a Quantity
// (a profile such as Age included) a Quantity, and any other input, an empty
// one included, either one.
type NumberOrQuantityState<Input extends InferenceState, Type extends string> = [Input[0]] extends [never]
  ? [Type | 'System.Quantity', never]
  : [KindOfType<Input[0]>] extends ['Numeric']
    ? [Type, never]
    : [KindOfType<Input[0]>] extends ['Quantity']
      ? ['System.Quantity', never]
      : [Type | 'System.Quantity', never]

type ArgumentState<Args extends InferenceState[], Index extends number> = Args[Index] extends InferenceState
  ? Args[Index]
  : UnknownState

type CombineRuleSources<
  Sources extends 'input' | number,
  Input extends InferenceState,
  Args extends InferenceState[],
> = CollapseStateUnion<
  Sources extends Sources
    ? Sources extends 'input'
      ? Input
      : SourceArgumentState<Args, Extract<Sources, number>>
    : never
>

type SourceArgumentState<Args extends InferenceState[], Index extends number> = Args[Index] extends InferenceState
  ? Args[Index]
  : EmptyState

type CollapseStateUnion<States extends InferenceState> = 'opaque' extends States[0]
  ? OpaqueState
  : 'unknown' extends States[0]
    ? UnknownState
    : CopyEnvironment<[States[0], never], States> & CollapsedLiterals<States>

type UnionArguments<Args extends InferenceState[], Accumulator extends InferenceState = EmptyState> = Args extends [
  infer Head extends InferenceState,
  ...infer Tail extends InferenceState[],
]
  ? UnionArguments<Tail, MergeStates<Accumulator, Head>>
  : Accumulator

type MergeStates<Left extends InferenceState, Right extends InferenceState> =
  StateKind<Left> extends 'empty'
    ? Right
    : StateKind<Right> extends 'empty'
      ? Left
      : IsOpaqueState<Left> extends true
        ? OpaqueState
        : IsOpaqueState<Right> extends true
          ? OpaqueState
          : IsUnknownState<Left> extends true
            ? UnknownState
            : IsUnknownState<Right> extends true
              ? UnknownState
              : CopyEnvironment<[Left[0] | Right[0], CommonTargets<Left, Right>], Left> & UnionLiterals<Left, Right>

type CommonTargets<Left extends InferenceState, Right extends InferenceState> = [Left[1]] extends [never]
  ? never
  : [Right[1]] extends [never]
    ? never
    : Left[1] | Right[1]

type BindVariable<Result extends InferenceState, Name extends string, Value extends InferenceState> =
  BindingsOf<Result> extends 'opaque'
    ? Result
    : Name extends 'context' | 'resource' | 'rootResource' | 'ucum' | 'sct' | 'loinc' | 'terminologies'
      ? CopyEnvironment<OpaqueState, Result>
      : LookupBinding<BindingsOf<Result>, Name> extends never
        ? CoreOf<Result> &
            EnvironmentCarrier<
              [
                [...BindingsOf<Result>, [Name, CoreOf<Value>]],
                RootTypesOf<Result>,
                RootTargetsOf<Result>,
                HostContextOf<Result>,
                ActiveHostDeclarationsOf<Result>,
              ]
            >
        : CopyEnvironment<OpaqueState, Result>

type LookupBinding<Bindings extends BindingState, Name extends string> = Bindings extends VariableBindings
  ? Bindings extends [...infer Before extends VariableBindings, infer LastBinding extends VariableBinding]
    ? LastBinding[0] extends Name
      ? LastBinding[1]
      : LookupBinding<Before, Name>
    : never
  : never

type EnvOf<Context extends object> = Context extends { readonly env?: infer Env } ? Env : EmptyContextMap
type VarsOf<Context extends object> = Context extends { readonly vars?: infer Vars } ? Vars : EmptyContextMap
type FunctionsOf<Context extends object> = Context extends { readonly functions?: infer Functions }
  ? Functions
  : EmptyContextMap

type InferEmbeddedState<Expression extends string, Initial extends InferenceState> =
  Tokenize<Expression> extends infer Tokens
    ? Tokens extends TypeTokens
      ? TokenPolicy<Tokens> extends infer Policy
        ? Policy extends 'unsafe'
          ? CopyEnvironment<UnknownState, Initial>
          : ParseLoop<
                Tokens,
                [],
                [],
                [],
                Policy extends 'binding-fallback' ? WithOpaqueBindings<Initial> : Initial,
                'operand'
              > extends infer Result
            ? Result extends InferenceState
              ? Result
              : CopyEnvironment<UnknownState, Initial>
            : CopyEnvironment<UnknownState, Initial>
        : CopyEnvironment<UnknownState, Initial>
      : CopyEnvironment<UnknownState, Initial>
    : CopyEnvironment<UnknownState, Initial>

type WithOpaqueBindings<State extends InferenceState> = CoreOf<State> &
  EnvironmentCarrier<
    ['opaque', RootTypesOf<State>, RootTargetsOf<State>, HostContextOf<State>, ActiveHostDeclarationsOf<State>]
  >

type NameState<Name extends string, Context extends InferenceState> = Name extends keyof R4Resources & string
  ? CopyEnvironment<[Name, never], Context>
  : Navigate<Context, Name>

type SpecialState<Name extends 'this' | 'index' | 'total', Context extends InferenceState> = Name extends 'this'
  ? Context
  : Name extends 'index'
    ? CopyEnvironment<['System.Integer', never], Context>
    : CopyEnvironment<UnknownState, Context>

type ExternalState<Name extends string, Context extends InferenceState> =
  LookupBinding<BindingsOf<Context>, Name> extends infer Found
    ? [Found] extends [never]
      ? Name extends 'context' | 'resource' | 'rootResource'
        ? [LookupContextMap<EnvOf<HostContextOf<Context>>, Name>] extends [never]
          ? Name extends 'context'
            ? CopyEnvironment<[RootTypesOf<Context>, RootTargetsOf<Context>], Context>
            : ResourceVariableState<Name, Context>
          : HostVariableState<Name, Context>
        : Name extends 'ucum' | 'sct' | 'loinc' | `vs-${string}` | `ext-${string}`
          ? CopyEnvironment<['System.String', never], Context>
          : HostVariableState<Name, Context>
      : Found extends InferenceState
        ? CopyEnvironment<Found, Context>
        : CopyEnvironment<UnknownState, Context>
    : CopyEnvironment<UnknownState, Context>

/**
 * `%resource` / `%rootResource`: a resource root is its own resource. For a
 * backbone root the runtime reads them from the input's ancestry, so
 * `%resource` is the resource the root's path starts with, and the container
 * of a contained resource can be any resource, so `%rootResource` is unknown.
 * In a DTO on an element both names throw, which the checkers report and these
 * types do not.
 */
type ResourceVariableState<Name extends string, Context extends InferenceState> = [RootTypesOf<Context>] extends [
  keyof R4Resources | 'opaque' | 'unknown',
]
  ? CopyEnvironment<[RootTypesOf<Context>, RootTargetsOf<Context>], Context>
  : Name extends 'resource'
    ? RootTypesOf<Context> extends `${infer Owner extends keyof R4Resources & string}.${string}`
      ? CopyEnvironment<[Owner, never], Context>
      : CopyEnvironment<UnknownState, Context>
    : CopyEnvironment<UnknownState, Context>

type HostVariableState<Name extends string, Context extends InferenceState> =
  LookupContextMap<EnvOf<HostContextOf<Context>>, Name> extends infer EnvDeclaration
    ? LookupContextMap<VarsOf<HostContextOf<Context>>, Name> extends infer VarDeclaration
      ? [EnvDeclaration] extends [never]
        ? [VarDeclaration] extends [never]
          ? CopyEnvironment<UnknownState, Context>
          : DeclaredVariableState<VarDeclaration, Name, Context>
        : [VarDeclaration] extends [never]
          ? DeclaredTypeState<EnvDeclaration, Context>
          : CopyEnvironment<OpaqueState, Context>
      : CopyEnvironment<UnknownState, Context>
    : CopyEnvironment<UnknownState, Context>

type DeclaredVariableState<Declaration, Name extends string, Context extends InferenceState> = Declaration extends {
  readonly __expression: infer Expression extends string
}
  ? `var:${Name}` extends ActiveHostDeclarationsOf<Context>
    ? CopyEnvironment<UnknownState, Context>
    : string extends Expression
      ? CopyEnvironment<UnknownState, Context>
      : InferEmbeddedState<Expression, VariableRootState<Context, ActiveHostDeclarationsOf<Context> | `var:${Name}`>>
  : DeclaredTypeState<Declaration, Context>

type DeclaredOnlyVars<Map> =
  Map extends Readonly<Record<PropertyKey, unknown>>
    ? {
        readonly [Name in keyof Map as Map[Name] extends { readonly __expression: string } ? never : Name]: Map[Name]
      }
    : EmptyContextMap

type VariableBodyHostContext<Context extends InferenceState> = {
  env: EnvOf<HostContextOf<Context>>
  vars: DeclaredOnlyVars<VarsOf<HostContextOf<Context>>>
  functions: FunctionsOf<HostContextOf<Context>>
}

type VariableRootState<Context extends InferenceState, Active extends string> = [RootTypesOf<Context>] extends [never]
  ? EmptyState &
      EnvironmentCarrier<
        [BindingsOf<Context>, RootTypesOf<Context>, RootTargetsOf<Context>, VariableBodyHostContext<Context>, Active]
      >
  : [RootTypesOf<Context>] extends ['unknown']
    ? UnknownState &
        EnvironmentCarrier<
          [BindingsOf<Context>, RootTypesOf<Context>, RootTargetsOf<Context>, VariableBodyHostContext<Context>, Active]
        >
    : [RootTypesOf<Context>, RootTargetsOf<Context>] &
        EnvironmentCarrier<
          [BindingsOf<Context>, RootTypesOf<Context>, RootTargetsOf<Context>, VariableBodyHostContext<Context>, Active]
        >

type DeclaredTypeState<Declaration, Context extends InferenceState> = Declaration extends {
  readonly type: infer Declared
}
  ? DeclarationTypeNames<Declared> extends infer Types extends string
    ? [Types] extends [never]
      ? CopyEnvironment<UnknownState, Context>
      : WideTypeName<Types> extends true
        ? CopyEnvironment<UnknownState, Context>
        : CopyEnvironment<[LocalTypeName<Types>, DeclarationTargets<Declaration>], Context>
    : CopyEnvironment<UnknownState, Context>
  : Declaration extends { readonly __value: infer Value }
    ? CopyEnvironment<HostValueState<Value>, Context>
    : CopyEnvironment<UnknownState, Context>

type HostValueState<Value> = [Value] extends [null | undefined]
  ? EmptyState
  : HostPresentValueState<Exclude<Value, null | undefined>>

type HostPresentValueState<Value> = 0 extends 1 & Value
  ? UnknownState
  : unknown extends Value
    ? UnknownState
    : [Value] extends [readonly (infer Item)[]]
      ? HostValueState<Item>
      : [Value] extends [boolean]
        ? ['System.Boolean', never]
        : [Value] extends [string]
          ? ['System.String', never]
          : [Value] extends [bigint]
            ? ['System.Long', never]
            : [Value] extends [number]
              ? [HostNumberType<Extract<Value, number>>, never]
              : [Value] extends [{ readonly resourceType: infer Root }]
                ? Root extends keyof R4TypeOf & string
                  ? [Root, never]
                  : UnknownState
                : // A typed value binds as the FHIR value it holds, whose type is not static.
                  [Value] extends [TypedValueLike]
                  ? UnknownState
                  : [Value] extends [object]
                    ? ['host', never] & HostValueCarrier<Value>
                    : UnknownState

type HostNumberType<Value extends number> = number extends Value
  ? 'System.Integer' | 'System.Decimal'
  : Value extends Value
    ? `${Value}` extends `${bigint}`
      ? 'System.Integer'
      : 'System.Decimal'
    : never

type DeclarationTypeNames<Declared> = Declared extends readonly string[]
  ? Declared[number]
  : Declared extends string
    ? Declared
    : never
type DeclarationTargets<Declaration> = Declaration extends { readonly targets: infer Targets }
  ? Targets extends readonly string[]
    ? LocalTypeName<Targets[number]>
    : Targets extends string
      ? LocalTypeName<Targets>
      : never
  : never
type WideTypeName<Types extends string> = keyof R4TypeOf extends Types ? true : false

type MemberState<Focus extends InferenceState, Name extends string> = Navigate<Focus, Name>

type ArgumentContext<
  Name extends string,
  Index extends number,
  Focus extends InferenceState,
  OuterContext extends InferenceState,
> =
  ArgumentSpecAt<Name, Index> extends 'expression' | 'condition' | 'sort-key'
    ? Focus
    : CopyEnvironment<OuterContext, Focus>

type ArgumentSpecAt<Name extends string, Index extends number> = Index extends 0
  ? Name extends CompactLambdaArgument0Name
    ? 'expression'
    : 'eager'
  : Index extends 1
    ? Name extends CompactLambdaArgument1Name
      ? 'expression'
      : 'eager'
    : Name extends CompactLambdaArgument2Name
      ? 'expression'
      : 'eager'

type InputState<
  Input extends string,
  HostContext extends object,
  TrackEnvironment extends boolean,
  BindingFallback extends boolean,
> =
  LocalTypeName<Input> extends infer Name extends string
    ? Name extends keyof R4TypeOf
      ? BindingFallback extends true
        ? [Name, never] & EnvironmentCarrier<['opaque', Name, never, HostContext, never]>
        : TrackEnvironment extends true
          ? [Name, never] & EnvironmentCarrier<[[], Name, never, HostContext, never]>
          : HasHostContext<HostContext> extends true
            ? [Name, never] & EnvironmentCarrier<[[], Name, never, HostContext, never]>
            : [Name, never]
      : BindingFallback extends true
        ? UnknownState & EnvironmentCarrier<['opaque', 'unknown', never, HostContext, never]>
        : TrackEnvironment extends true
          ? UnknownState & EnvironmentCarrier<[[], 'unknown', never, HostContext, never]>
          : HasHostContext<HostContext> extends true
            ? UnknownState & EnvironmentCarrier<[[], 'unknown', never, HostContext, never]>
            : UnknownState
    : never

type FastInputState<Input extends string> =
  LocalTypeName<Input> extends infer Name extends string
    ? Name extends keyof R4TypeOf
      ? [Name, never]
      : UnknownState
    : UnknownState

/**
 * Keep environment-free navigation on one reusable instantiation before
 * attaching host context. The API performance fixture guards this split
 * because carrying the environment through the core raises project-wide type
 * cost at every call site.
 */
type Navigate<Input extends InferenceState, Element extends string> =
  Input extends EnvironmentCarrier<infer Environment extends InferenceEnvironment>
    ? NavigateCore<CoreOf<Input>, Element> & EnvironmentCarrier<Environment>
    : NavigateCore<Input, Element>

type NavigateCore<Input extends InferenceState, Element extends string> =
  StateKind<Input> extends 'empty'
    ? EmptyState
    : IsOpaqueState<Input> extends true
      ? OpaqueState
      : IsUnknownState<Input> extends true
        ? UnknownState
        : Input[0] extends 'host'
          ? NavigateHostValue<HostValueOf<Input>, Element>
          : // One state for the input types together, read through
            // `Information['t']`. A conditional on `Information` distributes:
            // it gives a state per input type, and the result is then a union
            // of equal arrays (`string[] | string[]`) where the analyzer says
            // one type.
            ElementInformation<Input[0], Element> extends infer Information extends { t: string }
            ? [Information] extends [never]
              ? UnknownState
              : [SubtypeOnlyElement<Input[0], Element>] extends [never]
                ? [LocalTypeName<Information['t']>, ReferenceTargets<Input[0], Element, Information['t']>] &
                    ElementLiterals<Information>
                : UnknownState
            : OpaqueState

/**
 * `true` when one of the input types lacks the element and has subtypes, else
 * `never`. A value of that type may be of a subtype that has the element:
 * `subject` on `Account | Resource` may be a CodeableConcept, as the analyzer's
 * `typesHolding` says. The result is then unknown, because listing the subtypes
 * here would cost instantiations.
 */
type SubtypeOnlyElement<Types extends string, Element extends string> = Types extends ExtendedType
  ? [ElementInfo<Types, Element>] extends [never]
    ? true
    : never
  : never

/** The types whose subtypes add elements, such as `Resource` and `Element`; a primitive's or Quantity's add none. */
type ExtendedType = Exclude<R4Bases[keyof R4Bases], keyof CompactPrimitiveSystems | CompactQuantityTypeName>

/**
 * The codes of a navigated element's required binding, as the literal carrier;
 * nothing for other elements, an extensible binding included, since conformant
 * data may hold a code outside it.
 */
type ElementLiterals<Information> = Information extends { codes: infer Codes extends string }
  ? LiteralCarrier<Codes>
  : unknown

type NavigateHostValue<Value, Element extends string> = Value extends Value
  ? Element extends keyof Value
    ? HostValueState<Value[Element]>
    : UnknownState
  : UnknownState

type ReferenceTargets<
  InputTypes extends string,
  Element extends string,
  Types extends string,
> = 'Reference' extends Types
  ? ReferenceTargetInformation<InputTypes, Element> extends infer Targets extends string
    ? 'unknown' extends Targets
      ? never
      : Targets
    : never
  : never

type ReferenceTargetInformation<Type extends string, Element extends string> = Type extends Type
  ? ReferenceTargetInfo<Type, Element>
  : never

type ReferenceTargetInfo<Type extends string, Element extends string> = Type extends keyof R4ReferenceTargets
  ? Element extends keyof R4ReferenceTargets[Type]
    ? Extract<R4ReferenceTargets[Type][Element], string>
    : Type extends keyof R4Bases
      ? R4Bases[Type] extends string
        ? ReferenceTargetInfo<R4Bases[Type], Element>
        : never
      : never
  : Type extends keyof R4Bases
    ? R4Bases[Type] extends string
      ? ReferenceTargetInfo<R4Bases[Type], Element>
      : never
    : never

type ElementInformation<Type extends string, Element extends string> = Type extends Type
  ? ElementInfo<Type, Element>
  : never

type ElementInfo<Type extends string, Element extends string> = Type extends keyof R4Elements
  ? Element extends keyof R4Elements[Type]
    ? R4Elements[Type][Element]
    : Type extends keyof R4Bases
      ? R4Bases[Type] extends string
        ? ElementInfo<R4Bases[Type], Element>
        : never
      : never
  : Type extends 'System.Quantity'
    ? Element extends 'value'
      ? { t: 'System.Decimal'; a: false }
      : Element extends 'unit'
        ? { t: 'System.String'; a: false }
        : never
    : never

type LocalTypeName<Type extends string> = Type extends `FHIR.${infer Local}` ? Local : Type

type Narrow<Input extends InferenceState, Target extends string> =
  StateKind<Input> extends 'empty'
    ? CopyEnvironment<EmptyState, Input>
    : IsOpaqueState<Input> extends true
      ? CopyEnvironment<OpaqueState, Input>
      : IsUnknownState<Input> extends true
        ? CopyEnvironment<UnknownState, Input>
        : NarrowCandidates<Input[0], LocalTypeName<Target>> extends infer Survivors extends string
          ? [Survivors] extends [never]
            ? CopyEnvironment<OpaqueState, Input>
            : CopyEnvironment<[Survivors, never], Input>
          : CopyEnvironment<OpaqueState, Input>

/** `ofType()` and `as` select `CompactExactTypeName` by exact type, so `string` drops a `code`. */
type NarrowCandidates<Candidates extends string, Target extends string> = Candidates extends Candidates
  ? IsSubtype<Candidates, Target> extends true
    ? Target extends CompactExactTypeName
      ? Extract<Candidates, Target>
      : Candidates
    : IsDeclaredSubtype<Target, Candidates> extends true
      ? Target
      : never
  : never

/** `Type` is `Base` or inherits from it in the model. A FHIR primitive is not its System twin. */
type IsSubtype<Type extends string, Base extends string, Seen extends string = never> = Type extends Base
  ? true
  : IsModelSubtype<Type, Base, Seen>

/**
 * `Type` is a subtype of `Base`, or a FHIR primitive of the System type `Base`
 * names. A declared System type stands for the FHIR primitive a value may be: a
 * host declaration's input accepts one (as `unsatisfiedInput` does) and a host
 * result of `System.String` may hold a `code`. The reverse is not so, and
 * `IsSubtype` does not claim it.
 */
type IsDeclaredSubtype<Type extends string, Base extends string> =
  IsSubtype<Type, Base> extends true
    ? true
    : Base extends `System.${string}`
      ? [PrimitiveSystem<Type>] extends [never]
        ? false
        : PrimitiveSystem<Type> extends Base
          ? true
          : false
      : false

type IsModelSubtype<Type extends string, Base extends string, Seen extends string> = Type extends Seen
  ? false
  : Type extends keyof R4Bases
    ? R4Bases[Type] extends string
      ? IsSubtype<R4Bases[Type], Base, Seen | Type>
      : false
    : false

type PrimitiveSystem<Type extends string> = Type extends keyof CompactPrimitiveSystems
  ? CompactPrimitiveSystems[Type]
  : never

type UnionState<Left extends InferenceState, Right extends InferenceState> =
  StateKind<Left> extends 'empty'
    ? Right
    : StateKind<Right> extends 'empty'
      ? Left
      : StateKind<Left> extends 'opaque'
        ? OpaqueState
        : StateKind<Right> extends 'opaque'
          ? OpaqueState
          : StateKind<Left> extends 'unknown'
            ? UnknownState
            : StateKind<Right> extends 'unknown'
              ? UnknownState
              : [Left[0] | Right[0], CommonTargets<Left, Right>] & UnionLiterals<Left, Right>

type PublicResult<State extends InferenceState> =
  StateKind<State> extends 'empty'
    ? never[]
    : StateKind<State> extends 'known'
      ? State extends LiteralCarrier<infer Literals extends string>
        ? Literals[]
        : [Exclude<State[0], keyof R4TypeOf>] extends [never]
          ? R4TypeOf[Extract<State[0], keyof R4TypeOf>][]
          : unknown[]
      : unknown[]

type LiteralState<Token extends LiteralToken> = Token[0] extends 'string'
  ? string extends Token[1]
    ? ['System.String', never]
    : ['System.String', never] & LiteralCarrier<Token[1]>
  : Token[0] extends 'date'
    ? ['System.Date', never]
    : Token[0] extends 'dateTime'
      ? ['System.DateTime', never]
      : Token[0] extends 'time'
        ? ['System.Time', never]
        : UnknownState

type IndexResult<Stack extends Values, Index extends InferenceState> = Stack extends [
  ...infer Before extends Values,
  infer Target extends InferenceState,
]
  ? Index[0] extends 'System.Integer'
    ? [...Before, Target]
    : [...Before, OpaqueState]
  : [OpaqueState]

/**
 * One binding is inferred through nested frames. Further definitions make
 * bindings opaque while result rules continue, which keeps TypeScript 5.8
 * below its conditional depth on the official 60-token nested-variable case.
 */
type TokenPolicy<
  Tokens extends TypeTokens,
  SeenDefinition extends boolean = false,
  NeedsEnvironment extends boolean = false,
> = Tokens extends [infer Token extends TypeToken, ...infer Rest extends TypeTokens]
  ? Token extends UnsafeToken
    ? 'unsafe'
    : Token extends ['name', 'defineVariable']
      ? SeenDefinition extends true
        ? 'binding-fallback'
        : TokenPolicy<Rest, true, true>
      : Token extends ['symbol', '%']
        ? TokenPolicy<Rest, SeenDefinition, true>
        : TokenPolicy<Rest, SeenDefinition, NeedsEnvironment>
  : NeedsEnvironment extends true
    ? 'environment'
    : 'plain'

type ParseletBindingPower<Token extends keyof CompactInfixParselets> = CompactInfixParselets[Token][2]
type PrefixBindingPower<Token extends keyof CompactPrefixParselets> = CompactPrefixParselets[Token][2]
type OperatorBindingPower<Operator extends OperatorFrame> = Operator extends UnaryOperatorFrame
  ? Operator[1]
  : Operator[2]

type PrefixParseletMatches<
  Token extends keyof CompactPrefixParselets,
  TokenKind extends string,
  Associativity extends string,
  Rhs extends string,
  Reducer extends string,
> = CompactPrefixParselets[Token] extends readonly [TokenKind, 'prefix', number, Associativity, Rhs, Reducer]
  ? true
  : false

type InfixParseletMatches<
  Token extends keyof CompactInfixParselets,
  TokenKind extends string,
  Fixity extends string,
  Associativity extends string,
  Rhs extends string,
  Reducer extends string,
> = CompactInfixParselets[Token] extends readonly [TokenKind, Fixity, number, Associativity, Rhs, Reducer]
  ? true
  : false

type Assert<Condition extends true> = Condition
type PrefixParseletKey = 'identifier' | 'literal' | 'variable' | '+' | '-' | '(' | '{' | '%'
type BinaryKeyword = 'implies' | 'or' | 'xor' | 'and' | 'in' | 'contains' | 'div' | 'mod'
type BinarySymbol = '=' | '~' | '!=' | '!~' | '<' | '>' | '<=' | '>=' | '|' | '+' | '-' | '&' | '*' | '/'
type InfixParseletKey = BinaryKeyword | BinarySymbol | 'is' | 'as' | '[' | '.' | '('

/** Makes parser metadata drift a type error instead of widening an expression result. */
// Exported so no-unused-vars permits this assertion-only alias; its constraints are the check.
export type ParseletMetadataAssertions = [
  Assert<EqualTypes<keyof CompactPrefixParselets, PrefixParseletKey>>,
  Assert<PrefixParseletMatches<'identifier', 'identifier', 'none', 'none', 'identifier'>>,
  Assert<PrefixParseletMatches<'literal', 'literal', 'none', 'none', 'literal'>>,
  Assert<PrefixParseletMatches<'variable', 'variable', 'none', 'none', 'identifier'>>,
  Assert<PrefixParseletMatches<'+' | '-', 'operator', 'right', 'expression', 'unary'>>,
  Assert<PrefixParseletMatches<'%', 'punct', 'none', 'external-name', 'external'>>,
  Assert<PrefixParseletMatches<'(', 'punct', 'none', 'group', 'group'>>,
  Assert<PrefixParseletMatches<'{', 'punct', 'none', 'none', 'empty'>>,
  Assert<EqualTypes<keyof CompactInfixParselets, InfixParseletKey>>,
  Assert<InfixParseletMatches<BinaryKeyword, 'keyword', 'infix', 'left', 'expression', 'binary'>>,
  Assert<InfixParseletMatches<BinarySymbol, 'operator', 'infix', 'left', 'expression', 'binary'>>,
  Assert<InfixParseletMatches<'is' | 'as', 'keyword', 'infix', 'left', 'type-name', 'type'>>,
  Assert<InfixParseletMatches<'[', 'punct', 'postfix', 'left', 'index', 'indexer'>>,
  Assert<InfixParseletMatches<'.', 'punct', 'infix', 'left', 'path', 'dot'>>,
  Assert<InfixParseletMatches<'(', 'punct', 'postfix', 'left', 'arguments', 'call'>>,
]

type GreaterThanOrEqual<
  Left extends number,
  Right extends number,
  Count extends unknown[] = [],
> = Count['length'] extends Right
  ? true
  : Count['length'] extends Left
    ? false
    : GreaterThanOrEqual<Left, Right, [...Count, 0]>
