#!/usr/bin/env python3
# Copy of omp-discord-bot scripts/fm_review.py at 4c67e36b895f8fd25bfb1435a7a5a3b420d40f94 (card safo-review-sha-ci-mr). Do not edit here.
"""Review freshness check (card safo-review-sha-gate; flow.md step 6 "Fresh-context review").

The fresh-context code review must name the head it reviewed: `Agent review: <head SHA>`. The check passes only
when that SHA is the shipped head, or when the shipped head holds the same changes (a clean rebase: equal patch-ids).
A job without code to review writes `Agent review: none (<reason>)` instead.

Users:
- `fm receipt <card> done` (Flow: full): needs an `--evidence "Agent review: <sha>"` item; the SHA is checked against
  HEAD of the directory where fm runs (the job worktree). A SHA that is no commit there is refused; a directory
  that is no git checkout gives a warning only.
  Kill switch: FM_REVIEW_GATE=0.
- CI with a PR/MR body:
    python3 fm_review.py check-body --head "$HEAD_SHA" --body-file body.md [--draft]
    python3 fm_review.py check-body --github-event      # GitHub Actions pull_request event payload (no token)
    python3 fm_review.py check-body --gitlab-mr         # GitLab MR pipeline: reads the MR live through the API
  Exit 0 = the latest `Agent review:` line names the head (or the PR is a draft), 1 = missing or stale, 2 = usage.
  --gitlab-mr (card safo-review-sha-ci-mr): reads the MR with CI_JOB_TOKEN when the job runs, so a retried job sees
  an edited description; an API failure exits 1. A draft MR is checked like a ready one: GitLab starts no pipeline
  when a draft is marked ready, so a draft pass would stay. The head is CI_MERGE_REQUEST_SOURCE_BRANCH_SHA
  (merged-results pipelines) or CI_COMMIT_SHA.
- `python3 fm_review.py line [dir]` prints the line for HEAD of dir.

Stdlib only, one file, so other repos can copy it into their CI.
"""
import json
import os
import re
import subprocess
import sys

# A review line starts a line (after list, quote or emphasis marks), so prose such as "fresh agent review: clean"
# inside another evidence item is no review line.
LINE_RX = re.compile(r"(?im)^[ \t>*_+-]*agent[ \t]+review\**[ \t]*:[ \t]*\**[ \t]*`?([^\r\n]*)")
SHA_RX = re.compile(r"^([0-9a-fA-F]{7,64})(?![0-9a-zA-Z])")
NONE_RX = re.compile(r"^(?:none|not needed)[ \t]*\(([^()\r\n]*)\)", re.I)  # linear; reason length checked below
MIN_REASON = 8
FULL_SHA_RX = re.compile(r"^(?:[0-9a-f]{40}|[0-9a-f]{64})$")
CAP = 50  # commits or merges scanned; more than that is not a single job's change: review the shipped head
FORMAT_HELP = ('`--evidence "Agent review: <head SHA>"` after a fresh-context review of the head you ship '
               '(print it with `python3 ~/.local/share/omp-discord-bot-live/current/scripts/fm_review.py line`), '
               'or `--evidence "Agent review: none (<reason>)"` when the job has no code diff to review')


def reviews(text):
    """[(kind, value)] for each `Agent review:` line in text; kind is sha, none or bad."""
    out = []
    for m in LINE_RX.finditer(str(text or "")):
        val = m.group(1).strip().strip("`*_ ")
        s = SHA_RX.match(val)
        if s:
            out.append(("sha", s.group(1).lower()))
            continue
        n = NONE_RX.match(val)
        why = n.group(1).strip() if n else ""
        out.append(("none", why) if len(why) >= MIN_REASON else ("bad", val[:80]))
    return out


def latest(texts):
    """The last valid `Agent review:` entry over texts (a str or a list); the last bad one when none is valid; None."""
    found = []
    for t in [texts] if isinstance(texts, str) else list(texts or []):
        found += reviews(t)
    valid = [e for e in found if e[0] != "bad"]
    return (valid or found or [None])[-1]


# ---------- git ----------
# Plumbing only (diff-tree, merge-tree, apply on a temporary index): porcelain `git diff` follows the user's
# diff.external / textconv settings, which once made every change look empty (review round 2).

def _git(repo, *args, inp=None):
    # surrogateescape: any bytes in paths or messages pass through unchanged.
    r = subprocess.run(["git", "-C", repo, *args], input=inp, capture_output=True, encoding="utf-8",
                       errors="surrogateescape", timeout=60)
    return r.stdout.strip() if r.returncode == 0 else None


def resolve(repo, rev):
    return _git(repo, "rev-parse", "--verify", "--quiet", f"{rev}^{{commit}}")


