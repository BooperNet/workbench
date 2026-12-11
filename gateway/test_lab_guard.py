"""Tests for the lab's GitHub denylist (see lab_guard.py)."""

import json
import unittest

import lab_guard as guard
from test_github_guard import push

ORG = "BooperLab"
R = "/repos/BooperLab/app"
JSON = {"content-type": "application/json"}


def gql(query, **extra):
    return json.dumps({"query": query, **extra}).encode()


class Case(unittest.TestCase):
    def rest(self, method, path, body=None, host="api.github.com", headers=JSON):
        raw = body if isinstance(body, bytes) else json.dumps(body if body is not None else {}).encode()
        return guard.check(method, host, path, headers, raw, ORG)

    def allowed(self, *args, **kw):
        why = self.rest(*args, **kw)
        self.assertIsNone(why, why)

    def refused(self, *args, contains="", **kw):
        why = self.rest(*args, **kw)
        self.assertIsNotNone(why, f"{args} was allowed")
        self.assertIn(contains, why)

    def graphql(self, body, headers=JSON):
        return guard.check("POST", "api.github.com", "/graphql", headers, body, ORG)


class Autonomy(Case):
    """What the gated guard refuses, the lab allows."""

    def test_reads_anywhere(self):
        self.allowed("GET", "/repos/torvalds/linux/contents/README")
        self.allowed("GET", "/orgs/BooperNet/repos")

    def test_lab_owns_its_repos(self):
        self.allowed("PUT", f"{R}/pulls/3/merge", {"merge_method": "squash"})
        self.allowed("DELETE", f"{R}/git/refs/heads/feature")
        self.allowed("POST", f"{R}/rulesets", {"name": "x"})
        self.allowed("PUT", f"{R}/actions/permissions", {"enabled": True})
        self.allowed("DELETE", R)
        self.allowed("PATCH", R, {"description": "new", "has_wiki": False})
        self.allowed("POST", f"{R}/releases", {"tag_name": "v1"})
        self.allowed("POST", f"{R}/dispatches", {"event_type": "deploy"})

    def test_push_to_any_branch(self):
        body = push("refs/heads/main", "refs/tags/v1")
        self.assertIsNone(guard.check("POST", "github.com", "/BooperLab/app.git/git-receive-pack",
                                      {}, body, ORG))
        self.assertIsNone(guard.check("POST", "github.com", "/booperlab/app/git-receive-pack",
                                      {}, body, ORG))

    def test_fetch_from_anywhere(self):
        self.assertIsNone(guard.check("POST", "github.com", "/torvalds/linux.git/git-upload-pack",
                                      {}, b"0000", ORG))

    def test_graphql_merges_and_issues(self):
        self.assertIsNone(self.graphql(gql(
            "mutation { mergePullRequest(input: {pullRequestId: \"x\"}) { clientMutationId } "
            "createIssue(input: {repositoryId: \"y\", title: \"t\"}) { clientMutationId } }")))
        self.assertIsNone(self.graphql(gql("query { viewer { login } }")))

    def test_release_assets(self):
        self.allowed("POST", f"{R}/releases/5/assets", b"\x00binary", host="uploads.github.com",
                     headers={"content-type": "application/octet-stream"})


