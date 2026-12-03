import assert from "node:assert/strict";
import test from "node:test";
import { defineRoute, dispatch } from "../src/router.js";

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
