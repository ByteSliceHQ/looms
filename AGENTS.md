# Agent instructions

## Commits

Every commit must follow the [Conventional Commits](https://www.conventionalcommits.org/)
specification:

```text
<type>(optional-scope): <imperative summary>
```

Use one of these types: `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`,
`revert`, `style`, or `test`.

- Keep the summary concise, lowercase, and free of a trailing period.
- Use `feat` for new user-facing behavior and `fix` for user-facing bug fixes.
- Use `!` before the colon and a `BREAKING CHANGE:` footer for breaking changes.
- Do not create commits such as `Update files`, `WIP`, or `Release package`.
- Give pull requests a Conventional Commit title so squash merges remain compliant.
- Run the repository's verification commands before committing.

## Standards

What a change is reviewed against. Judge code by what it does, not by what its comments or docs say
it does.

### Design

1. **Every package earns its place.** A package or entry point exists because someone installs or
   replaces it on its own. _Fails when_ two are always used and changed together.
2. **One owner per fact.** The log is the record; state, projections and views are derived from it
   and can be rebuilt. _Fails when_ two stores have to be kept in step by hand.
3. **Dependencies point one way:** modules and adapters depend on the runtime, and the runtime on
   core. _Fails when_ core or the runtime knows a module, a vendor or a host by name.
4. **Remote calls expect failure.** Each has a deadline and a retry policy that matches whether it
   can be repeated. _Fails when_ a store, queue, model or child-run call can hang without end.
5. **Work finishes or says why.** Effects are idempotent and bounded, and every run reaches an end
   someone can see, whatever order its events arrive in. _Fails when_ a run can wait forever, or
   fails without an event that says so.

### State

6. **Reads cost a fixed amount of work.** _Fails when_ a read replays a whole log or asks once per
   item where a snapshot, an index or one query would do.
7. **Authority is structural.** Access is decided in one place that a route cannot skip. _Fails
   when_ each handler has to remember a check.
8. **Growth is bounded.** Run state, snapshots, logs and in-memory maps have a limit. _Fails when_ a
   long run costs more with every event.

### Code

9. **One concept, one implementation.** _Fails when_ there are copies, an old and a new path both
   live, or two names for one thing.
10. **Deep modules, small interfaces.** A module hides a decision and has one reason to change.
    _Fails when_ a layer only passes through, or an option is never varied.
11. **Nothing superseded stays.** Remove what a change replaces in that change. A public feature is
    removed only as a documented breaking release. _Fails when_ internal code is reached only from
    tests.
12. **Parse at the edge, trust inside.** Wrong states cannot be written down. _Fails when_ a status
    is free text, two booleans have to agree, or the same check is repeated at each layer.
13. **One way to do each ordinary thing:** errors, config, ids, time, logging and retries.

### Confidence and operation

14. **Tests prove behaviour cheaply.** Reducers and decisions are pure and tested directly. Changes
    to runs, children, timers or cancellation are tested with events in more than one order and
    delivered twice. _Fails when_ a test checks a mock, or never runs in CI.
15. **Operable by someone who did not write it.** Runs can be traced and inspected, and a host can
    upgrade without an order known only from memory.
16. **Docs state what is.** _Fails when_ a page describes an old design as current, or a comment
    tells history.

### Rules that follow from them

- **A failed read is not an answer.** A read has three results: found, not there, could not tell.
  The third never deletes, creates, retries or marks something finished.
- **An install pays only for what it uses.** An adapter's vendor library is an optional peer, not a
  dependency of everyone.
- **Slim the code, keep the features.** Looms is used by others. A simplification keeps the public
  API and its behaviour, or it is a breaking change and says so.

Before opening a pull request, read your diff against these. In the description, name any standard
the change leaves worse and why, and say what it removed.
