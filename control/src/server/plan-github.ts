// Plans on GitHub: a parent issue, its sub-issues and their dependencies, and
// a Project with Priority and the queue order. Standalone issues are read on
// their own.
//
// Reads use an App token that can only read. Writes use the user's own token,
// so they are the user's. Agents' tokens have no Projects permission.
import { CommandError } from "./exec.ts";
import { notTrusted, type GitHub } from "./github.ts";
import type { OpenIssueData } from "./plan-ops.ts";
import type { Closed, Dependency, IssueRef, QueueIssue } from "./schedule.ts";

const MAX_DEPENDENCIES = 50; // GitHub's limit per issue
const MAX_PAGES = 10;
export const PRIORITIES = ["P0", "P1", "P2"] as const;
export type Priority = (typeof PRIORITIES)[number];

export interface PlanIssueData extends QueueIssue {
  id: string; // node ID
  databaseId: number;
  repo: string;
  number: number;
  /** Its item in the Project; absent if it isn't in it. */
  itemId?: string;
  author: string;
  created: string;
  editor?: string;
  edited?: string;
}

export interface ProjectFields {
  priority: { id: string; options: Record<Priority, string> };
  /** Saved by older versions. Never read or written any more. */
  estimate?: { id: string };
}

export interface ProjectInfo { id: string; number: number; title: string; url: string }

export interface PlanData {
  parent: { id: string; repo: string; number: number; title: string; body: string; open: boolean };
  project: ProjectInfo;
  issues: PlanIssueData[];
  /** Every item in the Project, in order, including ones not in this plan. */
  itemOrder: string[];
}

export interface CreatedIssue { id: string; databaseId: number; repo: string; number: number }

/** GraphQL drops "[bot]" from an app's login, so it could pass for a person's. */
type Login = { login: string; __typename: string } | null;
const loginOf = (a: Login | undefined): string | undefined => (a ? (a.__typename === "User" ? a.login : `${a.login}[bot]`) : undefined);

interface ClosedNode {
  state: "OPEN" | "CLOSED";
  stateReason: string | null;
  timelineItems: { nodes: ({ actor: Login } | null)[] };
}
interface IssueNode extends ClosedNode {
  id: string; fullDatabaseId: string; number: number; title: string; body: string;
  createdAt: string; lastEditedAt: string | null;
  author: Login; editor: Login;
  repository: { nameWithOwner: string };
  blockedBy: { totalCount: number; nodes: (ClosedNode & { number: number; repository: { nameWithOwner: string } } | null)[] };
}
interface Page<T> { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: (T | null)[] }
interface ItemNode {
  id: string;
  content: { id?: string } | null;
  priority: { name?: string } | null;
}

const CLOSED = `state stateReason timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) { nodes { ... on ClosedEvent { actor { login __typename } } } }`;
const PAGE = `pageInfo { hasNextPage endCursor }`;

const ISSUE_FIELDS = `id fullDatabaseId number title body createdAt lastEditedAt ${CLOSED}
    author { login __typename } editor { login __typename } repository { nameWithOwner }
    blockedBy(first: ${MAX_DEPENDENCIES}) { totalCount nodes { number repository { nameWithOwner } ${CLOSED} } }`;

const ISSUES = `query($id: ID!, $after: String) { node(id: $id) { ... on Issue {
  id number title body state repository { nameWithOwner }
  subIssues(first: 50, after: $after) { ${PAGE} nodes {
    ${ISSUE_FIELDS}
  } } } } }`;

const ONE_ISSUE = `query($id: ID!) { node(id: $id) { ... on Issue { ${ISSUE_FIELDS} } } }`;

const ITEMS = `query($id: ID!, $after: String) { node(id: $id) { ... on ProjectV2 {
  id number title url
  items(first: 100, after: $after) { ${PAGE} nodes {
    id content { ... on Issue { id } }
    priority: fieldValueByName(name: "Priority") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
  } } } } }`;

// Listed, not looked up with field(name:): that is an error, not null, when
// the field doesn't exist.
const FIELDS = `query($id: ID!) { node(id: $id) { ... on ProjectV2 { id fields(first: 100) { ${PAGE} nodes {
  ... on ProjectV2FieldCommon { name }
  ... on ProjectV2SingleSelectField { id options { id name } }
  ... on ProjectV2Field { id dataType }
} } } } }`;

export const refOf = (repo: string, number: number): IssueRef => `${repo}#${number}`;

function closedOf(n: ClosedNode): Closed | undefined {
  if (n.state === "OPEN") return undefined;
  return { reason: n.stateReason ?? "", by: loginOf(n.timelineItems.nodes[0]?.actor) };
}

export class PlanGitHub {
  private gh: GitHub;
  constructor(gh: GitHub) { this.gh = gh; }

