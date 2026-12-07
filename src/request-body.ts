import { isRecord } from "./guards.js";
import { HttpError } from "./http.js";

type Body = Record<string, unknown>;

export function optionalString(body: Body, key: string, name = "InvalidRequestError"): string | undefined {
  const value = body[key];
  if (value === undefined || typeof value === "string") return value;
  throw new HttpError(400, name, `${key} must be a string`);
}

export function optionalBoolean(body: Body, key: string, name = "InvalidRequestError"): boolean | undefined {
  const value = body[key];
  if (value === undefined || typeof value === "boolean") return value;
  throw new HttpError(400, name, `${key} must be a boolean`);
}

export function optionalRecord(body: Body, key: string): Body | undefined {
  const value = body[key];
  if (value === undefined || isRecord(value)) return value;
  throw new HttpError(400, "InvalidRequestError", `${key} must be an object`);
}

export function readDelivery(body: Body, name = "InvalidRequestError"): "steer" | "queue" | undefined {
  const value = body.delivery;
  if (value === undefined || value === "steer" || value === "queue") return value;
  throw new HttpError(400, name, 'delivery must be "steer" or "queue"');
}

/** Both archive representations are checked before the boolean one wins, so a malformed body changes nothing. */
export function archiveTimestamp(body: Body, current: number | undefined): number | undefined {
  const timestamp = optionalRecord(body, "time")?.archived;
  if (timestamp !== undefined && (typeof timestamp !== "number" || !Number.isFinite(timestamp)))
    throw new HttpError(400, "InvalidRequestError", "time.archived must be a finite number");
  if (typeof body.archived === "boolean") return body.archived ? (current ?? Date.now()) : 0;
  if (body.archived !== undefined) throw new HttpError(400, "InvalidRequestError", "archived must be a boolean");
  return timestamp;
}

export function questionAnswers(value: unknown, message: string): string[][] {
  if (value === undefined) return [];
  if (
    Array.isArray(value) &&
    value.every((row: unknown) => Array.isArray(row) && row.every((v: unknown) => typeof v === "string"))
  )
    return value;
  throw new HttpError(400, "InvalidRequestError", message);
}
