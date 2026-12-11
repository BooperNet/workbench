import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyRateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import { z } from "zod";
import type { BrowserAuthenticator } from "./auth.ts";
import type { Config } from "./config.ts";
import { PRIORITIES } from "./plan-github.ts";
import { MAX_RUNS_LIMIT } from "./schedule.ts";
import { Control, CRED_RE, NAME_RE, REPO_RE } from "./control.ts";
import { CommandError } from "./exec.ts";
import { MODEL_RE, PREVIEW_PORT_MAX, PREVIEW_PORT_MIN } from "../shared/types.ts";
import { KEYS } from "./login.ts";

declare module "fastify" {
  interface FastifyRequest { userEmail: string }
}

const access = z.enum(["none", "read", "write"]);
const readOnly = z.enum(["none", "read"]);
const grant = z.object({
  repo: z.string().regex(REPO_RE),
  contents: access, pullRequests: access, issues: access, actions: readOnly, checks: readOnly,
}).strict();
const host = z.string().min(3).max(253);
const binding = z.object({ name: z.string().regex(CRED_RE), envVar: z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/) });
const variable = z.object({ name: z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/), value: z.string().min(1).max(500) }).strict();
const spec = z.object({
  grants: z.array(grant).min(1).max(30),
  hosts: z.array(host).max(100),
  credentials: z.array(binding).max(30),
  // No default: leaving it out of an edit must not clear it.
  variables: z.array(variable).max(30).optional(),
  logOnly: z.boolean().optional(),
});
const credential = z.object({
  name: z.string().regex(CRED_RE),
  description: z.string().max(500).default(""),
  envVar: z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/),
  delivery: z.enum(["injected", "exposed"]),
  hosts: z.array(host).max(20).default([]),
  header: z.string().regex(/^[A-Za-z0-9-]{1,64}$/).optional(),
  scope: z.string().max(500).default(""),
});

const ref = z.string().max(160).regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+#[1-9][0-9]{0,8}$/);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const title = z.string().min(1).max(256);
const text = z.string().max(65_536); // GitHub's limit
const queue = { blockedBy: z.array(ref).max(50), priority: z.enum(PRIORITIES) };
/** A plan (pl-…) or a standalone issue (si-…). */
const queueId = z.string().regex(/^(pl|si)-[0-9a-f]{8}$/);
/** A model ID or alias; null or "default" for Claude Code's default. */
const model = z.string().max(80).regex(MODEL_RE);
const port = z.number().int().min(PREVIEW_PORT_MIN).max(PREVIEW_PORT_MAX);
const windows = z.object({ five_hour: z.number(), seven_day: z.number() }).strict();

const PlanBodies = {
  create: z.object({
    title, body: text, repo: z.string().regex(REPO_RE), setup: spec,
    project: z.union([z.object({ id: z.string().min(1).max(100) }).strict(), z.object({ title: z.string().max(256) }).strict()]),
    workbench: z.object({ name: z.string().regex(NAME_RE), create: z.boolean() }).strict().optional(),
  }).strict(),
  edit: z.object({ title, body: text, hash }).strict(),
  link: z.object({ workbench: z.string().regex(NAME_RE) }).strict(),
  closePlan: z.object({ reason: z.enum(["completed", "not_planned", "forget"]), destroyWorkbench: z.boolean() }).strict(),
  scheduler: z.object({ scheduler: z.enum(["running", "paused"]) }).strict(),
  quota: z.object({ reservePct: windows, maxRuns: z.number().int().min(1).max(MAX_RUNS_LIMIT) }).strict(),
  newIssue: z.object({ repo: z.string().regex(REPO_RE), title, body: text, ...queue }).strict(),
  editIssue: z.object({ ref, hash, title, body: text, ...queue }).strict(),
  version: z.object({ ref, hash }).strict(),
  remove: z.object({ ref }).strict(),
  move: z.object({ ref, dir: z.enum(["up", "down"]) }).strict(),
  run: z.object({ ref }).strict(),
  add: z.object({ ref, hash, plan: z.string().max(20), ...queue }).strict(),
  close: z.object({ ref, hash, reason: z.enum(["completed", "not_planned"]) }).strict(),
  transfer: z.object({
    ref, hash,
    to: z.union([
      z.object({ plan: queueId, priority: z.enum(PRIORITIES) }).strict(),
      z.object({ workbench: z.string().regex(NAME_RE), priority: z.enum(PRIORITIES) }).strict(),
    ]),
  }).strict(),
  standalone: z.object({ ref, hash, workbench: z.string().regex(NAME_RE), priority: z.enum(PRIORITIES) }).strict(),
};

