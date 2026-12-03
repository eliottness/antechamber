/** Ordered path matching. A named segment is decoded only after the complete pattern matches.
 * `?` is one opaque segment (compatibility stubs), `*` is a trailing raw subtree (nested routers). */
type ParamNames<Path extends string> = Path extends `${infer First}/${infer Rest}`
  ? ParamNames<First> | ParamNames<Rest>
  : Path extends `:${infer Name}`
    ? Name
    : never;

type HandlerResult<T = void> = T | Promise<T>;
/** A function type, not a method: its parameters are checked strictly, so a handler cannot ask for a param the
 * pattern does not declare. */
type Handler<C, P> = (context: C, params: P, rest: string) => HandlerResult | HandlerResult<false | undefined>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "*";
type Params = Readonly<Record<string, string>>;

export interface Route<C, P extends Params = Params> {
  readonly method: Method | readonly Method[];
  readonly pattern: string;
  readonly match: RegExp;
  readonly beforeParams?: (context: C) => void;
  handler(context: C, params: P, rest: string): HandlerResult | HandlerResult<false | undefined>;
}

export type RouteFactory<C> = <const Path extends string>(
  method: Method | readonly Method[],
  pattern: Path,
  handler: Handler<C, Readonly<Record<ParamNames<Path>, string>>>,
) => Route<C>;

export function defineRoute<C>(beforeParams?: (context: C) => void): RouteFactory<C> {
  return (method, pattern, handler) => {
    const source = pattern.split("/").map((segment) => {
      if (segment === "*") return "(.*)";
      if (segment === "?") return "[^/]+";
      if (segment.startsWith(":")) return `(?<${segment.slice(1)}>[^/]+)`;
      return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    });
    return {
      method,
      pattern,
      match: new RegExp(`^${source.join("/")}$`),
      handler,
      ...(beforeParams ? { beforeParams } : {}),
    };
  };
}

export async function dispatch<C>(
  routes: readonly Route<C>[],
  context: C,
  method: string,
  path: string,
): Promise<boolean> {
  for (const route of routes) {
    if (
      typeof route.method === "string"
        ? route.method !== "*" && route.method !== method
        : !route.method.some((m) => m === method)
    )
      continue;
    const match = route.match.exec(path);
    if (!match) continue;
    route.beforeParams?.(context);
    const params = Object.fromEntries(
      Object.entries(match.groups ?? {}).map(([key, raw]) => [key, decodeURIComponent(raw)]),
    );
    const rest = route.pattern.endsWith("/*") ? match.at(-1) : undefined;
    if ((await route.handler(context, params, rest === undefined ? "" : `/${rest}`)) !== false) return true;
  }
  return false;
}
