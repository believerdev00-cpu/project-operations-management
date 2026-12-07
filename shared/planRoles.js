// Who is a monthly plan's Project Manager.
//
// The Project Manager is the one person who works an approved month: plans its
// weeks, asks for each week's money, records the days, their costs and their
// evidence, and hands in the month-end report. It is a property of the PROJECT
// the month is filed under, not of the operation:
//
//   - the plan must be linked to a project. A month with no project has no
//     Project Manager, so nobody works it until the Director links one -- money
//     asked for against "no project" could not be traced to any project;
//   - the manager the Director named on the plan is its Project Manager;
//   - when nobody is named, the manager of the plan's project is.
//
// Never the Director (they approve), never the General Manager (they oversee),
// never a team member or partner, and never another manager of the same
// operation -- not even one covering every operation -- who is not that
// project's manager.
//
// Shared by the API and the browser so the buttons the screen draws and the
// checks the server makes are the same rule. The plan is the API's JSON shape
// (managerId, projectId, projectManagerId); the server maps its row onto it.
// Whether the account may read the plan's operation at all is the server's
// separate check (canReadPlan) -- the browser only ever holds plans it may read.

export function isPlanProjectManager(user, plan) {
  if (!user || !plan || user.role !== 'manager') return false;
  if (!plan.projectId) return false;
  const me = Number(user.id);
  if (plan.managerId !== null && plan.managerId !== undefined) return Number(plan.managerId) === me;
  return plan.projectManagerId !== null && plan.projectManagerId !== undefined
    && Number(plan.projectManagerId) === me;
}
