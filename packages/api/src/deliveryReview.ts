import { deliveryReviewPlan, parseVariablesJson, taskToDict, type PipelineGraph } from '@synbeat/core'

export function reviewPlanForTask(run: any, task: any) {
  const graph = JSON.parse(run.snapshot_json || run.snapshotJson || '{}') as PipelineGraph
  const variables = parseVariablesJson(run.variables_json || run.variablesJson || '{}')
  return deliveryReviewPlan(graph, String(task.station_id || task.stationId), String(run.creator || ''), String(task.route || ''), variables)
}

export function taskWithReview(task: any, run: any, username = ''): Record<string, unknown> {
  const value = taskToDict(task)
  const plan = reviewPlanForTask(run, task)
  return {
    ...value,
    reviewers: plan.reviewers,
    review_station_ids: plan.station_ids,
    review_fallback: plan.fallback,
    can_review: plan.reviewers.includes(username),
  }
}
