import { toV2Permission } from "./approvals.js";
import { HttpError, json } from "./http.js";
import { formQuestionAnswer, questionFormID, toQuestionForm } from "./question-forms.js";
import { optionalString, questionAnswers } from "./request-body.js";
import { route, sessionRoute, type SessionContext } from "./route-context.js";

function form({ services, sessionId }: SessionContext, id: string) {
  const pending = services.sessions.questions(sessionId).find((q) => questionFormID(q.id) === id);
  if (!pending) throw new HttpError(404, "FormNotFoundError", `form not found: ${id}`);
  return pending;
}

function question({ services, sessionId }: SessionContext, id: string) {
  const pending = services.sessions.questions(sessionId).find((q) => q.id === id);
  if (!pending) throw new HttpError(404, "QuestionNotFoundError", `question not found: ${id}`);
  return pending;
}

function missingPermission(id: string) {
  return new HttpError(404, "PermissionNotFoundError", `permission not found: ${id}`);
}

export const globalApprovalRoutes = [
  route("GET", "/api/permission/request", ({ res, services, directory, withLocation }) => {
    json(
      res,
      200,
      withLocation(
        services.sessions
          .permissions()
          .filter((permission) => services.sessions.get(permission.sessionID)?.info.directory === directory)
          .map(toV2Permission),
      ),
    );
  }),
  route("GET", "/api/question/request", ({ res, services, withLocation }) => {
    json(res, 200, withLocation(services.sessions.questions()));
  }),
  route("GET", "/api/permission/saved", ({ res }) => {
    json(res, 200, { data: [] });
  }),
  route("DELETE", "/api/permission/saved/?", ({ res }) => {
    res.writeHead(204).end();
  }),
  route("GET", "/api/form", ({ res, services, directory, withLocation }) => {
    json(
      res,
      200,
      withLocation(
        services.sessions
          .questions()
          .filter((question) => services.sessions.get(question.sessionID)?.info.directory === directory)
          .map(toQuestionForm),
      ),
    );
  }),
];

export const approvalRoutes = [
  sessionRoute("GET", "/form", ({ services, res, sessionId }) => {
    json(res, 200, { data: services.sessions.questions(sessionId).map(toQuestionForm) });
  }),
  sessionRoute("GET", "/question", ({ services, res, sessionId }) => {
    json(res, 200, { data: services.sessions.questions(sessionId) });
  }),
  sessionRoute("GET", "/permission", ({ services, res, sessionId }) => {
    json(res, 200, { data: services.sessions.permissions(sessionId).map(toV2Permission) });
  }),
  sessionRoute("POST", "/form/:id/reply", async (ctx, { id }) => {
    const pending = form(ctx, id);
    const { answer } = await ctx.services.body(ctx.req);
    const reply = formQuestionAnswer(pending, answer);
    if (!(await ctx.services.sessions.replyQuestion(ctx.sessionId, pending.id, reply.answers, reply.comment)))
      throw new HttpError(409, "FormReplyError", "native question response refused");
    ctx.res.writeHead(204).end();
  }),
  ...(["/form/:id", "/form/:id/reply"] as const).map((pattern) =>
    sessionRoute("*", pattern, async (ctx, params) => {
      // Even an unsupported method looked up the form before falling back to 501.
      const pending = form(ctx, params.id);
      if (ctx.method === "GET")
        json(ctx.res, 200, { data: { ...toQuestionForm(pending), state: { status: "pending" } } });
      else if (ctx.method === "DELETE") {
        if (!(await ctx.services.sessions.rejectQuestion(ctx.sessionId, pending.id)))
          throw new HttpError(409, "FormReplyError", "native question cancellation refused");
        ctx.res.writeHead(204).end();
      } else return false;
    }),
  ),
  sessionRoute("POST", "/question/:id/reply", async (ctx, { id }) => {
    const body = await ctx.services.body(ctx.req);
    const pending = question(ctx, id);
    const reason = pending.questionIDs
      ? "invalid structured question answers"
      : "answers must contain one question with one string answer";
    const answers = questionAnswers(body.answers, reason);
    if (body.comment !== undefined && typeof body.comment !== "string")
      throw new HttpError(400, "InvalidRequestError", pending.questionIDs ? reason : "comment must be a string");
    if (!(await ctx.services.sessions.replyQuestion(ctx.sessionId, id, answers, body.comment)))
      throw new HttpError(409, "QuestionReplyError", "native question response refused");
    ctx.res.writeHead(204).end();
  }),
  sessionRoute("POST", "/question/:id/reject", async (ctx, { id }) => {
    question(ctx, id);
    if (!(await ctx.services.sessions.rejectQuestion(ctx.sessionId, id)))
      throw new HttpError(409, "QuestionReplyError", "native question cancellation refused");
    ctx.res.writeHead(204).end();
  }),
  ...(["/question/:id", "/question/:id/reply", "/question/:id/reject"] as const).map((pattern) =>
    sessionRoute("*", pattern, (ctx, { id }) => {
      if (ctx.method !== "GET") return false;
      json(ctx.res, 200, { data: question(ctx, id) });
    }),
  ),
  sessionRoute("POST", "/permission/:id/reply", async ({ services, req, sessionId, res }, { id }) => {
    const body = await services.body(req);
    // Both aliases are checked before `decision` wins, so a malformed body settles nothing.
    const decisionField = optionalString(body, "decision");
    const replyField = optionalString(body, "reply");
    const decision = decisionField ?? replyField;
    const message = optionalString(body, "message");
    if (!decision) throw missingPermission(id);
    if (decision !== "once" && decision !== "always" && decision !== "reject") {
      if (!services.sessions.permissions(sessionId).some((entry) => entry.id === id)) throw missingPermission(id);
      throw new HttpError(400, "InvalidRequestError", "invalid permission reply");
    }
    if (!services.sessions.replyPermission(sessionId, id, decision, message)) throw missingPermission(id);
    res.writeHead(204).end();
  }),
  ...(["/permission/:id", "/permission/:id/reply"] as const).map((pattern) =>
    sessionRoute("*", pattern, ({ services, sessionId, method, res }, { id }) => {
      if (method !== "GET") return false;
      const permission = services.sessions.permissions(sessionId).find((entry) => entry.id === id);
      if (!permission) throw missingPermission(id);
      json(res, 200, { data: toV2Permission(permission) });
    }),
  ),
];
