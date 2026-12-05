# Task 6c.1 cold review brief

Review the frozen diff against 4468b13 read-only. Read the agreed delta and the
contract's actual liquidation and interest calculations. Check the changed
parameters, dependent fixture literals, mathematical T1/T2 sweeps, T6 guardian
flow, and the single Solidity trap fixture. Find correctness, security or scope
regressions; do not ask for future 6c.2 features in this commit.

Expected values: 11 borrower bills, payroll950000, inflow1000000, rates440/485,
discount422, first payable300000 and refinance payable250000. Delete only the
unused billSecondsPerDay constant. Keep the global floor7500, gamma, margin8000,
haircut2%, threshold99%, production contracts and starter gate/constants intact.

T1 must use the strict contract liquidation boundary independently of the bot's
post-call decision, across discounts300..600 step25, remaining bill days0..91,
and loan days0..30. Count the spare bill at full sale value. T2 pledges all11
against principal alone. T6 must show four bills for300000, six for550036 on
day1, and all11 free after repayment. Dependent mock changes must preserve the
original race, approval, hold and recovery assertion paths.

Return findings with severity and exact source location, or APPROVE with limits.
Do not edit files, run tests/builds, read private configuration/state, sign on a
real network, push, deploy or submit. Root runs the full serial gates and commits.
One builder only; this independent review does not create a second build lane.
