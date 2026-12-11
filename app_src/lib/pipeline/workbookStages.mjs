// Charts must use the same configured/observed stage labels as the pipeline.
// Do not infer lifecycle Status from a Stage or silently drop custom stages.
export function workbookStagePlan(configured = [], observed = []) {
  const names = new Map()
  for (const value of [...configured, ...observed]) {
    const name = String(value ?? '').trim().replace(/\s+/g, ' ')
    if (!name) continue
    const key = name.toLowerCase()
    if (!names.has(key)) names.set(key, name)
  }
  if (names.size > 200) throw new Error('Pipeline chart stage capacity exceeded')
  const stages = [...names.values()]
  const stageColumn = 18
  const interactionColumn = stageColumn + stages.length + 1
  const forecastColumn = interactionColumn + 9
  const valueColumn = forecastColumn + stages.length + 1
  return { stages, stageColumn, interactionColumn, forecastColumn, valueColumn, endColumn: valueColumn + 3 }
}