const pid = z.string().regex(/^pp-[0-9a-f]{8}$/);
const PlannerBodies = {
  start: z.object({ brief: z.string().min(1).max(20_000), repos: z.array(z.string().regex(REPO_RE)).min(1).max(30) }).strict(),
  refineIssue: z.object({ brief: z.string().min(1).max(20_000), ref: z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+#[1-9][0-9]{0,8}$/) }).strict(),
  acceptEdits: z.object({
    revision: z.number().int().min(1), hash,
    edits: z.array(z.object({
      ref: z.string().max(200), hash, title, body: text, blockedBy: z.array(z.string().max(200)).max(40), priority: z.enum(PRIORITIES),
    }).strict()).max(40),
    creates: z.array(z.object({
      key: z.string().min(1).max(40), title, body: text, repo: z.string().regex(REPO_RE),
      priority: z.enum(PRIORITIES), dependsOn: z.array(z.string().max(200)).max(40),
    }).strict()).max(40),
  }).strict(),
  refine: z.object({ feedback: z.string().min(1).max(4000) }).strict(),
  accept: z.object({
    revision: z.number().int().min(1), hash,
    title, body: text, repo: z.string().regex(REPO_RE),
    project: z.union([z.object({ id: z.string().min(1).max(100) }).strict(), z.object({ title: z.string().max(256) }).strict()]),
    issues: z.array(z.object({
      key: z.string().min(1).max(40), title, body: text, repo: z.string().regex(REPO_RE),
      priority: z.enum(PRIORITIES), dependsOn: z.array(z.string().max(40)).max(40),
    }).strict()).min(1).max(40),
    setup: spec.extend({ variables: z.array(variable).max(30).default([]), logOnly: z.boolean().default(false) }),
    workbench: z.object({ name: z.string().regex(NAME_RE), create: z.boolean() }).strict(),
    hosts: z.array(host).max(100).default([]),
    credentials: z.array(credential.extend({ value: z.string().min(1).max(8192).optional() }).strict()).max(30).default([]),
  }).strict(),
};

const Bodies = {
  create: z.object({
    name: z.string().regex(NAME_RE),
    spec,
    mode: z.enum(["headless", "interactive"]).default("headless"),
    model: model.optional(),
    preview: port.optional(),
    startIssue: z.object({ repo: z.string().regex(REPO_RE), number: z.number().int().positive() }).optional(),
    startPrompt: z.string().max(8000).optional(),
  }),
  setup: spec.partial(),
  power: z.object({ on: z.boolean() }),
  logOnly: z.object({ logOnly: z.boolean() }),
  preview: z.object({ port: port.nullable() }).strict(),
  loginCode: z.object({ code: z.string().min(1).max(1100) }).strict(),
  consoleKey: z.object({ key: z.enum(KEYS) }).strict(),
  model: z.object({ model: model.nullable() }).strict(),
  run: z.object({
    repo: z.string().regex(REPO_RE).optional(),
    issue: z.number().int().positive().optional(),
    prompt: z.string().max(8000).optional(),
    model: model.optional(),
  }).refine((b) => (b.issue !== undefined ? !!b.repo : !!b.prompt?.trim()), "pick an issue (with its repo) or write a prompt"),
  resume: z.object({ message: z.string().min(1).max(4000) }),
  rule: z.object({ host, tier: z.enum(["base", "library"]), note: z.string().max(300).optional() }),
  rulePatch: z.object({ host: host.optional(), tier: z.enum(["base", "library"]).optional(), note: z.string().max(300).optional(), keepOn: z.boolean().default(false) }),
  credCreate: z.object({ credential, value: z.string().min(1).max(8192) }),
  credPatch: credential.omit({ name: true }).partial(),
  credRotate: z.object({ value: z.string().min(1).max(8192) }),
  decision: z.object({
    approve: z.boolean(),
    narrowed: z.string().min(1).max(253).optional(),
    expiry: z.enum(["run", "1h", "24h", "7d", "never"]).optional(),
    value: z.string().min(1).max(500).optional(),
    option: z.number().int().min(0).max(5).optional(),
    answer: z.string().min(1).max(1000).optional(),
    note: z.string().max(1000).optional(),
    // wb checks these against the kind of request; only questions take answers.
  }).strict().refine((b) => !b.approve || !!b.expiry || b.option !== undefined || !!b.answer, "an approval needs an expiry"),
  notify: z.object({ action: z.enum(["on", "off", "new-topic", "test"]) }),
  closePr: z.object({ comment: z.string().max(4000).optional() }).strict(),
  servicePower: z.object({ action: z.enum(["stop", "start", "restart"]) }),
  propose: z.object({ commit: z.string().regex(/^[0-9a-f]{40}$/).optional() }),
  labPower: z.object({ action: z.enum(["start", "stop"]) }),
  labLimits: z.object(Object.fromEntries(["weeklyShare", "fiveHour", "sevenDay", "nightFiveHour"]
    .map((k) => [k, z.number().min(0.05).max(1).optional()])) as Record<"weeklyShare" | "fiveHour" | "sevenDay" | "nightFiveHour",
    z.ZodOptional<z.ZodNumber>>).strict(),
  review: z.object({ kind: z.enum(["approve", "merge", "send-back"]), comment: z.string().max(4000).optional(),
    /** The commit the user looked at. Needed to approve or merge. */
    head: z.string().regex(/^[0-9a-f]{40}$/).optional() }),
};

// Never log request headers (they carry the Access JWT).
const logger = {
  level: process.env.LOG_LEVEL ?? "info",
  serializers: { req: (req: FastifyRequest) => ({ method: req.method, url: req.url.split("?")[0] }) },
};

export async function buildApp(cfg: Config, control: Control, authenticate: BrowserAuthenticator): Promise<FastifyInstance> {
  const app = Fastify({ logger, trustProxy: false, bodyLimit: 64 * 1024 });
  app.decorateRequest("userEmail", "");
  // Only on routes that start processes in a workbench (the login console).
  await app.register(fastifyRateLimit, { global: false });

  app.addHook("onSend", async (_req, reply) => {
    reply.header("Content-Security-Policy",
      "default-src 'self'; img-src 'self' data:; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("Cache-Control", "no-store");
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof CommandError) return reply.code(err.status).send({ error: err.message });
    if (err instanceof z.ZodError) return reply.code(400).send({ error: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.code(status).send({ error: (err as Error).message });
    req.log.error(err);
    return reply.code(500).send({ error: "internal error" });
  });

  app.get("/healthz", async () => ({ ok: true }));

  const origins = new Set([cfg.publicOrigin, ...cfg.devOrigins]);
  app.addHook("onRequest", async (req, reply) => {
    if (req.url === "/healthz") return;
    const result = await authenticate(req.headers);
    if (!result.ok) {
      req.log.warn({ reason: result.reason }, "auth rejected");
      return reply.code(403).send({ error: "forbidden" });
    }
    req.userEmail = result.email;
    // Writes must come from our own page (the Access cookie is SameSite=Lax).
    if (req.method !== "GET" && req.method !== "HEAD") {
      const origin = req.headers.origin;
      if (typeof origin !== "string" || !origins.has(origin)) return reply.code(403).send({ error: "bad origin" });
      const hasBody = Number(req.headers["content-length"] ?? 0) > 0 || req.headers["transfer-encoding"] !== undefined;
      if (hasBody && !String(req.headers["content-type"] ?? "").startsWith("application/json")) {
        return reply.code(415).send({ error: "send JSON" });
      }
    }
  });

  const p = <T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> => schema.parse(body ?? {});
  const params = (req: FastifyRequest) => req.params as Record<string, string>;

  // --- reads ------------------------------------------------------------------
  app.get("/api/state", async (req) => control.snapshot(req.userEmail));
  app.get("/api/workbenches/:wb/runs/:id", async (req) => control.runEvents(params(req).wb!, params(req).id!));
  app.get("/api/repos/:owner/:repo/issues", async (req) => control.openIssues(`${params(req).owner}/${params(req).repo}`));

  // --- workbenches --------------------------------------------------------------
  app.post("/api/workbenches", async (req) => {
    const b = p(Bodies.create, req.body);
    return control.createWorkbench({ name: b.name, spec: { ...b.spec, logOnly: !!b.spec.logOnly }, mode: b.mode, model: b.model, preview: b.preview, startIssue: b.startIssue, startPrompt: b.startPrompt });
  });
  app.put("/api/workbenches/:wb/setup", async (req) => {
    const b = p(Bodies.setup, req.body);
    for (const h of b.hosts ?? []) await control.ensureLibraryRule(h);
    return { applied: await control.setSetup(params(req).wb!, b) };
  });
  app.post("/api/workbenches/:wb/power", async (req) => {
    await control.setPower(params(req).wb!, p(Bodies.power, req.body).on);
    return { ok: true };
  });
  app.post("/api/workbenches/:wb/log-only", async (req) => {
    await control.setLogOnly(params(req).wb!, p(Bodies.logOnly, req.body).logOnly);
    return { ok: true };
  });
  // Login console (interactive workbenches): the login command and fixed keys only.
  // Each starts a process in the workbench, so each is rate-limited.
  const limit = (max: number) => ({ config: { rateLimit: { max, timeWindow: "1 minute" } } });
  app.post("/api/workbenches/:wb/login", limit(10), async (req) => control.startLogin(params(req).wb!));
  app.post("/api/workbenches/:wb/login/code", limit(10), async (req) =>
    control.submitLogin(params(req).wb!, p(Bodies.loginCode, req.body).code));
  app.delete("/api/workbenches/:wb/login", limit(20), async (req) => { await control.cancelLogin(params(req).wb!); return { ok: true }; });
  app.get("/api/workbenches/:wb/console", limit(30), async (req) => control.consoleScreen(params(req).wb!));
  app.post("/api/workbenches/:wb/console/keys", limit(60), async (req) => {
    await control.consoleKey(params(req).wb!, p(Bodies.consoleKey, req.body).key);
    return { ok: true };
  });
  app.post("/api/workbenches/:wb/preview", async (req) =>
    control.setPreview(params(req).wb!, p(Bodies.preview, req.body).port));
  app.post("/api/workbenches/:wb/model", async (req) => {
    await control.setModel(params(req).wb!, p(Bodies.model, req.body).model ?? undefined);
    return { ok: true };
  });
  app.delete("/api/workbenches/:wb", async (req) => {
    await control.destroy(params(req).wb!);
    return { ok: true };
  });
  app.post("/api/workbenches/:wb/runs", async (req) => {
    return control.startRun(params(req).wb!, p(Bodies.run, req.body));
  });
  app.post("/api/workbenches/:wb/runs/:id/resume", async (req) =>
    control.resume(params(req).wb!, params(req).id!, p(Bodies.resume, req.body).message));
  app.post("/api/workbenches/:wb/runs/:id/stop", async (req) => {
    await control.stopRun(params(req).wb!, params(req).id!);
    return { ok: true };
  });

  // --- services -----------------------------------------------------------------
  app.get("/api/services", async () => control.services.view());
  app.post("/api/services/:id/power", async (req) => {
    await control.services.act(params(req).id!, p(Bodies.servicePower, req.body).action);
    return { ok: true };
  });
  app.post("/api/services/:id/propose", async (req) =>
    control.services.propose(params(req).id!, p(Bodies.propose, req.body).commit));

  // --- the autonomous lab ---------------------------------------------------------
  app.get("/api/lab", async () => control.lab.view());
  app.get("/api/lab/runs/:name", async (req) => control.lab.runEvents(params(req).name!));
  app.post("/api/lab/power", async (req) => control.lab.request(p(Bodies.labPower, req.body).action));
  app.post("/api/lab/limits", async (req) => control.lab.setLimits(p(Bodies.labLimits, req.body)));

  // --- agent requests -------------------------------------------------------------
  app.post("/api/workbenches/:wb/requests/:id/decision", async (req) =>
    control.decide(params(req).wb!, params(req).id!, p(Bodies.decision, req.body)));
  app.delete("/api/workbenches/:wb/additions/:id", async (req) =>
    ({ applied: await control.revoke(params(req).wb!, params(req).id!) }));
  app.post("/api/notify", async (req) => {
    const { action } = p(Bodies.notify, req.body);
    if (action === "test") await control.notifier.test();
    else control.setNotify(action);
    return { ok: true };
  });

  // --- network rules ------------------------------------------------------------
  app.post("/api/rules", async (req) => {
    const b = p(Bodies.rule, req.body);
    await control.addRule(b.host, b.tier, b.note);
    return { ok: true };
  });
  app.patch("/api/rules/:host", async (req) => {
    const { keepOn, ...patch } = p(Bodies.rulePatch, req.body);
    await control.updateRule(params(req).host!, patch, keepOn);
    return { ok: true };
  });
  app.delete("/api/rules/:host", async (req) => {
    await control.deleteRule(params(req).host!);
    return { ok: true };
  });

  // --- credentials --------------------------------------------------------------
  app.post("/api/credentials", async (req) => {
    const b = p(Bodies.credCreate, req.body);
    await control.createCredential(b.credential, b.value);
    return { ok: true };
  });
  app.patch("/api/credentials/:name", async (req) => {
    await control.updateCredential(params(req).name!, p(Bodies.credPatch, req.body));
    return { ok: true };
  });
  app.post("/api/credentials/:name/rotate", async (req) => {
    await control.rotateCredential(params(req).name!, p(Bodies.credRotate, req.body).value);
    return { ok: true };
  });
  app.delete("/api/credentials/:name", async (req) => {
    await control.deleteCredential(params(req).name!);
    return { ok: true };
  });

  // --- plans ----------------------------------------------------------------------
  // Issue refs go in the body: they contain "/" and "#". Issue text can be
  // longer than the usual body limit, more so once it is JSON.
  const big = { bodyLimit: 512 * 1024 };
  const { ops } = control;
  app.get("/api/projects", async () => ops.projects());
  app.post("/api/plans", big, async (req) => ops.createPlan(req.userEmail, p(PlanBodies.create, req.body)));
  app.patch("/api/plans/:id", big, async (req) => {
    await ops.editPlan(req.userEmail, params(req).id!, p(PlanBodies.edit, req.body));
    return { ok: true };
  });
  // Complete or delete: closes the plan's open issues on GitHub as the user.
  app.post("/api/plans/:id/close", async (req) => {
    const b = p(PlanBodies.closePlan, req.body);
    const id = z.string().regex(/^pl-[0-9a-f]{8}$/).parse(params(req).id);
    return control.closePlan(req.userEmail, id, b.reason, b.destroyWorkbench);
  });
  app.put("/api/plans/:id/setup", async (req) => {
    await ops.setSetup(params(req).id!, p(spec, req.body));
    return { ok: true };
  });
  app.post("/api/plans/:id/link", async (req) => {
    await ops.link(params(req).id!, p(PlanBodies.link, req.body).workbench);
    return { ok: true };
  });
  app.post("/api/plans/:id/unlink", async (req) => {
    ops.unlink(params(req).id!);
    return { ok: true };
  });
  app.post("/api/plans/:id/scheduler", async (req) => {
    ops.setScheduler(params(req).id!, p(PlanBodies.scheduler, req.body).scheduler);
    void control.schedule();
    return { ok: true };
  });
  app.put("/api/scheduler/usage", async (req) => {
    ops.setQuota(p(PlanBodies.quota, req.body));
    return { ok: true };
  });
  app.post("/api/plans/:id/issues", big, async (req) => {
    const { repo, ...input } = p(PlanBodies.newIssue, req.body);
    return { ref: await ops.createIssue(req.userEmail, params(req).id!, repo, input) };
  });
  app.post("/api/plans/:id/issues/edit", big, async (req) => {
    const b = p(PlanBodies.editIssue, req.body);
    await ops.editIssue(req.userEmail, params(req).id!, b.ref, b.hash, b);
    return { ok: true };
  });
  app.post("/api/plans/:id/issues/approve", async (req) => {
    const b = p(PlanBodies.version, req.body);
    await ops.approve(params(req).id!, b.ref, b.hash);
    return { ok: true };
  });
  app.post("/api/plans/:id/issues/revert", async (req) => {
    const b = p(PlanBodies.version, req.body);
    await ops.revert(req.userEmail, params(req).id!, b.ref, b.hash);
    return { ok: true };
  });
  app.post("/api/plans/:id/issues/move", async (req) => {
    const b = p(PlanBodies.move, req.body);
    await ops.move(req.userEmail, params(req).id!, b.ref, b.dir);
    return { ok: true };
  });
  app.post("/api/plans/:id/issues/remove", async (req) => {
    await ops.removeIssue(req.userEmail, params(req).id!, p(PlanBodies.remove, req.body).ref);
    return { ok: true };
  });
  app.post("/api/plans/:id/issues/run", async (req) => ops.runNow(params(req).id!, p(PlanBodies.run, req.body).ref));
  app.post("/api/plans/:id/issues/close", async (req) => {
    const b = p(PlanBodies.close, req.body);
    await ops.closeIssue(req.userEmail, params(req).id!, b.ref, b.hash, b.reason);
    void control.schedule();
    return { ok: true };
  });
  app.post("/api/plans/:id/issues/transfer", async (req) => {
    const b = p(PlanBodies.transfer, req.body);
    return { id: await ops.moveIssue(req.userEmail, params(req).id!, b.ref, b.hash, b.to) };
  });
  app.post("/api/standalone", async (req) => {
    const b = p(PlanBodies.standalone, req.body);
    const id = await ops.addStandalone(b.ref, b.hash, b.workbench, b.priority);
    void control.schedule();
    return { id };
  });
  app.post("/api/unplanned/add", async (req) => {
    const b = p(PlanBodies.add, req.body);
    await ops.triageAdd(req.userEmail, b.ref, b.plan, b.hash, b);
    return { ok: true };
  });
  app.post("/api/unplanned/dismiss", async (req) => {
    const b = p(PlanBodies.version, req.body);
    await ops.triageDismiss(req.userEmail, b.ref, b.hash);
    return { ok: true };
  });

  // --- the planner --------------------------------------------------------------
  app.post("/api/planner/runs", async (req) => {
    const b = p(PlannerBodies.start, req.body);
    return control.startPlannerRun(b.brief, b.repos);
  });
  app.post("/api/planner/refinements", async (req) => {
    const b = p(PlannerBodies.refineIssue, req.body);
    return control.startRefinement(b.brief, b.ref);
  });
  app.post("/api/planner/proposals/:id/accept-edits", big, async (req) =>
    control.acceptEdits(req.userEmail, pid.parse(params(req).id), p(PlannerBodies.acceptEdits, req.body)));
  app.post("/api/planner/proposals/:id/refine", async (req) =>
    control.refineProposal(pid.parse(params(req).id), p(PlannerBodies.refine, req.body).feedback));
  app.post("/api/planner/proposals/:id/accept", big, async (req) =>
    control.acceptProposal(req.userEmail, pid.parse(params(req).id), p(PlannerBodies.accept, req.body)));
  app.post("/api/planner/proposals/:id/reject", async (req) => {
    control.rejectProposal(pid.parse(params(req).id));
    return { ok: true };
  });

  // --- pull requests --------------------------------------------------------------
  app.post("/api/pulls/:owner/:repo/:number/close", async (req) => {
    const b = p(Bodies.closePr, req.body);
    const pr = params(req);
    return { message: await control.closePr(req.userEmail, `${pr.owner}/${pr.repo}`, Number(pr.number), b.comment) };
  });
  app.post("/api/pulls/:owner/:repo/:number/review", async (req) => {
    const b = p(Bodies.review, req.body);
    const pr = params(req);
    return { message: await control.reviewPr(req.userEmail, `${pr.owner}/${pr.repo}`, Number(pr.number), b.kind, b.head, b.comment) };
  });

  // --- GitHub sign-in (the App's user access tokens) -----------------------------
  const redirectUri = `${cfg.publicOrigin}/auth/github/callback`;
  app.get("/auth/github/start", async (_req, reply) => reply.redirect(control.github.authorizeUrl(redirectUri)));
  app.get("/auth/github/callback", async (req, reply) => {
    const q = req.query as { code?: string; state?: string; error?: string };
    if (q.error || !q.code || !q.state) return reply.redirect("/#/activity?github=cancelled");
    try {
      const login = await control.github.completeLogin(req.userEmail, q.code, q.state, redirectUri);
      control.audit("connected GitHub", login, "user access token for reviews and merges");
      return reply.redirect("/#/inbox");
    } catch (e) {
      req.log.warn({ err: (e as Error).message }, "github sign-in failed");
      return reply.code(400).type("text/plain").send(`GitHub sign-in failed: ${(e as Error).message}`);
    }
  });
  app.post("/api/github/disconnect", async () => {
    control.github.disconnect();
    control.audit("disconnected GitHub", "user token");
    return { ok: true };
  });

  // --- web client ------------------------------------------------------------------
  if (existsSync(cfg.webRoot)) {
    await app.register(fastifyStatic, { root: cfg.webRoot, index: ["index.html"], wildcard: false });
  }
  app.setNotFoundHandler(async (req, reply: FastifyReply) => {
    if (req.url.startsWith("/api/")) return reply.code(404).send({ error: "not found" });
    if (existsSync(cfg.webRoot)) return reply.sendFile("index.html");
    return reply.code(404).send({ error: "not found" });
  });

  return app;
}