def _tree(repo, c):
    return _git(repo, "rev-parse", "--verify", "--quiet", f"{c}^{{tree}}")


def _parents(repo, c):
    return (_git(repo, "rev-list", "--parents", "-n", "1", c) or "").split()[1:]


def _empty(repo, c):
    """True for a non-merge commit that changes nothing (same tree as its parent), e.g. a CI retrigger."""
    ps = _parents(repo, c)
    return len(ps) == 1 and _tree(repo, c) == _tree(repo, ps[0])


def _is_ancestor(repo, a, b):
    return _git(repo, "merge-base", "--is-ancestor", a, b) is not None


def _patch_id(repo, a, b):
    """Stable patch-id of the change a..b (a None = b's own change), or "empty". Default context lines: a moved line
    is another patch, so a review of the old place does not cover the new one (review round 2)."""
    args = ["diff-tree", "-p", "--full-index", "--no-ext-diff", "--no-textconv", "--no-color"]
    diff = _git(repo, *args, "--root", b) if a is None else _git(repo, *args, a, b)
    if diff is None:
        return None
    if not diff.strip():
        return "empty"
    pid = _git(repo, "patch-id", "--verbatim", inp=diff + "\n")
    return pid.split()[0] if pid else None


def _commit_pid(repo, c, cache):
    if c not in cache:
        ps = _parents(repo, c)
        cache[c] = _patch_id(repo, ps[0] if ps else None, c) or "?"
    return cache[c]


def _own_merge(repo, m, reviewed):
    """True when merge m adds work of this job: a hand edit or conflict fix (the tree is not git's automatic merge of
    its parents), or a merged branch built on the reviewed work. A clean merge of main brings other jobs' work."""
    ps = _parents(repo, m)
    if len(ps) != 2:
        return True
    auto = _git(repo, "merge-tree", "--write-tree", ps[0], ps[1])  # None on a conflict (exit 1)
    if not auto or auto.split()[0] != _tree(repo, m):
        return True
    return _is_ancestor(repo, reviewed, ps[1])


def _merge_problem(repo, rng, reviewed):
    merges = (_git(repo, "rev-list", "--first-parent", "--merges", f"--max-count={CAP + 1}", rng) or "").split()
    if len(merges) > CAP:
        return f"more than {CAP} merges after the review; review the shipped head"
    for m in merges:
        if _own_merge(repo, m, reviewed):
            return (f"merge {m[:7]} after the review has changes of its own (a conflict fix, a hand edit, or a "
                    "branch built on the reviewed work)")
    return None


def freshness(repo, reviewed, head):
    """(fresh, detail): does head hold exactly the changes that were reviewed at `reviewed`? Fails closed.

    Fresh: the same SHA; only empty commits or automatic merges of other work after it; a clean rebase (the newest
    non-empty commits have the reviewed commits' patch-ids); or a squash (the newest commits together have the patch-id
    of the whole reviewed change). Automatic merges of other work above the stack are allowed.
    Known false refusals (fix: review HEAD again): a rebase over an edit of main next to the job's lines, and a
    checkout fast-forwarded to main after a PR merge. Known false passes: a clean merge of a side branch that does not
    contain the reviewed work, and an extra commit moved under the rebased stack."""
    if reviewed == head:
        return True, "the reviewed SHA is HEAD"
    base = _git(repo, "merge-base", reviewed, head)
    if base == reviewed:
        line = (_git(repo, "rev-list", "--first-parent", "--no-merges", f"--max-count={CAP + 1}",
                     f"{reviewed}..{head}") or "").split()
        if len(line) > CAP:
            return False, f"more than {CAP} commits after the reviewed SHA; review the shipped head"
        later = [c for c in line if not _empty(repo, c)]
        if later:
            return False, f"{len(later)} commit(s) after the reviewed SHA, newest {later[0][:7]}"
        bad = _merge_problem(repo, f"{reviewed}..{head}", reviewed)
        return (False, bad) if bad else (True, "only empty commits or automatic merges after the reviewed SHA")
    if base is None:
        return False, "the reviewed SHA and HEAD share no history"
    cache = {}
    raw = (_git(repo, "rev-list", "--no-merges", f"--max-count={CAP + 1}", f"{base}..{reviewed}") or "").split()
    if len(raw) > CAP:
        return False, f"more than {CAP} reviewed commits; review the shipped head"
    own = [c for c in raw if not _empty(repo, c)]
    if not own:
        return False, "the reviewed SHA holds no own changes"
    if len(own) > CAP:
        return False, f"more than {CAP} reviewed commits; review the shipped head"
    line = (_git(repo, "rev-list", "--first-parent", "--no-merges", f"--max-count={CAP + len(own)}", head)
            or "").split()
    top = [c for c in line if not _empty(repo, c)][:len(own)]
    if not top:
        return False, "HEAD has no commits to compare"
    want = sorted(_commit_pid(repo, c, cache) for c in own)
    if len(top) == len(own) and "?" not in want and sorted(_commit_pid(repo, c, cache) for c in top) == want:
        bad = _merge_problem(repo, f"{top[-1]}..{head}", top[-1])
        return (False, bad) if bad else (True, f"clean rebase of {len(own)} reviewed commit(s)")
    # Squash: the top j commits together carry the whole reviewed change (compared up to top[0], so automatic
    # merges of main above the stack do not count as changed code).
    combined = _patch_id(repo, base, reviewed)
    for j in range(1, len(top) + 1):
        ps = _parents(repo, top[j - 1])
        if not ps or not combined:
            break
        if _patch_id(repo, ps[0], top[0]) == combined:
            bad = _merge_problem(repo, f"{top[j - 1]}..{head}", top[j - 1])
            return (False, bad) if bad else (True, f"the reviewed change, squashed into {j} commit(s)")
    return False, "HEAD changes differ from the reviewed commits (new commits, moved code, or a rebase that changed code)"


