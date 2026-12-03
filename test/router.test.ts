import assert from "node:assert/strict";
import test from "node:test";
import { defineRoute, dispatch } from "../src/router.js";

test("a handler cannot ask for a path param its pattern does not declare", () => {
  const route = defineRoute<string[]>();
  // These fail to typecheck (npm run typecheck) unless handler params are checked against the pattern.
  // @ts-expect-error `/fixed` declares no `sessionId`
  route("GET", "/fixed", (_out, params: { sessionId: string }) => void params);
  // @ts-expect-error `/:org` declares `org`, not `missing`
  route("GET", "/:org", (_out, params: { org: string; missing: string }) => void params);
  const ok = route("GET", "/:org/x", (out, { org }) => void out.push(org));
  assert.equal(ok.pattern, "/:org/x");
});

test("ordered matches decode captured segments once, without consuming unrelated or nested paths", async () => {
  const route = defineRoute<string[]>();
  const hits: string[] = [];
  const routes = [
    route("GET", "/fixed", (out) => {
      out.push("first");
    }),
    route("GET", "/:id/message/:messageID", (out, { id, messageID }) => {
      out.push(id, messageID);
    }),
    route("GET", "/reserved/:rest", (out, { rest }) => {
      out.push(rest);
    }),
    route("GET", "/ignore/:id", () => {}),
    route("GET", "/:id", (out, { id }) => {
      out.push(id);
    }),
    route("*", "/nested/*", (out, _, rest) => {
      out.push(rest);
    }),
  ];
  await dispatch(routes, hits, "GET", "/fixed");
  await dispatch(routes, hits, "GET", "/a%2Fb/message/%2520");
  await dispatch(routes, hits, "PATCH", "/nested/bad%/encoding");
  await dispatch(routes, hits, "GET", "/reserved/works");
  await assert.rejects(dispatch(routes, hits, "GET", "/ignore/%"), URIError);
  assert.equal(await dispatch(routes, hits, "POST", "/bad%"), false);
  await assert.rejects(dispatch(routes, hits, "GET", "/bad%"), URIError);
  assert.deepEqual(hits, ["first", "a/b", "%20", "/bad%/encoding", "works"]);
});
