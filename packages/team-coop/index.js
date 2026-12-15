import z from '@deepseek-ai/schemastery'
import { createCooperation } from './host.js'
import { loadSite, staffingPolicy } from './site.js'
import { openStore } from './store.js'
import { createStaffing } from './staffing.js'
import { createAllocator } from './allocator.js'

import { effectivePreset } from './identity.js'
import { resolveBackend } from './backends.js'

export const name = 'team-coop'
export const inject = [
  'commands',
  'tools',
  'systemPrompt',
  'subagents',
  'workingDirectory',
  'agentTeams',
  'agents',
]
export const Config = z.object({ siteFile: z.string().default('') })

// DSH 0.3 ignores register(tool, { when }). Use the registry's viewing
// Agent on every lookup so live preset changes need no cached membership.
function registerTools(tools, features) {
  if (typeof tools.include !== 'function') {
    for (const { tool, when } of features) tools.register(tool, { when })
    return
  }
  // The unscoped catalog must include all names for inherited restrictions.
  const visible = (feature, agent) => agent === undefined || feature.when({ agent }) === true
  tools.include({
    get(name, agent) {
      const feature = features.find(entry => entry.tool.name === name)
      return feature && visible(feature, agent) ? feature.tool : undefined
    },
    getAll(agent) {
      return features.filter(feature => visible(feature, agent)).map(feature => feature.tool)
    },
  })
}

export async function apply(ctx, { siteFile = '' } = {}) {
  const site = siteFile ? await loadSite(siteFile) : undefined
  const store = site ? openStore(site.stateFile) : undefined
  if (store) ctx.effect(() => () => store.close(), 'team-coop: close store')
  const defaults = site?.staffing ?? staffingPolicy()
  function getPolicy(agent) {
    const pack = store?.getPack(agent.id) ?? 'general'
    return {
      ...(site?.packs.get(pack)?.staffing ?? defaults),
      turnId: ctx.agents.turnBoundaryOf(agent.session).openTurnStartSeq,
    }
  }
  const cooperation = createCooperation(ctx, { site, store })
  const staffing = createStaffing(ctx, {
    getPolicy,
    policyHolds: (root, tasks) => allocation.holds(root, tasks),
  })
  const allocation = createAllocator(ctx, { staffing, getPolicy, stateFile: site?.stateFile ?? ':memory:' })
  ctx.effect(() => () => allocation.close(), 'team-coop: close allocation journal')
  const features = [cooperation, staffing, allocation]
  registerTools(ctx.tools, features)
  for (const feature of features) {
    ctx.commands.register(feature.command)
    if (feature.prompt) ctx.systemPrompt.context(feature.prompt)
  }
  ctx.commands.register({
    name: 'team-hosts',
    description: 'Show the current registered delegation hosts and model profiles.',
    recordInput: false,
    async handler({ agent }) {
      if (effectivePreset(ctx, agent) !== 'federated-team' || ctx.subagents.rootOf(agent) !== agent)
        return { kind: 'error', text: 'Open the federation Lead session.' }
      const { backends, roleHosts } = getPolicy(agent)
      const hosts = Object.keys(backends).map((host) => {
        try {
          const { oneShot, modelControl, tool, provider } = resolveBackend(
            ctx,
            agent,
            backends,
            host,
            'worker',
          )
          return {
            host,
            registered: true,
            provider,
            tool,
            oneShot,
            modelControl,
            tiers: Object.keys(backends[host].tiers),
          }
        } catch (error) {
          return { host, registered: false, reason: error.message }
        }
      })
      return { kind: 'success', text: JSON.stringify({ hosts, roleHosts }) }
    },
  })
}