  // --- reads (App token, read-only) ---------------------------------------------

  /** Every page, or an error: a plan is never read in part. */
  private async pages<N, T>(query: string, id: string, what: string, pick: (node: N) => Page<T>): Promise<{ first: N; nodes: T[] }> {
    const token = await this.gh.planToken();
    const nodes: T[] = [];
    let first: N | undefined;
    let after: string | null = null;
    for (let i = 0; i < MAX_PAGES; i++) {
      const d: { node: N | null } = await this.gh.graphql(token, query, { id, after });
      // An ID of another type gives {}, not null.
      if (!d.node || !(d.node as { id?: string }).id) throw new CommandError(`GitHub can't find the plan's ${what}`, 404);
      first ??= d.node;
      const page = pick(d.node);
      if (page.nodes.some((n) => n === null)) throw new CommandError(`GitHub hid part of the plan's ${what}. Is the App installed on all its repositories?`, 424);
      nodes.push(...(page.nodes as T[]));
      if (!page.pageInfo.hasNextPage) return { first, nodes };
      after = page.pageInfo.endCursor;
      if (!after) break;
    }
    throw new CommandError(`the plan's ${what} is too large to read`, 424);
  }

  async readPlan(parentId: string, projectId: string): Promise<PlanData> {
    type Parent = { id: string; number: number; title: string; body: string; state: string; repository: { nameWithOwner: string }; subIssues: Page<IssueNode> };
    type Project = ProjectInfo & { items: Page<ItemNode> };
    const [issues, project] = await Promise.all([
      this.pages<Parent, IssueNode>(ISSUES, parentId, "parent issue", (n) => n.subIssues),
      this.pages<Project, ItemNode>(ITEMS, projectId, "Project", (n) => n.items),
    ]);
    const items = new Map<string, { item: ItemNode; position: number }>();
    project.nodes.forEach((item, position) => { if (item.content?.id) items.set(item.content.id, { item, position }); });
    const p = issues.first;
    return {
      parent: { id: p.id, repo: p.repository.nameWithOwner, number: p.number, title: p.title, body: p.body, open: p.state === "OPEN" },
      project: { id: project.first.id, number: project.first.number, title: project.first.title, url: project.first.url },
      issues: issues.nodes.map((n) => toIssue(n, items.get(n.id))),
      itemOrder: project.nodes.map((n) => n.id),
    };
  }

  /** One issue, as a standalone issue: the same fields as a plan's sub-issues. */
  async readIssue(nodeId: string, priority: Priority): Promise<PlanIssueData> {
    const d = await this.gh.graphql<{ node: IssueNode | null }>(await this.gh.planToken(), ONE_ISSUE, { id: nodeId });
    if (!d.node?.id) throw new CommandError("GitHub can't find the issue", 404);
    return { ...toIssue(d.node, undefined), priority, position: 0 };
  }

  async issue(repo: string, number: number): Promise<{ issue: OpenIssueData; open: boolean }> {
    const i = await this.gh.call<RestIssue>(`/repos/${repo}/issues/${number}`, await this.gh.planToken());
    if (i.pull_request) throw new CommandError(`${repo}#${number} is a pull request`);
    if (!this.gh.trusts(i.user?.login)) throw notTrusted(repo, number);
    return { issue: fromRest(repo, i), open: i.state === "open" };
  }

  async openIssues(repo: string): Promise<OpenIssueData[]> {
    const list = await this.gh.list<RestIssue>(`/repos/${repo}/issues?state=open`, await this.gh.planToken());
    return list.filter((i) => !i.pull_request && this.gh.trusts(i.user?.login)).map((i) => fromRest(repo, i));
  }

  // --- writes (the user's token) ------------------------------------------------

  private async user<T>(email: string, query: string, variables: Record<string, unknown>): Promise<T> {
    return this.gh.graphql<T>(await this.gh.userToken(email), query, variables);
  }

