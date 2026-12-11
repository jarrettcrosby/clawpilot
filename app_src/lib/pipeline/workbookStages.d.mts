export type WorkbookStagePlan = {
  stages: string[]
  stageColumn: number
  interactionColumn: number
  forecastColumn: number
  valueColumn: number
  endColumn: number
}
export function workbookStagePlan(configured?: unknown[], observed?: unknown[]): WorkbookStagePlan