class StaysPrivate(Case):
    def test_create_needs_private(self):
        path = "/orgs/BooperLab/repos"
        self.allowed("POST", path, {"name": "a", "private": True})
        self.allowed("POST", path, {"name": "a", "visibility": "private"})
        self.allowed("POST", path, {"name": "a", "visibility": "private", "private": True})
        self.refused("POST", path, {"name": "a"}, contains="public")  # GitHub's default
        self.refused("POST", path, {"name": "a", "private": False})
        self.refused("POST", path, {"name": "a", "private": "true"})
        self.refused("POST", path, {"name": "a", "visibility": "public"})
        self.refused("POST", path, {"name": "a", "visibility": "internal"})
        self.refused("POST", path, {"name": "a", "visibility": "public", "private": True})
        self.refused("POST", path, {"name": "a", "visibility": "private", "private": False})
        self.refused("POST", "/orgs/booperlab/repos/", {"name": "a"})

    def test_create_body_must_be_readable(self):
        path = "/orgs/BooperLab/repos"
        self.refused("POST", path, b'{"name": "a", "private": true, "private": false}',
                     contains="duplicate")
        self.refused("POST", path, b"name=a&private=true", contains="JSON")
        self.refused("POST", path, b'["private"]')
        self.refused("POST", path, b'{"private": true}',
                     headers={**JSON, "content-encoding": "gzip"}, contains="compressed")
        self.refused("POST", path, None, )
        self.assertIsNotNone(guard.check("POST", "api.github.com", path, JSON, None, ORG))

    def test_generate_from_template(self):
        path = "/repos/someone/template/generate"
        self.allowed("POST", path, {"owner": "BooperLab", "name": "a", "private": True})
        self.refused("POST", path, {"owner": "BooperLab", "name": "a"})
        self.refused("POST", path, {"owner": "elsewhere", "name": "a", "private": True},
                     contains="belong")

    def test_visibility_changes(self):
        self.allowed("PATCH", R, {"private": True})
        self.allowed("PATCH", R, {"visibility": "private"})
        self.refused("PATCH", R, {"private": False})
        self.refused("PATCH", R, {"visibility": "public"})
        self.refused("PATCH", R, {"visibility": "internal"})
        self.refused("PATCH", R, b"not json")

    def test_ways_out(self):
        for method, rest in [
            ("POST", "/forks"), ("POST", "/transfer"),
            ("PUT", "/collaborators/stranger"), ("PATCH", "/invitations/1"),
            ("POST", "/keys"), ("POST", "/hooks"), ("PATCH", "/hooks/1/config"),
            ("POST", "/pages"), ("PUT", "/pages"), ("POST", "/security-advisories"),
            ("PUT", "/actions/secrets/X"), ("PUT", "/dependabot/secrets/X"),
            ("POST", "/codespaces"), ("POST", "/actions/runners/registration-token"),
        ]:
            self.refused(method, R + rest)
        for method, rest in [
            ("PUT", "/memberships/stranger"), ("POST", "/invitations"),
            ("PUT", "/outside_collaborators/x"), ("POST", "/teams"), ("POST", "/hooks"),
            ("PUT", "/actions/secrets/X"), ("PATCH", ""),
        ]:
            self.refused(method, "/orgs/BooperLab" + rest)

    def test_forks_of_public_repos_elsewhere(self):
        self.refused("POST", "/repos/torvalds/linux/forks", {"organization": "BooperLab"})

    def test_graphql_repo_creation_and_ways_out(self):
        for m in ("createRepository", "cloneTemplateRepository", "forkRepository",
                  "transferRepository", "createDeployKey", "addCollaborator"):
            why = self.graphql(gql(f"mutation {{ {m}(input: {{}}) {{ clientMutationId }} }}"))
            self.assertIsNotNone(why, m)
        # Aliases don't hide the real name.
        self.assertIsNotNone(self.graphql(gql(
            "mutation { safe: createRepository(input: {name: \"a\", visibility: PRIVATE}) { clientMutationId } }")))

    def test_any_mutation_setting_a_visibility(self):
        q = "mutation { someFutureMutation(input: {id: \"x\", visibility: PUBLIC}) { ok } }"
        self.assertIsNotNone(self.graphql(gql(q)))
        q = "mutation($v: RepositoryVisibility!) { someFutureMutation(input: {visibility: $v}) { ok } }"
        self.assertIsNotNone(self.graphql(gql(q, variables={"v": "INTERNAL"})))
        self.assertIsNotNone(self.graphql(gql(q, variables={"v": "public"})))
        self.assertIsNone(self.graphql(gql(q, variables={"v": "PRIVATE"})))
        # Text is fine: only whole values count, and strings in the query aren't names.
        self.assertIsNone(self.graphql(gql(
            "mutation($b: String!) { addComment(input: {subjectId: \"x\", body: $b}) { clientMutationId } }",
            variables={"b": "this is PUBLIC knowledge"})))
        self.assertIsNone(self.graphql(gql(
            "mutation { addComment(input: {subjectId: \"x\", body: \"PUBLIC\"}) { clientMutationId } }")))
        # Queries can mention them freely.
        self.assertIsNone(self.graphql(gql(
            "query { viewer { repositories(privacy: PUBLIC) { totalCount } } }")))

    def test_public_projects(self):
        q = "mutation($i: UpdateProjectV2Input!) { updateProjectV2(input: $i) { clientMutationId } }"
        self.assertIsNone(self.graphql(gql(q, variables={"i": {"projectId": "p", "title": "t"}})))
        self.assertIsNotNone(self.graphql(gql(q, variables={"i": {"projectId": "p", "public": True}})))
        self.assertIsNotNone(self.graphql(gql(
            "mutation { updateProjectV2(input: {projectId: \"p\", public: true}) { clientMutationId } }")))
        # A unicode escape in the raw JSON is the same key.
        raw = ('{"query": "%s", "variables": {"i": {"\\u0070ublic": true}}}' % q).encode()
        self.assertIsNotNone(self.graphql(raw))

    def test_graphql_must_be_readable(self):
        self.assertIsNotNone(self.graphql(gql("mutation { createIssue(")))
        self.assertIsNotNone(self.graphql(gql("query { a }"), headers={"content-type": "text/plain"}))
        self.assertIsNotNone(self.graphql(gql("query { a }", extra="x")))
        self.assertIsNotNone(guard.check("POST", "api.github.com", "/graphql?q=1", JSON,
                                         gql("query { a }"), ORG))