  private async rest<T>(email: string, method: string, path: string, body?: unknown): Promise<T> {
    return this.gh.call<T>(path, await this.gh.userToken(email), { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  }

  async createIssue(email: string, repo: string, title: string, body: string): Promise<CreatedIssue> {
    const i = await this.rest<{ id: number; node_id: string; number: number }>(email, "POST", `/repos/${repo}/issues`, { title, body });
    return { id: i.node_id, databaseId: i.id, repo, number: i.number };
  }

  async updateIssue(email: string, repo: string, number: number, patch: { title?: string; body?: string }): Promise<void> {
    await this.rest(email, "PATCH", `/repos/${repo}/issues/${number}`, patch);
  }

  async closeNotPlanned(email: string, repo: string, number: number): Promise<void> {
    await this.closeIssue(email, repo, number, "not_planned");
  }

  /** As the user: only their "completed" makes an issue done (see isDone). */
  async closeIssue(email: string, repo: string, number: number, reason: "completed" | "not_planned"): Promise<void> {
    await this.rest(email, "PATCH", `/repos/${repo}/issues/${number}`, { state: "closed", state_reason: reason });
  }

  /** The issue itself doesn't change. */
  async removeSubIssue(email: string, parent: { repo: string; number: number }, databaseId: number): Promise<void> {
    await this.rest(email, "DELETE", `/repos/${parent.repo}/issues/${parent.number}/sub_issue`, { sub_issue_id: databaseId });
  }

  /** `move` takes it from its current parent. Without it, GitHub refuses an issue that has another parent. */
  async addSubIssue(email: string, parent: { repo: string; number: number }, databaseId: number, move = false): Promise<void> {
    const path = `/repos/${parent.repo}/issues/${parent.number}/sub_issues`;
    try {
      await this.rest(email, "POST", path, { sub_issue_id: databaseId, ...(move ? { replace_parent: true } : {}) });
    } catch (e) {
      // "sub-issue may only have one parent": fine if the parent is already this one, for example after a retry.
      if (!/only have one parent/i.test((e as Error).message)) throw e;
      for (let page = 1; page <= 10; page++) {
        const subs = await this.rest<{ id: number }[]>(email, "GET", `${path}?per_page=100&page=${page}`);
        if (subs.some((i) => i.id === databaseId)) return;
        if (subs.length < 100) break;
      }
      throw new CommandError("that issue is already a sub-issue of another parent issue; remove it from there first", 409);
    }
  }

  /** Read as the user, like setDependencies, so both see the same ones. */
  async dependencies(email: string, issue: { repo: string; number: number }): Promise<{ ref: IssueRef; databaseId: number }[]> {
    const list = await this.rest<{ id: number; number: number; repository_url: string }[]>(
      email, "GET", `/repos/${issue.repo}/issues/${issue.number}/dependencies/blocked_by?per_page=100`);
    return list.map((d) => ({ ref: refOf(repoOfUrl(d.repository_url), d.number), databaseId: d.id }));
  }

  /** Make an issue depend on exactly these. New links first, so a failure can't unblock it. */
  async setDependencies(email: string, issue: { repo: string; number: number }, want: number[]): Promise<void> {
    const path = `/repos/${issue.repo}/issues/${issue.number}/dependencies/blocked_by`;
    const have = (await this.rest<{ id: number }[]>(email, "GET", `${path}?per_page=100`)).map((d) => d.id);
    for (const id of want) if (!have.includes(id)) await this.rest(email, "POST", path, { issue_id: id });
    for (const id of have) if (!want.includes(id)) await this.rest(email, "DELETE", `${path}/${id}`);
  }

  async createProject(email: string, owner: string, title: string): Promise<ProjectInfo> {
    const o = await this.user<{ organization: { id: string } | null }>(email, `query($o: String!) { organization(login: $o) { id } }`, { o: owner });
    if (!o.organization) throw new CommandError(`${owner} isn't an organization you can create Projects in`);
    const d = await this.user<{ createProjectV2: { projectV2: ProjectInfo } }>(email,
      `mutation($o: ID!, $t: String!) { createProjectV2(input: {ownerId: $o, title: $t}) { projectV2 { id number title url } } }`,
      { o: o.organization.id, t: title });
    return d.createProjectV2.projectV2;
  }

  /** Open Projects of the organization, to pick an existing one. */
  async listProjects(owner: string): Promise<ProjectInfo[]> {
    const d = await this.gh.graphql<{ organization: { projectsV2: { nodes: ((ProjectInfo & { closed: boolean }) | null)[] } } | null }>(
      await this.gh.planToken(),
      `query($o: String!) { organization(login: $o) { projectsV2(first: 50) { nodes { id number title url closed } } } }`, { o: owner });
    return (d.organization?.projectsV2.nodes ?? []).flatMap((p) => (p && !p.closed ? [{ id: p.id, number: p.number, title: p.title, url: p.url }] : []));
  }

  /**
   * The Project's Priority field, created if missing. A field that has the
   * name but doesn't fit is an error: it's the user's, so it is never changed.
   */
  async ensureFields(email: string, projectId: string): Promise<ProjectFields> {
    type Field = { name?: string; id?: string; dataType?: string; options?: { id: string; name: string }[] };
    const read = async () => {
      const d = await this.user<{ node: { id?: string; fields: Page<Field> } | null }>(email, FIELDS, { id: projectId });
      if (!d.node?.id) throw new CommandError("GitHub can't find that Project", 404);
      const { nodes, pageInfo } = d.node.fields;
      // Otherwise a field we can't see would look missing.
      if (pageInfo.hasNextPage || nodes.includes(null)) throw new CommandError("GitHub hid some of the Project's fields", 424);
      return nodes.find((f) => f?.name === "Priority") ?? undefined;
    };
    let priority = await read();
    if (!priority) {
      await this.user(email, `mutation($p: ID!) { createProjectV2Field(input: {projectId: $p, dataType: SINGLE_SELECT, name: "Priority", singleSelectOptions: [
        {name: "P0", color: RED, description: ""}, {name: "P1", color: ORANGE, description: ""}, {name: "P2", color: GRAY, description: ""}]}) { clientMutationId } }`, { p: projectId });
      priority = await read();
    }
    const options = Object.fromEntries((priority?.options ?? []).map((o) => [o.name, o.id]));
    if (!priority?.id || PRIORITIES.some((p) => !options[p])) {
      throw new CommandError("the Project's Priority field must be a single select with the options P0, P1 and P2");
    }
    return { priority: { id: priority.id, options: options as Record<Priority, string> } };
  }

  /** Adding an issue that is already there returns its existing item. */
  async addItem(email: string, projectId: string, issueId: string): Promise<string> {
    const d = await this.user<{ addProjectV2ItemById: { item: { id: string } } }>(email,
      `mutation($p: ID!, $c: ID!) { addProjectV2ItemById(input: {projectId: $p, contentId: $c}) { item { id } } }`, { p: projectId, c: issueId });
    return d.addProjectV2ItemById.item.id;
  }

  async deleteItem(email: string, projectId: string, itemId: string): Promise<void> {
    await this.user(email, `mutation($p: ID!, $i: ID!) {
      deleteProjectV2Item(input: {projectId: $p, itemId: $i}) { clientMutationId } }`, { p: projectId, i: itemId });
  }

  async setFields(email: string, projectId: string, itemId: string, fields: ProjectFields, v: { priority?: Priority }): Promise<void> {
    const set = (field: string, value: object) => this.user(email,
      `mutation($p: ID!, $i: ID!, $f: ID!, $v: ProjectV2FieldValue!) {
        updateProjectV2ItemFieldValue(input: {projectId: $p, itemId: $i, fieldId: $f, value: $v}) { clientMutationId } }`,
      { p: projectId, i: itemId, f: field, v: value });
    if (v.priority) await set(fields.priority.id, { singleSelectOptionId: fields.priority.options[v.priority] });
  }

  /** Move an item right after another one, or to the top. */
  async moveItem(email: string, projectId: string, itemId: string, afterId?: string): Promise<void> {
    await this.user(email, `mutation($p: ID!, $i: ID!, $a: ID) {
      updateProjectV2ItemPosition(input: {projectId: $p, itemId: $i, afterId: $a}) { clientMutationId } }`,
    { p: projectId, i: itemId, a: afterId ?? null });
  }
}

interface RestIssue {
  id: number; node_id: string; number: number; title: string; body: string | null; state: string; created_at: string;
  user: { login: string } | null; labels: (string | { name?: string })[]; pull_request?: unknown;
  parent_issue_url?: string | null;
}

const repoOfUrl = (url: string): string => url.split("/repos/")[1]!.split("/").slice(0, 2).join("/");

function fromRest(repo: string, i: RestIssue): OpenIssueData {
  return {
    id: i.node_id, databaseId: i.id, repo, number: i.number, title: i.title, body: i.body ?? "",
    labels: i.labels.map((l) => (typeof l === "string" ? l : l.name ?? "")).filter(Boolean),
    author: i.user?.login ?? "ghost", created: i.created_at,
    ...(i.parent_issue_url ? { parent: refOf(repoOfUrl(i.parent_issue_url), Number(i.parent_issue_url.split("/").pop())) } : {}),
  };
}

function toIssue(n: IssueNode, found: { item: ItemNode; position: number } | undefined): PlanIssueData {
  const deps = n.blockedBy.nodes.filter((d) => d !== null);
  const blockedBy: Dependency[] = deps.map((d) => ({ ref: refOf(d.repository.nameWithOwner, d.number), closed: closedOf(d) }));
  const priority = PRIORITIES.find((p) => p === found?.item.priority?.name);
  const repo = n.repository.nameWithOwner;
  return {
    ref: refOf(repo, n.number), id: n.id, databaseId: Number(n.fullDatabaseId), repo, number: n.number,
    title: n.title, body: n.body, blockedBy, closed: closedOf(n),
    // Dependencies in repositories the App can't see are counted but not listed.
    complete: deps.length === n.blockedBy.totalCount,
    priority: priority ?? "P2",
    position: found?.position ?? Number.MAX_SAFE_INTEGER,
    itemId: found?.item.id,
    author: loginOf(n.author) ?? "ghost", created: n.createdAt,
    editor: loginOf(n.editor), edited: n.lastEditedAt ?? undefined,
  };
}