# ---------- fm receipt gate ----------

def receipt_gate(evidence, cwd):
    """(refusal or None, [warnings]) for a Flow: full done receipt."""
    entry = latest(evidence)
    if entry is None:
        return (f"full flow: a done receipt needs the fresh-context review line (flow.md step 6): {FORMAT_HELP}.", [])
    kind, val = entry
    if kind == "bad":
        return (f"full flow: the review line `Agent review: {val}` names no commit SHA and no reason. Use {FORMAT_HELP}"
                f" (a reason has at least {MIN_REASON} characters).", [])
    if kind == "none":
        return None, [f"review not needed: {val}"]
    repo = _git(cwd, "rev-parse", "--show-toplevel")
    if not repo:
        return None, [f"review freshness not checked: {cwd} is not a git checkout"]
    reviewed = resolve(repo, val)
    if not reviewed:
        return (f"full flow: `Agent review: {val}` is not a commit in {repo} (the checkout where fm runs). Run "
                "`fm receipt` in the checkout that holds the reviewed head, or fix the SHA.", [])
    head = resolve(repo, "HEAD")
    if not head:
        return None, [f"review freshness not checked: no HEAD in {repo}"]
    ok, detail = freshness(repo, reviewed, head)
    if ok:
        return None, []
    return (f"full flow: the review is stale. `Agent review: {val}` names {reviewed[:7]}, but HEAD {head[:7]} in "
            f"{repo} differs: {detail}. Review HEAD again with a fresh-context reviewer, then send "
            f'`--evidence "Agent review: {head}"`.', [])


# ---------- CI body check ----------

def check_body(body, head, draft=False):
    """(exit code, message) for a PR/MR body: the latest `Agent review:` line must name the full head SHA."""
    head = str(head or "").strip().lower()
    if not FULL_SHA_RX.match(head):
        return 2, f"review check: the head SHA must have 40 (or 64) hex characters (got {head[:70]!r})"
    if draft:
        return 0, "review check: draft PR/MR, not enforced (it runs again when the PR/MR is ready)"
    entry = latest(body)
    if entry is None:
        return 1, (f"review check: no `Agent review: <head SHA>` line in the PR/MR description. After a fresh-context "
                   f"review of {head[:7]}, add the line `Agent review: {head}` and run this check again.")
    kind, val = entry
    if kind != "sha" or len(val) != len(head):
        return 1, (f"review check: the latest review line `Agent review: {val}` must name the full head SHA "
                   f"({head}).")
    if val != head:
        return 1, (f"review check: stale review. The latest review names {val[:7]}, but the head is {head[:7]}. Review "
                   f"the new commits, then replace the line with `Agent review: {head}`.")
    return 0, f"review check: the latest review names the head {head[:7]}"


def _github_event(path):
    """(body, head sha, draft) of a pull_request event; ValueError when the file is no event object."""
    with open(path, encoding="utf-8") as fh:
        ev = json.load(fh)
    if not isinstance(ev, dict):
        raise ValueError("the event file holds no JSON object")
    pr = ev.get("pull_request") or {}
    if not isinstance(pr, dict):
        raise ValueError("pull_request is no JSON object")
    head = pr.get("head") or {}
    return str(pr.get("body") or ""), str(head.get("sha") or "") if isinstance(head, dict) else "", bool(pr.get("draft"))


GITLAB_TIMEOUT = 15
RERUN_GITHUB = ("On GitHub that means: edit the PR description (the edit starts a new run). \"Re-run\" of this run "
                "reads the old description.")
RERUN_GITLAB = ("On GitLab that means: retry the `review-freshness` job of this MR pipeline (it reads the description "
                "when it runs). A new push changes the head, so the line must then name the new SHA.")


