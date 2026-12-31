/** The summary of the pit that goes to Windup Dashboard, made from what the TV shows. */
import { progress, suggestBattery, type CrewState } from "./crew.ts";
import { matchName, nextMatch, sideOf, type EventData } from "./event.ts";
import type { PitStatus } from "./online.ts";
import { gradeRun, type PitTestState } from "./pitTest.ts";
import { readyTiles, verdict } from "./ready.ts";
import type { PitState } from "./state.ts";

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export function pitStatus(state: PitState, crew: CrewState, tests: PitTestState, event: EventData | null): PitStatus {
  const team = String(state.team);
  const m = event && nextMatch(event, team);
  const robot = verdict(state, readyTiles(state, crew, tests));
  const live = state.robot && !state.robot.fmsAttached ? state.robot.battery.name : null;
  const grade = tests.last && gradeRun(tests.last, tests.normals);
  const loans = (status: string) => crew.loans.filter((l) => l.status === status).length;
  return {
    at: state.now,
    robot: { tone: robot.tone, text: cut(robot.text, 200) },
    nextMatch: m ? { name: cut(matchName(m), 40), side: sideOf(m, team), queueAt: m.queueAt, startAt: m.startAt } : null,
    checklist: { label: cut(crew.run.label, 40), ...progress(crew.checklist, crew.run) },
    battery: {
      inRobot: cut(live ?? crew.batteries.find((b) => b.status === "robot")?.name ?? "", 60) || null,
      next: cut(suggestBattery(crew.batteries, state.now)?.name ?? "", 60) || null,
    },
    pitTest: grade && { text: grade.text, detail: cut(grade.detail, 200), at: tests.last!.at },
    loans: { out: loans("out"), needed: loans("needed") },
    checklistItems: crew.checklist.slice(0, 10_000),
  };
}
