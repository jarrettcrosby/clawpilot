import assert from 'node:assert/strict'
import { workbookStagePlan } from '../app_src/lib/pipeline/workbookStages.mjs'

const plan = workbookStagePlan(
  ['Proposal', 'Negotiation', 'Won', 'Loss', 'Custom approval'],
  ['proposal', ' Negotiation ', 'Retired stage still used', 'Won', ''],
)
assert.deepEqual(plan.stages, ['Proposal', 'Negotiation', 'Won', 'Loss', 'Custom approval', 'Retired stage still used'])
assert.equal(plan.interactionColumn, plan.stageColumn + plan.stages.length + 1)
assert.equal(plan.forecastColumn, plan.interactionColumn + 9)
assert.equal(plan.valueColumn, plan.forecastColumn + plan.stages.length + 1)
assert.equal(plan.endColumn, plan.valueColumn + 3)
const expanded = workbookStagePlan([...plan.stages, 'New stage'])
assert.equal(expanded.endColumn, plan.endColumn + 2)
assert.notEqual(expanded.forecastColumn, plan.forecastColumn)
assert.deepEqual(workbookStagePlan(['Won', 'Closed']).stages, ['Won', 'Closed'])
assert.throws(() => workbookStagePlan(Array.from({length:201}, (_, i) => 'Stage '+i)), /capacity/)
console.log('Catalog/observed stages preserved, Negotiation retained, dynamic helper ranges do not overlap')