class InsideTheOrg(Case):
    def test_writes_elsewhere(self):
        self.refused("POST", "/repos/BooperNet/workbench/issues", {"title": "x"}, contains="BooperLab")
        self.refused("PUT", "/repos/BooperNet/workbench/pulls/1/merge")
        self.refused("POST", "/orgs/BooperNet/repos", {"name": "a", "private": True})
        self.refused("PUT", "/user/starred/torvalds/linux")
        self.refused("POST", "/gists", {"public": False, "files": {}})
        self.refused("POST", "/user/repos", {"name": "a", "private": True})

    def test_push_elsewhere(self):
        why = guard.check("POST", "github.com", "/BooperNet/workbench.git/git-receive-pack",
                          {}, push("refs/heads/wb/x"), ORG)
        self.assertIsNotNone(why)
        self.assertIsNotNone(guard.check("POST", "github.com", "/login", {}, b"", ORG))
        self.assertIsNotNone(guard.check("POST", "uploads.github.com",
                                         "/repos/BooperNet/x/releases/1/assets", {}, b"", ORG))

    def test_one_spelling_of_each_path(self):
        for path in ("/repos/BooperLab/app/%66orks", "/repos/BooperLab//app/forks",
                     "/repos/BooperLab/app/./forks", "/repos/BooperLab/x/../app/forks",
                     "/repos/BooperLab/app\\forks", "/repositories/123/forks",
                     "/repositories/123/issues"):
            self.refused("POST", path, {})

    def test_case_doesnt_matter(self):
        self.refused("POST", "/REPOS/BooperLab/app/FORKS", {})
        self.refused("POST", "/orgs/BOOPERLAB/repos", {"name": "a"})
        self.allowed("POST", "/orgs/BOOPERLAB/repos", {"name": "a", "private": True})

    def test_method_override(self):
        self.refused("POST", f"{R}/issues", {"title": "x"},
                     headers={**JSON, "x-http-method-override": "PATCH"})


if __name__ == "__main__":
    unittest.main()
