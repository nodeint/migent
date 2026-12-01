# P1 review

- Verdict — revise.
- Scope — P1 on `refactor/175-verification-plugin` at base HEAD `f256e8860162057cd47c24e4622a6e7838ad277d`.
  The merge base with `origin/next` remains `2992919`. P1 has no earlier phase dependencies. The combined diff
  contains five new test files and one modified test fixture. It contains no production changes or deletions.

## Required correction

### Wait for child exit before testing the survival check

- Location — `integration/verify-repair-kill.integration.test.ts:233`. The survival check is at line 88 and the
  POSIX signal is sent at line 39.
- Evidence — The negative test expects the survival check to report a killed bystander, but its cleanup callback
  only sends `SIGKILL` and returns. The helper immediately checks the PID with signal 0. On POSIX, the child can
  still be observable before it exits and is reaped. A local Linux probe that sent `SIGKILL` and immediately
  checked signal 0 still observed the child in 30 of 30 trials. It then waited for each test child to exit.
- Impact — The new negative case can resolve successfully and fail the integration suite on Linux or macOS
  even though the child is subsequently terminated. The repository requires tests to work on both platforms.
- Required correction — Make the negative case wait for the owned child's exit before running the survival check.
  Use a bounded exit wait and assert the specific survival failure. Keep the existing checks that the primary
  error surfaces and the remaining cleanup steps run when one step throws.

## Resolved finding

- Teardown now attempts each cleanup step independently and terminates the bystander even after a throwing
  step. The Windows test cases verify this behavior and preserve the primary error.

## Verification

- `pnpm test:integration -- --file verify-repair-kill` passed on Windows with four tests.
- Scoped ESLint passed on the five test files and the shared fixture. The combined, staged, and unstaged
  Git whitespace checks passed.
- The implementation stage reports 62 scoped unit tests and 35 related integration tests passed. The upstream
  verify report records a passing build. Those checks were not repeated during this review.
- The local Linux probe verified signal timing only. The full integration suite was not run on Linux or macOS.

## References

- P1 in `.migent/sessions/15/handoff/1/plan.md` and the prior findings in `0010-review_phase--attempt-03/artifacts/review.md`.
- Implementation and verify reports from `0011-implement_phase--attempt-08`.
