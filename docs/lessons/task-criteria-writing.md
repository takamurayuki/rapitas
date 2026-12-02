# Writing task criteria

Every entry here is a way a task's acceptance criteria let a wrong
implementation pass, or kept a right one from finishing. They apply to anyone
who files tasks or answers an agent's questions: the operator, the supervisor,
and Rapi once it takes over that role (task 1603).

---

## Define success by what was confirmed, not by what did not fail

Task 1576 (stop every dev process on tray Quit) was bounced four times between
2026-11-30 and 2026-12-02, and every bounce had the same shape: the stop
reported success while something was still running.

| Bounce | What counted as success while a process survived                                       |
| ------ | -------------------------------------------------------------------------------------- |
| 1      | A failed delete skipped the later steps                                                |
| 2      | Ports 3000 and 3001 were free, so the stop returned 0                                  |
| 3      | A descendant that was refused or failed to stop was folded into "killed"               |
| 4      | A PID file that could not be read (permissions, bad JSON, I/O) was treated as "absent" |

The criterion the supervisor wrote said only "confirm ports 3000 and 3001 are
released". That allowed "no failure found means success", and every path not
yet recognised as a failure became a success. The diff review then found those
paths one at a time.

The fix was to turn the definition around: success only when every target was
confirmed stopped or confirmed absent, and the ports are free. Anything that
could not be confirmed is a failure.

> For a task whose point is "every target was handled" (stop, delete, clean
> up, verify, reconcile), write the criterion as "success only when every
> target was confirmed ...; anything that could not be confirmed is a
> failure". Fix the outcomes in a table test, one row per case with its
> expected result, and name the legitimate exceptions in the table (for 1576,
> a PID reused by another process is left alone and counts as success).
> Require one test that goes through the production entry point and the
> production reader, not only a fake that throws.

## A criterion that reaches production must say what it may not touch

The rewrite above added "one test goes through the production `--stop`". It
did not say that the test must stay away from the running stack. The
implementer wired a test through the real CLI branch, the stop sent
`/agents/shutdown` to port 3001, and the live backend shut down with exit
code 0 (2026-12-02 19:10). The dev stack reads exit 0 as a requested stop and
does not restart it, so auto-run stood still for about 30 minutes and the
implementer's own run was cancelled with it.

> When a criterion asks a test to go through a production entry point that
> stops, deletes or sends something, name the isolation in the same criterion:
> which dependencies are fakes or OS-assigned ports, which real resources
> (ports 3000 and 3001, the running `dev.js`, the live database) it must not
> touch, and a guard that fails the test if it tries. Say also that the real
> command is not to be run by hand.

## Repeated runs must fit inside the phase time limit

Task 1693's criterion asked for a whole test file to be run 30 times. Each run
took minutes, so the verifier hit its 30-minute limit four times in a row and
held a slot for about two hours (2026-12-02).

> When a criterion asks for repetition, narrow it to one test (`-t`) and make
> sure count times duration fits well inside the phase limit.

## A question's answer does not change the criteria

When the supervisor answered an implementer's question in a way that changed
what "done" meant, the task's acceptance criteria still held the old text.
The requirement replan judged the revised plan against the old criteria,
called it a weakening, and blocked the task (1683, 2026-12-01).

> If an answer changes what the task must deliver, update the acceptance
> criteria in the same step (`PATCH /tasks/:id` with
> `expectedCriteriaRevision`). An answer only feeds the next plan.