class _Usage(Exception):
    pass


def _gitlab_mr(env):
    """(body, head sha) of the MR of a GitLab MR pipeline, read with CI_JOB_TOKEN when the job runs.
    _Usage outside an MR pipeline; ValueError when the API cannot be read. The token is never printed."""
    import http.client
    import urllib.error
    import urllib.parse
    import urllib.request
    iid = env.get("CI_MERGE_REQUEST_IID", "")
    if env.get("CI_PIPELINE_SOURCE") != "merge_request_event" or not iid:
        raise _Usage("not an MR pipeline (CI_PIPELINE_SOURCE must be merge_request_event)")
    head = env.get("CI_MERGE_REQUEST_SOURCE_BRANCH_SHA") or env.get("CI_COMMIT_SHA", "")
    # The MR IID counts inside the MR's target project; for a fork MR, CI_PROJECT_ID is the fork.
    pid = env.get("CI_MERGE_REQUEST_PROJECT_ID") or env.get("CI_PROJECT_ID", "")
    api, tok = env.get("CI_API_V4_URL", "").rstrip("/"), env.get("CI_JOB_TOKEN", "")
    if not (api and pid and tok):
        raise _Usage("CI_API_V4_URL, CI_MERGE_REQUEST_PROJECT_ID (or CI_PROJECT_ID) or CI_JOB_TOKEN is missing")
    url = f"{api}/projects/{urllib.parse.quote(pid, safe='')}/merge_requests/{urllib.parse.quote(iid, safe='')}"
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"JOB-TOKEN": tok}),
                                    timeout=GITLAB_TIMEOUT) as r:
            mr = json.load(r)
    except urllib.error.HTTPError as e:
        raise ValueError(f"the GitLab API answered HTTP {e.code}") from None
    except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError) as e:
        raise ValueError(f"the GitLab API is not readable ({type(e).__name__})") from None
    if not isinstance(mr, dict):
        raise ValueError("the GitLab API answer is no JSON object")
    return str(mr.get("description") or ""), head


def main(argv):
    if not argv or argv[0] in ("-h", "--help"):
        print(__doc__)
        return 0 if argv else 2
    cmd, rest = argv[0], argv[1:]
    if cmd == "line":
        repo = rest[0] if rest else "."
        head = resolve(repo, "HEAD")
        if not head:
            print(f"no git HEAD in {repo}", file=sys.stderr)
            return 2
        print(f"Agent review: {head}")
        return 0
    if cmd != "check-body":
        print(f"unknown command {cmd!r}; use check-body or line", file=sys.stderr)
        return 2
    opts, flags, i = {}, set(), 0
    while i < len(rest):
        a = rest[i]
        if a in ("--draft", "--github-event", "--gitlab-mr"):
            flags.add(a)
            i += 1
        elif a in ("--head", "--body-file") and i + 1 < len(rest):
            opts[a] = rest[i + 1]
            i += 2
        else:
            print(f"unknown or incomplete option {a!r}", file=sys.stderr)
            return 2
    if "--gitlab-mr" in flags:
        try:
            # Drafts are checked like ready MRs: GitLab starts no pipeline when a draft is marked ready, so a draft
            # pass would stay green (and let auto-merge go) after that.
            (body, head), draft = _gitlab_mr(os.environ), False
        except _Usage as e:
            print(f"review check: {e}", file=sys.stderr)
            return 2
        except ValueError as e:
            print(f"review check: {e}. Retry the `review-freshness` job.", file=sys.stderr)
            return 1
    elif "--github-event" in flags:
        ev = os.environ.get("GITHUB_EVENT_PATH")
        if not ev or not os.path.isfile(ev):
            print("review check: GITHUB_EVENT_PATH is not set; not a GitHub Actions run", file=sys.stderr)
            return 2
        try:
            body, head, draft = _github_event(ev)
        except (OSError, ValueError) as e:
            print(f"review check: cannot read the GitHub event file: {e}", file=sys.stderr)
            return 2
        if not head:
            print("review check: not a pull_request event; nothing to check")
            return 0
    else:
        if "--head" not in opts or "--body-file" not in opts:
            print("check-body needs --head <sha> and --body-file <file> (or --github-event)", file=sys.stderr)
            return 2
        try:
            body = open(opts["--body-file"], encoding="utf-8", errors="replace").read()
        except OSError as e:
            print(f"review check: cannot read the body file: {e}", file=sys.stderr)
            return 2
        head, draft = opts["--head"], "--draft" in flags
    code, msg = check_body(body, head, draft)
    if code == 1:
        msg += " " + (RERUN_GITLAB if "--gitlab-mr" in flags else RERUN_GITHUB if "--github-event" in flags else "")
    print(msg.rstrip(), file=sys.stderr if code else sys.stdout)
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
